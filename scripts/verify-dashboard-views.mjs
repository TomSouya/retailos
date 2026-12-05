// 驾驶舱两种视图的截图与断言：按日（本周）/ 按月（自然年）。
// 用法：先 `npm run dev -- --port 4174`，再 `node scripts/verify-dashboard-views.mjs`
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import { resolveChromePath } from './resolve-chrome.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')
const shots = path.join(root, 'screenshots')
const chrome = resolveChromePath()
const base = process.env.E2E_BASE_URL || 'http://127.0.0.1:4174'

const problems = []
function assert(condition, message) {
  if (!condition) throw new Error(`ASSERT: ${message}`)
}

async function loginAs(page) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.login-username input', { timeout: 15000 })
  await page.type('.login-username input', 'owner')
  await page.type('.login-password input', 'retailos123')
  await page.click('.login-submit')
  await page.waitForSelector('.page-title', { timeout: 15000 })
  await new Promise((resolve) => setTimeout(resolve, 1200))
}

async function clickByText(page, selector, text) {
  const clicked = await page.evaluate(
    ({ selector, text }) => {
      const target = [...document.querySelectorAll(selector)].find((el) =>
        el.textContent.trim().includes(text),
      )
      if (!target) return false
      target.click()
      return true
    },
    { selector, text },
  )
  if (!clicked) throw new Error(`找不到 ${selector} 且文本含「${text}」`)
}

const browser = await puppeteer.launch({
  executablePath: chrome,
  headless: true,
  args: ['--no-sandbox', '--disable-gpu', '--font-render-hinting=none'],
  defaultViewport: null,
})

try {
  const page = await browser.newPage()
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`))
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(`console: ${message.text()}`)
  })
  await page.setViewport({ width: 1440, height: 1280, deviceScaleFactor: 1 })
  await loginAs(page)

  // ---- 按日视图 ----
  // 等数据真正回流：注脚依赖接口返回的 period.current，不能靠固定 sleep
  await page.waitForFunction(
    () => document.querySelector('.chart-note')?.textContent.includes('进行中'),
    { timeout: 25000 },
  )
  await page.screenshot({ path: path.join(shots, 'dashboard-day-desktop.png') })
  const dayState = await page.evaluate(() => ({
    subtitle: document.querySelector('.trend-card .card-subtitle')?.textContent.trim(),
    note: document.querySelector('.chart-note')?.textContent.trim() || '',
    rangeDisabled: (() => {
      // Element Plus 把 disabled 落在内部 input 上
      const inputs = [...document.querySelectorAll('.page-head-actions .el-radio-button input')]
      return inputs.length > 0 && inputs.every((input) => input.disabled)
    })(),
    legend: document.querySelector('.trend-card canvas') ? 'canvas' : '',
    barFills: document.querySelectorAll('.ranking-card .bar-fill').length,
    healthCard: Boolean(document.querySelector('.health-card')),
    healthCanvas: document.querySelectorAll('.health-card canvas').length,
    // 图例文本画在 canvas 上，改用 title 属性/序列名不可行，这里用 canvas 存在 + 内嵌条数量间接校验
  }))
  assert(/按.+聚合/.test(dayState.subtitle || ''), '按日视图应显示聚合口径副标题')
  assert(!dayState.note.includes('最早记录'), '按日视图不应出现数据起点说明')
  assert(dayState.note.includes('进行中'), '按日视图应标注末点为进行中的当天')
  assert(!dayState.rangeDisabled, '按日视图时间范围切换应可用')
  assert(dayState.barFills >= 3, `门店排行应内嵌横向条，实际 ${dayState.barFills} 条`)
  assert(dayState.healthCard, '应显示门店库存健康度卡片')
  assert(dayState.healthCanvas === 1, '库存健康度应渲染散点图')

  // ---- 按月视图（自然年）----
  await clickByText(page, '.trend-card .el-radio-button__inner', '按月')
  await page.waitForFunction(
    () => document.querySelector('.chart-note')?.textContent.includes('最早记录'),
    { timeout: 15000 },
  )
  await new Promise((resolve) => setTimeout(resolve, 1200))
  await page.screenshot({ path: path.join(shots, 'dashboard-month-desktop.png') })

  const monthState = await page.evaluate(() => {
    const chart = document.querySelector('.trend-card canvas')
    return {
      subtitle: document.querySelector('.trend-card .card-subtitle')?.textContent.trim(),
      note: document.querySelector('.chart-note')?.textContent.replace(/\s+/g, ' ').trim(),
      rangeDisabled: (() => {
      // Element Plus 把 disabled 落在内部 input 上
      const inputs = [...document.querySelectorAll('.page-head-actions .el-radio-button input')]
      return inputs.length > 0 && inputs.every((input) => input.disabled)
    })(),
      hasCanvas: Boolean(chart),
      docScrollWidth: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
      deltaHint: document.querySelector('.metric-hint')?.textContent.trim(),
    }
  })
  assert(monthState.subtitle?.includes('自然月'), '按月视图副标题应为「按自然月」')
  // 数据起点随演示数据重建而变，只校验格式存在，不写死具体日期
  assert(/最早记录为 \d{4}-\d{2}-\d{2}/.test(monthState.note), '说明里应给出数据起点日期')
  assert(/此前 \d+ 个月无销售记录/.test(monthState.note), '说明里应给出空月份数量')
  assert(monthState.note.includes('无销售记录'), '说明里应点明空月份是无记录而非为零')
  assert(monthState.note.includes('进行中'), '月视图应标注末柱为进行中的当月')
  assert(monthState.rangeDisabled, '按月视图下时间范围切换应禁用')
  assert(monthState.hasCanvas, '按月视图应渲染图表')
  assert(
    monthState.docScrollWidth === monthState.viewport,
    '按月视图不应横向溢出',
  )
  assert(monthState.deltaHint === '较去年同期', '按月视图环比说明应为「较去年同期」')

  // 手机端
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2 })
  await new Promise((resolve) => setTimeout(resolve, 800))
  await page.screenshot({ path: path.join(shots, 'dashboard-month-mobile.png') })
  const mobileOverflow = await page.evaluate(() => ({
    doc: document.documentElement.scrollWidth,
    vw: window.innerWidth,
  }))
  assert(mobileOverflow.doc === mobileOverflow.vw, '手机端不应横向溢出')

  // 门店下钻：点击门店名应带上 storeId，返回全国应清空
  await page.evaluate(() => {
    document.querySelector('.ranking-card .store-link')?.scrollIntoView({ block: 'center' })
  })
  await new Promise((r) => setTimeout(r, 300))
  await page.click('.ranking-card .store-link')
  await page.waitForFunction(() => location.search.includes('storeId='), { timeout: 20000 })
  await new Promise((r) => setTimeout(r, 1200))
  const drillState = await page.evaluate(() => ({
    search: location.search,
    chip: document.querySelector('.drill-chip')?.textContent.replace(/\s+/g, ' ').trim() || '',
    rows: document.querySelectorAll('.ranking-card .el-table__body tr').length,
  }))
  assert(drillState.search.includes('storeId='), '点击门店名应写入 storeId 查询参数')
  assert(drillState.chip.includes('门店下钻'), '下钻后应显示门店下钻提示')
  assert(drillState.rows === 1, `下钻后排行应只剩一行，实际 ${drillState.rows} 行`)

  await page.click('.drill-clear')
  await page.waitForFunction(() => !location.search.includes('storeId='), { timeout: 20000 })
  // 返回全国后要等接口回流，不能靠固定 sleep
  await page.waitForFunction(
    () => document.querySelectorAll('.ranking-card .el-table__body tr').length > 1,
    { timeout: 20000 },
  )
  const backRows = await page.evaluate(
    () => document.querySelectorAll('.ranking-card .el-table__body tr').length,
  )
  assert(backRows > 1, '返回全国后排行应恢复多行')
  console.log('DRILL', JSON.stringify({ drill: drillState, backRows }))

  console.log('DASHBOARD_VIEWS PASS', JSON.stringify({ dayState, monthState }, null, 2))
  if (problems.length) {
    console.log('CONSOLE_PROBLEMS', JSON.stringify(problems.slice(0, 5), null, 2))
  }
} finally {
  await browser.close()
}
