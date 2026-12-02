#!/usr/bin/env node
// 无依赖的 HTTP 安全基线扫描（替代 ZAP 的轻量方案）。
//
// 背景：ZAP 镜像约 700MB，本机网络下 24 分钟只完成 3/20 层，暂不可用；
// 这里用自研规则集覆盖基线报告的核心项：安全头、版本泄露、敏感文件、source map、
// 目录列举、HTTP 方法、未授权访问、缓存策略、错误信息、CORS、前端密钥泄露。
//
// 用法：
//   node scripts/baseline-scan.mjs --web http://127.0.0.1:8080 --api http://127.0.0.1:18001
// 产出：reports/baseline/<ts>-summary.md + <ts>.json，控制台输出 PASS/FAIL 表。

import fs from 'node:fs'
import path from 'node:path'

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .join(' ')
    .split('--')
    .filter(Boolean)
    .map((chunk) => {
      const [k, ...rest] = chunk.trim().split(/[=\s]+/)
      return [k, rest.join(' ') || 'true']
    }),
)

const WEB = args.web || 'http://127.0.0.1:8080'
const API = args.api || 'http://127.0.0.1:18001'
const login = { username: args.user || 'owner', password: args.password || 'retailos123' }

const findings = []
const add = (id, name, severity, ok, detail) => {
  findings.push({ id, name, severity, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} [${severity}] ${id} ${name}${detail ? ` — ${detail}` : ''}`)
}

const isSpaFallback = (contentType, body) => /text\/html/i.test(contentType || '') || /^<!doctype html/i.test((body || '').trim().slice(0, 64))

const get = (url, init = {}) =>
  fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(10000) }).catch((error) => ({
    status: 0,
    headers: new Headers(),
    text: async () => String(error),
  }))

// B1 安全响应头（前端首页）
{
  const res = await get(`${WEB}/`)
  const h = res.headers
  const csp = h.get('content-security-policy') || ''
  const required = {
    'x-content-type-options': 'nosniff',
    'referrer-policy': null,
    'permissions-policy': null,
    'content-security-policy': null,
  }
  const missing = Object.keys(required).filter((key) => !h.get(key))
  const frameGuard = h.get('x-frame-options') || (/frame-ancestors/i.test(csp) ? 'csp' : '')
  add('B1', '安全响应头齐全', 'medium', missing.length === 0 && !!frameGuard, `缺失=${missing.join(',') || '无'}；防嵌套=${frameGuard || '无'}`)
}

// B2 版本信息泄露
{
  const res = await get(`${WEB}/`)
  const server = res.headers.get('server') || ''
  const powered = res.headers.get('x-powered-by') || ''
  const leaks = /[0-9]+\.[0-9]+/.test(server) || !!powered
  add('B2', '不泄露服务端版本', 'low', !leaks, `server=${server || '空'}; x-powered-by=${powered || '空'}`)
}

// B3 source map 暴露（源码泄露）
{
  const html = await (await get(`${WEB}/`)).text()
  const match = /src="([^"]+\.js)"/.exec(html) || /href="([^"]+\.js)"/.exec(html)
  let detail = '首页未找到 JS 入口'
  let ok = true
  if (match) {
    const assetUrl = new URL(match[1], WEB).toString()
    const mapRes = await get(`${assetUrl}.map`)
    const mapBody = mapRes.status === 200 ? await mapRes.text() : ''
    const realMap = mapRes.status === 200 && !isSpaFallback(mapRes.headers.get('content-type'), mapBody)
    ok = !realMap
    detail = realMap ? `${match[1]}.map 可下载（真实 sourcemap）` : `${match[1]}.map -> ${mapRes.status}（SPA 回退或不存在）`
  }
  add('B3', '生产包不暴露 source map', 'high', ok, detail)
}

// B4 敏感文件不可访问
{
  const paths = ['/.env', '/.git/config', '/package.json', '/server/.env', '/backup.sql', '/docker-compose.yml']
  const hits = []
  for (const p of paths) {
    const res = await get(`${WEB}${p}`)
    if (res.status === 200) {
      const body = await res.text()
      if (!isSpaFallback(res.headers.get('content-type'), body)) hits.push(p)
    }
  }
  add('B4', '敏感文件不可下载', 'high', hits.length === 0, hits.length ? `可访问=${hits.join(',')}` : `${paths.length} 条路径均 4xx`)
}

// B5 目录列举
{
  const res = await get(`${WEB}/assets/`)
  add('B5', '目录不开启自动索引', 'medium', res.status !== 200, `/assets/ -> ${res.status}`)
}

// B6 HTTP 方法限制
{
  const trace = await get(`${WEB}/`, { method: 'TRACE' })
  const options = await get(`${WEB}/`, { method: 'OPTIONS' })
  const allowed = options.headers.get('allow') || ''
  add('B6', '禁用 TRACE 且 OPTIONS 明确', 'low', trace.status !== 200 && !/TRACE/i.test(allowed), `TRACE=${trace.status}; allow=${allowed || '未声明'}`)
}

// B7 未授权访问被拒（API）
{
  const paths = ['/api/orders', '/api/members', '/api/system/users', '/api/approvals']
  const open = []
  for (const p of paths) {
    const res = await get(`${API}${p}`)
    if (res.status !== 401) open.push(`${p}:${res.status}`)
  }
  add('B7', '受保护接口未登录一律 401', 'high', open.length === 0, open.length ? open.join(',') : `${paths.length} 条均 401`)
}

// B8 缓存策略（含鉴权数据的接口不应被公共缓存）
{
  const tokenRes = await get(`${API}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(login),
  })
  const loginOk = tokenRes.status === 200 || tokenRes.status === 201
  const token = loginOk ? (JSON.parse(await tokenRes.text()).token ?? '') : ''
  const res = await get(`${API}/api/orders?pageSize=1`, { headers: { authorization: `Bearer ${token}` } })
  const cc = (res.headers.get('cache-control') || '').toLowerCase()
  const publicCache = /public/.test(cc) || /max-age=([1-9]\d*)/.test(cc)
  const authOk = Boolean(token)
  add('B8', '鉴权接口不被公共缓存', 'medium', authOk && res.status === 200 && !publicCache, authOk ? `status=${res.status}; cache-control=${cc || '空'}` : `登录失败（status=${tokenRes.status}），无法验证`)
}

// B9 错误响应不泄露堆栈
{
  const res = await get(`${API}/api/orders?page=%7B%7B%7B`)
  const body = await res.text()
  const leaks = /at\s+\w+\s+\(|node_modules|TypeORMError|stack/i.test(body)
  add('B9', '错误响应不泄露实现细节', 'medium', res.status >= 400 && res.status < 500 && !leaks, `status=${res.status}`)
}

// B10 CORS 不反射任意来源
{
  const res = await get(`${API}/api/health`, { headers: { origin: 'https://evil.example' } })
  const allow = res.headers.get('access-control-allow-origin') || ''
  add('B10', 'CORS 不向任意来源开放', 'high', allow !== '*' && !allow.includes('evil.example'), `allow-origin=${allow || '空'}`)
}

// B11 前端包内不出现密钥
{
  const html = await (await get(`${WEB}/`)).text()
  const match = /src="([^"]+\.js)"/.exec(html)
  let hit = '未找到入口 JS'
  let ok = true
  if (match) {
    const js = await (await get(new URL(match[1], WEB).toString())).text()
    const patterns = [/sk-[A-Za-z0-9]{16,}/, /AKIA[0-9A-Z]{16}/, /BEGIN (RSA |EC )?PRIVATE KEY/]
    const found = patterns.find((re) => re.test(js))
    ok = !found
    hit = found ? `命中 ${found}` : '未命中密钥特征'
  }
  add('B11', '前端产物不含硬编码密钥', 'high', ok, hit)
}

// B12 HSTS（http 目标不适用，仅记录）
{
  const res = await get(`${WEB}/`)
  const hsts = res.headers.get('strict-transport-security') || ''
  const isHttps = WEB.startsWith('https://')
  add('B12', 'HSTS 已启用（仅 https 适用）', 'info', isHttps ? !!hsts : true, isHttps ? `hsts=${hsts || '空'}` : '当前为 http，不适用')
}

const failed = findings.filter((f) => !f.ok)
const bySeverity = findings.reduce((acc, f) => {
  const key = f.severity
  acc[key] = acc[key] || { total: 0, failed: 0 }
  acc[key].total += 1
  if (!f.ok) acc[key].failed += 1
  return acc
}, {})

const outDir = path.resolve('reports/baseline')
fs.mkdirSync(outDir, { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
fs.writeFileSync(path.join(outDir, `${stamp}.json`), JSON.stringify({ web: WEB, api: API, findings }, null, 2))

const md = [
  `# HTTP 安全基线扫描 ${stamp}`,
  '',
  `- 前端：${WEB}`,
  `- API：${API}`,
  `- 结果：${findings.length - failed.length}/${findings.length} 通过`,
  '',
  '| 编号 | 检查项 | 级别 | 结果 | 说明 |',
  '| --- | --- | --- | --- | --- |',
  ...findings.map((f) => `| ${f.id} | ${f.name} | ${f.severity} | ${f.ok ? 'PASS' : 'FAIL'} | ${f.detail || ''} |`),
  '',
].join('\n')
fs.writeFileSync(path.join(outDir, `${stamp}-summary.md`), md)

console.log(JSON.stringify({ total: findings.length, passed: findings.length - failed.length, failed: failed.length, bySeverity }))
console.log(`报告：${path.join(outDir, `${stamp}-summary.md`)}`)
process.exit(failed.length === 0 ? 0 : 1)
