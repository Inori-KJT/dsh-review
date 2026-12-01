import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { FakeAgentRunner, FakeForge, sampleFinding } from '../src/adapters/fakes.ts'
import { GitCli } from '../src/adapters/git-cli.ts'
import { SqliteStore } from '../src/adapters/sqlite-store.ts'
import { readGate } from '../src/app/gate.ts'
import { startServer } from '../src/app/http.ts'
import { Scheduler } from '../src/app/scheduler.ts'
import { stageTable } from '../src/stages/index.ts'
import type { PullDetail } from '../src/core/ports.ts'
import { reviewIntent } from '../src/core/review-intent.ts'

const repo = 'fixture/review'
const token = 'local-gate-test-token'
const base = 'a'.repeat(40)
const head = 'b'.repeat(40)
const gate = { token, repositories: new Set([repo]) }
const authorization = `Bearer ${token}`

function version(baseSha = base, headSha = head): PullDetail {
  return {
    number: 1, author: 'fixture', isOpen: true, baseSha, headSha, updatedAt: '', title: 'Review eligibility',
    description: '## 验收条件\n- 恰好达到门槛时通过。',
  }
}

function query(baseSha = base, headSha = head, repository = repo): URLSearchParams {
  return new URLSearchParams({ repo: repository, pr: '1', base: baseSha, head: headSha })
}

test('验收条件跳过空模板、隐藏注释、代码块和超长内容', () => {
  const input = (description: string) => reviewIntent({ title: 'Threshold', description })
  for (const body of ['', '## 验收条件\n<!-- 填在这里 -->', '## 验收条件\n- [ ] 待补充',
    '```md\n## Acceptance Criteria\nExample\n```', '## 验收条件\n## 其他信息\n- 安装依赖',
    `## 验收条件\n保持行为。\n${'示例'.repeat(2100)}`]) {
    assert.equal(input(body).hasAcceptanceCriteria, false)
  }
  assert.equal(input('## Acceptance Criteria\n- Retain exact equality.').hasAcceptanceCriteria, true)
})

test('门禁检查先核对凭据和授权仓库，再访问平台与本地结果', async () => {
  const unreachable = async (): Promise<never> => assert.fail('unauthorized request accessed a dependency')
  const deps = { gate, forge: { getPull: unreachable }, scheduler: { gateConclusion: unreachable } }
  assert.equal((await readGate({ ...deps, gate: undefined }, authorization, query())).status, 404)
  assert.equal((await readGate(deps, undefined, query())).status, 401)
  assert.equal((await readGate(deps, 'Bearer wrong-token', query())).status, 401)
  assert.equal((await readGate(deps, authorization, query(base, head, 'fixture/other'))).status, 403)
  const duplicate = query()
  duplicate.append('head', 'c'.repeat(40))
  assert.equal((await readGate(deps, authorization, duplicate)).status, 400)
  const abbreviated = query(base, head.slice(0, 8))
  assert.equal((await readGate(deps, authorization, abbreviated)).status, 400)
})

test('读结果期间平台切换版本时拒绝过期结果', async () => {
  let reads = 0
  const response = await readGate({
    gate,
    forge: { getPull: async () => ++reads === 1 ? version() : version('c'.repeat(40)) },
    scheduler: { gateConclusion: async () => ({ conclusion: 'pass' }) },
  }, authorization, query())
  assert.deepEqual(response, { status: 409, body: { allowed: false, error: 'stale_version' } })
})

test('S5 门禁在前后任一次读取无法确认 PR 仍开放时拒绝旧通过记录', async () => {
  for (const unknownAt of [1, 2]) {
    let reads = 0
    const response = await readGate({
      gate,
      forge: { getPull: async () => ({ ...version(), isOpen: ++reads === unknownAt ? undefined : true }) },
      scheduler: { gateConclusion: async () => ({ conclusion: 'pass' }) },
    }, authorization, query())
    assert.deepEqual(response, { status: 409, body: { allowed: false, error: 'stale_version' } })
  }
})

test('S5 平台复核期间同版本重审，旧通过不能覆盖当前待审状态', async () => {
  let reads = 0
  const response = await readGate({
    gate,
    forge: { getPull: async () => { reads++; return version() } },
    scheduler: { gateConclusion: async () => ({ conclusion: reads === 1 ? 'pass' : 'missing' }) },
  }, authorization, query())
  assert.equal(response.status, 200)
  assert.equal(response.body.allowed, false)
  assert.equal('conclusion' in response.body && response.body.conclusion, 'missing')
})

test('读结果期间同一提交的验收条件发生变化时拒绝放行', async () => {
  let reads = 0
  const response = await readGate({
    gate,
    forge: { getPull: async () => ++reads === 1 ? version() : { ...version(), description: '## 验收条件\n- 向下取整。' } },
    scheduler: { gateConclusion: async () => ({ conclusion: 'pass' }) },
  }, authorization, query())
  assert.deepEqual(response, { status: 409, body: { allowed: false, error: 'stale_requirements' } })
})

test('平台或审查记录无法读取时拒绝放行并隐藏底层错误', async () => {
  const fail = async () => { throw new Error('private data from configured dependency') }
  for (const deps of [
    { forge: { getPull: fail }, scheduler: { gateConclusion: async () => ({ conclusion: 'pass' as const }) } },
    { forge: { getPull: async () => version() }, scheduler: { gateConclusion: fail } },
  ]) {
    const response = await readGate({ gate, ...deps }, authorization, query())
    assert.deepEqual(response, { status: 503, body: { allowed: false, error: 'review_unavailable' } })
  }
})

test('通过真实 HTTP 和 Git 回放验证新提交不会借用旧绿灯', async () => {
  const repoPath = mkdtempSync(join(tmpdir(), 'dsh-review-s5-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', repoPath, ...args], { encoding: 'utf8' }).trim()
  const store = new SqliteStore(':memory:')
  try {
    git('init', '-q')
    git('config', 'user.name', 'S5 fixture')
    git('config', 'user.email', 's5@example.test')
    git('config', 'core.hooksPath', '/dev/null')
    git('config', 'commit.gpgsign', 'false')
    const commit = (content: string, message: string) => {
      writeFileSync(join(repoPath, 'threshold.js'), content + '\n')
      git('add', '--', 'threshold.js')
      git('commit', '-qm', message)
      return git('rev-parse', 'HEAD')
    }
    const baseSha = commit('export const eligible = (x, minimum) => x >= minimum', 'base')
    const goodSha = commit('// Includes the minimum\nexport const eligible = (x, minimum) => x >= minimum', 'document eligibility')
    const badSha = commit('// Includes the minimum\nexport const eligible = (x, minimum) => x > minimum', 'change threshold')
    const details = { 1: { ...version(baseSha, goodSha), description: '## 验收条件\n<!-- 请填写 -->\n- [ ] TBD' } }
    const forge = new FakeForge({ details })
    forge.readMergeable = async () => assert.fail('gate read a platform merge check')
    const clean = new FakeAgentRunner()
    const faulty = new FakeAgentRunner({ finders: { correctness: [
      sampleFinding({ path: 'threshold.js', line: 2, title: 'Exact minimum is rejected',
        trigger: '输入恰好等于门槛', outcome: '函数错误地返回 false',
        evidence: [{ path: 'threshold.js', startLine: 2, endLine: 2 }] }),
    ] } })
    const scheduler = new Scheduler({ store, table: stageTable, deps: {
      forge, vcs: new GitCli(), agents: { run: request => {
        if (request.role === 'finder') {
          const schema = request.submit.schema as { properties: Record<string, unknown> }
          assert.ok(schema.properties.evidence, 'S7-W2 finder 工具必须能提交结构化证据')
        }
        return (details[1].headSha === badSha ? faulty : clean).run(request)
      } },
    } })
    const server = await startServer({ store, scheduler, forge, gate, operatorToken: 'fixture-operator',
      findingsAccess: { token: 'fixture-worker', repositories: new Set([repo]) }, repoPathFor: () => repoPath, port: 0 })
    try {
      const endpoint = new URL('/review/api/gate', server.url)
      const client = fileURLToPath(new URL('../scripts/check-review-gate.mjs', import.meta.url))
      const checkWithClient = () => promisify(execFile)(process.execPath,
        [client, endpoint.origin, repo, '1', baseSha, goodSha], { env: { ...process.env, DSH_REVIEW_GATE_TOKEN: token } })
      const reevaluate = async (headSha: string) => {
        const { runId } = await scheduler.submit({ repo, pr: 1, baseSha, headSha, repoPath, depth: 'standard' })
        await scheduler.start(runId)
      }
      const check = async (headSha: string, credentials = authorization) => {
        endpoint.search = query(baseSha, headSha).toString()
        const response = await fetch(endpoint, { headers: { authorization: credentials } })
        assert.equal(response.headers.get('cache-control'), 'no-store')
        return { http: response.status, body: await response.json() }
      }
      assert.equal((await check(goodSha, 'Bearer invalid')).http, 401)
      const missing = await check(goodSha)
      assert.deepEqual(missing, { http: 200, body: { repo, pr: 1, base: baseSha, head: goodSha, conclusion: 'missing', allowed: false } })
      await reevaluate(goodSha)
      const noCriteria = await check(goodSha)
      assert.deepEqual(noCriteria, { http: 200, body: { repo, pr: 1, base: baseSha, head: goodSha,
        conclusion: 'needs_human', reason: 'requirements_missing', allowed: false } })
      details[1] = version(baseSha, goodSha)
      const changedCriteria = await check(goodSha)
      assert.deepEqual(changedCriteria, { http: 200, body: { repo, pr: 1, base: baseSha, head: goodSha,
        conclusion: 'needs_human', reason: 'requirements_changed', allowed: false } })
      await assert.rejects(checkWithClient(), { code: 1, stderr: /requirements_changed/ })
      const manual = await scheduler.submit({ repo, pr: 1, baseSha, headSha: goodSha, repoPath,
        depth: 'standard', trigger: 'manual', rerun: true })
      await scheduler.start(manual.runId)
      const passed = await check(goodSha)
      assert.deepEqual(passed, { http: 200, body: { repo, pr: 1, base: baseSha, head: goodSha, conclusion: 'pass', allowed: true } })
      assert.match((await checkWithClient()).stdout, /当前版本评审通过/)
      const saved = await store.loadProgress(manual.runId)
      assert.ok(saved)
      const legacy = JSON.parse(saved)
      delete legacy.intent.hasAcceptanceCriteria
      await store.saveProgress(manual.runId, JSON.stringify(legacy))
      const legacyRun = await check(goodSha)
      assert.deepEqual(legacyRun, { http: 200, body: { repo, pr: 1, base: baseSha, head: goodSha,
        conclusion: 'needs_human', reason: 'requirements_unreviewed', allowed: false } })
      await store.saveProgress(manual.runId, saved)
      details[1] = { ...version(baseSha, badSha), description: '## Acceptance Criteria\n- Preserve equality and reject negative amounts.' }
      const stale = await check(goodSha)
      assert.deepEqual(stale, { http: 409, body: { error: 'stale_version', allowed: false } })
      assert.deepEqual(await check(badSha), { http: 200, body: { repo, pr: 1, base: baseSha, head: badSha, conclusion: 'missing', allowed: false } })
      const newer = await scheduler.submit({ repo, pr: 1, baseSha, headSha: badSha, repoPath, depth: 'standard', trigger: 'human_push' })
      assert.equal((await store.getRun(newer.runId))?.since, goodSha)
      await scheduler.start(newer.runId)
      assert.equal((await store.getRun(newer.runId))?.since, undefined, '验收条件变化时必须重新审完整改动')
      const blocked = await check(badSha)
      assert.deepEqual(blocked, { http: 200, body: { repo, pr: 1, base: baseSha, head: badSha, conclusion: 'needs_fix', allowed: false } })
      const readWorker = (sha: string) => fetch(new URL('/review/api/findings?' +
        new URLSearchParams({ repo, pr: '1', head: sha }), server.url), { headers: { authorization: 'Bearer fixture-worker' } })
      const old = await readWorker(goodSha)
      assert.equal(old.status, 409)
      const current = await readWorker(badSha)
      assert.equal(current.status, 200)
      const { findings } = await current.json() as { findings: { status: string; evidence: unknown[] }[] }
      assert.equal(findings.length, 1)
      assert.equal(findings[0].status, 'blocking')
      assert.deepEqual(findings[0].evidence, [{ path: 'threshold.js', startLine: 2, endLine: 2 }])
      console.log(JSON.stringify({ case: 'S7-W2', old: old.status, current: current.status, findings }))
      assert.deepEqual(forge.writes, [])
      console.log(JSON.stringify({ noCriteria, changedCriteria, passed, stale, blocked, platformWrites: forge.writes.length }))
    } finally {
      await server.close()
    }
  } finally {
    await store.close()
    rmSync(repoPath, { recursive: true, force: true })
  }
})

test('S9 关闭的 PR 在版本未变时也不能显示当前放行', async () => {
  const pull = { ...version(), isOpen: false }
  const result = await readGate({ gate, forge: { getPull: async () => pull },
    scheduler: { gateConclusion: async () => ({ conclusion: 'pass' }) } }, authorization, query())
  assert.equal(result.body.allowed, false)
})
