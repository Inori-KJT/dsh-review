import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import {
  assessBaseline, countMatches, eligible, scoreCase, summarizeBaseline, type BaselineCase, type BaselineThresholds,
} from '../src/app/eval-baseline.ts'
import { BaselineUsageMeter } from '../src/app/eval-usage.ts'
import type { Feedback, Finding, RunStatus } from '../src/core/model.ts'
import { newRun } from '../src/core/run.ts'

const sample: BaselineCase = {
  id: 'sample', source: 'fix', baseSha: 'base', headSha: 'head',
  hints: [{ path: 'math.js', line: 15 }], evidence: 'fixture', needsConfirmation: '',
  repoPath: '/fixture', provenance: 'repository', label: 'confirmed', confirmedBy: 'maintainer', confirmation: 'corresponding fix',
}

function finding(id: string, line: number, status: Finding['status'] = 'shown', path = 'math.js'): Finding {
  return {
    id, fingerprint: id, fingerprintVersion: 1, reviewKind: 'bug', category: 'correctness', severity: 'important',
    title: 'Example defect', trigger: 'An input', outcome: 'Unexpected output', finderProfile: 'correctness',
    defectLocation: { path, startLine: line, endLine: line }, causalEvidence: [], introducedByChange: 'yes',
    headSha: 'head', runId: 'run', status, createdAt: '', updatedAt: '',
  }
}

function run(status: RunStatus = 'done', partial = false) {
  const { run } = newRun({
    id: 'run', target: { kind: 'pr', repo: 'demo/repo', pr: 1 }, repo: 'demo/repo', repoPath: '/fixture',
    pr: 1, baseSha: 'base', headSha: 'head', depth: 'quick', mode: 'record',
  })
  return { ...run, status, partial, usage: { sessions: 2, turns: 3, durationMs: 20 } }
}

test('没有人工确认的候选和历史模拟样本不会计入真实质量指标', () => {
  assert.equal(eligible({ ...sample, label: 'candidate' }, 'live'), false)
  assert.equal(eligible({ ...sample, confirmation: '' }, 'live'), false)
  assert.equal(eligible({ ...sample, provenance: 'fixture' }, 'live'), false)
  assert.equal(eligible({ ...sample, provenance: 'fixture', source: 'injected' }, 'live'), true)
  assert.equal(eligible(sample, 'live'), true)
})

test('相邻标注以一对一分配，重复发现不能让命中率超过 100%', () => {
  const hints = [{ path: 'math.js', line: 10 }, { path: 'math.js', line: 20 }, { path: 'math.js', line: 20 }]
  assert.equal(countMatches([finding('both', 15)], hints), 1)
  assert.equal(countMatches([finding('both', 15), finding('first-only', 2)], hints), 2)
  assert.equal(countMatches([finding('other-file', 15, 'shown', 'other.js')], hints), 0)
})

test('未完成评审在缺陷集计为未命中，干净样本失败不计为零误报', () => {
  const clean = { ...sample, id: 'clean', source: 'clean' as const, hints: [] }
  const failed = scoreCase(sample, { run: run('failed'), findings: [finding('one', 15)], votes: [], feedback: [], wallMs: 50 })
  const skipped = scoreCase(clean, { run: run('done', true), findings: [], votes: [], feedback: [], wallMs: 50 })
  const good = scoreCase(clean, {
    run: run(), findings: [finding('advisory', 2), finding('blocking', 3, 'blocking')],
    votes: [], feedback: [], wallMs: 50,
  })
  const summary = summarizeBaseline([failed, skipped, good])
  assert.equal(summary.recall.historical.rate, 0)
  assert.equal(summary.recall.injected.rate, null)
  assert.equal(summary.clean.measuredCases, 1)
  assert.equal(summary.clean.falseBlocks, 1)
  assert.equal(summary.coverage.complete, 1)
  assert.equal(summary.cost.meanTokens, null)
  assert.equal(summary.cost.p95HumanReviewMs, null)
})

test('处置仅采纳最近的人类记录，并保留未处置数量', () => {
  const feedback = (verdict: Feedback['verdict'], index: number, actorType: Feedback['actorType'] = 'human'): Feedback =>
    ({ findingId: 'one', source: 'panel', verdict, by: 'reviewer', actorType, at: new Date(index).toISOString() })
  const row = scoreCase(sample, {
    run: run(), findings: [finding('one', 15), finding('two', 100)], votes: [],
    feedback: [feedback('valid', 0), feedback('false-positive', 1), feedback('valid', 2, 'developer_agent')], wallMs: 50,
  })
  assert.deepEqual(row.dispositions, { valid: 0, 'false-positive': 1, intended: 0, unimportant: 0, unprocessed: 1 })
  assert.equal(row.hits, 0)
})

test('任一门槛无数据或误阻断超限时保持 hold，夹具结果永不作为质量审批', () => {
  const input = {
    run: run(), findings: [finding('one', 15)], votes: [], wallMs: 20, tokens: 60,
    feedback: [{ findingId: 'one', source: 'panel', verdict: 'valid', by: 'human', actorType: 'human', at: '' }] as Feedback[],
  }
  const historical = { ...sample, humanReviewMs: 15 }
  const injected = { ...historical, id: 'injected', source: 'injected' as const }
  const clean = { ...historical, id: 'clean', source: 'clean' as const, hints: [] }
  const thresholds: BaselineThresholds = {
    minHistoricalRecall: 1, minInjectedRecall: 1, maxFalseBlocksPerCleanCase: 0,
    minHumanDecisions: 2, minDispositionCoverage: 1, minValidDispositionRate: 1,
    maxMeanSessions: 3, maxMeanTokens: 100, maxP95WallMs: 50, maxP95HumanReviewMs: 30,
  }
  const defectRows = [scoreCase(historical, input), scoreCase(injected, input)]
  const passing = summarizeBaseline([...defectRows, scoreCase(clean, { ...input, findings: [] })])
  assert.equal(assessBaseline(passing, 'live', thresholds).state, 'pass')
  assert.equal(assessBaseline(passing, 'fixture', thresholds).state, 'fixture')
  assert.equal(assessBaseline(passing, 'live').state, 'unconfigured')
  assert.equal(assessBaseline(summarizeBaseline(defectRows), 'live', thresholds).state, 'hold')
  const blocked = summarizeBaseline([...defectRows, scoreCase(clean, { ...input, findings: [finding('block', 3, 'blocking')] })])
  assert.equal(assessBaseline(blocked, 'live', thresholds).state, 'hold')
})

test('DSH 结算用量不重复计费，重试计入且缺失保持未知', () => {
  const meter = new BaselineUsageMeter()
  meter.track('session')
  meter.observe('session', { type: 'turn/start' })
  const usage = { inputTokens: 20, outputTokens: 5, cacheReadTokens: 3, reasoningTokens: 2 }
  const event = { data: { turn: 1, step: 0, usage } }
  meter.observe('session', { ...event, type: 'assistant/attempt' })
  meter.observe('session', { ...event, type: 'assistant/message' })
  meter.observe('session', { ...event, type: 'llm/retry-started' })
  meter.observe('session', {
    type: 'assistant/message',
    data: { turn: 1, step: 0, stream: [{ type: 'chunk', chunk: { type: 'usage', usage: { totalTokens: 31 } } }] },
  })
  assert.equal(meter.turns('session'), 1)
  assert.equal(meter.takeTokens('session'), 59)
  meter.track('missing')
  meter.observe('missing', { ...event, type: 'assistant/message' })
  meter.observe('missing', { type: 'assistant/message', data: { turn: 1, step: 1 } })
  assert.equal(meter.takeTokens('missing'), undefined)
})

test('真实 Git 夹具用 SZZ 找出两个历史原始行，并完整跑过三个样本组', () => {
  const output = execFileSync(process.execPath, ['scripts/s3-baseline.mjs', 'fixture'], { encoding: 'utf8' })
  const report = JSON.parse(output)
  assert.equal(report.mined.fixesExamined, 2)
  assert.equal(report.mined.attributions.length, 2)
  const fee = report.mined.attributions.find((item: { hints: Array<{ path: string }> }) => item.hints[0].path === 'fee.js')
  assert.deepEqual(fee.hints, [{ path: 'fee.js', line: 1 }], '修复前该行已移到第三行，必须记录引入提交的原始行号')
  assert.equal(report.summary.recall.historical.hits, 2)
  assert.equal(report.summary.recall.injected.hits, 2)
  assert.equal(report.summary.clean.falseBlocks, 1)
  assert.equal(report.summary.coverage.complete, 6)
  assert.equal(report.assessment.state, 'fixture')
})

test('人工处置在同一份运行记录上重算，保留原始阻断与用量', () => {
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { createS3Fixture, scriptedRunner } from './scripts/s3-fixture.mjs'
    import { gradeBaseline, runBaseline } from './src/app/run-baseline.ts'
    const fixture = await createS3Fixture()
    try {
      const manifest = {cases: [fixture.manifest.cases.find(sample => sample.id === 'injected-discount')]}
      const raw = await runBaseline({manifest, kind:'fixture', runner:scriptedRunner(), depth:'standard',
        model:'scripted', configRevision:1})
      const sample = manifest.cases[0]
      sample.humanReviewMs = 100
      const {fingerprint} = raw.findings[sample.id][0]
      sample.observedFeedback = [{fingerprint, verdict:'false-positive', reviewedBy:'reviewer'}]
      const graded = gradeBaseline(JSON.parse(JSON.stringify(raw)), manifest)
      assert.equal(graded.summary.recall.injected.hits, 0)
      assert.equal(graded.summary.dispositions.counts['false-positive'], 1)
      assert.equal(graded.summary.cost.p95HumanReviewMs, 100)
      assert.equal(graded.rows[0].tokens, raw.rows[0].tokens)
      assert.equal(graded.rows[0].falseBlocks, raw.rows[0].falseBlocks)
      assert.equal(raw.summary.recall.injected.hits, 1)
      assert.throws(() => gradeBaseline(raw, {cases:[{...sample, hints:[{path:'other.js'}]}]}), /样本与运行记录不一致/)
      assert.throws(() => gradeBaseline(raw, {cases:[{...sample, observedFeedback:[{
        ...sample.observedFeedback[0], fingerprint:'missing',
      }]}]}), /无法定位唯一发现/)
      console.log('graded')
    } finally {
      fixture.dispose()
    }
  `], { encoding: 'utf8' })
  assert.equal(output.trim(), 'graded')
})
