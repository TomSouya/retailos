#!/usr/bin/env node
// 最小轮询反向代理：只为验证「双副本 + 负载均衡」下的行为，不用于生产。
//
// 生产环境请用 nginx / HAProxy（配置见 deploy/nginx-lb.example.conf），
// 这个脚本的价值是零依赖、可观测（每个响应的 X-LB-Upstream、/__lb/stats 计数）
// 且明确不缓冲（SSE 逐块转发），便于在压测时确认「流量真的分摊到两个实例」。
//
// 用法：
//   node scripts/lb.mjs --listen 18080 --upstreams http://127.0.0.1:3100,http://127.0.0.1:3101

import http from 'node:http'
import { URL } from 'node:url'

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

const listenPort = Number(args.listen || process.env.LB_PORT || 18080)
const upstreams = String(args.upstreams || process.env.LB_UPSTREAMS || 'http://127.0.0.1:3100,http://127.0.0.1:3101')
  .split(',')
  .map((s) => new URL(s.trim()))
  .filter((u) => u.host)

if (!upstreams.length) {
  console.error('no upstreams')
  process.exit(1)
}

const stats = upstreams.map(() => ({ host: '', total: 0, ok: 0, err: 0 }))
upstreams.forEach((u, i) => (stats[i].host = u.host))

let cursor = 0
let total = 0

const server = http.createServer((req, res) => {
  if (req.url === '/__lb/stats') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ total, stats }, null, 2))
    return
  }

  const idx = cursor++ % upstreams.length
  const target = upstreams[idx]
  stats[idx].total += 1
  total += 1

  const upstreamReq = http.request(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port,
      method: req.method,
      path: req.url,
      headers: { ...req.headers, host: target.host },
    },
    (upstreamRes) => {
      // 关键：不聚合 body、不设 content-length，逐块写回。SSE 才能保持「推一块到一块」。
      const headers = { ...upstreamRes.headers, 'x-lb-upstream': target.host }
      delete headers['content-length']
      delete headers['content-encoding']
      res.writeHead(upstreamRes.statusCode || 502, headers)
      if (res.statusCode < 400) stats[idx].ok += 1
      upstreamRes.on('data', (chunk) => res.write(chunk))
      upstreamRes.on('end', () => res.end())
      upstreamRes.on('error', () => res.destroy())
    },
  )

  upstreamReq.on('error', (err) => {
    stats[idx].err += 1
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json', 'x-lb-upstream': target.host })
    }
    res.end(JSON.stringify({ error: 'upstream_unreachable', upstream: target.host, detail: String(err) }))
  })

  req.on('aborted', () => upstreamReq.destroy())
  req.pipe(upstreamReq)
})

server.listen(listenPort, '127.0.0.1', () => {
  console.log(`LB listening on http://127.0.0.1:${listenPort}`)
  console.log(`upstreams: ${upstreams.map((u) => u.host).join(', ')}`)
})
