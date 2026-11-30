import type { Finding } from './model.ts'
import { sanitize } from './sanitize.ts'

export function inlineMarker(finding: Finding): string {
  return `<!-- dsh-review:${finding.fingerprint} v${finding.fingerprintVersion} -->`
}

export function inlineDeliveryMarker(finding: Finding): string {
  return `<!-- dsh-review-finding:${finding.runId}:${finding.fingerprint} -->`
}

export function inlineBody(finding: Finding): string {
  const body = `${finding.title}\n\n触发条件：${finding.trigger}\n错误结果：${finding.outcome}`
  return `${sanitize(body).text.replace(/<!--/g, '&lt;!--')}\n\n${inlineDeliveryMarker(finding)}\n${inlineMarker(finding)}`
}

/** PR 可看到待确认事项的编号和原因，具体内容由操作员在面板查阅。 */
export function heldFindingLabel(finding: Finding): string {
  const reference = finding.fingerprint.slice(0, 12)
  if (finding.category === 'review-config-change') return `修改评审规则（${reference}）`
  if (finding.category === 'security') return `安全发现待核对（${reference}）`
  return `内容需人工核对（${reference}）`
}
