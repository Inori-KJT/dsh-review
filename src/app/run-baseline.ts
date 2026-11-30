import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { FakeForge } from '../adapters/fakes.ts'
import { GitCli } from '../adapters/git-cli.ts'
import { GuardedForge } from '../adapters/guarded-forge.ts'
import { SqliteStore } from '../adapters/sqlite-store.ts'
import type { Depth, Feedback, Finding } from '../core/model.ts'
import type { AgentRunner, AgentRunnerRequest } from '../core/ports.ts'
import { sanitizeFinding } from '../core/sanitize.ts'
import { stageTable } from '../stages/index.ts'
import { Scheduler } from './scheduler.ts'
import {
  assessBaseline, eligible, measurableFinding, scoreCase, scoreFindings, summarizeBaseline,
  type BaselineCase, type BaselineScore, type BaselineThresholds,
} from './eval-baseline.ts'

const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i

export interface BaselineManifest {
  cases: BaselineCase[]
  thresholds?: BaselineThresholds
}

type BaselineFinding = Pick<Finding, 'id' | 'fingerprint' | 'defectLocation' | 'severity' | 'status' | 'title' | 'trigger' | 'outcome'>

function sampleIdentity(sample: BaselineCase): string {
  const identity = JSON.stringify([
    sample.baseSha, sample.headSha, sample.source, sample.provenance, sample.intent?.title, sample.intent?.description,
    sample.hints.map(hint => [hint.path, hint.line]),
  ])
  return createHash('sha256').update(identity).digest('hex')
}

export function readBaselineManifest(path: string): BaselineManifest {
  const data: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!data || typeof data !== 'object' || !('cases' in data) || !Array.isArray(data.cases)) {
    throw new Error('评测清单需要 cases 数组')
  }
  return data as BaselineManifest
}

function checkCase(sample: BaselineCase): void {
  if (!sample || typeof sample.id !== 'string' || !sample.id || typeof sample.repoPath !== 'string' || !sample.repoPath ||
      !['fix', 'revert', 'clean', 'injected'].includes(sample.source) ||
      !['repository', 'fixture'].includes(sample.provenance) ||
      !sha.test(sample.baseSha) || !sha.test(sample.headSha) || sample.baseSha === sample.headSha ||
      !Array.isArray(sample.hints) || sample.hints.some(hint =>
        !hint || typeof hint.path !== 'string' || !hint.path ||
        (hint.line !== undefined && (!Number.isSafeInteger(hint.line) || hint.line < 1)))) {
    throw new Error(`用例缺少有效的提交、来源或标注：${sample?.id ?? '未知'}`)
  }
  if (sample.humanReviewMs !== undefined && (!Number.isFinite(sample.humanReviewMs) || sample.humanReviewMs < 0)) {
    throw new Error(`无效人工耗时：${sample.id}`)
  }
  if (sample.observedFeedback !== undefined && (!Array.isArray(sample.observedFeedback) ||
      sample.observedFeedback.some(item => !item || typeof item.fingerprint !== 'string' ||
        typeof item.reviewedBy !== 'string' || !item.reviewedBy.trim() ||
        !['valid', 'false-positive', 'intended', 'unimportant'].includes(item.verdict)))) {
    throw new Error(`无效人工处置：${sample.id}`)
  }
}

function checkedCases(manifest: BaselineManifest): Map<string, BaselineCase> {
  const cases = new Map<string, BaselineCase>()
  for (const sample of manifest.cases) {
    checkCase(sample)
    if (cases.has(sample.id)) throw new Error(`重复的评测用例：${sample.id}`)
    cases.set(sample.id, sample)
  }
  return cases
}

function readFeedback(sample: BaselineCase, findings: readonly BaselineFinding[]): Feedback[] {
  return (sample.observedFeedback ?? []).map((item, index) => {
    const matches = findings.filter(candidate => candidate.fingerprint === item.fingerprint)
    if (matches.length !== 1) throw new Error(`人工处置无法定位唯一发现：${sample.id} ${item.fingerprint}`)
    return {
      findingId: matches[0].id, source: 'panel', actorType: 'human', verdict: item.verdict,
      by: item.reviewedBy, at: new Date(index).toISOString(),
    }
  })
}

function requireLocalCommit(repo: string, id: string): void {
  try {
    execFileSync('git', ['--no-replace-objects', '-C', repo, 'cat-file', '-e', `${id}^{commit}`], { stdio: 'ignore' })
  } catch {
    throw new Error(`本地仓库缺少评测提交 ${id}`)
  }
}

export async function runBaseline(input: {
  manifest: BaselineManifest
  kind: 'fixture' | 'live'
  runner: AgentRunner
  depth: Depth
  model: string
  configRevision: number
  onCase?: (row: BaselineScore) => void
}) {
  const cases = checkedCases(input.manifest)
  const rows: BaselineScore[] = []
  const findingsByCase: Record<string, BaselineFinding[]> = Object.create(null)
  const samples: Record<string, string> = Object.create(null)
  const excluded: Array<{ id: string; label: string; provenance: string }> = []
  for (const sample of cases.values()) {
    if (!eligible(sample, input.kind)) {
      excluded.push({ id: sample.id, label: sample.label ?? 'candidate', provenance: sample.provenance })
      continue
    }
    requireLocalCommit(sample.repoPath, sample.baseSha)
    requireLocalCommit(sample.repoPath, sample.headSha)
    samples[sample.id] = sampleIdentity(sample)
    const store = new SqliteStore(':memory:')
    let measuredSessions = 0
    let measuredTurns = 0
    let missingTokens = false
    let tokens = 0
    const meter: AgentRunner = {
      async run<T>(request: AgentRunnerRequest<T>) {
        measuredSessions += 1
        try {
          const result = await input.runner.run<T>(request)
          measuredTurns += result.usage.turns
          const used = result.usage.tokens
          if (typeof used === 'number' && Number.isFinite(used) && used >= 0) tokens += used
          else missingTokens = true
          return result
        } catch (error) {
          missingTokens = true
          throw error
        }
      },
    }
    const forge = new GuardedForge(new FakeForge({ details: { 1: {
      number: 1, baseSha: sample.baseSha, headSha: sample.headSha,
      author: 'baseline', updatedAt: '1970-01-01T00:00:00Z',
      title: sample.intent?.title ?? '', description: sample.intent?.description ?? '',
    } } }))
    const scheduler = new Scheduler({ store, table: stageTable, deps: { forge, vcs: new GitCli(), agents: meter } })
    try {
      const started = performance.now()
      const { runId } = await scheduler.submit({
        repo: 'baseline/local', pr: 1, repoPath: sample.repoPath, baseSha: sample.baseSha, headSha: sample.headSha,
        trigger: 'manual', mode: 'record', depth: input.depth, configRevision: input.configRevision,
      })
      await scheduler.start(runId)
      const { run, findings, votes } = await scheduler.inspect(runId)
      const wallMs = Math.round(performance.now() - started)
      const evidence = findings.filter(measurableFinding).map(item => ({
        id: item.id, fingerprint: item.fingerprint, defectLocation: item.defectLocation,
        severity: item.severity, status: item.status, ...sanitizeFinding(item).redacted,
      }))
      const row = scoreCase(sample, {
        run, findings, votes, feedback: readFeedback(sample, evidence), wallMs,
        tokens: missingTokens || !measuredSessions ? undefined : tokens,
      })
      // 已开始但失败的模型调用也算入成本。
      row.sessions = measuredSessions
      row.turns = measuredTurns
      rows.push(row)
      findingsByCase[sample.id] = evidence
      input.onCase?.(row)
    } finally {
      await store.close()
    }
  }
  const summary = summarizeBaseline(rows)
  return {
    format: 1 as const, kind: input.kind, model: input.model, depth: input.depth, configRevision: input.configRevision, rows,
    samples, findings: findingsByCase, excluded, summary, assessment: assessBaseline(summary, input.kind, input.manifest.thresholds),
  }
}

export function gradeBaseline(raw: Awaited<ReturnType<typeof runBaseline>>, manifest: BaselineManifest) {
  if (raw?.format !== 1 || !['live', 'fixture'].includes(raw.kind) || !Array.isArray(raw.rows) ||
      !raw.samples || !raw.findings) throw new Error('无法读取 S3 运行结果')
  const cases = checkedCases(manifest)
  const eligibleCases = [...cases.values()].filter(sample => eligible(sample, raw.kind))
  if (eligibleCases.length !== raw.rows.length) throw new Error('评测清单中的已确认样本与运行记录不一致')
  const rows = raw.rows.map(row => {
    const sample = cases.get(row.caseId)
    if (!sample || !eligible(sample, raw.kind) || sampleIdentity(sample) !== raw.samples[row.caseId]) {
      throw new Error(`评测清单中的样本与运行记录不一致：${row.caseId}`)
    }
    const findings = raw.findings[row.caseId]
    const feedback = readFeedback(sample, findings)
    return {
      ...row, ...scoreFindings(sample, row.status, findings, feedback), humanReviewMs: sample.humanReviewMs ?? null,
    }
  })
  const summary = summarizeBaseline(rows)
  return { ...raw, rows, summary, assessment: assessBaseline(summary, raw.kind, manifest.thresholds) }
}
