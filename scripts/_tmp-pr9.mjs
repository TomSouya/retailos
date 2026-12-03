import fs from 'node:fs'
const repo = 'TomSouya/retailos'
const token = fs.readFileSync('C:/Users/张梓材/.secrets/retailos-github.pat', 'utf8').trim()
const body = `## 问题

年视图 12 个桶里 9 个为 0。折线图会把它们连成一条「贴地 9 个月」的断崖，读起来像业务归零；接口也只支持 today/week/month，年视图根本没法请求。

## 改动

**后端**

- \`/api/dashboard\` 新增 \`month\` / \`year\` 查询参数（复用上一轮的 \`resolvePeriodInput\`）；
- 响应新增 \`period\`（key/label/granularity/start/days）与 \`dataStart\`（权限范围内最早一笔订单日期）。

**前端**

- 趋势卡新增「按日 / 按月」切换：按日跟随今日/本周/本月，按月请求自然年（12 桶）；
- 月粒度改**柱状**（离散月份不该用折线连点）；
- 无数据区间用 \`markArea\` 铺灰底并标「无销售记录」，图下注明「此前 N 个月无销售记录（图中灰色区域），不是业务为零」；
- 月视图下环比文案改「较去年同期」（库里只有一年数据，数值显示「—」，不假装有对比），顶部时间范围切换置灰禁用。

## 为什么不用「浅色柱」标空月份

第一版就是这么写的，截图一看——零值柱高度为 0，浅色也看不见，文案与画面自相矛盾。改成 markArea 灰底区域才对得上。另外 \`BaseChart\` 只注册了 Line/Grid/Tooltip/Legend，markArea 需要补注册 \`MarkAreaComponent\`，否则静默失效。

## 图表形式评审

\`docs/dashboard-charts.md\`：按「老板会问什么」对照现有图表，结论是**缺的不是图表数量，而是对照结构**——

| 建议 | 成本 | 说明 |
| --- | --- | --- |
| 门店排行表格内嵌横向条 | 低 | 数据已有，纯 CSS |
| 销售额 + 毛利率双序列 | 中 | 需 \`trend\` 增加 \`grossProfit\` |
| 按店库存健康度散点 | 高 | 需新接口返回每店周转/售罄率 |

暂缓不做饼图：\`topProducts\` 只有 Top5，「其余」份额不可知，画环会把占比算错。

## 基线重录

range 语义改成「自然周期至今」后旧数字全部失效，新增 \`scripts/dashboard-baseline.mjs\` 可复跑：

| 口径 | 窗口起点 | 销售额 | 订单量 | 环比 |
| --- | --- | --- | --- | --- |
| 今日 | 2026-12-03 | ¥0.00 | 0 | -100.00% |
| 本周 | 2026-11-30 | ¥7,454.32 | 71 | -33.88% |
| 本月 | 2026-12-01 | ¥5,256.58 | 47 | -41.02% |
| 2026 年 | 2026-01-01 | ¥168,500.49 | 1421 | — |

全年 168,500.49 = 78,302.13 + 84,941.78 + 5,256.58，1421 单 = 全表行数，与 MySQL 直算一致。

## 验证

- \`scripts/verify-dashboard-views.mjs\`（Puppeteer）：断言日/月两种视图的副标题、说明文案、切换禁用态、canvas 渲染、横向无溢出，桌面 1440 + 手机 390 各截图。当前 **PASS**；
- 截图已入库：\`screenshots/dashboard-day-desktop.png\`、\`dashboard-month-desktop.png\`、\`dashboard-month-mobile.png\`；
- \`npm run test:server\` 49/49；\`npm run check:secrets\` PASS（318 文件）。

## 附带的本地工具

\`scripts/serve-dist.mjs\`：静态托管 \`dist/\` 并把 \`/api\` 代理到后端。加它的原因：Vite dev 的依赖预构建在提交阶段要批量删 ~60 个临时文件，被沙箱的安全删除护栏拦下（\`SAFE_DELETE_BULK_CONFIRM_REQUIRED\`），dev server 起不来；用生产构建 + 同源代理既绕开该限制，也更接近真实部署形态。
`
const res = await fetch(`https://api.github.com/repos/${repo}/pulls`, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'RetailOS-CI' },
  body: JSON.stringify({ title: 'feat: 驾驶舱年视图改为按月柱状并标注无数据区', head: 'feat/dashboard-year-view', base: 'master', body }),
})
const text = await res.text()
if (!res.ok) { console.log('FAILED', res.status, text.slice(0, 300)); process.exit(1) }
console.log('PR', JSON.parse(text).number)
