import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { GitCli, readCommitViews } from '../src/adapters/git-cli.ts'
import { mineSzzCases } from '../src/app/eval-szz.ts'

const rules = [
  { path: 'fee.js', bad: 'amount - fee', title: 'Fee decreases total' },
  { path: 'quantity.js', bad: 'quantity + 1', title: 'Quantity starts one too high' },
  { path: 'discount.js', bad: 'price + discount', title: 'Discount increases price' },
  { path: 'limit.js', bad: 'value > limit', title: 'Exact limit is not accepted' },
  { path: 'label.js', bad: 'value.trim()', title: 'Fixture intentionally blocks a clean normalization change' },
]

/** 扫码只依赖当前 worktree 和改动路径。第五条故意产生误阻断，检验指标。 */
export function scriptedRunner() {
  let calls = 0
  return {
    async run(request) {
      let items = []
      if (request.role === 'finder' && request.profile === 'correctness') {
        const context = request.prompt.split('\n').find(line => line.startsWith('{"baseSha"'))
        const { paths } = JSON.parse(context)
        for (const rule of rules) {
          if (!paths.includes(rule.path)) continue
          const source = readFileSync(join(request.cwd, rule.path), 'utf8').split('\n')
          const index = source.findIndex(line => line.includes(rule.bad))
          if (index < 0) continue
          items.push({
            title: rule.title, path: rule.path, line: index + 1,
            category: 'correctness', severity: 'important', trigger: 'A representative input',
            outcome: 'The observed expression changes the expected result.', introducedByChange: 'yes', confidence: 'high',
          })
        }
      } else if (request.role === 'verifier') {
        items = (request.findingIds ?? []).map(findingId => ({ findingId, verdict: 'stands', reproducesOnBase: 'no' }))
      }
      return { sessionId: `fixture-${++calls}`, items, usage: { turns: 1, durationMs: 3, tokens: 20 }, ended: 'done' }
    },
  }
}

export async function createS3Fixture() {
  const repoPath = mkdtempSync(join(tmpdir(), 'dsh-review-s3-'))
  let commits = 0
  const out = (...args) => execFileSync('git', ['-C', repoPath, ...args], { encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim()
  function write(path, text) { writeFileSync(join(repoPath, path), text + '\n') }
  function commit(message) {
    out('add', '.')
    const date = `2025-12-${String(++commits).padStart(2, '0')}T00:00:00Z`
    const env = { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }
    execFileSync('git', ['-C', repoPath, '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', message], { env, stdio: 'ignore' })
    return out('rev-parse', 'HEAD')
  }
  const approve = (sample, confirmation) => ({
    ...sample, repoPath, provenance: 'fixture', label: 'confirmed', confirmedBy: 'fixture', confirmation,
  })

  try {
    out('init', '-q')
    out('config', 'user.name', 'S3 fixture')
    out('config', 'user.email', 's3@example.test')
    write('fee.js', 'export const total = (amount, fee) => amount + fee')
    write('quantity.js', 'export const count = quantity => quantity')
    write('discount.js', 'export const apply = (price, discount) => price - discount')
    write('limit.js', 'export const meets = (value, limit) => value >= limit')
    write('label.js', 'export const label = value => value')
    write('version.js', 'export const version = 1')
    const baseSha = commit('Initial utility functions')

    write('fee.js', 'export const total = (amount, fee) => amount - fee')
    const historicalFee = commit('Refactor total calculation')
    write('fee.js', '// Builds an invoice total\n// Value returned in cents\nexport const total = (amount, fee) => amount - fee')
    commit('Document invoice total')
    write('fee.js', '// Builds an invoice total\n// Value returned in cents\nexport const total = (amount, fee) => amount + fee')
    const fixFee = commit('fix: restore fee addition')

    write('quantity.js', 'export const count = quantity => quantity + 1')
    const historicalQuantity = commit('Simplify counter')
    write('quantity.js', 'export const count = quantity => quantity')
    const fixQuantity = commit('fix: restore quantity')

    write('label.js', 'export const label = value => value.trim()')
    const cleanLabel = commit('Normalize label whitespace')
    write('version.js', 'export const version = 2')
    const cleanVersion = commit('Bump data format version')

    write('discount.js', 'export const apply = (price, discount) => price + discount')
    const injectedDiscount = commit('Change discount calculation')
    write('limit.js', 'export const meets = (value, limit) => value > limit')
    const injectedLimit = commit('Change eligibility comparison')

    const mined = await mineSzzCases({
      repoPath, vcs: new GitCli(), commits: readCommitViews(repoPath), fixShas: [fixFee, fixQuantity],
      now: Date.UTC(2026, 10, 30),
    })
    const expected = new Set([historicalFee, historicalQuantity])
    const historical = mined.defects.filter(sample => expected.has(sample.headSha)).map(sample =>
      approve(sample, '脚本创建了缺陷和对应修复，标注由生成器确定'))
    const clean = mined.clean.filter(sample => [cleanLabel, cleanVersion].includes(sample.headSha)).map(sample =>
      approve(sample, '生成器指定的良性语义变更'))
    if (historical.length !== 2 || clean.length !== 2) throw new Error('夹具历史挖掘未找到预期样本')

    return {
      manifest: { cases: [
        ...historical, ...clean,
        approve({ id: 'injected-discount', source: 'injected', baseSha: cleanVersion, headSha: injectedDiscount,
          hints: [{ path: 'discount.js', line: 1 }], evidence: '替换减法为加法', needsConfirmation: '' }, '已知算术突变'),
        approve({ id: 'injected-boundary', source: 'injected', baseSha: injectedDiscount, headSha: injectedLimit,
          hints: [{ path: 'limit.js', line: 1 }], evidence: '将包含边界改为不包含', needsConfirmation: '' }, '已知边界突变'),
      ] },
      repoPath,
      mined: {
        fixesExamined: mined.fixesExamined, historical: historical.length, clean: clean.length, baseSha,
        attributions: historical.map(({ headSha, hints, fixes }) => ({ headSha, hints, fixes })),
      },
      dispose: () => rmSync(repoPath, { recursive: true, force: true }),
    }
  } catch (error) {
    rmSync(repoPath, { recursive: true, force: true })
    throw error
  }
}
