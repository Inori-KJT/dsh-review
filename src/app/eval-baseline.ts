import type { Feedback, Finding, Run, Vote } from '../core/model.ts'
import { blockingState } from '../core/review-state.ts'
import { isHit, type EvalCase } from './eval.ts'

export interface BaselineCase extends EvalCase {
  repoPath: string
  provenance: 'repository' | 'fixture'
  intent?: { title: string; description: string }
  humanReviewMs?: number
  observedFeedback?: Array<{
    fingerprint: string
    verdict: 'valid' | 'false-positive' | 'intended' | 'unimportant'
    reviewedBy: string
  }>
}

export interface BaselineObservation {
  run?: Run
  findings: Finding[]
  votes: Vote[]
  feedback: Feedback[]
  wallMs: number
  /** 只有所有已执行会话都提供用量时才有值。 */
  tokens?: number
}

export interface BaselineThresholds {
  minHistoricalRecall: number
  minInjectedRecall: number
  maxFalseBlocksPerCleanCase: number
  minHumanDecisions: number
  minDispositionCoverage: number
  minValidDispositionRate: number
  maxMeanSessions: number
  maxMeanTokens: number
  maxP95WallMs: number
  maxP95HumanReviewMs: number
}

type SampleGroup = 'historical' | 'injected' | 'clean'
type Disposition = 'valid' | 'false-positive' | 'intended' | 'unimportant' | 'unprocessed'
type ScoringFinding = Pick<Finding, 'id' | 'defectLocation' | 'severity' | 'status'>

function groupOf(sample: EvalCase): SampleGroup {
  return sample.source === 'clean' || sample.source === 'injected' ? sample.source : 'historical'
}

export function eligible(sample: BaselineCase, kind: 'fixture' | 'live'): boolean {
  if (sample.label !== 'confirmed' || typeof sample.confirmedBy !== 'string' || !sample.confirmedBy.trim() ||
      typeof sample.confirmation !== 'string' || !sample.confirmation.trim()) return false
  if (kind === 'live' && groupOf(sample) !== 'injected' && sample.provenance === 'fixture') return false
  return sample.source === 'clean' ? sample.hints.length === 0 : sample.hints.length > 0
}

/** 一条发现最多命中一个已标注缺陷，避免同文件的成簇提示被重复计分。 */
export function countMatches(findings: readonly Pick<Finding, 'defectLocation'>[], hints: EvalCase['hints']): number {
  const uniqueHints = [...new Map(hints.map(hint => [JSON.stringify([hint.path, hint.line]), hint])).values()]
  const assigned = new Map<number, number>()
  function assign(findingIndex: number, seen: Set<number>): boolean {
    for (const [index, hint] of uniqueHints.entries()) {
      if (seen.has(index) || !isHit(findings[findingIndex], [hint])) continue
      seen.add(index)
      const previous = assigned.get(index)
      if (previous === undefined || assign(previous, seen)) {
        assigned.set(index, findingIndex)
        return true
      }
    }
    return false
  }
  findings.forEach((_, index) => assign(index, new Set()))
  return assigned.size
}

export function measurableFinding(finding: ScoringFinding): boolean {
  return finding.severity !== 'pre-existing' &&
    ['shown', 'blocking', 'published', 'held', 'awaiting_adjudication', 'stale', 'dismissed', 'resolved'].includes(finding.status)
}

function dispositionFor(finding: ScoringFinding, feedback: readonly Feedback[]): Disposition {
  const latest = feedback.filter(item => item.actorType === 'human' && item.findingId === finding.id &&
    ['valid', 'false-positive', 'intended', 'unimportant', 'fixed'].includes(item.verdict))
    .sort((a, b) => b.at.localeCompare(a.at))[0]
  if (!latest || latest.verdict === 'declined') return 'unprocessed'
  return latest.verdict === 'fixed' ? 'valid' : latest.verdict
}

export function scoreFindings(
  sample: EvalCase, status: string, findings: readonly ScoringFinding[], feedback: readonly Feedback[],
) {
  const measured = findings.filter(measurableFinding)
  const counts = { valid: 0, 'false-positive': 0, intended: 0, unimportant: 0, unprocessed: 0 }
  const eligibleMatches = measured.filter(finding => {
    const disposition = dispositionFor(finding, feedback)
    counts[disposition] += 1
    return disposition === 'unprocessed' || disposition === 'valid'
  })
  const hits = ['done', 'partial'].includes(status) ? countMatches(eligibleMatches, sample.hints) : 0
  return { hits, dispositions: counts }
}

export function scoreCase(sample: BaselineCase, observation: BaselineObservation) {
  const { run, votes, feedback, wallMs, tokens } = observation
  const measured = observation.findings.filter(measurableFinding)
  const status = run?.status ?? 'missing'
  const complete = run?.status === 'done' && !run.partial
  return {
    caseId: sample.id, source: sample.source, group: groupOf(sample), status, complete,
    ...scoreFindings(sample, status, measured, feedback),
    hints: new Set(sample.hints.map(hint => JSON.stringify([hint.path, hint.line]))).size,
    falseBlocks: sample.source === 'clean' && complete ? measured.filter(item => blockingState(item, votes)).length : null,
    sessions: run?.usage.sessions ?? 0, turns: run?.usage.turns ?? 0, tokens: tokens ?? null, wallMs,
    humanReviewMs: sample.humanReviewMs ?? null,
  }
}

export type BaselineScore = ReturnType<typeof scoreCase>

function p95(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.ceil(0.95 * sorted.length) - 1]
}

function recall(rows: readonly BaselineScore[]) {
  const hits = rows.reduce((sum, row) => sum + row.hits, 0)
  const hints = rows.reduce((sum, row) => sum + row.hints, 0)
  return { cases: rows.length, hits, hints, rate: hints === 0 ? null : hits / hints }
}

function mean(values: readonly number[]): number | null {
  return values.length === 0 ? null : values.reduce((sum, n) => sum + n, 0) / values.length
}

export function summarizeBaseline(rows: readonly BaselineScore[]) {
  const clean = rows.filter(row => row.group === 'clean')
  const cleanMeasured = clean.flatMap(row => row.falseBlocks === null ? [] : [row.falseBlocks])
  const dispositions = { valid: 0, 'false-positive': 0, intended: 0, unimportant: 0, unprocessed: 0 }
  for (const row of rows) {
    for (const key of Object.keys(dispositions) as Disposition[]) dispositions[key] += row.dispositions[key]
  }
  const decisions = dispositions.valid + dispositions['false-positive'] + dispositions.intended + dispositions.unimportant
  const dispositionTotal = decisions + dispositions.unprocessed
  const ratios = Object.fromEntries(Object.entries(dispositions).map(([key, value]) =>
    [key, dispositionTotal ? value / dispositionTotal : null]))
  const observedTokens = rows.flatMap(row => row.tokens === null ? [] : [row.tokens])
  const observedHumanMs = rows.flatMap(row => row.humanReviewMs === null ? [] : [row.humanReviewMs])
  return {
    coverage: { complete: rows.filter(row => row.complete).length, cases: rows.length },
    recall: {
      historical: recall(rows.filter(row => row.group === 'historical')),
      injected: recall(rows.filter(row => row.group === 'injected')),
    },
    clean: {
      totalCases: clean.length, measuredCases: cleanMeasured.length,
      falseBlocks: cleanMeasured.length === 0 ? null : cleanMeasured.reduce((sum, count) => sum + count, 0),
      falseBlocksPerCase: mean(cleanMeasured),
    },
    dispositions: {
      counts: dispositions, ratios, decisions, coverage: dispositionTotal ? decisions / dispositionTotal : null,
      validRate: decisions ? dispositions.valid / decisions : null,
    },
    cost: {
      sessions: rows.reduce((sum, row) => sum + row.sessions, 0), turns: rows.reduce((sum, row) => sum + row.turns, 0),
      meanSessions: mean(rows.map(row => row.sessions)), p95WallMs: p95(rows.map(row => row.wallMs)),
      meanTokens: observedTokens.length === rows.length ? mean(observedTokens) : null,
      p95HumanReviewMs: observedHumanMs.length === rows.length ? p95(observedHumanMs) : null,
      tokenCoverage: observedTokens.length, humanTimeCoverage: observedHumanMs.length,
    },
  }
}

export function assessBaseline(
  summary: ReturnType<typeof summarizeBaseline>,
  kind: 'fixture' | 'live',
  thresholds?: BaselineThresholds,
) {
  if (kind === 'fixture') return { state: 'fixture' as const, checks: [] }
  if (!thresholds) return { state: 'unconfigured' as const, checks: [] }
  const values: Record<keyof BaselineThresholds, number | null> = {
    minHistoricalRecall: summary.recall.historical.rate, minInjectedRecall: summary.recall.injected.rate,
    maxFalseBlocksPerCleanCase: summary.clean.falseBlocksPerCase, minHumanDecisions: summary.dispositions.decisions,
    minDispositionCoverage: summary.dispositions.coverage, minValidDispositionRate: summary.dispositions.validRate,
    maxMeanSessions: summary.cost.meanSessions,
    maxMeanTokens: summary.cost.meanTokens, maxP95WallMs: summary.cost.p95WallMs,
    maxP95HumanReviewMs: summary.cost.p95HumanReviewMs,
  }
  const checks = (Object.keys(values) as Array<keyof BaselineThresholds>).map(metric => {
    const value = values[metric]
    const limit = thresholds[metric]
    if (!Number.isFinite(limit) || limit < 0 ||
        (['minHistoricalRecall', 'minInjectedRecall', 'minDispositionCoverage', 'minValidDispositionRate'].includes(metric) && limit > 1) ||
        (metric === 'minHumanDecisions' && (!Number.isInteger(limit) || limit < 1))) {
      throw new Error(`无效的验收底线：${metric}`)
    }
    return { metric, value, limit, pass: value === null ? null : metric.startsWith('min') ? value >= limit : value <= limit }
  })
  const pass = summary.coverage.cases > 0 && summary.coverage.complete === summary.coverage.cases &&
    checks.every(check => check.pass === true)
  return { state: pass ? 'pass' as const : 'hold' as const, checks }
}
