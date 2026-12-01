import type { PullDetail } from './ports.ts'
import { sanitize } from './sanitize.ts'

export type TaskBasis =
  | { state: 'unavailable' | 'unconfirmed' | 'conflict' }
  | { state: 'confirmed'; ticket: string; confirmation: string; confirmedBy: string; requirement: string;
      criteria: string; relatedPRs: number[]; history?: { pr: number; title: string; description: string }[] }

export interface ReviewIntent {
  title: string
  description: string
  taskBasis?: TaskBasis
  hasAcceptanceCriteria: boolean
}

const TITLE_LIMIT = 500
const DESCRIPTION_LIMIT = 4000

/** PR 的验收段和获授权工单同时存在时，差异留给人确认。 */
export function reviewIntent(pull: Pick<PullDetail, 'title' | 'description' | 'taskBasis'>): ReviewIntent {
  const title = sanitize(pull.title.trim())
  const description = sanitize(pull.description.replace(/\r\n/g, '\n').trim())
  const usable = title.clean && description.clean &&
    title.text.length <= TITLE_LIMIT && description.text.length <= DESCRIPTION_LIMIT
  const taskBasis = pull.taskBasis
  const prCriteria = criteriaSection(description.text)
  const taskCriteria = taskBasis?.state === 'confirmed' ? criteriaSection('## 验收条件\n' + taskBasis.criteria) : undefined
  return {
    ...(taskBasis ? { taskBasis } : {}),
    title: title.text.slice(0, TITLE_LIMIT),
    description: description.text.slice(0, DESCRIPTION_LIMIT),
    hasAcceptanceCriteria: usable && (taskBasis ? taskCriteria?.usable === true && (!prCriteria.body || prCriteria.body === taskCriteria.body) : prCriteria.usable),
  }
}

export function sameReviewIntent(left: ReviewIntent | undefined, right: ReviewIntent): boolean {
  return left?.title === right.title && left.description === right.description &&
    left.hasAcceptanceCriteria === right.hasAcceptanceCriteria &&
    JSON.stringify(left.taskBasis) === JSON.stringify(right.taskBasis)
}

/** Compare the entire acceptance section, including literal code. Ignore unrelated PR sections. */
function criteriaSection(description: string): { usable: boolean; body: string } {
  const lines: string[] = []
  let usable = false
  let headingLevel = 0
  let fence: string | undefined
  for (const line of description.replace(/<!--[^]*?(?:-->|$)/g, '').split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence || marker) {
      if (headingLevel) lines.push(line)
      if (!fence) fence = marker
      else if (marker?.startsWith(fence)) fence = undefined
      continue
    }
    const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (heading) {
      if (/^(?:验收条件|acceptance criteria)[:：]?$/i.test(heading[2]!)) {
        headingLevel = heading[1]!.length
        continue
      }
      if (heading[1]!.length <= headingLevel) headingLevel = 0
    }
    if (!headingLevel) continue
    lines.push(line)
    if (/^ {4}|^\t/.test(line)) continue
    const text = line.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, '').replace(/^\[[ xX]\]\s*/, '').trim()
    if (text && !/^(?:TBD|TODO|N\/?A|NONE|待补充|待定|暂无|无)[.!。！]?$/i.test(text) && /[\p{L}\p{N}]/u.test(text)) usable = true
  }
  return { usable, body: lines.join('\n').trim() }
}

export function taskReference(intent: ReviewIntent) {
  const basis = intent.taskBasis
  if (!basis) return undefined
  if (basis.state !== 'confirmed') return { state: basis.state }
  return { state: intent.hasAcceptanceCriteria ? 'confirmed' : 'needs_confirmation', ticket: basis.ticket,
    confirmation: basis.confirmation, confirmedBy: basis.confirmedBy, relatedPRs: basis.relatedPRs }
}
