import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { GitCli, readCommitViews } from '../src/adapters/git-cli.ts'
import { mineSzzCases } from '../src/app/eval-szz.ts'
import { gradeBaseline, readBaselineManifest, runBaseline } from '../src/app/run-baseline.ts'
import { createS3Fixture, scriptedRunner } from './s3-fixture.mjs'

const [command, ...args] = process.argv.slice(2)
if (command === 'mine' && args.length > 0) {
  const { values, positionals: [repository, ...fixShas] } = parseArgs({
    args, allowPositionals: true, options: { limit: { type: 'string', default: '400' } },
  })
  const limit = Number(values.limit)
  if (!repository || !Number.isSafeInteger(limit) || limit < 1) throw new Error('需要本地仓库路径及正整数扫描上限')
  const repoPath = resolve(repository)
  const result = await mineSzzCases({
    repoPath, vcs: new GitCli(), commits: readCommitViews(repoPath, limit),
    fixShas: fixShas.length > 0 ? fixShas : undefined, now: Date.now(),
  })
  console.log(JSON.stringify({
    fixesExamined: result.fixesExamined,
    cases: [...result.defects, ...result.clean].map(sample => ({ ...sample, repoPath, provenance: 'repository' })),
  }, null, 2))
} else if (command === 'grade' && args.length === 2) {
  const [rawPath, manifestPath] = args
  const raw = JSON.parse(readFileSync(rawPath, 'utf8'))
  const result = gradeBaseline(raw, readBaselineManifest(manifestPath))
  console.log(JSON.stringify(result, null, 2))
} else if (command === 'fixture' && args.length === 0) {
  const fixture = await createS3Fixture()
  try {
    const result = await runBaseline({
      manifest: fixture.manifest, kind: 'fixture', runner: scriptedRunner(), depth: 'standard',
      model: 'local-scripted-agent', configRevision: 1,
    })
    console.log(JSON.stringify({ ...result, mined: fixture.mined }, null, 2))
  } finally {
    fixture.dispose()
  }
} else {
  console.error([
    '用法：node scripts/s3-baseline.mjs mine <本地仓库> [修复 SHA ...] [--limit 400]',
    '      node scripts/s3-baseline.mjs fixture',
    '      node scripts/s3-baseline.mjs grade <运行结果 JSON> <评测清单 JSON>',
  ].join('\n'))
  process.exitCode = 1
}
