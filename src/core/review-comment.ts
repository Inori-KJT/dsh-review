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
