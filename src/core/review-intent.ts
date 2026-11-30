import type { PullDetail } from './ports.ts'
import { sanitize } from './sanitize.ts'

export interface ReviewIntent {
  title: string
  description: string
  hasAcceptanceCriteria: boolean
}

const TITLE_LIMIT = 500
const DESCRIPTION_LIMIT = 4000

/** 初期门禁使用 PR 作者填写的验收依据。工单来源接入后可提供更强的依据。 */
export function reviewIntent(pull: Pick<PullDetail, 'title' | 'description'>): ReviewIntent {
  const title = sanitize(pull.title.trim())
  const description = sanitize(pull.description.replace(/\r\n/g, '\n').trim())
  const usable = title.clean && description.clean &&
    title.text.length <= TITLE_LIMIT && description.text.length <= DESCRIPTION_LIMIT
  return {
    title: title.text.slice(0, TITLE_LIMIT),
    description: description.text.slice(0, DESCRIPTION_LIMIT),
    hasAcceptanceCriteria: usable && hasCriteria(description.text),
  }
}

export function sameReviewIntent(left: ReviewIntent | undefined, right: ReviewIntent): boolean {
  return left?.title === right.title && left.description === right.description &&
    left.hasAcceptanceCriteria === right.hasAcceptanceCriteria
}

function hasCriteria(description: string): boolean {
  const visible = description.replace(/<!--[^]*?(?:-->|$)/g, '')
  let headingLevel = 0
  let fence: string | undefined
  for (const line of visible.split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (marker?.startsWith(fence)) fence = undefined
      continue
    }
    if (marker) {
      fence = marker
      continue
    }
    const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (heading) {
      if (/^(?:验收条件|acceptance criteria)[:：]?$/i.test(heading[2]!)) headingLevel = heading[1]!.length
      else if (headingLevel >= heading[1]!.length) headingLevel = 0
      continue
    }
    if (!headingLevel || /^ {4}|^\t/.test(line)) continue
    const text = line.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, '').replace(/^\[[ xX]\]\s*/, '').trim()
    if (/^(?:TBD|TODO|N\/?A|NONE|待补充|待定|暂无|无)[.!。！]?$/i.test(text)) continue
    if (/[\p{L}\p{N}]/u.test(text)) return true
  }
  return false
}
