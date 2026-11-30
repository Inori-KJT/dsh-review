import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { FakeAgentRunner, FakeForge, sampleFinding } from '../src/adapters/fakes.ts'
import { GitCli } from '../src/adapters/git-cli.ts'
import { SqliteStore } from '../src/adapters/sqlite-store.ts'
import { readGate } from '../src/app/gate.ts'
import { startServer } from '../src/app/http.ts'
import { Scheduler } from '../src/app/scheduler.ts'
import { stageTable } from '../src/stages/index.ts'
import type { PullDetail } from '../src/core/ports.ts'

const repo = 'fixture/review'
const token = 'local-gate-test-token'
const base = 'a'.repeat(40)
const head = 'b'.repeat(40)
const gate = { token, repositories: new Set([repo]) }
const authorization = `Bearer ${token}`

function version(baseSha = base, headSha = head): PullDetail {
  return { number: 1, author: 'fixture', baseSha, headSha, updatedAt: '', title: 'Review eligibility', description: '' }
}

function query(baseSha = base, headSha = head, repository = repo): URLSearchParams {
  return new URLSearchParams({ repo: repository, pr: '1', base: baseSha, head: headSha })
}

test('门禁检查先核对凭据和授权仓库，再访问平台与本地结果', async () => {
  const unreachable = async (): Promise<never> => assert.fail('unauthorized request accessed a dependency')
  const deps = { gate, forge: { getPull: unreachable }, scheduler: { conclusion: unreachable } }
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
    scheduler: { conclusion: async () => 'pass' },
  }, authorization, query())
  assert.deepEqual(response, { status: 409, body: { allowed: false, error: 'stale_version' } })
})

test('平台或审查记录无法读取时拒绝放行并隐藏底层错误', async () => {
  const fail = async () => { throw new Error('private data from configured dependency') }
  for (const deps of [
    { forge: { getPull: fail }, scheduler: { conclusion: async () => 'pass' as const } },
    { forge: { getPull: async () => version() }, scheduler: { conclusion: fail } },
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
    const details = { 1: version(baseSha, goodSha) }
    const forge = new FakeForge({ details })
    forge.readMergeable = async () => assert.fail('gate read a platform merge check')
    const clean = new FakeAgentRunner()
    const faulty = new FakeAgentRunner({ finders: { correctness: [
      sampleFinding({ path: 'threshold.js', line: 2, title: 'Exact minimum is rejected' }),
    ] } })
    const scheduler = new Scheduler({ store, table: stageTable, deps: {
      forge, vcs: new GitCli(), agents: { run: request => (details[1].headSha === badSha ? faulty : clean).run(request) },
    } })
    const server = await startServer({ store, scheduler, forge, gate, repoPathFor: () => repoPath, port: 0 })
    try {
      const endpoint = new URL('/review/api/gate', server.url)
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
      const passed = await check(goodSha)
      assert.deepEqual(passed, { http: 200, body: { repo, pr: 1, base: baseSha, head: goodSha, conclusion: 'pass', allowed: true } })
      details[1] = version(baseSha, badSha)
      const stale = await check(goodSha)
      assert.deepEqual(stale, { http: 409, body: { error: 'stale_version', allowed: false } })
      assert.deepEqual(await check(badSha), { http: 200, body: { repo, pr: 1, base: baseSha, head: badSha, conclusion: 'missing', allowed: false } })
      await reevaluate(badSha)
      const blocked = await check(badSha)
      assert.deepEqual(blocked, { http: 200, body: { repo, pr: 1, base: baseSha, head: badSha, conclusion: 'needs_fix', allowed: false } })
      assert.deepEqual(forge.writes, [])
      console.log(JSON.stringify({ passed, stale, blocked, platformWrites: forge.writes.length }))
    } finally {
      await server.close()
    }
  } finally {
    await store.close()
    rmSync(repoPath, { recursive: true, force: true })
  }
})
