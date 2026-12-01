import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { once } from 'node:events'
import { FakeAgentRunner, FakeForge } from '../src/adapters/fakes.ts'
import { buildDeps } from '../src/app/cli.ts'
import { startServer } from '../src/app/http.ts'
import { PreflightService } from '../src/app/preflight.ts'

const checkout = process.argv[2]
if (!checkout) throw Error('Pass the patched mentor SuperAgent checkout as the first argument.')
const scratch = await mkdtemp(join(tmpdir(), 's10-worker-host-'))
const repo = 'acme/widgets'
const token = randomBytes(24).toString('hex')
const deps = buildDeps({ statePath: ':memory:', repoPaths: { [repo]: scratch }, forge: new FakeForge(), runner: new FakeAgentRunner({}) })
const service = new PreflightService(scratch, deps.runner)
try {
  const server = await startServer({ ...deps, port: 0, repoPathFor: () => scratch,
    preflight: { service, clients: [{ name: 'worker', token, repositories: new Set([repo]) }] } })
  try {
    const child = spawn(resolve(checkout, 'node_modules/.bin/vitest'), ['run', 'tests/pr-workflow.spec.ts'], {
      cwd: checkout, stdio: 'inherit', env: { PATH: process.env.PATH, HOME: scratch,
        S10_TEST_PREFLIGHT_CLI: resolve(process.argv[3] ?? join(import.meta.dirname, '../bin/dsh-review.mjs')),
        DSH_REVIEW_URL: new URL(server.url).origin, DSH_REVIEW_PREFLIGHT_TOKEN: token },
    })
    const [code] = await once(child, 'exit')
    process.exitCode = code ?? 1
  } finally { await server.close() }
} finally {
  await service.close()
  await deps.close()
  await rm(scratch, { recursive: true, force: true })
}
