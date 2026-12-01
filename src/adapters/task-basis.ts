import type { ForgePort } from '../core/ports.ts'
import type { TaskBasis } from '../core/review-intent.ts'
import { sanitize } from '../core/sanitize.ts'

type Confirmed = Extract<TaskBasis, { state: 'confirmed' }>
export type ReadTaskBasis = (repo: string, pr: number, author: string, forge: ForgePort) => Promise<TaskBasis | undefined>

function safeText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max && sanitize(value).clean
}

function isConfirmed(value: Partial<Confirmed>): value is Confirmed {
  const id = (v: unknown) => safeText(v, 240) && /^[\p{L}\p{N}._:@/-]+$/u.test(v)
  return value.state === 'confirmed' && id(value.ticket) && id(value.confirmation) && id(value.confirmedBy) &&
    safeText(value.requirement, 1500) && safeText(value.criteria, 3000) &&
    Array.isArray(value.relatedPRs) && value.relatedPRs.length <= 5 &&
    value.relatedPRs.every(n => Number.isSafeInteger(n) && n > 0) && new Set(value.relatedPRs).size === value.relatedPRs.length
}

/** Only deployment-owned loopback origins may supply task data. PR text never selects a destination. */
export function taskBasisReader(origins: Record<string, string>, platform: string): ReadTaskBasis {
  const endpoints = new Map<string, string>()
  for (const [repo, address] of Object.entries(origins)) {
    const url = new URL(address)
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.origin !== address) {
      throw new Error('taskIntentSources 需要本机 HTTP origin')
    }
    endpoints.set(repo, url.origin)
  }
  return async (repo, pr, author, forge) => {
    const origin = endpoints.get(repo)
    if (!origin) return undefined
    try {
      const url = new URL('/orchestrator/api/review-intent/' + pr, origin)
      url.search = new URLSearchParams({ repo, platform }).toString()
      const response = await fetch(url, { headers: { 'x-orchestrator-request': '1' }, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(3000) })
      if (!response.ok) return { state: 'unavailable' }
      const message = await response.json() as { repo: string; platform: string; pr: number; developerLogin: string; basis: Record<string, unknown> }
      if (message.repo !== repo || message.pr !== pr || message.platform !== platform) return { state: 'unavailable' }
      const basis = message.basis
      if (basis.state === 'unbound') {
        if (!author || !safeText(message.developerLogin, 128)) return { state: 'unavailable' }
        return author.toLowerCase() === message.developerLogin.toLowerCase() ? { state: 'unconfirmed' } : undefined
      }
      if (basis.state === 'conflict' || basis.state === 'unconfirmed') return { state: basis.state }
      if (!isConfirmed(basis) || basis.relatedPRs.includes(pr)) return { state: 'unavailable' }
      const history = []
      for (const number of basis.relatedPRs) {
        const pull = await forge.getPull(repo, number)
        if (pull?.number !== number || !safeText(pull.title, 500) ||
            pull.description.length > 2000 || !sanitize(pull.description).clean) return { state: 'unavailable' }
        history.push({ pr: number, title: pull.title, description: pull.description })
      }
      return { state: 'confirmed', ticket: basis.ticket, confirmation: basis.confirmation, confirmedBy: basis.confirmedBy,
        requirement: basis.requirement, criteria: basis.criteria, relatedPRs: basis.relatedPRs, history }
    } catch { return { state: 'unavailable' } }
  }
}
