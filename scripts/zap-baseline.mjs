#!/usr/bin/env node
// OWASP ZAP 基线扫描封装：跑 docker 镜像 → 解析 JSON 报告 → 输出按风险分级的摘要。
//
// 用法：
//   node scripts/zap-baseline.mjs --target http://host.docker.internal:8080 --name web
//   node scripts/zap-baseline.mjs --target http://host.docker.internal:18001/api/health --name api
//
// 说明：基线（baseline）是「被动扫描 + 少量主动规则」，适合快速体检，不等同于人工渗透。
// 镜像较大（约 700MB），首次运行需要拉取；国内网络建议提前 docker pull。

import { execFileSync } from 'node:child_process'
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

const target = args.target
if (!target) {
  console.error('缺少 --target，例如 --target http://host.docker.internal:8080')
  process.exit(2)
}
const name = args.name || 'scan'
const minutes = args.minutes || '2'
const image = process.env.ZAP_IMAGE || 'ghcr.io/zaproxy/zaproxy:stable'
const outDir = path.resolve('reports/zap')
fs.mkdirSync(outDir, { recursive: true })

const dockerPath = outDir.replace(/\\/g, '/')
console.log(JSON.stringify({ step: 'start', target, name, image, outDir: dockerPath }))

try {
  execFileSync(
    'docker',
    [
      'run',
      '--rm',
      '--entrypoint',
      'python3',
      '-v',
      `${dockerPath}:/zap/wrk:rw`,
      image,
      '/zap/zap-baseline.py',
      '-t',
      target,
      '-r',
      `${name}.html`,
      '-J',
      `${name}.json`,
      '-m',
      String(minutes),
      '-T',
      String(Number(minutes) * 5),
      '-I',
    ],
    { stdio: 'inherit', env: { ...process.env, MSYS_NO_PATHCONV: '1' } },
  )
} catch (error) {
  // 基线脚本在发现告警时返回非 0，这里不视为致命错误，继续解析报告
  console.error('zap-baseline 退出码非 0（通常因存在告警），继续解析报告')
}

const jsonPath = path.join(outDir, `${name}.json`)
if (!fs.existsSync(jsonPath)) {
  console.error(`未生成报告：${jsonPath}`)
  process.exit(1)
}

const report = JSON.parse(fs.readFileSync(jsonPath, 'utf8'))
const alerts = (report.site || []).flatMap((site) => site.alerts || [])
const byRisk = { High: 0, Medium: 0, Low: 0, Informational: 0 }
for (const alert of alerts) {
  const key = alert.riskdesc?.split(' ')[0] || 'Informational'
  byRisk[key] = (byRisk[key] || 0) + 1
}

const lines = [
  `# ZAP 基线扫描：${name}`,
  '',
  `- 目标：${target}`,
  `- 时间：${new Date().toISOString()}`,
  `- 镜像：${image}`,
  `- 告警统计：High ${byRisk.High} / Medium ${byRisk.Medium} / Low ${byRisk.Low} / Info ${byRisk.Informational}`,
  '',
  '| 风险 | 规则 | 受影响 URL 数 | 处置建议（截断） |',
  '| --- | --- | --- | --- |',
  ...alerts
    .sort((a, b) => (b.riskcode || 0) - (a.riskcode || 0))
    .map((alert) => {
      const solution = String(alert.solution || '').replace(/\s+/g, ' ').slice(0, 60)
      return `| ${alert.riskdesc?.split(' ')[0] || '-'} | ${alert.name} | ${(alert.instances || []).length} | ${solution} |`
    }),
  '',
].join('\n')

fs.writeFileSync(path.join(outDir, `${name}-summary.md`), lines)
console.log(
  JSON.stringify({
    summary: path.join(outDir, `${name}-summary.md`),
    byRisk,
    alertCount: alerts.length,
  }),
)

process.exit(byRisk.High > 0 ? 1 : 0)
