// 移动端宽表首列固定验证：390x844 打开订单页，横向滚动表格，
// 断言首列单元格左边界不随之移动，并截图留证。
// 用法：E2E_BASE_URL=http://127.0.0.1:5173 node scripts/verify-mobile-sticky.mjs
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { resolveChromePath } from './resolve-chrome.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')
const shots = path.join(root, 'screenshots')
const base = process.env.E2E_BASE_URL || 'http://127.0.0.1:5173'
const chrome = resolveChromePath()
// 负向对照：临时把首列改回 static，应当出现位移，用于证明断言本身有效
const negativeControl = process.env.NEGATIVE_CONTROL === '1'

const assert = (condition, message) => {
  if (!condition) throw new Error(`ASSERT: ${message}`)
}

const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox'] })
const page = await browser.newPage()
await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 })

try {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.login-username input', { timeout: 15000 })
  await page.type('.login-username input', 'store')
  await page.type('.login-password input', 'retailos123')
  await page.click('.login-submit')
  await page.waitForSelector('.page-title', { timeout: 15000 })

  await page.goto(`${base}/orders`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.el-table__body-wrapper td', { timeout: 15000 })
  await new Promise((r) => setTimeout(r, 800))

  const before = await page.evaluate(() => {
    const cell = document.querySelector('.el-table__body-wrapper td')
    const wrap = document.querySelector('.el-table__body-wrapper .el-scrollbar__wrap')
    return {
      left: cell.getBoundingClientRect().left,
      text: cell.textContent.trim().slice(0, 24),
      scrollable: wrap ? wrap.scrollWidth > wrap.clientWidth + 4 : false,
    }
  })
  assert(before.scrollable, '订单表在 390px 下未出现横向滚动，无法验证首列固定')

  if (negativeControl) {
    await page.addStyleTag({
      content:
        '.el-table td.el-table__cell:first-child,.el-table th.el-table__cell:first-child{position:static !important}',
    })
  }

  await page.evaluate(() => {
    const wrap = document.querySelector('.el-table__body-wrapper .el-scrollbar__wrap')
    wrap.scrollLeft = wrap.scrollWidth
  })
  await new Promise((r) => setTimeout(r, 400))

  const after = await page.evaluate(() => {
    const cell = document.querySelector('.el-table__body-wrapper td')
    const wrap = document.querySelector('.el-table__body-wrapper .el-scrollbar__wrap')
    const th = document.querySelector('.el-table__header-wrapper th')
    return {
      left: cell.getBoundingClientRect().left,
      headLeft: th.getBoundingClientRect().left,
      scrolled: wrap.scrollLeft,
      text: cell.textContent.trim().slice(0, 24),
    }
  })

  assert(after.scrolled > 40, `表格未实际横向滚动（scrollLeft=${after.scrolled}）`)
  if (negativeControl) {
    assert(
      Math.abs(after.left - before.left) > 40,
      `负向对照未出现位移（${before.left} -> ${after.left}），说明断言无法区分固定与否`,
    )
    console.log(JSON.stringify({ negativeControl: true, leftBefore: before.left, leftAfter: after.left }))
    console.log('NEGATIVE CONTROL OK（去掉固定后首列确实位移）')
  } else {
    assert(Math.abs(after.left - before.left) <= 2, `首列发生位移：${before.left} -> ${after.left}`)
    assert(after.text === before.text, `首列内容变化：${before.text} -> ${after.text}`)

    await page.evaluate(() => document.querySelector('.el-table')?.scrollIntoView({ block: 'center' }))
    await new Promise((r) => setTimeout(r, 300))
    await page.screenshot({ path: path.join(shots, 'orders-mobile-sticky-first-col.png') })
    console.log(
      JSON.stringify({
        viewport: '390x844',
        firstCellText: after.text,
        cellLeftBefore: Math.round(before.left),
        cellLeftAfter: Math.round(after.left),
        scrollLeft: Math.round(after.scrolled),
        screenshot: 'screenshots/orders-mobile-sticky-first-col.png',
      }),
    )
    console.log('MOBILE STICKY FIRST COLUMN PASS')
  }
} finally {
  await browser.close()
}
