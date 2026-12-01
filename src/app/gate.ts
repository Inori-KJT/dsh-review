import { createHash, timingSafeEqual } from 'node:crypto'

import type { ForgePort, PullDetail } from '../core/ports.ts'
import { reviewIntent, sameReviewIntent, taskReference } from '../core/review-intent.ts'
import type { Scheduler } from './scheduler.ts'

export interface GateAccess {
  token: string
  repositories: ReadonlySet<string>
}

interface GateDeps {
  gate?: GateAccess
  forge: Pick<ForgePort, 'getPull'>
  scheduler: Pick<Scheduler, 'gateConclusion'>
}

export const commitSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest()
}

export function authorizedBearer(authorization: string | undefined, token: string): boolean {
  const bearer = /^Bearer ([^\s,]+)$/i.exec(authorization ?? '')?.[1]
  return Boolean(bearer && timingSafeEqual(digest(bearer), digest(token)))
}

function matchesVersion(pull: PullDetail | undefined, pr: number, base: string, head: string): pull is PullDetail {
  return pull?.number === pr && pull.isOpen === true && pull.baseSha === base && pull.headSha === head
}

const denied = (status: number, error: string) => ({ status, body: { allowed: false, error } })

/** 平台提供当前代码和验收依据，评审通过由内部记录推导。 */
export async function readGate(deps: GateDeps, authorization: string | undefined, query: URLSearchParams) {
  const { gate } = deps
  if (!gate?.token) return denied(404, 'gate_disabled')
  if (!authorizedBearer(authorization, gate.token)) return denied(401, 'unauthorized')

  const repo = query.get('repo') ?? ''
  const prText = query.get('pr') ?? ''
  const pr = Number(prText)
  const base = query.get('base') ?? ''
  const head = query.get('head') ?? ''
  if (['repo', 'pr', 'base', 'head'].some(key => query.getAll(key).length !== 1) ||
      !repo || !/^[1-9][0-9]*$/.test(prText) || !Number.isSafeInteger(pr) || !commitSha.test(base) || !commitSha.test(head)) {
    return denied(400, 'invalid_version')
  }
  if (!gate.repositories.has(repo)) return denied(403, 'repository_forbidden')

  return currentGate(deps, repo, pr, base, head)
}

export async function currentGate({ forge, scheduler }: GateDeps, repo: string, pr: number, base: string, head: string) {
  try {
    const before = await forge.getPull(repo, pr)
    if (!matchesVersion(before, pr, base, head)) return denied(409, 'stale_version')
    const intent = reviewIntent(before)
    let result = await scheduler.gateConclusion(repo, pr, base, head, intent)
    const after = await forge.getPull(repo, pr)
    if (!matchesVersion(after, pr, base, head)) return denied(409, 'stale_version')
    if (!sameReviewIntent(intent, reviewIntent(after))) return denied(409, 'stale_requirements')
    // 平台读取可能耗时数秒，同版本也可能在此期间重审或重新裁决。
    if (result.conclusion === 'pass') result = await scheduler.gateConclusion(repo, pr, base, head, intent)
    return { status: 200, body: { repo, pr, base, head, ...result, ...(intent.taskBasis ? { task: taskReference(intent) } : {}), allowed: result.conclusion === 'pass' } }
  } catch {
    return denied(503, 'review_unavailable')
  }
}
