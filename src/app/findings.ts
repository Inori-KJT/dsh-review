import type { Finding } from '../core/model.ts'
import type { ForgePort, StorePort } from '../core/ports.ts'
import { reviewIntent, sameReviewIntent, taskReference } from '../core/review-intent.ts'
import { sanitize } from '../core/sanitize.ts'
import { authorizedBearer, commitSha, type GateAccess } from './gate.ts'
import type { Scheduler } from './scheduler.ts'

interface FindingsDeps {
  findingsAccess?: GateAccess
  forge: Pick<ForgePort, 'getPull'>
  scheduler: Pick<Scheduler, 'workerReview'>
  store: Pick<StorePort, 'currentRun'>
}

export function workerFinding(finding: Finding) {
  const reference = { id: finding.id, status: finding.status }
  if (finding.status !== 'shown' && finding.status !== 'blocking') return reference
  const { path, startLine, endLine } = finding.defectLocation
  const evidence = finding.causalEvidence.map(item => ({ path: item.path, startLine: item.startLine, endLine: item.endLine }))
  const fields = [path, finding.title, finding.trigger, finding.outcome, ...evidence.map(item => item.path)]
  if (fields.some(text => !sanitize(text).clean)) return { ...reference, status: 'held' }
  return { ...reference, deliveryKey: `${finding.fingerprintVersion}:${finding.fingerprint}`, severity: finding.severity, title: finding.title, trigger: finding.trigger,
    outcome: finding.outcome, location: { path, startLine, endLine }, evidence }
}

export async function readFindings(deps: FindingsDeps, authorization: string | undefined, query: URLSearchParams) {
  const { findingsAccess, forge, scheduler } = deps
  const error = (status: number, reason: string) => ({ status, body: { error: reason } })
  if (!findingsAccess?.token) return error(404, 'findings_disabled')
  if (!authorizedBearer(authorization, findingsAccess.token)) return error(401, 'unauthorized')
  const repo = query.get('repo') ?? ''
  const head = query.get('head') ?? ''
  const number = query.get('pr') ?? ''
  const pr = Number(number)
  if (['repo', 'pr', 'head'].some(key => query.getAll(key).length !== 1) ||
      !repo || !commitSha.test(head) || !/^[1-9][0-9]*$/.test(number) || !Number.isSafeInteger(pr)) {
    return error(400, 'invalid_version')
  }
  if (!findingsAccess.repositories.has(repo)) return error(403, 'repository_forbidden')
  try {
    const before = await forge.getPull(repo, pr)
    if (!before || before.number !== pr || before.isOpen !== true || before.headSha !== head ||
        !commitSha.test(before.baseSha)) return error(409, 'stale_version')
    const base = before.baseSha
    const intent = reviewIntent(before)
    const observed = await deps.store.currentRun(repo, pr)
    const after = await forge.getPull(repo, pr)
    if (!after || after.number !== pr || after.isOpen !== true || after.headSha !== head || after.baseSha !== base) {
      return error(409, 'stale_version')
    }
    if (!sameReviewIntent(intent, reviewIntent(after))) {
      return error(409, 'stale_requirements')
    }
    const result = await scheduler.workerReview(repo, pr, base, head, intent, observed?.id)
    if (result.state === 'stale_requirements' || result.state === 'stale_review') return error(409, result.state)
    if (result.state === 'pending') return { status: 202, body: { state: 'pending' } }
    if (result.state === 'unavailable') return { status: 409, body: { error: 'review_not_ready', runStatus: result.runStatus } }
    const findings = result.findings.filter(item => !['candidate', 'verified', 'rejected', 'unverified'].includes(item.status))
      .map(workerFinding)
    return { status: 200, body: { repo, pr, base, head, runId: result.runId, mode: result.mode, partial: result.partial, task: taskReference(intent), findings } }
  } catch {
    return error(503, 'review_unavailable')
  }
}
