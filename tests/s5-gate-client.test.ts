import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const cli = fileURLToPath(new URL('../scripts/check-review-gate.mjs', import.meta.url))
const repo = 'fixture/review'
const pr = 7
const base = 'a'.repeat(40)
const head = 'b'.repeat(40)
const token = 'fixture-local-gate-token'

test('门禁客户端只接受当前版本的实时明确放行', async () => {
  const allow = { repo, pr, base, head, allowed: true, conclusion: 'pass' }
  let reply = (response: ServerResponse) => response.setHeader('Content-Type', 'application/json').end(JSON.stringify(allow))
  let requests = 0
  let redirects = 0
  const server = createServer((request, response) => {
    if (request.url === '/redirect-target') {
      redirects += 1
      response.end()
      return
    }
    const url = new URL(request.url ?? '', 'http://localhost')
    assert.equal(request.method, 'GET')
    assert.equal(url.pathname, '/review/api/gate')
    assert.deepEqual(Object.fromEntries(url.searchParams), { repo, pr: String(pr), base, head })
    assert.equal(request.headers.authorization, `Bearer ${token}`)
    requests += 1
    reply(response)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const args = [cli, `http://127.0.0.1:${address.port}`, repo, String(pr), base, head]
  const request = () => run(process.execPath, args, { env: { ...process.env, DSH_REVIEW_GATE_TOKEN: token } })
  try {
    assert.match((await request()).stdout, /当前版本评审通过/)
    reply = response => response.end(JSON.stringify({ ...allow, allowed: false, conclusion: 'needs_human', reason: 'requirements_changed' }))
    await assert.rejects(request(), { code: 1, stderr: /requirements_changed/ })
    reply = response => response.end(JSON.stringify({ ...allow, head: base }))
    await assert.rejects(request(), { code: 1, stderr: /仓库或代码版本不符/ })
    reply = response => response.writeHead(503).end('Private provider error')
    await assert.rejects(request(), { code: 1, stderr: /^评审服务拒绝放行（HTTP 503）\n$/ })
    reply = response => response.writeHead(302, { location: '/redirect-target' }).end()
    await assert.rejects(request(), { code: 1, stderr: /无法实时读取评审结论/ })
    assert.equal(redirects, 0)
    reply = response => response.end('Private malformed response')
    await assert.rejects(request(), { code: 1, stderr: /^评审服务返回无效响应\n$/ })
    await assert.rejects(run(process.execPath, args, { env: { ...process.env, DSH_REVIEW_GATE_TOKEN: '' } }),
      { code: 1, stderr: /需要配置 DSH_REVIEW_GATE_TOKEN/ })
    assert.equal(requests, 6)
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})
