import assert from 'node:assert/strict'
import { execFileSync, execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync, mkdirSync, chmodSync, utimesSync, existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { buildDeps } from '../src/app/cli.ts'
import { startServer } from '../src/app/http.ts'
import { FakeAgentRunner, FakeForge, sampleFinding } from '../src/adapters/fakes.ts'

test('S10-W1 自审未推送提交、隔离作者目录、并发去重、按分支限次并只向原调用者交付', async t => {
  const root = mkdtempSync(join(tmpdir(), 's10-author-'))
  t.after(() => rmSync(root, { recursive:true,force:true }))
  const repo = 'fixture/billing'
  const checkout = join(root,'billing')
  const git = (...args: string[]) => execFileSync('git', args, { cwd:checkout,encoding:'utf8' }).trim()
  execFileSync('git',['init','-q','-b','topic',checkout])
  const commit = (code: string) => {
    writeFileSync(join(checkout,'price.js'),code)
    git('add','price.js')
    git('-c','user.name=S10','-c','user.email=s10@invalid','commit','-qm','threshold')
    return git('rev-parse','HEAD')
  }
  const base = commit('export const eligible = amount => amount >= 10\n')
  const head = commit('export const eligible = amount => amount > 10\n')
  writeFileSync(join(checkout,'price.js'),'staged work\n')
  git('add','price.js')
  writeFileSync(join(checkout,'price.js'),'unstaged work\n')
  writeFileSync(join(checkout,'local.txt'),'private draft\n')
  const snapshot = () => [git('show-ref'),git('worktree','list','--porcelain'),git('remote','-v'),
    readFileSync(join(checkout,'.git/index')).toString('hex'),git('diff','--cached'),git('diff'),
    readFileSync(join(checkout,'local.txt'),'utf8'),readdirSync(checkout).sort()]
  const original = snapshot()
  let platformCalls = 0
  const forge = new Proxy(new FakeForge(), {get() { platformCalls++; throw Error('preflight touched platform') }})
  const runner = new FakeAgentRunner({ finders: { correctness:[sampleFinding({ path:'price.js',line:1,
    title:'Exact threshold is rejected',trigger:'amount equals 10',outcome:'eligible returns false',
    evidence:[{path:'price.js',startLine:1,endLine:1}] })] } })
  const calls: string[] = []
  const deps = buildDeps({ statePath:join(root,'formal.sqlite'),repoPaths:{[repo]:checkout},forge,runner:{
    async run(request) {
      calls.push(request.role)
      assert.ok(!request.cwd.startsWith(checkout))
      assert.match(readFileSync(join(request.cwd,'price.js'),'utf8'),/amount > 10/)
      return runner.run(request)
    },
  } })
  const { PreflightService } = await import('../src/app/preflight.ts')
  let now = Date.now()
  const service = new PreflightService(root, deps.runner, () => now)
  const credentials = [
    {name:'author',token:'fixture-author',repositories:new Set([repo])},
    {name:'other',token:'fixture-other',repositories:new Set([repo])},
  ]
  const server = await startServer({ ...deps,port:0,repoPathFor:() => checkout,
    preflight: { service, clients:credentials } })
  t.after(async () => { await server.close(); await service.close(); await deps.close() })
  const origin = new URL(server.url).origin
  const script = join(import.meta.dirname,'../bin/dsh-review.mjs')
  const cli = async () => JSON.parse((await promisify(execFile)(process.execPath,
    [script,'preflight','--repo',repo,'--base',base],{cwd:checkout,env:{...process.env,
      DSH_REVIEW_URL:origin,DSH_REVIEW_PREFLIGHT_TOKEN:'fixture-author'}})).stdout)
  const [first, repeat] = await Promise.all([cli(),cli()])
  assert.equal(first.id, repeat.id)
  assert.equal(first.state,'completed')
  assert.equal(first.findings[0].title,'Exact threshold is rejected')
  assert.equal(first.base,base)
  assert.equal(first.head,head)
  assert.deepEqual(calls,['finder','verifier'])
  assert.deepEqual(snapshot(),original)
  const receipt = origin + '/review/api/preflight/' + first.id
  assert.equal((await fetch(receipt,{headers:{authorization:'Bearer fixture-other'}})).status,404)
  assert.equal((await fetch(receipt)).status,401)
  const second = commit('export const eligible = amount => amount > 10 // second\n')
  assert.equal((await cli()).head,second)
  commit('export const eligible = amount => amount > 10 // third\n')
  await assert.rejects(cli(),/429.*rate_limited/)
  now += 3600000
  assert.equal((await cli()).state,'completed')
  assert.equal((await deps.store.listRuns()).length,0)
  assert.equal(platformCalls,0)
  console.log(JSON.stringify({case:'S10-W1',unpublished:git('remote')==='',distinctHeads:3,
    modelSessions:calls.length,sameReceipt:true,formalRuns:0,platformCalls}))
})

test('S10-W1 无效提交包不占额度；保留失败与脱敏结果；重启后沿用额度和调用方身份', async () => {
  const { PreflightService } = await import('../src/app/preflight.ts')
  const folder = mkdtempSync(join(tmpdir(), 's10-restart-'))
  const repo = 'fixture/s10'
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder, encoding: 'utf8' }).trim()
  git('init','-q','-b','topic')
  const commit = (message: string) => {
    writeFileSync(join(folder,'file.js'),message)
    git('add','file.js')
    git('-c','user.name=S10','-c','user.email=s10@invalid','commit','-qm',message)
    return git('rev-parse','HEAD')
  }
  const base = commit('base')
  let head = commit('one')
  const file = join(folder, 'input.bundle')
  const bundle = (ref = 'topic') => {
    rmSync(file,{force:true})
    git('bundle','create',file,ref)
    return readFileSync(file)
  }
  let calls = 0
  let outOfBudget = false
  const secret = 'ghp_' + 'a'.repeat(38)
  const runner = new FakeAgentRunner({budgetOut:() => outOfBudget,finders:{correctness:[sampleFinding({title:secret,path:'file.js',line:1})]}})
  const deps = buildDeps({statePath:':memory:',repoPaths:{[repo]:folder},forge:new FakeForge(),runner:{
    async run(request) {
      if (++calls === 1) throw Error('model unavailable')
      return runner.run(request)
    },
  }})
  const author = {name:'SA',token:'test-owner',repositories:new Set([repo])}
  const stranger = {name:'person',token:'test-other',repositories:new Set([repo])}
  const start = async () => {
    const service = new PreflightService(folder,deps.runner)
    const server = await startServer({...deps,port:0,repoPathFor:() => folder,preflight:{service,clients:[author,stranger]}})
    return { origin:new URL(server.url).origin, async close() { await server.close(); await service.close() } }
  }
  let host = await start()
  const submit = (data: Buffer | string, query = {}, token = author.token, mime = 'application/x-git-bundle') =>
    fetch(host.origin + '/review/api/preflight?' + new URLSearchParams({repo,branch:'topic',base,head,...query}),
      {method:'POST',headers:{authorization:'Bearer '+token,'content-type':mime},body:typeof data === 'string' ? data : new Uint8Array(data)})
  async function finished(id: string) {
    for (let i=0;i<100;i++) {
      const r = await fetch(host.origin + '/review/api/preflight/'+id,{headers:{authorization:'Bearer '+author.token}})
      if (r.status !== 202) {
        assert.equal(r.status,200)
        return await r.json() as {state:string;findings?: {status:string}[];partial?:boolean}
      }
      await delay(20)
    }
    throw Error('preflight not finished')
  }
  try {
    const bytes = bundle('refs/heads/topic')
    assert.equal((await submit(bytes,{},'wrong')).status,401)
    assert.equal((await submit(bytes,{repo:'fixture/wrong'})).status,403)
    assert.equal((await submit(JSON.stringify({path:folder}),{},author.token,'application/json')).status,415)
    assert.equal((await submit(bytes,{repoPath:folder})).status,400)
    assert.equal((await submit(Buffer.alloc(0))).status,400)
    assert.equal((await submit('not a bundle')).status,422)
    assert.equal((await submit(bytes,{head:base})).status,422)
    assert.equal((await submit(bytes,{branch:'elsewhere'})).status,422)
    assert.equal((await submit(bytes,{base:'a'.repeat(40)})).status,422)
    assert.equal((await submit(bundle(base+'..topic'))).status,422)
    assert.equal(calls,0)
    const first = await (await submit(bytes)).json() as {id:string}
    const failed = await finished(first.id)
    assert.equal(failed.state,'failed')
    assert.equal(failed.findings,undefined)
    await host.close()
    host = await start()
    const reused = await (await submit(bytes)).json() as { id:string;reused:boolean }
    assert.equal(reused.id,first.id)
    assert.equal(reused.reused,true)
    assert.equal(calls,1)
    assert.equal((await submit(bytes,{},stranger.token)).status,409)
    head = commit('two')
    const second = await (await submit(bundle('refs/heads/topic'))).json() as {id:string}
    const held = await finished(second.id)
    assert.equal(held.state,'completed')
    assert.equal(held.findings?.[0].status,'held')
    assert.ok(!JSON.stringify(held).includes(secret))
    head = commit('three')
    const limited = await submit(bundle('refs/heads/topic'), {}, stranger.token)
    assert.equal(limited.status,429)
    assert.ok(Number(limited.headers.get('retry-after')) > 0)
    outOfBudget = true
    git('branch','another')
    const independent = await submit(bundle('refs/heads/another'),{branch:'another'})
    assert.ok(independent.ok)
    assert.equal((await finished(((await independent.json()) as {id:string}).id)).partial,true)
    assert.deepEqual(readdirSync(join(folder,'preflight','work')),[])
  } finally {
    await host.close()
    await deps.close()
    rmSync(folder,{recursive:true,force:true})
  }
})

test('S10-W1 宿主中断后的旧回执到期且不重跑，遗留只读目录可回收', async () => {
  const { PreflightService } = await import('../src/app/preflight.ts')
  const folder = mkdtempSync(join(tmpdir(), 's10-crash-'))
  let now = Date.now()
  const runner = new FakeAgentRunner()
  const client = { name: 'worker', token: 'test-token', repositories: new Set(['acme/widgets']) }
  const open = () => new PreflightService(folder, runner, () => now)
  const seed = open()
  await seed.close()
  const db = new DatabaseSync(join(folder, 'preflight', 'receipts.sqlite'))
  db.prepare('INSERT INTO receipts(id,owner,repo,branch,base,head,created,state) VALUES(?,?,?,?,?,?,?,?)')
    .run('old-job', client.name, 'acme/widgets', 'topic', 'a'.repeat(40), 'b'.repeat(40), now, 'pending')
  db.close()
  const orphan = join(folder, 'preflight', 'work', 'job-orphan')
  mkdirSync(join(orphan, 'tree'), { recursive:true })
  writeFileSync(join(orphan, 'tree', 'file'), 'old checkout')
  chmodSync(join(orphan, 'tree'), 0o555)
  utimesSync(orphan, 1, 1)
  const service = open()
  try {
    assert.equal(existsSync(orphan), false)
    assert.equal(service.read('old-job', client).status, 202)
    now += 12 * 60_000
    assert.equal(service.read('old-job', client).body.state, 'interrupted')
    assert.equal(runner.calls.length, 0)
  } finally {
    await service.close()
    rmSync(folder, { recursive:true, force:true })
  }
})
