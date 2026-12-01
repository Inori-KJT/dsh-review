// Run with node --experimental-transform-types and the path to an isolated, patched SuperAgent checkout.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FakeAgentRunner, FakeForge } from '../src/adapters/fakes.ts'
import { GitCli } from '../src/adapters/git-cli.ts'
import { buildDeps } from '../src/app/cli.ts'
import { startServer } from '../src/app/http.ts'
import { Scheduler } from '../src/app/scheduler.ts'
import { stageTable } from '../src/stages/index.ts'

if (!process.argv[2]) throw new Error('请输入已应用工单补丁的 SA 快照目录')
const sourceModule = name => pathToFileURL(resolve(process.argv[2], 'src/app', name)).href
const { Store } = await import(sourceModule('store.ts'))
const { registerHttp } = await import(sourceModule('http.ts'))
const dir = mkdtempSync(join(tmpdir(), 's7-ticket-'))
const repo = 'fixture/orders'
const pr = 3
const source = new Store(join(dir, 'sa.db'))
const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()
const sa = createServer()
const previous = process.env.DSH_REVIEW_INTENT_APPROVERS
let deps, dr
try {
  process.env.DSH_REVIEW_INTENT_APPROVERS = 'chat:alice'
  sa.listen(0, '127.0.0.1')
  await once(sa, 'listening')
  const port = sa.address().port
  registerHttp({ webServer: { host: '127.0.0.1', port, register(route) {
    sa.on('request', route.handler); return () => sa.off('request', route.handler)
  } } }, { store: source, ready: Promise.resolve(), configured: () => true, deployment: { repository: repo, github: { platform: 'gitcode', login: 'fixture-bot' } } })
  const at = '2026-01-01T10:00:00Z'
  const msg = { id: 'm1', at, source: 'chat', actor: { source: 'chat', id: 'alice' }, human: true,
    threads: [{ source: 'chat', id: 'orders' }], meta: {}, text: '确认评审依据\n保留历史订单\n## 验收条件\n过期订单可查。\n## 相关 PR\n#12' }
  const thread = { key: 'github:3', ref: { source: 'github', id: '3' }, createdAt: at, subscriptions: ['T1'], pending: [],
    correlated: [], meta: { isPr: true, url: 'https://gitcode.com/fixture/orders/merge_requests/3' } }
  source.threads.save(thread)
  const ticket = { id: 'T1', title: '历史订单', decisionId: 'd1', createdAt: at, updatedAt: at,
    origin: { triggerId: msg.id, triggerIds: [msg.id] }, inputs: [], follows: [{ thread: thread.key, own: true }],
    channels: [], assignments: [], undelivered: [], mandate: { actor: msg.actor, policyVersion: '1', scope: 'orders' } }
  source.tickets.save(ticket)
  source.triggers.save(msg)
  git('init', '-q')
  git('config', 'user.name', 'S7 fixture')
  git('config', 'user.email', 's7@example.invalid')
  const commit = body => {
    writeFileSync(join(dir, 'orders.js'), body)
    git('add', 'orders.js')
    git('-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'orders')
    return git('rev-parse', 'HEAD')
  }
  const base = commit('export const visible = order => order.active\n')
  const head = commit('export const visible = order => order.active || order.expired\n')
  const pull = { number: pr, baseSha: base, headSha: head, isOpen: true, author: 'fixture', title: '显示历史订单', description: '', updatedAt: at }
  const forge = new FakeForge({ details: { 3: pull, 12: { ...pull, number: 12, title: '历史决定', description: '保留过期订单索引。' } } })
  deps = buildDeps({ forge, repoPaths: { [repo]: dir }, platform: 'gitcode', sessionHost: {},
    taskIntentSources: { [repo]: 'http://127.0.0.1:' + port }, statePath: join(dir, 'dr.db') })
  const agent = new FakeAgentRunner()
  const prompts = []
  const scheduler = new Scheduler({ store: deps.store, table: stageTable, deps: { vcs: new GitCli(), forge: deps.forge,
    agents: { run: request => { prompts.push(request.prompt); return agent.run(request) } } } })
  const gate = { token: 'smoke-ci', repositories: new Set([repo]) }
  dr = await startServer({ store: deps.store, scheduler, forge: deps.forge, repoPathFor: () => dir, port: 0, gate,
    operatorToken: 'smoke-operator', findingsAccess: { ...gate, token: 'smoke-worker' } })
  const check = async (worker = false) => {
    const url = new URL('/review/api/' + (worker ? 'findings' : 'gate'), dr.url)
    url.search = new URLSearchParams({ repo, pr: String(pr), head, ...(worker ? {} : { base }) })
    const response = await fetch(url, { headers: { authorization: 'Bearer ' + (worker ? 'smoke-worker' : gate.token) } })
    return { http: response.status, ...await response.json() }
  }
  const run = async () => {
    const { runId } = await scheduler.submit({ repo, pr, baseSha: base, headSha: head, repoPath: dir, trigger: 'manual', rerun: true })
    await scheduler.start(runId)
    assert.equal((await deps.store.getRun(runId)).status, 'done')
  }
  source.threads.save({ ...thread, subscriptions: [] })
  pull.description = '## 验收条件\n过期订单可查。'
  pull.author = 'fixture-bot'
  await run()
  assert.equal((await check()).allowed, false)
  pull.author = 'fixture'
  await run()
  assert.equal((await check()).allowed, true)
  source.threads.save(thread)
  pull.description = ''
  await run()
  assert.ok(prompts.some(p => p.includes('保留过期订单索引。') && p.includes('过期订单可查。') && p.includes('m1')))
  const first = await check()
  assert.equal(first.allowed, true)
  assert.deepEqual(first.task.relatedPRs, [12])
  const second = { ...msg, id: 'm2', at: '2026-01-02T10:00:00Z', text: msg.text.replace('过期订单可查。', '只展示活跃订单。') }
  source.triggers.save(second)
  source.tickets.save({ ...ticket, inputs: [{ kind: 'trigger', id: 'i2', at: second.at, triggerId: second.id }] })
  const changed = await check()
  assert.equal(changed.reason, 'requirements_changed')
  assert.equal((await check(true)).error, 'stale_requirements')
  pull.description = '## 验收条件\n过期订单可查。'
  await run()
  const conflict = await check()
  assert.equal(conflict.allowed, false)
  assert.equal(conflict.task.state, 'needs_confirmation')
  pull.description = ''
  await new Promise(resolveClose => sa.close(resolveClose))
  await run()
  const offline = await check()
  assert.equal(offline.allowed, false)
  assert.equal(offline.task.state, 'unavailable')
  console.log(JSON.stringify({ prDescriptionInitiallyEmpty: true, initial: first.task, initialAllowed: first.allowed,
    sameHeadChange: changed.reason, conflict: conflict.task.state, sourceOffline: offline.task.state, platformWrites: forge.writes.length }))
} finally {
  if (dr) await dr.close()
  if (deps) await deps.close()
  if (sa.listening) await new Promise(resolveClose => sa.close(resolveClose))
  if (previous === undefined) delete process.env.DSH_REVIEW_INTENT_APPROVERS
  else process.env.DSH_REVIEW_INTENT_APPROVERS = previous
  source.close()
  rmSync(dir, { recursive: true, force: true })
}
