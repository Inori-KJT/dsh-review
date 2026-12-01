// Recheck S6's public PRs with an installed candidate and read-only snapshots of the original reviews.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const [evidence, installation] = process.argv.slice(2)
if (!evidence || !installation) throw Error('Pass the round5-live directory and installed dsh-review directory.')
const installed = path => import(pathToFileURL(resolve(installation, 'dist/src', path)).href)
const { GitCodeForge } = await installed('adapters/gitcode-forge.js')
const { SqliteStore } = await installed('adapters/sqlite-store.js')
const { GitCli } = await installed('adapters/git-cli.js')
const { Scheduler } = await installed('app/scheduler.js')
const { stageTable } = await installed('stages/index.js')
const { startServer } = await installed('app/http.js')
const subprocess = promisify(execFile)
const scratch = await mkdtemp(join(tmpdir(), 's5-gitcode-readback-'))
const repo = 'Inori-KJT/Review-Test-for-Codex-on-ttdev'
const base = '394c579314d2dcc0c7ef9001f5c9c9ec26bc7327'
const cases = [
  { pr: 11, database: 'human.sqlite', head: 'efa6a61602227c469b13d506ca21ede0efc26c4e' },
  { pr: 12, database: 'dr.sqlite', head: '26626518e5992042763d0ca97a0d269ee0ed1153', oldHead: '21656c0cc3f6b4e5378ef9ee3bd472861a3869ea' },
]

try {
  for (const { pr, database, head, oldHead } of cases) {
    const snapshot = join(scratch, database)
    const source = new DatabaseSync(join(evidence, database), { readOnly: true })
    try { await backup(source, snapshot) } finally { source.close() }
    const store = new SqliteStore(snapshot)
    // Only a public GET is needed. The adapter's credential placeholder is never sent.
    const forge = new GitCodeForge({ token: 'public-read', fetchImpl(url, options) {
      assert.equal(options.method, 'GET')
      assert.equal(String(url), 'https://api.gitcode.com/api/v5/repos/' + repo + '/pulls/' + pr)
      return fetch(url, { redirect: 'error', cache: 'no-store', signal: options.signal })
    } })
    const scheduler = new Scheduler({ store, table: stageTable, deps: { forge, vcs: new GitCli() } })
    const token = randomUUID()
    let server
    try {
      server = await startServer({ store, scheduler, forge, gate: { token, repositories: new Set([repo]) },
        operatorToken: randomUUID(), port: 0, repoPathFor: () => scratch })
      const origin = new URL(server.url).origin
      const check = async (sha, expectedExit, expectMessage) => {
        let code = 0, message
        try {
          const result = await subprocess(process.execPath, [resolve(installation, 'scripts/check-review-gate.mjs'),
            origin, repo, String(pr), base, sha], { env: { DSH_REVIEW_GATE_TOKEN: token } })
          message = result.stdout.trim()
        } catch (error) { code = error.code; message = String(error.stderr ?? '').trim() }
        assert.equal(code, expectedExit, message)
        assert.match(message, expectMessage)
        console.log(JSON.stringify({ pr, base, head: sha, code, message }))
      }
      await check(head, 0, /当前版本评审通过/)
      if (oldHead) await check(oldHead, 1, /HTTP 409/)
      await server.close()
      server = undefined
      await check(head, 1, /无法实时读取评审结论/)
    } finally { await server?.close(); await store.close() }
  }
} finally { await rm(scratch, { recursive: true, force: true }) }
