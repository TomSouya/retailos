// 本地验证用：静态托管 dist/ 并把 /api 代理到后端，模拟生产同源部署。
// 用法：node scripts/serve-dist.mjs --port 4174 --api http://127.0.0.1:3100
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const dist = path.resolve(__dirname, '..', 'dist')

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

const port = Number(args.port || 4174)
const apiBase = new URL(args.api || 'http://127.0.0.1:3100')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
}

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/api/')) {
    const upstream = http.request(
      {
        hostname: apiBase.hostname,
        port: apiBase.port || 80,
        path: req.url,
        method: req.method,
        headers: { ...req.headers, host: apiBase.host },
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers)
        upstreamRes.pipe(res)
      },
    )
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'upstream_unreachable' }))
    })
    req.pipe(upstream)
    return
  }

  const urlPath = decodeURIComponent((req.url || '/').split('?')[0])
  let filePath = path.join(dist, urlPath)
  if (!filePath.startsWith(dist)) {
    res.writeHead(403)
    res.end('forbidden')
    return
  }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    // SPA 回退
    filePath = path.join(dist, 'index.html')
  }
  const ext = path.extname(filePath)
  res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream' })
  fs.createReadStream(filePath).pipe(res)
})

server.listen(port, '127.0.0.1', () => {
  console.log(`serve-dist http://127.0.0.1:${port} -> api ${apiBase.origin}`)
})
