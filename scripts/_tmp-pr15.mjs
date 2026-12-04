import fs from 'node:fs'
const repo = 'TomSouya/retailos'
const token = fs.readFileSync('C:/Users/张梓材/.secrets/retailos-github.pat', 'utf8').trim()
const body = `## 内容

把库存健康度接口接到驾驶舱：新增 \`InventoryHealthCard.vue\`，放在排行/商品卡片下方。

## 图表形式

| 编码 | 含义 |
| --- | --- |
| x 轴 | 周转天数 |
| y 轴 | 售罄率 % |
| 气泡大小 | 库存金额（与颜色编码分开，避免双重含义打架） |
| 颜色 | riskBand（绿=healthy / 橙=watch / 红=risk） |

tooltip 显示门店、区域、三项指标与风险等级；点击散点或右侧表格行会选中门店并在侧栏显示明细。

## 降级与边界

| 状态 | 展示 |
| --- | --- |
| \`coverage.complete=true\` | 散点图 + 侧栏 KPI + 关注列表 |
| \`complete=false\` | 黄条提示「库存数据仅覆盖 N/M 家门店，图表已停用」+ 占位，不出散点 |
| 无库存数据 | 空状态 |
| 接口失败 | 显示错误文案，不影响驾驶舱其余部分 |

沿用项目既有令牌（\`--accent\` / \`--success\` / \`--warning\` / \`--danger\`），未引入新配色或组件库。

## 接线

- \`BaseChart\` 注册 \`ScatterChart\`，并 emit \`chartClick\`（之前只支持 Line/Bar）；
- \`api/client.js\` 新增 \`fetchInventoryHealth()\`；
- \`DashboardView\` 传入当前 \`range\`，按月视图时额外传 \`year\`，切换时重新加载。

## 验证

- 8080 容器版（server + web 均重建）实测：pill 50/50、散点 canvas 1 个、关注表格 5 行、KPI ¥525,007 / 60.2 天 / 缺货 31 / 呆滞 130、点击选中「北京中关村店」；无 JS 错误、无横向溢出；
- 桌面 1440 与手机 390 截图核对：手机端散点与侧栏正确上下堆叠；
- \`verify.mjs\` 与 \`verify-phase3.mjs\` PASS；\`test:server\` 66/66；\`check:secrets\` PASS（328 文件）。

## 附带

\`verify-dashboard-views.mjs\` 新增两条断言（健康卡存在、散点 canvas 渲染）；截图基线随 50 店新数据全部重录。
`
const res = await fetch(`https://api.github.com/repos/${repo}/pulls`, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'RetailOS-CI' },
  body: JSON.stringify({ title: 'feat: 驾驶舱接入门店库存健康度散点图', head: 'feat/inventory-health-ui', base: 'master', body }),
})
const text = await res.text()
if (!res.ok) { console.log('FAILED', res.status, text.slice(0, 300)); process.exit(1) }
console.log('PR', JSON.parse(text).number)
