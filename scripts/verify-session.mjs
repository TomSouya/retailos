// 会话链路验证：refresh 换令牌、refresh 令牌禁止直连业务接口、登出后旧令牌立即失效。
// 用法：node scripts/verify-session.mjs [--base=http://127.0.0.1:8080]
const base = (
  process.argv.find((arg) => arg.startsWith('--base='))?.split('=')[1] ||
  process.env.E2E_BASE_URL ||
  'http://127.0.0.1:8080'
).replace(/\/$/, '')
const json = async (path, init = {}) => {
  const response = await fetch(`${base}${path}`, init)
  const text = await response.text()
  let body = text
  try {
    body = JSON.parse(text)
  } catch {}
  return { status: response.status, body }
}

const login = await json('/api/auth/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ username: 'buyer', password: 'retailos123' }),
})
const token = login.body.token
const refreshToken = login.body.refreshToken
console.log('1) 登录:', login.status, 'token?', Boolean(token), 'refreshToken?', Boolean(refreshToken))

const auth = (value) => ({ headers: { Authorization: `Bearer ${value}` } })

const a = await json('/api/dashboard?range=week', auth(token))
console.log('2) access 访问业务:', a.status)

const b = await json('/api/dashboard?range=week', auth(refreshToken))
console.log('3) refresh 令牌直连业务（应 401）:', b.status, b.body?.message || '')

const r = await json('/api/auth/refresh', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ refreshToken }),
})
console.log('4) 刷新换 access:', r.status, 'newToken?', Boolean(r.body?.token))

const out = await json('/api/auth/logout', { method: 'POST', ...auth(token) })
console.log('5) 登出:', out.status, JSON.stringify(out.body))

const after = await json('/api/dashboard?range=week', auth(token))
console.log('6) 登出后旧 access（应 401）:', after.status, after.body?.message || '')

const afterRefresh = await json('/api/auth/refresh', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ refreshToken }),
})
console.log('7) 登出后刷新（应 401）:', afterRefresh.status, afterRefresh.body?.message || '')

const oldRefreshAsAccess = await json('/api/auth/me', auth(refreshToken))
console.log('8) refresh 令牌访问 me（应 401）:', oldRefreshAsAccess.status)

const checks = [
  ['登录返回两种令牌', Boolean(token) && Boolean(refreshToken)],
  ['access 可访问业务接口', a.status === 200],
  ['refresh 令牌不能直连业务', b.status === 401],
  ['refresh 能换到新 access', r.status < 300 && Boolean(r.body?.token)],
  ['登出成功', out.status < 300],
  ['登出后旧 access 失效', after.status === 401],
  ['登出后 refresh 失效', afterRefresh.status === 401],
  ['refresh 令牌不能访问 me', oldRefreshAsAccess.status === 401],
]
const failed = checks.filter(([, ok]) => !ok)
if (failed.length) {
  console.error('\nSESSION_VERIFY FAIL: ' + failed.map(([name]) => name).join('; '))
  process.exit(1)
}
console.log(`\nSESSION_VERIFY PASS（${checks.length} 项）`)
