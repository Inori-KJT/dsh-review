// Optional live adapter for the consented, isolated round-five GitCode branches.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { GuardedForge } from '../../src/adapters/guarded-forge.ts'

export async function gitcodeCase(folder, { recheck = false } = {}) {
  const repo = 'Inori-KJT/Review-Test-for-Codex-on-ttdev', author = 'tokenstest-bot'
  const meta = JSON.parse(readFileSync(join(folder, 'prs.json'), 'utf8'))['sa/eligibility']
  const { number: pr, head, base, target, source } = meta
  assert.ok(Number.isSafeInteger(pr) && pr > 0)
  assert.match(target, /^s6-r5\/[0-9]+\/base$/)
  assert.equal(source, target.slice(0, -4) + 'sa/eligibility')
  for (const sha of [head, base]) assert.match(sha, /^[0-9a-f]{40}$/)
  const socket = resolve(folder, '../credentials/cache.sock')
  const record = execFileSync('git', ['credential-cache', '--socket', socket, 'get'], {
    input: 'protocol=https\nhost=gitcode.com\npath=' + repo + '.git\nusername=' + author + '\n\n', encoding: 'utf8' })
  const token = record.match(/^password=(.+)$/m)?.[1]
  assert.ok(token, 'GitCode developer authorization required')
  const forge = GuardedForge.gitCode({ token }, [repo])
  assert.equal((await forge.publicationLogin()).toLowerCase(), author)
  const remote = 'https://gitcode.com/' + repo + '.git'
  const platformPull = async () => {
    const response = await fetch('https://api.gitcode.com/api/v5/repos/' + repo + '/pulls/' + pr, {
      headers: { authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(15000) })
    assert.equal(response.status, 200)
    const row = await response.json()
    assert.equal(row.number, pr)
    assert.equal(row.state, 'open')
    assert.equal(row.user.login, author)
    assert.equal(row.head.repo.full_name, repo)
    assert.equal(row.head.ref, source)
    assert.equal(row.base.repo.full_name, repo)
    assert.equal(row.base.ref, target)
    assert.equal(row.base.sha, base)
    return row
  }
  const checked = await platformPull()
  if (!recheck) assert.equal(checked.head.sha, head, 'Remote head has changed since the fixture was prepared')
  return { repo, pr, head, current: checked.head.sha, base, forge, author, platformPull, source, target,
    prepare(git) {
      git('fetch', '--quiet', '--no-tags', '--', remote, 'refs/heads/' + source, 'refs/heads/' + target)
      git('checkout', '-q', '--detach', head)
      git('merge-base', '--is-ancestor', base, head)
    },
    async push(git, fixed) {
      assert.ok(!recheck, 'Recheck cannot push')
      assert.equal(git('rev-parse', fixed + '^'), head)
      assert.equal(git('diff', '--name-only', head, fixed), 'eligibility.mjs')
      assert.equal((await platformPull()).head.sha, head)
      git('-c', 'credential.helper=', '-c', 'credential.helper=cache --socket ' + socket, '-c', 'credential.useHttpPath=true',
        '-c', 'credential.username=' + author, '-c', 'http.followRedirects=false', 'push', '--porcelain', remote, fixed + ':refs/heads/' + source)
      for (let i = 0; i < 20; i++) {
        if ((await platformPull()).head.sha === fixed) return
        await delay(500)
      }
      throw new Error('GitCode did not report the pushed revision')
    },
  }
}
