/**
 * gate 与 publish。
 *
 * gate 是人闸门：初期打开，让人在面板上勾选哪些发现发出去；稳定后关闭。
 * 但有两类发现即使闸门关闭也一律 held —— 安全类 Important，以及改动规则文件的。
 * 理由是这两类错了的代价不对等：前者可能放过漏洞，后者能让规则被悄悄改掉。
 */
import type { PipelineState, StageFn } from '../core/run.ts'
import { sanitize } from '../core/sanitize.ts'
import type { Finding } from '../core/model.ts'
import { reviewDisposition } from '../core/review-disposition.ts'
import { heldFindingLabel, inlineDeliveryMarker } from '../core/review-comment.ts'
import { reviewIntent, sameReviewIntent } from '../core/review-intent.ts'

export { inlineBody } from '../core/review-comment.ts'

/** record 模式下任何写操作都必须抛这个，避免误发。 */
export class NotEnabled extends Error {
  constructor(what: string) {
    super(`${what} 在只读记录模式下未启用`)
    this.name = 'NotEnabled'
  }
}

export const gate: StageFn = async (state, _deps, preset) => {
  const candidates = state.findings.filter(finding => finding.status === 'verified')
  for (const finding of candidates) {
    // 安全类 Important 与规则改动一律等人，与闸门开关无关。
    if ((finding.category === 'security' && finding.severity === 'important') ||
        finding.category === 'review-config-change') {
      finding.status = 'held'
      state.gateWaiting.push(finding.id)
      continue
    }
    if (preset.gate) state.gateWaiting.push(finding.id)
  }
  return undefined
}

export const publish: StageFn = async (state, deps) => {
  const publishable = state.findings.filter(finding => finding.status === 'verified')

  for (const finding of publishable) {
    // 两类发现即使闸门关闭也一律扣下：安全类 Important，以及改动规则文件的。
    // 这条规则放在 publish 而不是只放在 gate，因为 quick 档不跑 gate 阶段。
    if ((finding.category === 'security' && finding.severity === 'important') ||
        finding.category === 'review-config-change') {
      finding.status = 'held'
      if (!state.gateWaiting.includes(finding.id)) state.gateWaiting.push(finding.id)
      continue
    }
    // 最后一道外泄检查。命中则扣下，不静默丢弃。
    const combined = sanitize(`${finding.defectLocation.path}\n${finding.title}\n${finding.trigger}\n${finding.outcome}`)
    if (!combined.clean) {
      finding.status = 'held'
      if (!state.gateWaiting.includes(finding.id)) state.gateWaiting.push(finding.id)
      state.notes.push(`${finding.id} 命中脱敏规则 ${combined.hits.map(hit => hit.rule).join(',')}，已扣下`)
      continue
    }
    const disposition = reviewDisposition(finding, state.votes)
    if (!disposition) {
      finding.status = 'unverified'
      continue
    }
    finding.status = disposition
    if (!finding.carriedFrom) state.published.push(finding)
  }

  const { mode, pr, repo, headSha, baseSha } = state.run
  if (mode === 'record' || !pr) return undefined
  if (mode === 'block') throw new NotEnabled('平台强制门禁')
  const current = async () => {
    if (deps.signal?.aborted) return false
    const pull = await deps.forge.getPull(repo, pr)
    return !deps.signal?.aborted && pull?.number === pr && pull.headSha === headSha && pull.baseSha === baseSha &&
      pull.isOpen !== false && sameReviewIntent(state.intent, reviewIntent(pull))
  }
  const stale = 'PR 代码或验收依据已变化，等待重审'
  if (!await current()) return stale
  const login = (await deps.forge.publicationLogin?.())?.toLowerCase()
  if (!login) throw new Error('无法确认评审账号，暂停发布')
  const comments = (await deps.forge.listComments(repo, pr)).filter(comment => comment.author.toLowerCase() === login)
  const marker = `<!-- dsh-review-run:${state.run.id} -->`
  const alreadySent = new Set(comments.flatMap(comment => comment.body.trimEnd().split('\n').slice(-2)))
  if (alreadySent.has(marker)) return undefined

  const announced = state.findings.filter(finding => !finding.carriedFrom &&
    (finding.status === 'shown' || finding.status === 'blocking'))
  for (const finding of announced) {
    const { path, startLine } = finding.defectLocation
    const onDiff = state.diff?.hunks.some(hunk =>
      hunk.path === path && startLine >= hunk.newStart && startLine < hunk.newStart + hunk.lines)
    const delivery = inlineDeliveryMarker(finding)
    if (deps.forge.capabilities?.inlineComments === false || !onDiff || alreadySent.has(delivery)) continue
    if (!await current()) return stale
    await deps.forge.postInline(repo, pr, finding, baseSha)
    alreadySent.add(delivery)
  }
  if (!await current()) return stale
  const held = state.findings.filter(finding => finding.status === 'held')
  const body = [
    summaryBody(announced).replace(/<!--/g, '&lt;!--'),
    `评审提交 ${headSha.slice(0, 12)}，目标提交 ${baseSha.slice(0, 12)}。`,
    held.length ? [`${held.length} 项需人工确认，详见评审面板。`, ...held.map(finding => `- ${heldFindingLabel(finding)}`)].join('\n') : '',
    state.overflow || state.skippedPaths.length ? '本轮评审存在未覆盖范围，详见评审面板。' : '',
    state.intent?.hasAcceptanceCriteria ? '' : '缺少可用的验收条件，需求达成情况待确认。',
    state.intent?.taskBasis?.state === 'confirmed'
      ? `工单 ${state.intent.taskBasis.ticket}，确认记录 ${state.intent.taskBasis.confirmation}。相关 PR：${state.intent.taskBasis.relatedPRs.map(n => '#' + n).join('、') || '无'}。` : '',
  ].filter(Boolean).join('\n\n')
  await deps.forge.postSummary(repo, pr, `${sanitize(body).text}\n\n${marker}`)
  return undefined
}

/**
 * 摘要正文的形态：以问题计数开头，逐条给位置与一句话结论。
 * 即使只记录模式也会生成它，因为面板上看到的就是将来评论的形态。
 */
export function summaryBody(findings: readonly Finding[]): string {
  const important = findings.filter(finding => finding.severity === 'important').length
  const nit = findings.filter(finding => finding.severity === 'nit').length
  const preExisting = findings.filter(finding => finding.severity === 'pre-existing').length
  const head = `本次评审发现 ${findings.length} 条问题：${important} 条 Important，${nit} 条 Nit，${preExisting} 条为既有问题。`
  const lines = findings.map(finding =>
    `- \`${finding.defectLocation.path}:${finding.defectLocation.startLine}\` ${finding.title}（触发：${finding.trigger}；结果：${finding.outcome}）`)
  return [head, '', ...lines].join('\n')
}

/**
 * 新一轮推送后，把所在行已被改动的旧发现标为 stale。T2 只标记。
 */
export function markStale(previous: readonly Finding[], changedPaths: readonly string[]): Finding[] {
  const changed = new Set(changedPaths)
  const stale: Finding[] = []
  for (const finding of previous) {
    if (!changed.has(finding.defectLocation.path)) continue
    finding.status = 'stale'
    stale.push(finding)
  }
  return stale
}
