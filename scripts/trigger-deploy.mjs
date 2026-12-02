#!/usr/bin/env node
// 触发并跟踪 Deploy 工作流（workflow_dispatch）。
//
// 用法：
//   GITHUB_TOKEN=xxx node scripts/trigger-deploy.mjs --env staging --ref master
//   GITHUB_TOKEN=xxx node scripts/trigger-deploy.mjs --env staging --rollback
//
// 需要 fine-grained token：Actions(read/write) + Contents(read)。
// 若仓库为该环境配置了 Environment 保护规则（需要人工批准），脚本会停在 waiting 状态并提示去页面批准。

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

const repo = process.env.GITHUB_REPOSITORY || 'TomSouya/retailos'
const workflow = process.env.DEPLOY_WORKFLOW || 'deploy.yml'
const token = String(process.env.GITHUB_TOKEN || '').trim()
const environment = args.env || 'staging'
const ref = args.ref || 'master'
const rollback = args.rollback === 'true'
const timeoutMs = Number(args.timeout || 30) * 60_000

if (!token) {
  console.error('缺少 GITHUB_TOKEN（需 Actions: read/write）；例如：GITHUB_TOKEN=$(cat ~/.secrets/retailos-github.pat)')
  process.exit(1)
}

const api = (path, init = {}) =>
  fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
      'user-agent': 'RetailOS-Deploy-CLI',
      ...(init.headers || {}),
    },
  })

const fail = async (label, response) => {
  const body = await response.text()
  console.error(`${label} 失败：HTTP ${response.status}`)
  if (response.status === 401) console.error('token 无效或已过期')
  if (response.status === 403) console.error('token 权限不足：需要 Actions: read/write')
  if (response.status === 404) console.error(`找不到工作流 ${workflow} 或仓库 ${repo}`)
  console.error(body.slice(0, 400))
  process.exit(1)
}

const dispatchedAt = Date.now()

const dispatch = await api(`/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
  method: 'POST',
  body: JSON.stringify({ ref, inputs: { environment, ref, rollback: String(rollback) } }),
})
if (!dispatch.ok) await fail('触发工作流', dispatch)

console.log(
  JSON.stringify({ dispatched: true, repo, workflow, ref, environment, rollback, at: new Date().toISOString() }),
)

// 轮询本次触发的 run（按创建时间过滤，避免误取历史运行）
const deadline = Date.now() + timeoutMs
let run = null
while (Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 8000))
  const list = await api(
    `/repos/${repo}/actions/workflows/${workflow}/runs?event=workflow_dispatch&per_page=10`,
  )
  if (!list.ok) await fail('查询运行列表', list)
  const body = await list.json()
  run = (body.workflow_runs || []).find(
    (item) => item.head_branch === ref && new Date(item.created_at).getTime() >= dispatchedAt - 60_000,
  )
  if (!run) {
    console.log('等待工作流实例创建…')
    continue
  }
  console.log(
    JSON.stringify({
      runId: run.id,
      status: run.status,
      conclusion: run.conclusion,
      url: run.html_url,
    }),
  )
  if (run.status === 'completed') break
  if (run.status === 'waiting') {
    console.log('运行处于 waiting：该环境配置了人工批准，请在 Actions 页面批准后重跑本命令查询')
  }
}

if (!run) {
  console.error('超时：未发现本次触发的运行')
  process.exit(1)
}
process.exit(run.conclusion === 'success' ? 0 : 1)
