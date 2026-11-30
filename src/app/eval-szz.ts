import type { VcsPort } from '../core/ports.ts'
import { mineCleanCases, type CommitView, type EvalCase } from './eval.ts'

const fixLike = /^(?:fix(?:es|ed)?\b|hotfix\b|revert\b)|修复/i

/** 基础 SZZ。由修复删除的旧行，回查修复前的 blame 和原始行号。 */
export async function mineSzzCases(input: {
  repoPath: string
  vcs: Pick<VcsPort, 'diff' | 'blame' | 'readFileAt'>
  commits: readonly CommitView[]
  fixShas?: readonly string[]
  now: number
}): Promise<{ defects: EvalCase[]; clean: EvalCase[]; fixesExamined: number }> {
  const { repoPath, vcs, commits } = input
  const bySha = new Map(commits.map(commit => [commit.sha, commit]))
  const selected = input.fixShas && new Set(input.fixShas)
  if (selected) {
    for (const sha of selected) if (!bySha.has(sha)) throw new Error(`修复提交不在扫描范围内：${sha}`)
  }

  const defects = new Map<string, EvalCase>()
  const fixPaths = new Set<string>()
  const fixes = commits.filter(commit => commit.parents.length === 1 &&
    (selected ? selected.has(commit.sha) : fixLike.test(commit.subject)))
  for (const fix of fixes) {
    const parent = fix.parents[0]
    const diff = await vcs.diff(repoPath, parent, fix.sha)
    const oldRanges = new Map<string, Array<{ low: number; high: number }>>()
    for (const path of diff.changedFiles) fixPaths.add(path)
    for (const hunk of diff.hunks) {
      if (!hunk.oldLines) continue
      const ranges = oldRanges.get(hunk.path) ?? []
      ranges.push({ low: hunk.oldStart, high: hunk.oldStart + hunk.oldLines - 1 })
      oldRanges.set(hunk.path, ranges)
    }

    for (const [path, ranges] of oldRanges) {
      const old = (await vcs.readFileAt(repoPath, parent, path))?.split('\n') ?? []
      for (const blamed of await vcs.blame(repoPath, parent, path)) {
        if (!ranges.some(range => blamed.line >= range.low && blamed.line <= range.high)) continue
        const text = old[blamed.line - 1]?.trim()
        if (!text || /^(?:\/\/|\/\*|\*|#\s)/.test(text)) continue
        const introduced = bySha.get(blamed.sha)
        if (!introduced || introduced.parents.length !== 1 || !blamed.originLine || !blamed.originPath) continue
        const sample: EvalCase = defects.get(introduced.sha) ?? {
          id: `szz-${introduced.sha.slice(0, 16)}`, source: 'fix', headSha: introduced.sha, baseSha: introduced.parents[0],
          hints: [], fixes: [], evidence: '修复前删除或替换的非注释行归属到此提交',
          needsConfirmation: '确认修复属于同一缺陷，并核对引入提交及标注位置', label: 'candidate',
        }
        const hint = { path: blamed.originPath, line: blamed.originLine }
        if (!sample.hints.some(item => item.path === hint.path && item.line === hint.line)) sample.hints.push(hint)
        if (!sample.fixes!.includes(fix.sha)) sample.fixes!.push(fix.sha)
        defects.set(introduced.sha, sample)
      }
    }
  }

  const clean = mineCleanCases(commits, { now: input.now, limit: commits.length })
    .filter(sample => {
      const commit = bySha.get(sample.headSha)!
      return commit.parents.length === 1 && !fixes.includes(commit) && !defects.has(commit.sha) &&
        !commit.changes.some(change => fixPaths.has(change.path))
    }).slice(0, 20).map(sample => ({ ...sample, label: 'candidate' as const }))
  return { defects: [...defects.values()], clean, fixesExamined: fixes.length }
}
