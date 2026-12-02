#!/usr/bin/env bash
# 发布/回滚演练（本地沙箱，非真实发布）
#
# 目的：在不接触远端主机与 GitHub Actions 的前提下，用真实 deploy.sh / rollback.sh
# 的控制流验证三件事：
#   1) 健康检查通过才记录 previous-release；
#   2) 健康检查失败时 deploy.sh 自动切回上一版；
#   3) rollback.sh 能按 previous-release 恢复并回写指针。
#
# 做法：沙箱目录模拟 $RETAILOS_ROOT/releases 结构，npm/sudo/systemctl 用 shim 顶替，
# 健康检查指向本地假健康服务，该服务按 current 指向的 main.js 内容返回 200/503。
#
# 用法：bash scripts/deploy-drill.sh
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# 固定放在 /tmp 下：避免 Windows 盘符路径被 GNU tar 误判为远端主机（C: 解析失败）
SANDBOX="$(mktemp -d /tmp/retailos-drill.XXXXXX)"
ROOT="$SANDBOX/opt"
SHIM="$SANDBOX/shim"
PORT="${DRILL_PORT:-3999}"
BASE="http://127.0.0.1:$PORT"
FAILED=0

cleanup() {
  if [ -n "${HEALTH_PID:-}" ] && kill -0 "$HEALTH_PID" 2>/dev/null; then
    kill "$HEALTH_PID" 2>/dev/null || true
  fi
  rm -rf "$SANDBOX"
}
trap cleanup EXIT

pass() { printf '  [PASS] %s\n' "$1"; }
fail() { printf '  [FAIL] %s\n' "$1"; FAILED=1; }
step() { printf '\n== %s ==\n' "$1"; }

mkdir -p "$ROOT/releases" "$ROOT/shared" "$SHIM"
printf 'DB_NAME=drill\n' > "$ROOT/shared/.env"

# --- shims：真实发布依赖 root 与 systemd，这里替换为无害实现 ---
printf '#!/usr/bin/env bash\nexit 0\n' > "$SHIM/npm"
printf '#!/usr/bin/env bash\nexec "$@"\n' > "$SHIM/sudo"
printf '#!/usr/bin/env bash\necho "[shim] systemctl $*"\nexit 0\n' > "$SHIM/systemctl"
chmod +x "$SHIM/npm" "$SHIM/sudo" "$SHIM/systemctl"

# --- 假健康服务：读取 current 指向的 main.js，含 BREAK 则 503 ---
cat > "$SANDBOX/health.mjs" <<'JS'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'

const root = process.argv[2]
const port = Number(process.argv[3])
const file = () => {
  try {
    const current = fs.realpathSync(path.join(root, 'current'))
    return fs.readFileSync(path.join(current, 'server/dist/main.js'), 'utf8')
  } catch {
    return null
  }
}

http
  .createServer((req, res) => {
    if (!req.url.startsWith('/api/health/ready')) {
      res.writeHead(404).end('not found')
      return
    }
    const content = file()
    if (content === null) {
      res.writeHead(503, { 'content-type': 'application/json' }).end('{"ok":false,"reason":"no release"}')
      return
    }
    if (content.includes('BREAK')) {
      res.writeHead(503, { 'content-type': 'application/json' }).end('{"ok":false,"reason":"broken release"}')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
  })
  .listen(port, '127.0.0.1')
JS

node "$SANDBOX/health.mjs" "$ROOT" "$PORT" &
HEALTH_PID=$!
for _ in $(seq 1 20); do
  curl -fsS "$BASE/api/health/ready" >/dev/null 2>&1 && break
  sleep 0.3
done

make_artifact() {
  local id="$1" marker="$2" dir="$SANDBOX/build-$1"
  mkdir -p "$dir/server/dist" "$dir/server/node_modules/.bin"
  printf 'console.log("retailos %s")\n%s\n' "$id" "$marker" > "$dir/server/dist/main.js"
  printf '{"name":"retailos-server","version":"%s"}\n' "$id" > "$dir/server/package.json"
  printf '#!/usr/bin/env bash\necho "[shim] typeorm migration:run"\n' > "$dir/server/node_modules/.bin/typeorm"
  chmod +x "$dir/server/node_modules/.bin/typeorm"
  # 归档名用相对路径，规避 GNU tar 对 "C:" 前缀的远端主机解析
  ( cd "$SANDBOX" && tar -czf "retailos-$id.tar.gz" -C "$dir" . )
  printf '%s\n' "$SANDBOX/retailos-$id.tar.gz"
}

run_deploy() {
  PATH="$SHIM:$PATH" RETAILOS_ROOT="$ROOT" RETAILOS_SERVICE=retailos \
    RETAILOS_HEALTH_URL="$BASE/api/health/ready" \
    bash "$REPO_ROOT/deploy/deploy.sh" "$1" "$2"
}

current_release() {
  local target
  target="$(readlink "$ROOT/current" 2>/dev/null || true)"
  if [ -n "$target" ]; then basename "$target"; else echo missing; fi
}

step "1. 发布 v1（首个版本，健康检查应通过）"
A1="$(make_artifact v1 '')"
if run_deploy v1 "$A1" >"$SANDBOX/v1.log" 2>&1; then
  pass "deploy.sh 退出码 0：$(grep -o 'DEPLOY OK.*' "$SANDBOX/v1.log" | tail -1)"
else
  fail "v1 发布失败，日志：$(tail -3 "$SANDBOX/v1.log")"
fi
[ "$(current_release)" = "v1" ] && pass "current -> v1" || fail "current 期望 v1，实际 $(current_release)"

step "2. 发布 v2（应记录 previous-release=v1）"
A2="$(make_artifact v2 '')"
if run_deploy v2 "$A2" >"$SANDBOX/v2.log" 2>&1; then
  pass "deploy.sh 退出码 0：$(grep -o 'DEPLOY OK.*' "$SANDBOX/v2.log" | tail -1)"
else
  fail "v2 发布失败，日志：$(tail -3 "$SANDBOX/v2.log")"
fi
[ "$(current_release)" = "v2" ] && pass "current -> v2" || fail "current 期望 v2，实际 $(current_release)"
[ "$(cat "$ROOT/previous-release" 2>/dev/null)" = "$ROOT/releases/v1" ] \
  && pass "previous-release = v1" || fail "previous-release 记录错误"

step "3. 发布 v3bad（健康检查失败，应自动回滚到 v2）"
A3="$(make_artifact v3bad 'BREAK')"
if run_deploy v3bad "$A3" >"$SANDBOX/v3.log" 2>&1; then
  fail "v3bad 不应发布成功"
else
  pass "deploy.sh 退出码非 0（预期失败）"
fi
grep -q "health check failed, rolling back" "$SANDBOX/v3.log" \
  && pass "日志含 'health check failed, rolling back'" || fail "缺少回滚日志"
[ "$(current_release)" = "v2" ] && pass "current 已回到 v2" || fail "current 期望 v2，实际 $(current_release)"

step "4. 执行 rollback.sh（应恢复到 previous-release=v1）"
if PATH="$SHIM:$PATH" RETAILOS_ROOT="$ROOT" RETAILOS_SERVICE=retailos \
   RETAILOS_HEALTH_URL="$BASE/api/health/ready" \
   bash "$REPO_ROOT/deploy/rollback.sh" >"$SANDBOX/rb.log" 2>&1; then
  pass "rollback.sh 退出码 0：$(grep -o 'ROLLBACK OK.*' "$SANDBOX/rb.log" | tail -1)"
else
  fail "rollback 失败，日志：$(tail -3 "$SANDBOX/rb.log")"
fi
[ "$(current_release)" = "v1" ] && pass "current -> v1" || fail "current 期望 v1，实际 $(current_release)"
[ "$(cat "$ROOT/previous-release" 2>/dev/null)" = "$ROOT/releases/v2" ] \
  && pass "previous-release 回写为 v2（可再次前进）" || fail "previous-release 回写错误"

step "5. 健康端点实测"
code="$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/health/ready")"
[ "$code" = "200" ] && pass "回滚后健康检查 200" || fail "回滚后健康检查 $code"

printf '\n'
if [ "$FAILED" -eq 0 ]; then
  echo "DRILL RESULT: 4/4 场景通过（发布、记录上一版、失败自动回滚、手动回滚）"
  exit 0
fi
echo "DRILL RESULT: 存在失败场景，见上方 [FAIL]"
exit 1
