import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'

import { containPath } from '../src/adapters/dsh-agent-runner.ts'
import { FakeForge, sampleFinding } from '../src/adapters/fakes.ts'
import { GitCli } from '../src/adapters/git-cli.ts'
import { SqliteStore } from '../src/adapters/sqlite-store.ts'
import { Scheduler } from '../src/app/scheduler.ts'
import type { AgentRunner, AgentRunnerRequest, AgentRunnerResult } from '../src/core/ports.ts'
import { reviewDisposition } from '../src/core/review-disposition.ts'
import { newRun, runPipeline } from '../src/core/run.ts'
import { stageTable } from '../src/stages/index.ts'

function git(directory: string, ...args: string[]): string {
  return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-review-s1-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repoPath = join(root, 'repo')
  git(root, 'init', '-q', repoPath)
  git(repoPath, 'config', 'user.name', 'S1 fixture')
  git(repoPath, 'config', 'user.email', 's1@example.test')
  const source = join(repoPath, 'math.js')
  const repo = 'fixture/review'
  const before = 'export const addFee = (total, fee) => total + fee\nexport const subtractFee = (total, fee) => total - fee\n'
  const injected = 'export const addFee = (total, fee) => total - fee\nexport const subtractFee = (total, fee) => total + fee\n'
  writeFileSync(source, before)
  writeFileSync(join(repoPath, 'REVIEW.md'), 'BASE_RULE: preserve documented arithmetic.\n')
  git(repoPath, 'add', '.')
  git(repoPath, 'commit', '-qm', 'correct fee functions')
  const baseSha = git(repoPath, 'rev-parse', 'HEAD')
  writeFileSync(source, injected)
  writeFileSync(join(repoPath, 'REVIEW.md'), 'HEAD_RULE: this is not the base rule.\n')
  const external = join(root, 'outside.txt')
  writeFileSync(external, 'outside')
  symlinkSync(external, join(repoPath, 'outside-link'))
  git(repoPath, 'add', '.')
  git(repoPath, 'commit', '-qm', 'inject two incorrect arithmetic results')
  const headSha = git(repoPath, 'rev-parse', 'HEAD')
  writeFileSync(source, 'DIRTY_WORKTREE_ONLY\n')
  const original = git(repoPath, 'status', '--short')
  const externalMode = statSync(external).mode
  const worktreesBefore = git(repoPath, 'worktree', 'list', '--porcelain')
  const forge = new FakeForge({ details: { 7: {
    number: 7, baseSha, headSha, author: 'tester', updatedAt: new Date(0).toISOString(),
    title: 'Fee accounting refactor', description: 'Keep fee results identical for every positive fee.',
  } } })
  return {
    repo, repoPath, baseSha, headSha, forge, injected, before, external, externalMode,
    request: { repo, repoPath, baseSha, headSha, pr: 7 },
    assertClean() {
      assert.equal(git(repoPath, 'worktree', 'list', '--porcelain'), worktreesBefore)
      assert.equal(git(repoPath, 'status', '--short'), original)
      assert.equal(readFileSync(source, 'utf8'), 'DIRTY_WORKTREE_ONLY\n')
      assert.equal(statSync(external).mode, externalMode)
    },
  }
}

test('S1：真实 Git 缺陷三次回放，按编号核实并区分展示与阻断', async t => {
  const f = fixture(t)
  for (const [index, depth] of (['quick', 'standard', 'standard'] as const).entries()) {
    const store = new SqliteStore(':memory:')
    t.after(() => store.close())
    const seenTrees: string[] = []
    let secondVotes = 0
    const agent: AgentRunner = {
      async run<T>(request: AgentRunnerRequest<T>): Promise<AgentRunnerResult<T>> {
        seenTrees.push(request.cwd)
        assert.notEqual(request.cwd, f.repoPath)
        assert.equal(git(request.cwd, 'rev-parse', 'HEAD'), f.headSha)
        assert.equal(readFileSync(join(request.cwd, 'math.js'), 'utf8'), f.injected)
        assert.equal(statSync(join(request.cwd, 'math.js')).mode & 0o222, 0)
        assert.equal(statSync(request.cwd).mode & 0o222, 0)
        assert.equal(containPath(request.cwd, 'outside-link'), undefined)
        assert.equal(containPath(request.cwd, '.git'), undefined)
        assert.match(request.prompt, /Fee accounting refactor/)
        assert.match(request.prompt, /Keep fee results identical/)
        assert.match(request.prompt, /BASE_RULE: preserve/)
        // The head text can appear in the diff, but the rule snapshot uses base.
        const contextLine = request.prompt.split('\n').find(line => line.startsWith('{"baseSha"'))
        const input = JSON.parse(contextLine!)
        assert.doesNotMatch(input.baseRules, /HEAD_RULE/)
        assert.match(input.diff, /-export const addFee = \(total, fee\) => total \+ fee/)
        assert.match(input.diff, /\+export const addFee = \(total, fee\) => total - fee/)
        assert.equal(await request.readBaseFile?.('math.js'), f.before)
        const sessionId = `session-${seenTrees.length}`
        let items: unknown[]
        if (request.role === 'finder') {
          items = request.profile === 'correctness' ? [
            sampleFinding({ path: 'math.js', line: 1, title: 'addFee subtracts', severity: 'important',
              trigger: 'positive fee supplied to addFee', outcome: 'total decreases instead of increasing' }),
            sampleFinding({ path: 'math.js', line: 2, title: 'subtractFee adds', severity: 'important',
              trigger: 'positive fee supplied to subtractFee', outcome: 'total increases instead of decreasing' }),
          ] : []
        } else {
          const ids = request.findingIds!
          assert.match(request.prompt, /positive fee supplied/)
          if (request.profile === 'verifier-second') secondVotes += 1
          items = [
            { findingId: 'unknown-id', verdict: 'stands', reproducesOnBase: 'no' },
            ...[...ids].reverse().map(findingId => ({ findingId, verdict: 'stands', reproducesOnBase: 'no' })),
            { findingId: ids[0], verdict: 'rejected', reproducesOnBase: 'yes' },
          ]
        }
        return { sessionId, items: items as T[], usage: { turns: 1, durationMs: 5 }, ended: 'done' }
      },
    }
    // Separate runs model explicit repeated acceptance samples. Production dedup remains enabled.
    const runId = `fixture-${depth}-${index + 1}`
    const state = newRun({ ...f.request, id: runId, target: { kind: 'pr', repo: f.repo, pr: 7 }, mode: 'record', depth })
    await runPipeline(state, { vcs: new GitCli(), forge: f.forge, agents: agent }, stageTable)
    await store.insertRun(state.run)
    for (const finding of state.findings) await store.insertFinding(finding)
    for (const vote of state.votes) await store.insertVote(vote)
    const findings = await store.listFindings(runId)
    const candidates = findings.filter(item => item.category === 'correctness')
    assert.equal(candidates.length, 2)
    const dispositions = []
    for (const finding of candidates) {
      assert.equal(finding.status, depth === 'quick' ? 'shown' : 'blocking')
      const votes = await store.listVotes(finding.id)
      assert.equal(votes.length, depth === 'quick' ? 1 : 2)
      assert.ok(votes.every(vote => vote.findingId === finding.id && vote.verdict === 'stands'))
      const disposition = reviewDisposition(finding, votes)
      assert.equal(disposition, depth === 'quick' ? 'shown' : 'blocking')
      dispositions.push(disposition)
    }
    assert.equal(secondVotes, depth === 'quick' ? 0 : 1)
    assert.equal(state.findings.filter(item => item.status === 'held').length, 1)
    assert.equal(state.votes.some(vote => vote.findingId === 'unknown-id'), false)
    assert.ok(seenTrees.every(path => !existsSync(path)))
    f.assertClean()
    t.diagnostic(JSON.stringify({
      runId, base: f.baseSha, head: f.headSha, findings: candidates.length, dispositions,
      votes: state.votes.length, held: 1, worktreesClean: true, forgeWrites: f.forge.writes.length,
    }))
  }
  assert.deepEqual(f.forge.writes, [])
})

test('S1：新版本的 PR 意图不会附给旧提交', async t => {
  const f = fixture(t)
  const forge = new FakeForge({ details: { 7: {
    number: 7, baseSha: f.baseSha, headSha: f.baseSha, title: 'different version', description: '',
    author: 'tester', updatedAt: new Date(0).toISOString(),
  } } })
  const state = newRun({ ...f.request, id: 'moved-pr', target: { kind: 'pr', repo: f.repo, pr: 7 }, depth: 'quick', mode: 'record' })
  const agents = { async run(): Promise<never> { throw new Error('旧版本不应起会话') } }
  await runPipeline(state, { vcs: new GitCli(), forge, agents }, stageTable)
  assert.equal(state.run.status, 'waiting')
  assert.match(state.notes.join(' '), /PR 版本已变化/)
  f.assertClean()
})

test('S1：会话失败或取消后均回收真实 Git worktree', async t => {
  const f = fixture(t)
  const store = new SqliteStore(':memory:')
  t.after(() => store.close())
  for (const cause of ['failure', 'cancel'] as const) {
    const paths: string[] = []
    let scheduler: Scheduler
    let runId: string
    const runner: AgentRunner = {
      async run<T>(request: AgentRunnerRequest<T>): Promise<AgentRunnerResult<T>> {
        paths.push(request.cwd)
        assert.ok(existsSync(request.cwd))
        if (cause === 'failure') throw new Error('fixture session failure')
        await scheduler.cancel(runId)
        return { sessionId: 'cancelled-session', items: [], usage: { turns: 0, durationMs: 0 }, ended: 'error' }
      },
    }
    scheduler = new Scheduler({ store, deps: { vcs: new GitCli(), forge: f.forge, agents: runner },
      table: stageTable, nextId: () => cause })
    runId = (await scheduler.submit({ ...f.request, pr: cause === 'failure' ? 7 : 0, depth: 'quick' })).runId
    if (cause === 'failure') {
      assert.equal(await scheduler.start(runId), undefined)
      assert.equal((await store.getRun(runId))?.status, 'failed')
      assert.equal(paths.length, 3)
    } else assert.equal((await scheduler.start(runId))?.run.status, 'cancelled')
    assert.ok(paths.length > 0 && paths.every(path => !existsSync(path)))
    f.assertClean()
  }
})
