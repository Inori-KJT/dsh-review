import assert from 'node:assert/strict'
import { test } from 'node:test'

import { FakeAgentRunner, FakeVcs, sampleDiff, sampleFinding } from '../src/adapters/fakes.ts'
import { GuardedForge, WriteNotAllowed } from '../src/adapters/guarded-forge.ts'
import { SqliteStore } from '../src/adapters/sqlite-store.ts'
import { Scheduler } from '../src/app/scheduler.ts'
import type { Finding } from '../src/core/model.ts'
import { newRun, runPipeline } from '../src/core/run.ts'
import { stageTable } from '../src/stages/index.ts'

const repo = 'fixture/project'
const pr = 7
const headSha = 'b'.repeat(40)
const baseSha = 'a'.repeat(40)
const description = '## 验收条件\n- 保持输入校验。'
const pull = { number: pr, title: 'Update validation', body: description, state: 'open',
  user: { login: 'developer' }, updated_at: '2026-11-27T00:00:00Z',
  head: { sha: headSha }, base: { sha: baseSha }, mergeable: true }

function platform(name: 'gitcode' | 'github') {
  const gitcode = name === 'gitcode'
  const prefix = gitcode ? '/api/v5' : ''
  const repoPath = `${prefix}/repos/${repo}`
  const pullPath = `${repoPath}/pulls/${pr}`
  const inlinePath = `${pullPath}/comments`
  const summaryPath = gitcode ? inlinePath : `${repoPath}/issues/${pr}/comments`
  const calls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = []
  const posted: Array<{ id: number; body: string; user: { login: string }; path: string }> = []
  const current = { ...pull }
  let loseResponse = false
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    const path = url.pathname
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined
    calls.push({ method, path, body })
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-only')
    assert.equal(url.searchParams.has('access_token'), false)
    assert.equal(init?.redirect, 'error')
    if (method === 'POST') {
      if (path === inlinePath || path === summaryPath) {
        posted.push({ id: posted.length + 1, body: String(body?.body), user: { login: 'review-bot' }, path })
        if (loseResponse) {
          loseResponse = false
          throw new Error('simulated lost response after server write')
        }
      } else assert.equal(path, `${repoPath}/statuses/${headSha}`)
      return Response.json({}, { status: 201 })
    }
    if (path === `${prefix}/user`) return Response.json({ login: 'review-bot' })
    if (path === `${repoPath}/pulls`) {
      if (url.searchParams.get('page') === '1') return Response.json(Array.from({ length: 100 }, (_, index) => ({ ...pull, number: index + 1 })))
      assert.equal(url.searchParams.get('page'), '2')
      return Response.json([{ ...pull, number: 101 }])
    }
    if (path === pullPath) {
      return Response.json({ ...current, mergeable_state: gitcode ? { conflict_passed: true } : 'clean' })
    }
    if (path === inlinePath || path === summaryPath) {
      const location = gitcode ? { position: { new_path: 'src/example.ts', new_line: 11 } }
        : { path: 'src/example.ts', line: 11, side: 'RIGHT' }
      const placed = path === inlinePath ? [{ id: 42, body: 'existing', user: { login: 'human' }, ...location }] : []
      return Response.json([...placed, ...posted.filter(comment => comment.path === path)])
    }
    return Response.json({ message: 'private test payload' }, { status: 404 })
  }
  const create = gitcode ? GuardedForge.gitCode : GuardedForge.gitHub
  const forge = create({ token: 'fixture-only', fetchImpl }, [repo])
  return { forge, calls, posted, current, inlinePath, summaryPath, gitcode,
    loseFirstWriteResponse: () => { loseResponse = true } }
}

for (const name of ['gitcode', 'github'] as const) {
  test(`${name} 平台契约覆盖分页、评论、状态、能力和写保护`, async () => {
    const { forge, calls, inlinePath, summaryPath, gitcode, current } = platform(name)
    assert.equal(forge.capabilities?.requiredCustomStatus, !gitcode)
    assert.equal(forge.capabilities?.pipelineGate, true)
    assert.equal((await forge.listPulls({ repo, state: 'open' })).at(-1)?.number, 101)
    assert.equal((await forge.getPull(repo, pr))?.description, description)
    assert.equal(await forge.getPull(repo, pr + 1), undefined)
    assert.deepEqual(await forge.readMergeable(repo, pr), { mergeable: true, conflictPassed: true })
    assert.deepEqual((await forge.listComments(repo, pr))[0]?.location,
      { path: 'src/example.ts', startLine: 11, endLine: 11 })
    assert.equal(await forge.publicationLogin(), 'review-bot')

    const finding: Finding = {
      id: 'finding-1', runId: 'fixture', headSha, fingerprint: 'fingerprint1', fingerprintVersion: 1,
      defectLocation: { path: 'src/example.ts', startLine: 11, endLine: 11 },
      reviewKind: 'bug', category: 'correctness', severity: 'important', title: 'Boundary error',
      trigger: 'Input equals threshold', outcome: 'Input is rejected', causalEvidence: [], introducedByChange: 'yes',
      finderProfile: 'correctness', status: 'blocking', createdAt: '', updatedAt: '',
    }
    const comment = forge.forRun('comment')
    await assert.rejects(forge.postSummary(repo, pr, 'record'), WriteNotAllowed)
    await assert.rejects(comment.postSummary('fixture/other', pr, 'other'), WriteNotAllowed)
    await comment.postInline(repo, pr, finding, baseSha)
    await comment.postSummary(repo, pr, 'summary')
    await forge.forRun('block').setStatus(repo, headSha, 'failed', 'failed')
    const writes = calls.filter(call => call.method === 'POST')
    assert.equal(writes.length, 3)
    assert.equal(writes[0]?.path, inlinePath)
    assert.equal(writes[0]?.body?.path, 'src/example.ts')
    assert.match(String(writes[0]?.body?.body), /<!-- dsh-review:fingerprint1 v1 -->$/)
    if (gitcode) {
      assert.equal(writes[0]?.body?.position, 11)
      current.head = { sha: 'c'.repeat(40) }
      await assert.rejects(comment.postInline(repo, pr, finding, baseSha), /已过期/)
    } else {
      assert.equal(writes[0]?.body?.commit_id, headSha)
      assert.equal(writes[0]?.body?.line, 11)
      assert.equal(writes[0]?.body?.side, 'RIGHT')
    }
    assert.equal(writes[1]?.path, summaryPath)
    assert.equal(writes[2]?.body?.state, gitcode ? 'failed' : 'failure')
    console.log(JSON.stringify({ platform: name, writePaths: writes.map(call => call.path), state: writes[2]?.body?.state }))
  })
}

test('发布响应丢失后按机器人作者和运行标记恢复，敏感发现只显示需人确认', async () => {
  const { forge, calls, posted, loseFirstWriteResponse } = platform('github')
  const diff = sampleDiff({ changedFiles: ['src/example.ts'], hunks: [
    { path: 'src/example.ts', oldStart: 10, newStart: 10, lines: 10 },
  ] })
  const vcs = new FakeVcs({ diff })
  const agents = new FakeAgentRunner({ finders: {
    correctness: [sampleFinding({ path: 'src/example.ts', line: 12, title: 'Boundary error' })],
    security: [sampleFinding({ path: 'src/example.ts', line: 13, title: 'Held security finding', category: 'security' })],
  } })
  const store = new SqliteStore(':memory:')
  try {
    const scheduler = new Scheduler({ store, table: stageTable, deps: { forge, vcs, agents }, forgeForRun: mode => forge.forRun(mode) })
    const { runId } = await scheduler.submit({ repo, pr, baseSha, headSha, repoPath: '/fixture', mode: 'comment' })
    posted.push({ id: 99, body: `<!-- dsh-review-run:${runId} -->`, user: { login: 'developer' }, path: '/repos/fixture/project/issues/7/comments' })
    loseFirstWriteResponse()
    const state = await scheduler.start(runId)
    assert.equal(state?.run.status, 'done')
    const ourPosts = posted.filter(comment => comment.user.login === 'review-bot')
    assert.equal(ourPosts.length, 2)
    assert.equal(calls.filter(call => call.method === 'POST').length, 2)
    assert.match(ourPosts[0]!.body, /Boundary error/)
    assert.match(ourPosts[1]!.body, /1 项需人工确认/)
    const held = (await scheduler.inspect(runId)).findings.filter(finding => finding.status === 'held')
    assert.equal(held.length, 1)
    assert.ok(ourPosts[1]!.body.includes(`安全发现待核对（${held[0]!.fingerprint.slice(0, 12)}）`))
    assert.doesNotMatch(ourPosts.map(comment => comment.body).join('\n'), /Held security finding/)
  } finally {
    await store.close()
  }
})

test('评审中目标版本变化时保留本地发现并暂停发布', async () => {
  const { forge, current, posted } = platform('gitcode')
  const agent = new FakeAgentRunner()
  const vcs = new FakeVcs({ diff: sampleDiff() })
  const state = newRun({ id: 'stale', target: { kind: 'pr', repo, pr }, repo, pr, baseSha, headSha,
    repoPath: '/fixture', mode: 'comment', depth: 'standard' })
  const result = await runPipeline(state, { forge: forge.forRun('comment'), vcs, agents: {
    run(request) {
      current.base = { sha: 'c'.repeat(40) }
      return agent.run(request)
    },
  } }, stageTable)
  assert.equal(result.run.status, 'waiting')
  assert.match(result.notes.join('\n'), /等待重审/)
  assert.equal(posted.length, 0)
})

test('S9 平台审批只读，GitHub 只展示当前提交有效意见，GitCode 缺字段时明确未知', async () => {
  const fetchImpl: typeof fetch = async (input, options) => {
    assert.equal(options?.method, 'GET')
    return new URL(String(input)).pathname.endsWith('/reviews') ? Response.json([
      { user:{login:'alice'}, state:'APPROVED', commit_id:headSha },
      { user:{login:'alice'}, state:'DISMISSED', commit_id:headSha },
      { user:{login:'bob'}, state:'APPROVED', commit_id:'old' },
      { user:{login:'eve'}, state:'CHANGES_REQUESTED', commit_id:headSha },
    ]) : Response.json(pull)
  }
  const github = GuardedForge.gitHub({token:'fixture', fetchImpl})
  assert.deepEqual(await github.readApproval(repo, pr, baseSha, headSha),
    {state:'observed',reviewers:[{login:'eve',decision:'changes_requested'}]})
  assert.equal((await github.readApproval(repo, pr, baseSha, 'old')).state,'stale')
  const gitcode = GuardedForge.gitCode({token:'fixture', fetchImpl})
  assert.equal((await gitcode.readApproval(repo, pr, baseSha, headSha)).state,'unavailable')
})
