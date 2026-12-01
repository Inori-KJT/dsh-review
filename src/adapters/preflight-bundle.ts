import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { isolatedGitEnv } from './git-cli.ts'

export const bundleLimit = 32 * 1024 * 1024
const exec = promisify(execFile)

/** Import a self-contained bundle. Never install its refs, consult a remote or use an author path. */
export async function importBundle(directory: string, branch: string, base: string, head: string) {
  const bare = join(directory, 'objects.git')
  const bundle = join(directory, 'input.bundle')
  const git = async (args: string[], cwd = bare) => (await exec('git', ['--no-replace-objects', ...args], {
    cwd, env: isolatedGitEnv(), timeout: 60_000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8',
  })).stdout
  const ref = 'refs/heads/' + branch
  await git(['check-ref-format', ref], directory)
  await git(['init', '-q', '--bare', '--template=', '--object-format=' + (head.length === 64 ? 'sha256' : 'sha1'), bare], directory)
  if ((await git(['bundle', 'list-heads', bundle])).trimEnd() !== head + ' ' + ref) throw Error('bundle_ref_mismatch')
  await git(['bundle', 'verify', bundle])
  await git(['-c','transfer.fsckObjects=true','bundle','unbundle',bundle])
  for (const commit of [base, head]) {
    if ((await git(['cat-file', '-t', commit])).trim() !== 'commit') throw Error('missing_commit')
    // A short pack may expand to a much larger checkout, including repeated references to one blob.
    const entries = (await git(['ls-tree','-lrz',commit])).split('\0').filter(Boolean)
    let bytes = 0
    for (const entry of entries) {
      const size = /^[0-7]+ \w+ [a-f0-9]+\s+([0-9]+|-)\t/.exec(entry)?.[1]
      if (!size) throw Error('invalid_tree')
      if (size !== '-') bytes += Number(size)
    }
    if (entries.length > 50000 || bytes > 256 * 1024 * 1024) throw Error('checkout_too_large')
  }
  await git(['merge-base', '--is-ancestor', base, head])
  await git(['fsck', '--strict', '--no-reflogs', '--no-dangling', head])
  return bare
}
