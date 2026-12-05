// 前端 401 自动续期验证：篡改 access token 后页面应无感恢复，并把新令牌写回 localStorage。
// 用法：node scripts/verify-token-refresh.mjs [--base http://127.0.0.1:8080]
import puppeteer from 'puppeteer-core'
import { resolveChromePath } from './resolve-chrome.mjs'

const base = (
  process.argv.find((arg) => arg.startsWith('--base='))?.split('=')[1] ||
  process.env.E2E_BASE_URL ||
  'http://127.0.0.1:8080'
).replace(/\/$/, '')

const browser = await puppeteer.launch({
  executablePath: resolveChromePath(),
  headless: true,
  args: ['--no-sandbox', '--disable-gpu'],
  defaultViewport: null,
})

const errors = []
let result = {}

try {
  const page = await browser.newPage()
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => {
    // 401 网络错误是预期信号，忽略；只收集 JS 异常
    if (m.type() === 'error' && !m.text().includes('401')) errors.push(m.text())
  })
  await page.setViewport({ width: 1440, height: 1000 })

  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.login-username input', { timeout: 15000 })
  await page.type('.login-username input', 'owner')
  await page.type('.login-password input', 'retailos123')
  await page.click('.login-submit')
  await page.waitForSelector('.page-title', { timeout: 25000 })

  const readSession = () =>
    page.evaluate(() => JSON.parse(localStorage.getItem('retailos.auth.session') || '{}'))
  const before = await readSession()

  // 篡改 access token，保留有效 refresh token
  await page.evaluate(() => {
    const key = 'retailos.auth.session'
    const session = JSON.parse(localStorage.getItem(key))
    session.token = 'tampered.invalid.token'
    localStorage.setItem(key, JSON.stringify(session))
  })

  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.page-title', { timeout: 25000 }).catch(() => {})
  await new Promise((r) => setTimeout(r, 1200))
  const after = await readSession()
  const visible = await page.evaluate(() => Boolean(document.querySelector('.page-title')))

  result = {
    '登录拿到两种令牌': Boolean(before.token) && Boolean(before.refreshToken),
    // JWT 含 iat（秒级）：同一秒内刷新得到的新令牌可能与旧令牌字节完全相同。
    // 只断言「篡改值已被有效 JWT 替换」，不要求 token 字符串不同。
    '401 后自动续期并写回 localStorage':
      after.token.startsWith('eyJ') && after.token !== 'tampered.invalid.token',
    '页面无感恢复': visible,
    '无 JS 异常': errors.length === 0,
  }
} finally {
  await browser.close()
}

for (const [name, ok] of Object.entries(result)) {
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}`)
}
if (errors.length) console.error('JS errors: ' + errors.join('; '))
const failed = Object.values(result).filter((ok) => !ok).length
if (failed) {
  console.error(`TOKEN_REFRESH FAIL（${failed} 项）`)
  process.exit(1)
}
console.log(`TOKEN_REFRESH PASS（${Object.keys(result).length} 项）`)
