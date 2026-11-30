import type { Finding, Vote } from './model.ts'

export function voteTally(findingId: string, votes: readonly Vote[]): { stands: number; vetoed: boolean } {
  const stands = new Set<string>()
  let vetoed = false
  for (const vote of votes) {
    if (vote.findingId !== findingId) continue
    if (vote.verdict === 'stands') stands.add(vote.verifierSessionId)
    if (vote.verdict === 'rejected') vetoed = true
  }
  return { stands: stands.size, vetoed }
}

/** 由核实证据推导展示级别。held 继续沿用独立的人工闸门。 */
export function reviewDisposition(finding: Finding, votes: readonly Vote[]): 'shown' | 'blocking' | undefined {
  if (finding.status === 'shown' || finding.status === 'blocking') return finding.status
  if (finding.status !== 'verified' && finding.status !== 'published') return undefined
  const { stands, vetoed } = voteTally(finding.id, votes)
  if (vetoed || stands === 0) return undefined
  return finding.severity === 'important' && stands >= 2 ? 'blocking' : 'shown'
}
