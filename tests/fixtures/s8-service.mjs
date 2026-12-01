// Disposable PR with a deliberate equality regression. The platform and reviewer are test doubles.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FakeAgentRunner, FakeForge, sampleFinding } from '../../src/adapters/fakes.ts'
import { buildDeps } from '../../src/app/cli.ts'
import { startServer } from '../../src/app/http.ts'

const dir = mkdtempSync(join(tmpdir(), 's8-repo-'))
const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
git('init', '-q')
function commit(operator) {
  writeFileSync(join(dir, 'threshold.js'), 'export const eligible = amount => amount ' + operator + ' 10\n')
  if (operator === '>' && process.argv.includes('--panel')) {
    writeFileSync(join(dir, 'REVIEW.md'), 'Review the exact threshold.\n')
    git('add', 'REVIEW.md')
  }
  git('add', 'threshold.js')
  git('-c', 'user.name=S8', '-c', 'user.email=s8@invalid', 'commit', '-qm', operator)
  return git('rev-parse', 'HEAD')
}
const repo = 'fixture/s8'
const base = commit('>=')
const head = commit('>')
const forge = new FakeForge({ details: { 1: { number: 1, isOpen: true, author: 'fixture', updatedAt: '',
  baseSha: base, headSha: head, title: 'Threshold', description: '## Acceptance Criteria\n- Include the exact minimum.' } } })
const runner = new FakeAgentRunner({ finders: { correctness: [sampleFinding({ path: 'threshold.js', line: 1,
  title: 'Exact minimum is rejected', trigger: 'amount equals 10', outcome: 'eligible returns false',
  evidence: [{ path: 'threshold.js', startLine: 1, endLine: 1 }] })] } })
const deps = buildDeps({ statePath: join(dir, 'review.sqlite'), repoPaths: { [repo]: dir }, forge, runner })
const access = token => ({ token, repositories: new Set([repo]) })
const server = await startServer({ ...deps, repositories: [repo], port: 0, operatorToken: 'fixture-operator',
  startAccess: access('fixture-start'), findingsAccess: access('fixture-reader'), repoPathFor: () => dir })
console.log(JSON.stringify({ origin: new URL(server.url).origin, repo, head, pr: 1 }))
process.stdin.resume()
process.stdin.on('end', async () => {
  await server.close()
  await deps.close()
  rmSync(dir, { recursive: true, force: true })
})
