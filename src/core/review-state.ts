import type { Finding, ReviewConclusion, Run, Vote } from './model.ts'
import { reviewDisposition } from './review-disposition.ts'
import { MAX_ROUNDS } from './invariants.ts'

export function blockingState(finding: Finding, votes: readonly Vote[] = []): Finding['carriedStatus'] {
  if (finding.status === 'held' || finding.status === 'awaiting_adjudication' || finding.status === 'blocking') {
    return finding.status
  }
  if (finding.status === 'stale') return finding.carriedStatus ?? 'blocking'
  return reviewDisposition(finding, votes) === 'blocking' ? 'blocking' : undefined
}

export function reviewConclusion(run: Run | undefined, findings: readonly Finding[], votes: readonly Vote[] = []): ReviewConclusion {
  if (!run) return 'missing'
  if (run.status === 'failed') return 'review_failed'
  if (run.status === 'needs_human' || run.status === 'circuit_open' || run.status === 'partial') return 'needs_human'
  if (run.status !== 'done') return 'missing'
  if (run.partial && !run.partialDecision) return 'needs_human'
  const blockers = findings.map(finding => blockingState(finding, votes))
  if (blockers.includes('held') || blockers.includes('awaiting_adjudication')) return 'needs_human'
  if (blockers.includes('blocking')) {
    return run.trigger === 'bot_fix_push' && run.round >= MAX_ROUNDS ? 'needs_human' : 'needs_fix'
  }
  return 'pass'
}
