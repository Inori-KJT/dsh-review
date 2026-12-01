import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'

import { FakeAgentRunner, FakeForge, FakeVcs, sampleDiff, sampleFinding } from '../src/adapters/fakes.ts'
import { GitCli } from '../src/adapters/git-cli.ts'
import { SqliteStore } from '../src/adapters/sqlite-store.ts'
import { Scheduler } from '../src/app/scheduler.ts'
import { startServer } from '../src/app/http.ts'
import { PollingTrigger } from '../src/app/trigger.ts'
import type { ReviewTrigger } from '../src/core/model.ts'
import type { AgentRunner, AgentRunnerRequest, AgentRunnerResult, PullDetail, SubmittedVerdict } from '../src/core/ports.ts'
import { stageTable } from '../src/stages/index.ts'

const repo = 'fixture/s2'
const human = { name: 'developer', type: 'human' } as const
const sa = { name: 'superagent', type: 'developer_agent' } as const
const issueA = sampleFinding({ path: 'math.js', line: 1, title: '费用方向错误', outcome: '费用被减去' })
const issueB = sampleFinding({ path: 'math.js', line: 2, title: '四舍五入方向错误', outcome: '金额被降低' })

function fixture(t: TestContext) {
  const repoPath = mkdtempSync(join(tmpdir(), 'dsh-s2-'))
  t.after(() => rmSync(repoPath, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync('git', ['-C', repoPath, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  git('init', '-q')
  git('config', 'user.name', 'S2 fixture')
  git('config', 'user.email', 's2@example.test')
  const correct = 'export const total = (amount, fee) => amount + fee\nexport const rounding = value => Math.ceil(value)\n'
  const broken = 'export const total = (amount, fee) => amount - fee\nexport const rounding = value => Math.floor(value)\n'
  function commit(message: string, input?: string): string {
    if (input !== undefined) writeFileSync(join(repoPath, 'math.js'), input)
    writeFileSync(join(repoPath, 'revision.txt'), message + '\n')
    git('add', '.')
    git('commit', '-qm', message)
    return git('rev-parse', 'HEAD')
  }
  const baseSha = commit('base', correct)
  const details: Record<number, PullDetail> = {}
  const forge = new FakeForge({ details })
  forge.listPulls = async () => Object.values(details)
  const store = new SqliteStore(join(repoPath, '.review-state.db'))
  t.after(() => store.close())
  // Keep the review database and its WAL outside fixture commits.
  writeFileSync(join(repoPath, '.git/info/exclude'), '.review-state.db*\n')
  const decisions = new FakeAgentRunner({
    finders: { correctness: [issueA, issueB] },
    verify: request => {
      const contents = readFileSync(join(request.cwd, 'math.js'), 'utf8')
      const fixed = contents.includes('amount + fee')
      return (request.findingIds ?? []).map(findingId => (
        fixed && findingId.includes(':carry:') ? {
          findingId, verdict: 'rejected', reproducesOnBase: 'no', resolution: 'fixed', evidence: 'math.js:1 adds the fee again.',
        } : { findingId, verdict: 'stands', reproducesOnBase: 'no' }
      ) satisfies SubmittedVerdict)
    },
  })
  const scheduler = new Scheduler({ store, table: stageTable, deps: { forge, vcs: new GitCli(), agents: decisions } })
  function updatePull(headSha: string, changeSource?: PullDetail['changeSource']) {
    details[7] = {
      number: 7, baseSha, headSha, isOpen: true, author: 'fixture', title: 'Preserve fee calculations',
      description: '## Acceptance Criteria\n- Preserve the direction of the fee and documented rounding.',
      updatedAt: new Date().toISOString(), changeSource,
    }
  }
  async function submit(headSha: string, trigger: ReviewTrigger, rerun = false) {
    updatePull(headSha)
    return scheduler.submit({ repo, pr: 7, baseSha, headSha, repoPath, trigger, rerun })
  }
  return { store, scheduler, commit, submit, updatePull, repoPath, baseSha, correct, broken, decisions, forge }
}

test('S2 真实提交：旧版本替换、独立裁决、三轮上限、人推送修复、复现和人工重审', async t => {
  const f = fixture(t)
  const gate = { token: 's6-fixture-gate', repositories: new Set([repo]) }
  const server = await startServer({ store: f.store, scheduler: f.scheduler, forge: f.forge, gate,
    repoPathFor: () => f.repoPath, port: 0 })
  t.after(() => server.close())
  const readGate = async (headSha: string) => {
    const query = new URLSearchParams({ repo, pr: '7', base: f.baseSha, head: headSha })
    const response = await fetch(new URL('/review/api/gate?' + query, server.url), {
      headers: { authorization: `Bearer ${gate.token}` },
    })
    const body = await response.json() as { conclusion?: string; allowed: boolean; error?: string }
    return { http: response.status, ...body }
  }
  const trigger = new PollingTrigger({ forge: f.forge, submit: request => f.scheduler.submit(request),
    currentRun: (repository, pr) => f.store.currentRun(repository, pr), repoPathFor: () => f.repoPath,
    targets: [{ repo }], start: id => f.scheduler.start(id) })
  const firstHead = f.commit('introduce defects', f.broken)
  const first = await f.submit(firstHead, 'pr_opened')
  assert.equal(await f.scheduler.conclusion(repo, 7, f.baseSha, firstHead), 'missing')
  await f.scheduler.start(first.runId)
  const findings = await f.store.listFindings(first.runId)
  const a = findings.find(item => item.title === issueA.title)!
  const b = findings.find(item => item.title === issueB.title)!
  assert.equal(a.status, 'blocking')
  assert.equal(b.status, 'blocking')
  assert.equal(await f.scheduler.conclusion(repo, 7, f.baseSha, firstHead), 'needs_fix')
  await assert.rejects(f.scheduler.adjudicate(b.id, 'false-positive', '', human), /理由/)
  await assert.rejects(f.scheduler.adjudicate(b.id, 'false-positive', '机器人不能关闭', sa), /人工/)
  await f.scheduler.adjudicate(a.id, 'declined', '建议维护者决定处理方式', sa)
  assert.equal(await f.scheduler.conclusion(repo, 7, f.baseSha, firstHead), 'needs_human')
  await f.scheduler.adjudicate(a.id, 'valid', '确认仍需修复', human)
  await f.scheduler.adjudicate(b.id, 'intended', '新取整行为已由产品负责人确认', human)
  assert.equal((await f.store.getFinding(a.id))?.status, 'blocking')
  assert.equal((await f.store.getFinding(b.id))?.status, 'dismissed')
  assert.equal(await f.scheduler.conclusion(repo, 7, f.baseSha, firstHead), 'needs_fix')
  t.diagnostic(JSON.stringify({ step: 'adjudication', current: 'needs_fix', otherFinding: 'blocking', dismissed: 'dismissed' }))

  let lastId = first.runId
  for (let round = 1; round <= 4; round += 1) {
    const head = f.commit(`bot change ${round}`)
    f.updatePull(head, 'bot_fix_push')
    const calls = f.decisions.calls.length
    const outcome = await trigger.pollOnce()
    assert.equal(outcome.submitted.length, 1)
    const run = (await f.store.currentRun(repo, 7))!
    if (round === 4) {
      assert.equal(run.stopReason, 'repair_limit')
      assert.equal(f.decisions.calls.length, calls)
    }
    const prior = (await f.store.getRun(lastId))!
    assert.equal(prior.status, 'superseded')
    assert.equal(prior.supersededBy, run.id)
    assert.equal(await f.scheduler.conclusion(repo, 7, f.baseSha, prior.headSha), 'missing')
    assert.equal(run.round, Math.min(round, 3))
    assert.equal(run.status, round === 4 ? 'needs_human' : 'done')
    const conclusion = await f.scheduler.conclusion(repo, 7, f.baseSha, head)
    assert.equal(conclusion, round >= 3 ? 'needs_human' : 'needs_fix')
    const checked = await readGate(head)
    assert.equal(checked.conclusion, conclusion)
    assert.equal(checked.allowed, false)
    assert.equal((await readGate(prior.headSha)).http, 409)
    t.diagnostic(JSON.stringify({ step: 'bot', requested: round, recorded: run.round, status: run.status, conclusion, allowed: checked.allowed }))
    lastId = run.id
  }

  const humanHead = f.commit('human fixes fee', f.correct)
  f.updatePull(humanHead)
  const takeover = await trigger.pollOnce()
  assert.equal(takeover.submitted.length, 1)
  const changed = takeover.submitted[0]!
  const resolved = (await f.store.listFindings(changed.runId)).find(item => item.status === 'resolved')!
  assert.equal(resolved.fingerprint, a.fingerprint)
  assert.equal(await f.scheduler.conclusion(repo, 7, f.baseSha, humanHead), 'pass')
  assert.equal((await readGate(humanHead)).allowed, true)
  const revivedHead = f.commit('human reintroduces fee error', f.broken)
  const revived = await f.submit(revivedHead, 'human_push')
  await f.scheduler.start(revived.runId)
  const reopened = (await f.store.listFindings(revived.runId)).find(item => item.fingerprint === a.fingerprint)!
  assert.equal(reopened.reopenedFrom, resolved.id)
  assert.equal((await f.store.listFindings(revived.runId)).some(item => item.fingerprint === b.fingerprint), false)
  assert.equal((await f.store.getRun(revived.runId))?.round, 3)
  assert.equal(await f.scheduler.conclusion(repo, 7, f.baseSha, revivedHead), 'needs_fix')
  const manual = await f.submit(revivedHead, 'manual', true)
  await f.scheduler.start(manual.runId)
  const manualRun = (await f.store.getRun(manual.runId))!
  assert.equal(manualRun.recordId, revived.runId)
  assert.equal(manualRun.attempt, 2)
  assert.equal(manualRun.round, 3)
  assert.equal(await f.scheduler.conclusion(repo, 7, f.baseSha, revivedHead), 'needs_fix')
  assert.equal((await f.submit(revivedHead, 'human_push')).runId, manual.runId)
  assert.deepEqual(f.forge.writes, [])
  t.diagnostic(JSON.stringify({ step: 'human', afterFix: 'pass', reopened: Boolean(reopened.reopenedFrom), manualAttempt: manualRun.attempt, writes: f.forge.writes.length }))
})

test('S2：失败重试两次，终态与重启均能查询 review_failed', async t => {
  const path = join(mkdtempSync(join(tmpdir(), 'dsh-s2-retry-')), 'state.db')
  t.after(() => rmSync(join(path, '..'), { recursive: true, force: true }))
  let store = new SqliteStore(path)
  const vcs = new FakeVcs({ diff: sampleDiff() })
  const forge = new FakeForge()
  let calls = 0
  const failed: AgentRunner = {
    async run() { calls += 1; throw new Error('injected model outage') },
  }
  let scheduler = new Scheduler({ store, table: stageTable, deps: { forge, vcs, agents: failed } })
  const version = { repo, pr: 7, baseSha: 'base', headSha: 'one', repoPath: '/fixture' }
  const { runId } = await scheduler.submit(version)
  await scheduler.start(runId)
  assert.equal(calls, 3)
  assert.equal(vcs.diffCalls.length, 1)
  assert.equal((await store.getRun(runId))?.failures, 3)
  assert.equal(await scheduler.conclusion(repo, 7, 'base', 'one'), 'review_failed')
  assert.deepEqual((await store.listEvents(runId)).filter(event => /run\.(?:retry|failed)/.test(event.type)).map(event => event.type),
    ['run.retry', 'run.retry', 'run.failed'])
  await store.close()
  store = new SqliteStore(path)
  try {
    scheduler = new Scheduler({ store, table: stageTable, deps: { forge, vcs, agents: new FakeAgentRunner() } })
    assert.equal(await scheduler.conclusion(repo, 7, 'base', 'one'), 'review_failed')
    const repaired = await scheduler.submit({ ...version, rerun: true, trigger: 'manual' })
    await scheduler.start(repaired.runId)
    assert.equal(await scheduler.conclusion(repo, 7, 'base', 'one'), 'pass')
    t.diagnostic(JSON.stringify({ step: 'outage', calls, retries: calls - 1, beforeRestart: 'review_failed', manualRecovery: 'pass' }))
  } finally {
    await store.close()
  }
})

test('S2：预算用尽后只有人能接受未覆盖范围', async () => {
  const store = new SqliteStore(':memory:')
  try {
    const scheduler = new Scheduler({
      store, table: stageTable, deps: { forge: new FakeForge(), vcs: new FakeVcs({ diff: sampleDiff() }),
        agents: new FakeAgentRunner({ finders: { correctness: [sampleFinding()] }, budgetOut: request => request.role === 'finder' }) },
    })
    const version = { repo, pr: 7, baseSha: 'base', headSha: 'one', repoPath: '/fixture' }
    const { runId } = await scheduler.submit(version)
    await scheduler.start(runId)
    const run = (await store.getRun(runId))!
    assert.equal(run.status, 'done')
    assert.equal(run.partial, true)
    assert.equal((await store.listFindings(runId))[0].status, 'unverified')
    assert.equal(await scheduler.conclusion(repo, 7, 'base', 'one'), 'needs_human')
    await assert.rejects(scheduler.acceptPartial(runId, '机器人请求', sa), /人工/)
    await scheduler.acceptPartial(runId, '人工核对了未覆盖的差异', human)
    assert.equal(await scheduler.conclusion(repo, 7, 'base', 'one'), 'pass')
  } finally {
    await store.close()
  }
})

test('S2：运行中的旧版本被取代，旧会话结束不覆盖新版本', async () => {
  const store = new SqliteStore(':memory:')
  try {
    let finish!: () => void
    let mark!: () => void
    const release = new Promise<void>(resolve => { finish = resolve })
    const started = new Promise<void>(resolve => { mark = resolve })
    const oldAgent: AgentRunner = {
      async run<T>(request: AgentRunnerRequest<T>): Promise<AgentRunnerResult<T>> {
        mark()
        await release
        assert.equal(request.signal?.aborted, true)
        return { sessionId: 'late', items: [], usage: { turns: 1, durationMs: 1 }, ended: 'done' }
      },
    }
    const scheduler = new Scheduler({ store, table: stageTable, deps: {
      vcs: new FakeVcs({ diff: sampleDiff() }), forge: new FakeForge(), agents: oldAgent,
    } })
    const version = { repo, pr: 7, baseSha: 'base', headSha: 'same-head', repoPath: '/fixture' }
    const old = await scheduler.submit(version)
    const active = scheduler.start(old.runId)
    await started
    const next = await scheduler.submit({ ...version, baseSha: 'new-base', trigger: 'human_push' })
    finish()
    await active
    assert.equal((await store.getRun(old.runId))?.status, 'superseded')
    assert.equal((await store.getRun(next.runId))?.trigger, 'rebase')
    assert.equal((await store.getRun(next.runId))?.since, undefined)
    assert.equal(await scheduler.conclusion(repo, 7, 'base', 'same-head'), 'missing')
    assert.equal(await scheduler.conclusion(repo, 7, 'new-base', 'same-head'), 'missing')
  } finally {
    await store.close()
  }
})

test('S2：提供方恢复后重试成功，未重跑已确认的 collect', async () => {
  const store = new SqliteStore(':memory:')
  try {
    const vcs = new FakeVcs({ diff: sampleDiff() })
    const agent = new FakeAgentRunner()
    let calls = 0
    const agents: AgentRunner = {
      async run<T>(request: AgentRunnerRequest<T>) {
        if (++calls < 3) throw new Error('transient outage')
        return agent.run<T>(request)
      },
    }
    const scheduler = new Scheduler({ store, table: stageTable, deps: { vcs, agents, forge: new FakeForge() } })
    const { runId } = await scheduler.submit({
      repo, pr: 11, repoPath: '/fixture', baseSha: 'base', headSha: 'one', depth: 'quick',
    })
    await scheduler.start(runId)
    assert.equal(calls, 3)
    assert.equal(vcs.diffCalls.length, 1)
    assert.equal((await store.getRun(runId))?.failures, 2)
    assert.equal(await scheduler.conclusion(repo, 11, 'base', 'one'), 'pass')
  } finally {
    await store.close()
  }
})

test('真实模型会话返回失败且重试耗尽会话预算时，仍记为 review_failed', async () => {
  const store = new SqliteStore(':memory:')
  try {
    let calls = 0
    const agents: AgentRunner = {
      async run() {
        calls += 1
        return { sessionId: String(calls), items: [], usage: { turns: 1, durationMs: 20 }, ended: 'error' }
      },
    }
    const scheduler = new Scheduler({
      store, table: stageTable, deps: { vcs: new FakeVcs({ diff: sampleDiff() }), agents, forge: new FakeForge() },
    })
    const { runId } = await scheduler.submit({
      repo, repoPath: '/fixture', pr: 12, baseSha: 'base', headSha: 'failed', depth: 'quick',
    })
    await scheduler.start(runId)
    assert.equal(calls, 2)
    assert.equal((await store.getRun(runId))?.failures, 2)
    assert.equal(await scheduler.conclusion(repo, 12, 'base', 'failed'), 'review_failed')
  } finally {
    await store.close()
  }
})
