// Requires DEEPSEEK_API_KEY. Pass the DSH binary and patched SA checkout. Optional GitCode modes are documented in S6-report.md.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const [dsh, checkout, option, caseFolder] = process.argv.slice(2)
if ((option || caseFolder) && !(['--gitcode', '--recheck'].includes(option) && caseFolder)) throw new Error('Expected --gitcode or --recheck with a case directory')
const live = Boolean(option)
const { DEEPSEEK_API_KEY, ...childEnv } = process.env
if (!dsh || !checkout || !DEEPSEEK_API_KEY) throw new Error('需要 DSH 可执行文件、已打补丁的 SA 目录与 DEEPSEEK_API_KEY')
const folder = mkdtempSync(join(tmpdir(), 's6-worker-repair-'))
const profile = join(folder, 'profiles', 'repair'), id = randomUUID()
const usage = []
let calls = 0
const gateway = createServer(async (req, res) => {
  const reject = status => { res.writeHead(status); res.end() }
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions' || req.headers.authorization !== 'Bearer ' + id) return reject(403)
  try {
    let body = ''
    for await (const chunk of req) {
      body += chunk
      if (Buffer.byteLength(body) > (live ? 80000 : 24000)) return reject(413)
    }
    const { model, messages, tools, tool_choice } = JSON.parse(body)
    if (model !== 'deepseek-flash' || calls >= (live ? 96 : 6)) return reject(429)
    calls++
    const response = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { authorization: 'Bearer ' + DEEPSEEK_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages, tools, tool_choice, thinking: { type: 'disabled' },
        max_tokens: live ? 1400 : 512, stream: true, stream_options: { include_usage: true } }),
    })
    if (!response.ok) return reject(response.status)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const decoder = new TextDecoder()
    let partial = ''
    for await (const chunk of response.body) {
      res.write(chunk)
      const lines = (partial + decoder.decode(chunk, { stream: true })).split('\n')
      partial = lines.pop()
      for (const line of lines) {
        if (!line.startsWith('data: {')) continue
        const value = JSON.parse(line.slice(6)).usage
        if (value) usage.push({ input: value.prompt_tokens, output: value.completion_tokens })
      }
    }
    res.end()
  } catch {
    if (res.headersSent) res.end()
    else reject(502)
  }
})
let child
try {
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  const module = join(profile, 'node_modules', 's6-worker-repair')
  mkdirSync(module, { recursive: true })
  writeFileSync(join(module, 'package.json'), JSON.stringify({ name: 's6-worker-repair', type: 'module', main: 'index.mjs' }))
  writeFileSync(join(module, 'index.mjs'), 'export * from ' + JSON.stringify(new URL(option === '--recheck' ? './recheck.mjs' : './driver.mjs', import.meta.url).href))
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 's6-repair-profile', private: true,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } } }))
  writeFileSync(join(profile, 'cordis.yml'), '[]\n')
  writeFileSync(join(profile, 'cordis.patch.yml'), JSON.stringify([
    { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { smoke: { apiKeyEnv: 'S6_LOCAL_MODEL_TOKEN',
      api: 'openai-completions', baseURL: 'http://127.0.0.1:' + gateway.address().port + '/v1',
      models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', contextWindow: 16000, maxTokens: live ? 1400 : 512 }] } } } },
    { id: 'agent-default-model', name: '@deepseek-ai/dsh-agent-default-model', config: { provider: 'smoke', model: 'deepseek-flash' } },
    { insert: [
      { id: 's6-repair-preset', name: '@deepseek-ai/dsh-agent-preset', config: { id: 's6-repair', name: 'S6 Repair',
        plugins: [{ id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'You repair the assigned synthetic code.' } }] } },
      { id: 's6-review-preset', name: '@deepseek-ai/dsh-agent-preset', config: { id: 's6-review', name: 'S6 Review',
        plugins: [{ id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'Review this change. Only report supported findings.' } }] } },
      { id: 's6-repair-driver', name: 's6-worker-repair' },
    ] },
  ]))
  const stderr = []
  child = spawn(resolve(dsh), ['--profile', 'repair', '--host', '127.0.0.1', '--port', '0', '--no-open'], { cwd: folder,
    env: { ...childEnv, S6_GITCODE_CASE: live ? resolve(caseFolder) : '', NODE_USE_ENV_PROXY: '1', NODE_OPTIONS: ((childEnv.NODE_OPTIONS ?? '') + ' --experimental-transform-types').trim(), DSH_HOME: folder, S6_REPAIR_DIR: folder, S6_SA_CHECKOUT: resolve(checkout), S6_LOCAL_MODEL_TOKEN: id },
    stdio: ['ignore', 'pipe', 'pipe'] })
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
    stderr.push(chunk.toString()); if (stderr.length > 30) stderr.shift()
  })
  const exited = once(child, 'exit')
  const until = Date.now() + (live ? 600000 : 120000)
  while (!existsSync(join(folder, 'result.json')) && !existsSync(join(folder, 'error.txt')) &&
    child.exitCode === null && child.signalCode === null && Date.now() < until) await delay(150)
  if (existsSync(join(folder, 'error.txt'))) throw new Error(readFileSync(join(folder, 'error.txt'), 'utf8'))
  if (!existsSync(join(folder, 'result.json'))) {
    const diagnostic = stderr.join('').replaceAll(id, '[local]').replace(/(token=)[^\s]+/gi, '$1[local]')
    throw new Error('DSH did not complete: ' + diagnostic.slice(-2000))
  }
  console.log(readFileSync(join(folder, 'result.json'), 'utf8'))
  child.kill()
  await Promise.race([exited, delay(1500)])
} finally {
  child?.kill('SIGKILL')
  gateway.closeAllConnections()
  await new Promise(done => gateway.close(done))
  console.log(JSON.stringify({ model: 'deepseek-flash', calls, usage }))
  rmSync(folder, { recursive: true, force: true })
}
