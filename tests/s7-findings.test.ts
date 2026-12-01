import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FakeAgentRunner, FakeForge, FakeVcs, sampleDiff, sampleFinding } from '../src/adapters/fakes.ts'
import { SqliteStore } from '../src/adapters/sqlite-store.ts'
import { Scheduler } from '../src/app/scheduler.ts'
import { startServer } from '../src/app/http.ts'
import { stageTable } from '../src/stages/index.ts'

const repo = 'fixture/worker'
const base = 'a'.repeat(40)
const head = 'b'.repeat(40)
const token = 'fixture-worker'
const access = { repositories: new Set([repo]), token }

interface WorkerReply {
  runId: string
  mode: string
  findings: { id: string; status: string; deliveryKey?: string; location?: { path: string }; evidence?: unknown[] }[]
}

async function ready(response: Response) {
  assert.equal(response.status, 200)
  return await response.json() as WorkerReply
}

async function setup(clean = false) {
  const pull = { number: 1, baseSha: base, headSha: head, title: 'Threshold', description: '## 验收条件\n保留空输入处理。',
    author: 'fixture', updatedAt: '', isOpen: true }
  const store = new SqliteStore(':memory:')
  const forge = new FakeForge({ details: { 1: pull } })
  const agents = new FakeAgentRunner({ finders: { correctness: clean ? [] : [
    sampleFinding({ severity: 'nit', evidence: [{ path: 'src/a.ts', startLine: 15, endLine: 15 }] }),
  ] } })
  const scheduler = new Scheduler({ store, table: stageTable, deps: { agents, forge, vcs: new FakeVcs({ diff: sampleDiff() }) } })
  const server = await startServer({ store, scheduler, forge, findingsAccess: access, operatorToken: 'fixture-operator',
    gate: { ...access, token: 'fixture-ci' }, repoPathFor: () => '/fixture', port: 0 })
  const query = async (parameters: Record<string, string> = {}, credential = token) => {
    const url = new URL('/review/api/findings', server.url)
    url.search = new URLSearchParams({ repo, pr: '1', head, ...parameters }).toString()
    return fetch(url, { headers: { authorization: 'Bearer ' + credential } })
  }
  const submit = () => scheduler.submit({ repo, pr: 1, baseSha: base, headSha: head, repoPath: '/fixture' })
  return { query, pull, forge, scheduler, store, submit, close: async () => { await server.close(); await store.close() } }
}

test('S7-W2 新提交出现后拒绝旧版，期间变化或 PR 关闭也不返回发现', async t => {
  const ctx = await setup()
  t.after(ctx.close)
  await ctx.scheduler.start((await ctx.submit()).runId)
  ctx.pull.headSha = 'c'.repeat(40)
  const stale = await ctx.query()
  assert.equal(stale.status, 409)
  assert.deepEqual(await stale.json(), { error: 'stale_version' })
  ctx.pull.headSha = head
  let reads = 0
  ctx.forge.getPull = async () => ({ ...ctx.pull, baseSha: ++reads === 1 ? base : 'd'.repeat(40) })
  assert.equal((await ctx.query()).status, 409)
  ctx.forge.getPull = async () => ({ ...ctx.pull, isOpen: false })
  assert.equal((await ctx.query()).status, 409)
})

test('S7-W2 当前发现返回证据和处置状态，需求变更时旧意见失效', async t => {
  const ctx = await setup()
  t.after(ctx.close)
  const { runId } = await ctx.submit()
  await ctx.scheduler.start(runId)
  const response = await ctx.query()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const result = await ready(response)
  assert.equal(result.runId, runId)
  assert.equal(result.findings.length, 1)
  const [item] = result.findings
  assert.equal(result.mode, 'record')
  const [stored] = await ctx.store.listFindings(runId)
  assert.equal(item.deliveryKey, `${stored.fingerprintVersion}:${stored.fingerprint}`)
  assert.equal(item.status, 'shown')
  assert.equal(item.location?.path, 'src/a.ts')
  assert.deepEqual(item.evidence, [{ path: 'src/a.ts', startLine: 15, endLine: 15 }])
  await ctx.scheduler.adjudicate(item.id, 'intended', 'fixture decision', { type: 'human', name: 'reviewer' })
  assert.deepEqual((await ready(await ctx.query())).findings, [{ id: item.id, status: 'dismissed' }])
  ctx.pull.description += ' 新条件。'
  assert.equal((await ctx.query()).status, 409)
})

test('S7-W2 未完成与已完成零发现可区分，授权在读取平台前检查', async t => {
  const ctx = await setup(true)
  t.after(ctx.close)
  assert.equal((await ctx.query()).status, 202)
  const { runId } = await ctx.submit()
  assert.equal((await ctx.query()).status, 202)
  await ctx.scheduler.start(runId)
  const clean = await ctx.query()
  assert.equal(clean.status, 200)
  assert.deepEqual((await ready(clean)).findings, [])
  let reads = 0
  ctx.forge.getPull = async () => { reads++; throw new Error('private dependency details') }
  for (const credential of ['', 'fixture-ci', 'fixture-operator']) assert.equal((await ctx.query({}, credential)).status, 401)
  assert.equal((await ctx.query({ repo: 'another/repo' })).status, 403)
  assert.equal((await ctx.query({ head: 'HEAD' })).status, 400)
  assert.equal(reads, 0)
  const unavailable = await ctx.query()
  assert.equal(unavailable.status, 503)
  assert.deepEqual(await unavailable.json(), { error: 'review_unavailable' })
})

test('S7-W2 核实失败的候选和扣下项的正文不会交给 Worker', async t => {
  const ctx = await setup()
  t.after(ctx.close)
  const { runId } = await ctx.submit()
  await ctx.scheduler.start(runId)
  const [original] = await ctx.store.listFindings(runId)
  for (const status of ['held', 'unverified'] as const) {
    await ctx.store.insertFinding({ ...original, id: runId + '-' + status, status, title: 'private fixture contents' })
  }
  const result = await ready(await ctx.query())
  assert.equal(result.findings.length, 2)
  assert.deepEqual(result.findings.find(item => item.status === 'held'), { id: runId + '-held', status: 'held' })
  assert.ok(!JSON.stringify(result).includes('private fixture contents'))
})

test('S7-W2 同一提交在查询期间被人工重审时撤回上一轮结果', async t => {
  const ctx = await setup()
  t.after(ctx.close)
  await ctx.scheduler.start((await ctx.submit()).runId)
  let reads = 0
  ctx.forge.getPull = async () => {
    if (++reads === 2) await ctx.scheduler.submit({ repo, pr: 1, baseSha: base, headSha: head,
      repoPath: '/fixture', trigger: 'manual', rerun: true })
    return ctx.pull
  }
  const response = await ctx.query()
  assert.equal(response.status, 409)
  assert.deepEqual(await response.json(), { error: 'stale_review' })
})

test('S7-W2 查询期间发生人工处置时交付最新状态', async t => {
  const ctx = await setup()
  t.after(ctx.close)
  const { runId } = await ctx.submit()
  await ctx.scheduler.start(runId)
  const [item] = await ctx.store.listFindings(runId)
  let reads = 0
  ctx.forge.getPull = async () => {
    if (++reads === 2) await ctx.scheduler.adjudicate(item.id, 'intended', 'fixture decision', { type: 'human', name: 'reviewer' })
    return ctx.pull
  }
  assert.deepEqual((await ready(await ctx.query())).findings, [{ id: item.id, status: 'dismissed' }])
})
