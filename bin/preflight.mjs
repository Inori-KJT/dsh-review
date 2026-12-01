import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { request } from './client.mjs'

const credential = 'DSH_REVIEW_PREFLIGHT_TOKEN'
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const receipt = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const git = async args => (await promisify(execFile)('git', ['--no-replace-objects',...args], {
  env:{ ...process.env,GIT_OPTIONAL_LOCKS:'0' }, timeout:120000, maxBuffer:1024*1024,
})).stdout.trim()

async function submit(repo, baseRef) {
  let branch, base, head
  try {
    const ref = await git(['symbolic-ref','--quiet','HEAD'])
    if (!ref.startsWith('refs/heads/')) throw Error('not a branch')
    branch = ref.slice('refs/heads/'.length)
    base = await git(['rev-parse','--verify','--end-of-options',baseRef+'^{commit}'])
    head = await git(['rev-parse','--verify',ref+'^{commit}'])
    await git(['merge-base','--is-ancestor',base,head])
  } catch { throw Error('需要本地命名分支，且 --base 必须是该分支可达的提交') }
  const dir = await mkdtemp(join(tmpdir(),'dsh-preflight-upload-'))
  try {
    const file = join(dir,'review.bundle')
    try { await git(['bundle','create',file,'refs/heads/'+branch]) }
    catch { throw Error('无法打包已提交的分支，请检查本地 Git 对象') }
    if ((await stat(file)).size > 32 * 1024 * 1024) throw Error('bundle_too_large (32 MiB)')
    const result = await request('preflight',{method:'POST',params:{repo,branch,base,head},credential,body:await readFile(file)})
    if (result.repo !== repo || result.branch !== branch || result.base !== base || result.head !== head) throw Error('Invalid preflight target')
    return result
  } finally { await rm(dir,{recursive:true,force:true}) }
}

export async function preflight({repo,base,id}) {
  if (!process.env[credential]) throw Error('Missing '+credential)
  if (id ? !receipt.test(id) || repo || base : !repo || !base) throw Error('Use --repo and --base, or --id RECEIPT')
  const lookup = key => request('preflight/'+key,{credential})
  let result = id ? await lookup(id) : await submit(repo,base)
  const key = result.id
  if (!receipt.test(key) || (id && id !== key)) throw Error('Invalid preflight receipt')
  const target = result
  const reused = result.reused
  const until = Date.now() + 13 * 60_000
  if (result.state === 'pending') console.error('自审已受理，可用 dsh-review preflight --id '+key+' 重读')
  while (result.state === 'pending' && Date.now() < until) {
    await delay(1000)
    result = await lookup(key)
  }
  if (result.id !== key || ['repo','branch','base','head'].some(field => result[field] !== target[field]) ||
      !sha.test(result.head) || !sha.test(result.base) || result.advisory !== true ||
      !['completed','pending','interrupted','failed'].includes(result.state) ||
      (result.state === 'completed' && (!Array.isArray(result.findings) || typeof result.partial !== 'boolean'))) {
    throw Error('Invalid preflight result')
  }
  return {...result,...(reused === undefined ? {} : {reused})}
}
