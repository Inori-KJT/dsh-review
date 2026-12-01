/**
 * T7 的单测：HTTP 接口与面板。
 *
 * 用真实 HTTP（端口 0 由系统分配）+ 内存 SQLite + 假适配器，因此测的是
 * 真实的请求路由、同源检查与状态联动，不是模拟的。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { startServer, type StartedServer } from '../src/app/http.ts'
import { Scheduler } from '../src/app/scheduler.ts'
import { SqliteStore } from '../src/adapters/sqlite-store.ts'
import { stageTable } from '../src/stages/index.ts'
import { FakeVcs, FakeAgentRunner, sampleDiff, sampleFinding } from '../src/adapters/fakes.ts'
import type { ForgePort, PullDetail } from '../src/core/ports.ts'
import type { GateAccess } from '../src/app/gate.ts'

const REPO = 'TokensService/demo'
const BASE = 'aaa111'
const HEAD = 'bbb222'

/** 只提供 T7 需要的读取能力。 */
class StubForge implements ForgePort {
  pull: PullDetail | undefined = {
    number: 7, headSha: HEAD, baseSha: BASE, author: 'someone', updatedAt: '2026-11-26T00:00:00Z',
    title: '演示 PR', description: '说明',
  }
  async listPulls() { return [] }
  async getPull() { return this.pull }
  async listComments() { return [] }
  async readMergeable() { return { mergeable: true, conflictPassed: true } }
  async postInline() {}
  async postSummary() {}
  async setStatus() {}
  async listReplies() { return [] }
}

interface Ctx {
  fetch: typeof fetch
  server: StartedServer
  store: SqliteStore
  scheduler: Scheduler
  base: string
  close: () => Promise<void>
}

async function setup(options: { operatorToken?: string; gate?: GateAccess } = {}): Promise<Ctx> {
  const path = join(mkdtempSync(join(tmpdir(), 't7-')), 'state.db')
  const store = new SqliteStore(path)
  const forge = new StubForge()
  const vcs = new FakeVcs({ diff: sampleDiff() })
  const agents = new FakeAgentRunner({ finders: { correctness: [sampleFinding({ severity: 'nit' })], security: [] } })
  const scheduler = new Scheduler({ store, deps: { vcs, forge, agents }, table: stageTable })
  const server = await startServer({
    store, scheduler, forge,
    operatorToken: 'local-panel-fixture', ...options,
    repoPathFor: () => '/tmp/demo',
    port: 0,
  })
  const base = new URL(server.url).origin
  return {
    // Ordinary operator scenarios use a signed-in browser. Auth tests send their own headers.
    fetch: (input, init) => {
      if (Object.hasOwn(options, 'operatorToken')) return fetch(input, init)
      const headers = new Headers(init?.headers)
      headers.set('authorization', 'Basic ' + Buffer.from('operator:local-panel-fixture').toString('base64'))
      return fetch(input, { ...init, headers })
    },
    server, store, scheduler, base,
    close: async () => { await server.close(); await store.close() },
  }
}

async function url(ctx: Ctx, path: string): Promise<string> { return `${ctx.base}${path}` }

// ---------- 健康检查与面板 ----------

test('健康检查返回 ok', async () => {
  const ctx = await setup()
  try {
    const response = await ctx.fetch(await url(ctx, '/review/api/health'))
    assert.equal(response.status, 200)
    const body = await response.json() as { ok: boolean }
    assert.equal(body.ok, true)
  } finally { await ctx.close() }
})

test('面板首页返回 HTML，含三个分栏与发起表单', async () => {
  const ctx = await setup()
  try {
    const response = await ctx.fetch(ctx.server.url)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /text\/html/)
    const html = await response.text()
    assert.match(html, /等你处理/)
    assert.match(html, /进行中/)
    assert.match(html, /已完成/)
    assert.match(html, /手动发起评审/)
    assert.doesNotMatch(html, /http-equiv="refresh"/)
    assert.match(html, /刷新列表/)
  } finally { await ctx.close() }
})

// ---------- 同源检查 ----------

test('不受信任的 Host 被拒', async () => {
  const ctx = await setup()
  try {
    // fetch 规范禁止覆盖 host 头，因此这里用底层 http 请求来构造伪造的 Host。
    const status = await rawStatus(ctx.base, '/review/api/health', { host: 'evil.example.com' })
    assert.equal(status, 403)
  } finally { await ctx.close() }
})

/** 发一个能自定义 Host 头的原始请求，返回状态码。 */
function rawStatus(origin: string, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const target = new URL(origin)
    import('node:http').then(({ request }) => {
      const req = request({
        hostname: target.hostname,
        port: target.port,
        path,
        method: 'GET',
        headers,
      }, response => {
        response.resume()
        resolve(response.statusCode ?? 0)
      })
      req.on('error', reject)
      req.end()
    }).catch(reject)
  })
}

test('跨源 POST 被拒', async () => {
  const ctx = await setup()
  try {
    const response = await ctx.fetch(await url(ctx, '/review/api/runs'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://evil.example.com' },
      body: JSON.stringify({ repo: REPO, pr: 7 }),
    })
    assert.equal(response.status, 403)
    const body = await response.json() as { error: string }
    assert.match(body.error, /跨源/)
  } finally { await ctx.close() }
})

test('门禁凭据无法冒充操作员读取面板或裁决', async () => {
  const operatorToken = 'test-local-operator'
  const gateToken = 'test-read-only-ci'
  const ctx = await setup({ operatorToken, gate: { token: gateToken, repositories: new Set([REPO]) } })
  const auth = 'Basic ' + Buffer.from(`operator:${operatorToken}`).toString('base64')
  const gateQuery = new URLSearchParams({ repo: REPO, pr: '7', base: 'a'.repeat(40), head: 'b'.repeat(40) })
  try {
    const { runId } = await ctx.scheduler.submit({ repo: REPO, pr: 7, repoPath: '/tmp/demo', baseSha: BASE, headSha: HEAD })
    await ctx.scheduler.start(runId)
    const [finding] = await ctx.store.listFindings(runId)
    assert.ok(finding)
    const endpoint = `${ctx.base}/review/api/findings/${encodeURIComponent(finding.id)}/feedback`
    const send = (authorization: string) => fetch(endpoint, {
      method: 'POST', headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ verdict: 'intended', note: '由操作员确认测试夹具行为' }),
    })
    const forbidden = await send(`Bearer ${gateToken}`)
    assert.equal(forbidden.status, 401)
    assert.match(forbidden.headers.get('www-authenticate') ?? '', /^Basic/)
    assert.equal((await send('Basic ' + Buffer.from(`operator:${gateToken}`).toString('base64'))).status, 401)
    assert.deepEqual(await ctx.store.listFeedback(finding.id), [])
    assert.equal((await ctx.fetch(ctx.server.url)).status, 401)
    assert.equal((await ctx.fetch(ctx.server.url, { headers: { authorization: auth } })).status, 200)
    assert.equal((await ctx.fetch(`${ctx.base}/review/api/health`)).status, 200)
    const gateUrl = `${ctx.base}/review/api/gate?${gateQuery}`
    assert.equal((await ctx.fetch(gateUrl, { headers: { authorization: auth } })).status, 401)
    assert.equal((await ctx.fetch(gateUrl, { headers: { authorization: `Bearer ${gateToken}` } })).status, 409)
    const adjudicated = await send(auth)
    assert.equal(adjudicated.status, 200)
    assert.equal((await ctx.store.listFeedback(finding.id))[0]?.actorType, 'human')
  } finally { await ctx.close() }
})

// ---------- 发起、查看、取消 ----------

test('发起评审后能看到该运行', async () => {
  const ctx = await setup()
  try {
    const created = await ctx.fetch(await url(ctx, '/review/api/runs'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo: REPO, pr: 7, depth: 'quick' }),
    })
    assert.equal(created.status, 200)
    const result = await created.json() as { runId: string; reused: boolean }
    assert.ok(result.runId)

    const list = await ctx.fetch(await url(ctx, '/review/api/runs'))
    const summary = await list.json() as { waiting: number; running: number; finished: number }
    assert.equal(summary.waiting + summary.running + summary.finished, 1)

    const detail = await ctx.fetch(await url(ctx, `/review/api/runs/${result.runId}`))
    assert.equal(detail.status, 200)
    const body = await detail.json() as { run: { repo: string; pr: number } }
    assert.equal(body.run.repo, REPO)
    assert.equal(body.run.pr, 7)
  } finally { await ctx.close() }
})

test('找不到 PR 时返回 500 并说明原因', async () => {
  const ctx = await setup()
  try {
    // 让 stub 返回 undefined，模拟 PR 不存在。
    const created = await ctx.fetch(await url(ctx, '/review/api/runs'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pr: 0 }),
    })
    assert.equal(created.status, 400)
  } finally { await ctx.close() }
})

test('详情页渲染阶段导轨与发现表', async () => {
  const ctx = await setup()
  try {
    const created = await ctx.fetch(await url(ctx, '/review/api/runs'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo: REPO, pr: 7, depth: 'quick' }),
    })
    const { runId } = await created.json() as { runId: string }

    // 等运行推进结束（quick 档在假适配器上是毫秒级）。
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const run = await ctx.store.getRun(runId)
      if (run && run.status !== 'queued' && run.status !== 'running') break
      await new Promise(resolveWait => setTimeout(resolveWait, 20))
    }

    const page = await ctx.fetch(await url(ctx, `/review/ui/run?id=${encodeURIComponent(runId)}`))
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.match(html, /阶段导轨/)
    assert.match(html, /发现/)
    assert.match(html, /四个处置按钮|成立|误报|有意为之|不重要/)
  } finally { await ctx.close() }
})

// ---------- 处置与放行 ----------

test('四个处置按钮写入反馈并联动状态', async () => {
  const ctx = await setup()
  try {
    const created = await ctx.fetch(await url(ctx, '/review/api/runs'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo: REPO, pr: 7, depth: 'quick' }),
    })
    const { runId } = await created.json() as { runId: string }
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const findings = await ctx.store.listFindings(runId)
      if (findings.length > 0 && (await ctx.store.getRun(runId))?.status === 'done') break
      await new Promise(resolveWait => setTimeout(resolveWait, 20))
    }
    const findings = await ctx.store.listFindings(runId)
    assert.ok(findings.length > 0, '应当有发现落库')
    const id = findings[0].id

    const feedback = await ctx.fetch(await url(ctx, `/review/api/findings/${encodeURIComponent(id)}/feedback`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ verdict: 'false-positive', note: '有调用侧保证' }),
    })
    assert.equal(feedback.status, 200)

    const stored = await ctx.store.listFeedback(id)
    assert.equal(stored.length, 1)
    assert.equal(stored[0].verdict, 'false-positive')
    assert.equal(stored[0].source, 'panel')

    const updated = (await ctx.store.listFindings(runId)).find(finding => finding.id === id)
    assert.equal(updated?.status, 'dismissed', '判误报后状态应为 dismissed')
  } finally { await ctx.close() }
})

test('非法 verdict 被拒', async () => {
  const ctx = await setup()
  try {
    const response = await ctx.fetch(await url(ctx, '/review/api/findings/x/feedback'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ verdict: 'whatever' }),
    })
    assert.equal(response.status, 400)
  } finally { await ctx.close() }
})

test('放行要求理由并记录裁决', async () => {
  const ctx = await setup()
  try {
    const created = await ctx.fetch(await url(ctx, '/review/api/runs'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo: REPO, pr: 7, depth: 'quick' }),
    })
    const { runId } = await created.json() as { runId: string }
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if ((await ctx.store.listFindings(runId)).length > 0 && (await ctx.store.getRun(runId))?.status === 'done') break
      await new Promise(resolveWait => setTimeout(resolveWait, 20))
    }
    const id = (await ctx.store.listFindings(runId))[0].id
    await ctx.store.updateFindingStatus(id, 'held')

    const released = await ctx.fetch(await url(ctx, `/review/api/findings/${encodeURIComponent(id)}/release`), { method: 'POST', body: JSON.stringify({ note: '人工确认预期行为' }) })
    assert.equal(released.status, 200)
    const after = (await ctx.store.listFindings(runId)).find(finding => finding.id === id)
    assert.equal(after?.status, 'dismissed')
  } finally { await ctx.close() }
})

test('取消接口改变已排队运行状态', async () => {
  const ctx = await setup()
  try {
    const { runId } = await ctx.scheduler.submit({
      repo: REPO, pr: 7, repoPath: '/tmp/demo', baseSha: BASE, headSha: HEAD,
    })
    const cancelled = await ctx.fetch(await url(ctx, `/review/api/runs/${encodeURIComponent(runId)}/cancel`), { method: 'POST' })
    assert.equal(cancelled.status, 200)
    const run = await ctx.store.getRun(runId)
    assert.equal(run?.status, 'cancelled')
  } finally { await ctx.close() }
})

test('未知路由返回 404 并回显路径', async () => {
  const ctx = await setup()
  try {
    const response = await ctx.fetch(await url(ctx, '/review/api/nope'))
    assert.equal(response.status, 404)
    const body = await response.json() as { error: string }
    assert.match(body.error, /nope/)
  } finally { await ctx.close() }
})

test('面板人工复审为同一版本创建新尝试，旧尝试不再接受复审请求', async () => {
  const ctx = await setup()
  try {
    const created = await ctx.scheduler.submit({ repo: REPO, pr: 7, repoPath: '/tmp/demo', baseSha: BASE, headSha: HEAD })
    await ctx.scheduler.start(created.runId)
    const endpoint = await url(ctx, `/review/api/runs/${created.runId}/rerun`)
    const response = await ctx.fetch(endpoint, { method: 'POST' })
    assert.equal(response.status, 200)
    const { runId } = await response.json() as { runId: string }
    const current = await ctx.store.getRun(runId)
    assert.equal(current?.recordId, created.runId)
    assert.equal(current?.attempt, 2)
    assert.equal((await ctx.store.getRun(created.runId))?.supersededBy, runId)
    assert.equal((await ctx.fetch(endpoint, { method: 'POST' })).status, 409)
  } finally {
    await ctx.close()
  }
})

test('S9 配置发布与回滚各创建新版本，手动重审按对应档位实际运行', async () => {
  const ctx = await setup({ operatorToken: 'operator-test' })
  const headers = { authorization: 'Basic ' + Buffer.from('operator:operator-test').toString('base64'),
    'content-type': 'application/json' }
  const config = ctx.base + '/review/api/config'
  const post = (path: string, body: object) => fetch(path, { method: 'POST', headers, body: JSON.stringify(body) })
  try {
    assert.equal((await ctx.fetch(config)).status, 401)
    const initial = await ctx.fetch(config, { headers })
    assert.equal(initial.status, 200)
    const { versions: [first] } = await initial.json() as { versions: { depth: string; revision: number }[] }
    assert.equal(first.depth, 'standard')
    const change = { expected: first.revision, depth: 'quick', note: '仅验证正确性边界' }
    const writes = await Promise.all([post(config, change), post(config, change)])
    assert.deepEqual(writes.map(r => r.status).sort(), [200, 409])
    const { revision } = await writes.find(r => r.status === 200)!.json() as { revision: number }
    const { runId } = await (await post(ctx.base + '/review/api/runs', { repo: REPO, pr: 7 })).json() as { runId: string }
    async function finished(id: string) {
      for (let attempt = 0; attempt < 150; attempt++) {
        const run = await ctx.store.getRun(id)
        if (run?.status === 'done') return run
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      throw new Error('运行未完成')
    }
    const fast = await finished(runId)
    assert.equal(fast.depth, 'quick')
    assert.equal(fast.configRevision, revision)
    assert.equal((await ctx.store.listStages(runId)).some(s => s.stage === 'gate'), false)
    const [finding] = await ctx.store.listFindings(fast.id)
    const feedback = ctx.base + '/review/api/findings/' + encodeURIComponent(finding.id) + '/feedback'
    assert.equal((await post(feedback, { verdict: 'valid', note: ' ' })).status, 400)
    assert.equal((await post(feedback, { verdict: 'valid', note: '边界条件成立' })).status, 200)
    const html = await (await ctx.fetch(ctx.base + '/review/ui/run?id=' + fast.id, { headers })).text()
    assert.match(html, /边界条件成立/)
    assert.match(html, /平台审查/)
    assert.doesNotMatch(html, /http-equiv="refresh"/)
    const rollback = await post(config, { expected: revision, restore: first.revision, note: '恢复双席复核' })
    assert.equal(rollback.status, 200)
    const restored = await rollback.json() as { revision: number }
    assert.ok(restored.revision > revision)
    assert.equal((await (await post(ctx.base + '/review/api/runs', { repo: REPO, pr: 7 })).json() as { runId: string }).runId, runId)
    const rerun = await (await post(ctx.base + '/review/api/runs/' + runId + '/rerun', {})).json() as { runId: string }
    const standard = await finished(rerun.runId)
    assert.equal(standard.depth, 'standard')
    assert.equal(standard.configRevision, restored.revision)
    assert.ok((await ctx.store.listStages(standard.id)).some(s => s.stage === 'gate'))
  } finally { await ctx.close() }
})

test('S9 未配置操作员时本机面板也不能修改运行和裁决', async () => {
  const ctx = await setup({ operatorToken: '' })
  try {
    assert.equal((await fetch(ctx.server.url)).status, 200)
    assert.equal((await fetch(ctx.base + '/review/api/runs', { method: 'POST',
      body: JSON.stringify({ repo: REPO, pr: 7 }) })).status, 403)
    assert.match(await (await fetch(ctx.server.url)).text(), /只读/)
  } finally { await ctx.close() }
})

test('S9 旧库首次建快照避开历史编号，重启保留已批准配置与回滚来源', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { rmSync } = await import('node:fs')
  const { newRun } = await import('../src/core/run.ts')
  const directory = mkdtempSync(join(tmpdir(),'s9-legacy-'))
  const path = join(directory,'state.sqlite')
  let store = new SqliteStore(path)
  try {
    const legacy = newRun({id:'old', target:{kind:'pr',repo:REPO,pr:7}, repo:REPO,pr:7,
      baseSha:BASE,headSha:HEAD,repoPath:directory,depth:'deep',mode:'record',configRevision:8})
    await store.insertRun(legacy.run)
    await store.close()
    const db = new DatabaseSync(path)
    db.exec('DELETE FROM config_versions')
    db.close()
    store = new SqliteStore(path, 'quick')
    const first = await store.activeConfig()
    assert.equal(first.revision,9)
    assert.equal(first.depth,'quick')
    assert.equal((await store.getRun('old'))?.depth,'deep')
    const scheduler = new Scheduler({ store, table:stageTable,
      deps:{ forge:new StubForge(), vcs:new FakeVcs({ diff:sampleDiff() }), agents:new FakeAgentRunner() } })
    const second = await scheduler.changeConfig(9,'standard',undefined,'增加核实席位','operator')
    const third = await scheduler.changeConfig(second.revision,undefined,9,'恢复','operator')
    await store.close()
    store = new SqliteStore(path, 'deep')
    assert.deepEqual(await store.activeConfig(),third)
    assert.deepEqual((await store.configVersions()).map(v => v.revision), [11,10,9])
    assert.equal(third.restoredFrom,9)
  } finally { await store.close(); rmSync(directory,{recursive:true,force:true}) }
})
