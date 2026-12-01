// Repeat the noisy incremental review on its actual Git objects, then refresh the unchanged PR.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gitcodeCase } from './gitcode-case.mjs'
import { DshAgentRunner, DEFAULT_READ_ONLY_TOOLS } from '../../src/adapters/dsh-agent-runner.ts'
import { FakeForge } from '../../src/adapters/fakes.ts'
import { GitCli } from '../../src/adapters/git-cli.ts'
import { SqliteStore } from '../../src/adapters/sqlite-store.ts'
import { Scheduler } from '../../src/app/scheduler.ts'
import { stageTable } from '../../src/stages/index.ts'
import { reviewIntent } from '../../src/core/review-intent.ts'

export const name = 's6-review-recheck'
export const inject = ['agents', 'sessionController', 'sessionPersistence', 'workspaceRegistry']
async function run(ctx, folder) {
  const dir = join(folder, 'checkout')
  mkdirSync(dir)
  const live = await gitcodeCase(process.env.S6_GITCODE_CASE, { recheck: true })
  const { repo, pr, base, head, current } = live
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' }).trim()
  git('init', '-q')
  live.prepare(git)
  assert.equal(git('rev-parse', current + '^'), head)
  const agents = new DshAgentRunner(ctx, { finderPreset: 's6-review', verifierPreset: 's6-review', readOnlyTools: DEFAULT_READ_ONLY_TOOLS })
  const historical = new SqliteStore(':memory:')
  const db = new SqliteStore(join(process.env.S6_GITCODE_CASE, 'dr.sqlite'))
  try {
    const previous = await db.currentRun(repo, pr)
    assert.equal(previous?.headSha, current)
    const pull = await live.forge.getPull(repo, pr)
    const historicalPull = { ...pull, headSha: head }
    const snapshot = new FakeForge({ details: { [pr]: historicalPull } })
    const replay = new Scheduler({ store: historical, table: stageTable, deps: { forge: snapshot, vcs: new GitCli(), agents } })
    async function assess(scheduler, store, sha, options) {
      const { runId } = await scheduler.submit({ repo, pr, baseSha: base, headSha: sha, repoPath: dir, ...options })
      assert.equal((await scheduler.start(runId))?.run.status, 'done')
      const findings = await store.listFindings(runId)
      return { runId, ...(await scheduler.gateConclusion(repo, pr, base, sha, reviewIntent(pull))),
        statuses: findings.map(f => f.status), published: findings.filter(f => ['shown','blocking'].includes(f.status)).length }
    }
    const broken = await assess(replay, historical, head, { mode: 'record', trigger: 'pr_opened' })
    assert.equal(broken.conclusion, 'needs_fix', JSON.stringify(broken))
    historicalPull.headSha = current
    const repaired = await assess(replay, historical, current, { mode: 'record', trigger: 'bot_fix_push' })
    assert.equal(repaired.conclusion, 'pass', JSON.stringify(repaired))
    assert.equal(repaired.published, 0, JSON.stringify(repaired))
    assert.equal((await live.platformPull()).head.sha, current)
    const scheduler = new Scheduler({ store: db, table: stageTable, deps: { forge: live.forge, vcs: new GitCli(), agents },
      forgeForRun: mode => live.forge.forRun(mode) })
    const final = await assess(scheduler, db, current, { mode: 'comment', trigger: 'manual', rerun: true, expectedRunId: previous.id })
    assert.equal(final.conclusion, 'pass', JSON.stringify(final))
    assert.equal(final.published, 0, JSON.stringify(final))
    return { head, current, broken, repaired, final }
  } finally { await historical.close(); await db.close() }
}
export function apply(ctx) {
  const folder = process.env.S6_REPAIR_DIR
  void run(ctx, folder).then(data => writeFileSync(join(folder, 'result.json'), JSON.stringify(data)),
    e => writeFileSync(join(folder, 'error.txt'), e.stack ?? String(e)))
}
