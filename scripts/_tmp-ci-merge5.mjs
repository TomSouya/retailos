import fs from 'node:fs'
const repo = 'TomSouya/retailos'
const token = fs.readFileSync('C:/Users/张梓材/.secrets/retailos-github.pat', 'utf8').trim()
const headers = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'RetailOS-CI' }
const prNumber = Number(process.argv[2] || 41)
const get = async (path) => {
  for (let i = 0; i < 6; i++) {
    try { const r = await fetch(`https://api.github.com${path}`, { headers }); if (r.ok) return r.json() } catch {}
    await new Promise((r) => setTimeout(r, 3000))
  }
  throw new Error('failed ' + path)
}
const sha = (await get(`/repos/${repo}/pulls/${prNumber}`)).head.sha
for (let i = 0; i < 45; i++) {
  const runs = (await get(`/repos/${repo}/commits/${sha}/check-runs`)).check_runs || []
  console.log(new Date().toISOString().slice(11, 19), runs.map((c) => `${c.name}=${c.status}/${c.conclusion || '-'}`).join(' '))
  if (runs.length && runs.every((c) => c.status === 'completed')) {
    const failed = runs.filter((c) => c.conclusion !== 'success')
    if (failed.length) {
      console.log('FAILED ' + failed.map((c) => c.name).join(','))
      for (const c of failed) {
        const detail = await get(`/repos/${repo}/check-runs/${c.id}`)
        console.log('---', c.name, detail.html_url)
      }
      process.exit(1)
    }
    const res = await fetch(`https://api.github.com/repos/${repo}/pulls/${prNumber}/merge`, {
      method: 'PUT',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ merge_method: 'squash', commit_title: `feat: 驾驶舱年视图改为按月柱状并标注无数据区 (#${prNumber})` }),
    })
    const body = await res.text()
    console.log(res.ok ? 'MERGED ' + JSON.parse(body).sha.slice(0, 8) : 'MERGE_FAILED ' + body.slice(0, 200))
    process.exit(res.ok ? 0 : 1)
  }
  await new Promise((r) => setTimeout(r, 20000))
}
console.log('TIMEOUT'); process.exit(2)
