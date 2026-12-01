// DSH test plugin. The two stores, native SA delivery, DSH session and Git worktree are real.
// The local pull and deterministic boundary reviewer implement the fixture side of this test.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { FakeForge, FakeAgentRunner, sampleFinding } from '../../src/adapters/fakes.ts'
import { SqliteStore } from '../../src/adapters/sqlite-store.ts'
import { GitCli } from '../../src/adapters/git-cli.ts'
import { Scheduler } from '../../src/app/scheduler.ts'
import { startServer } from '../../src/app/http.ts'
import { stageTable } from '../../src/stages/index.ts'
import { reviewIntent } from '../../src/core/review-intent.ts'

export const name = 's6-worker-repair'
export const inject = ['agents', 'sessionController', 'sessionPersistence', 'workspaceRegistry']
const file = 'eligibility.mjs'
const repo = 'fixture/checkout', pr = 42
const original = 'export function qualifies(amount, minimum) {\n  return minimum <= amount\n}\n'
const broken = original.replace('minimum <= amount', 'amount > minimum')
const allowedSource = /^export function qualifies\(amount, minimum\) \{\n  return (?:amount|minimum) (?:>=|<=|>|<|===|!==) (?:minimum|amount)\n\}\n?$/

async function boundaries(source) {
  assert.match(source, allowedSource)
  const { qualifies } = await import('data:text/javascript,' + encodeURIComponent(source))
  return [-1, 0, 1].map(delta => qualifies(10 + delta, 10))
}
const expected = [false, true, true]

async function run(ctx, folder) {
  const sa = name => import(pathToFileURL(resolve(process.env.S6_SA_CHECKOUT, 'src', name + '.ts')).href)
  const [{ Store }, { Engine }, { Effects }, { Sessions }, { DshExecutor, workerSessionId }, { HealthBoard }, { syncReview }] =
    await Promise.all(['app/store', 'core/engine', 'app/effects', 'app/sessions', 'executor/dsh', 'infra/health', 'sources/review-delivery'].map(sa))
  const dir = join(folder, 'checkout')
  mkdirSync(dir)
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'core.hooksPath=/dev/null',
    '-c', 'commit.gpgsign=false', '-c', 'user.name=S6 fixture', '-c', 'user.email=s6@example.invalid', ...args], { encoding: 'utf8' }).trim()
  git('init', '-q')
  const commit = title => { git('add', '--', file); git('commit', '-qm', title); return git('rev-parse', 'HEAD') }
  writeFileSync(join(dir, file), original)
  const base = commit('Inclusive minimum')
  writeFileSync(join(dir, file), broken)
  const head = commit('Introduce regression')
  const before = await boundaries(git('show', head + ':' + file))
  assert.deepEqual(before, [false, false, true])
  const pull = { number: pr, baseSha: base, headSha: head, title: 'Preserve inclusive minimum',
    description: '## 验收条件\n大于或等于门槛即符合，小于门槛不符合。', isOpen: true, author: 'author-bot', updatedAt: '' }
  const forge = new FakeForge({ details: { [pr]: pull } })
  forge.publicationLogin = async () => 'review-bot'
  const agents = { async run(request) {
    const results = await boundaries(readFileSync(join(request.cwd, file), 'utf8'))
    const ok = results.every((value, i) => value === expected[i])
    const result = await new FakeAgentRunner({ finders: { correctness: ok ? [] : [sampleFinding({ path: file, line: 2,
      title: 'Exact minimum fails', trigger: 'amount equals minimum', outcome: 'an eligible amount is rejected',
      evidence: [{ path: file, startLine: 2, endLine: 2 }] })] },
      verify: req => (req.findingIds ?? []).map(findingId => ({ findingId, verdict: ok ? 'rejected' : 'stands',
        reproducesOnBase: 'no', ...(ok ? { resolution: 'fixed' } : {}), evidence: file + ':2' })) }).run(request)
    return { ...result, sessionId: randomUUID() }
  } }
  const db = new SqliteStore(join(folder, 'dr.sqlite'))
  const scheduler = new Scheduler({ store: db, table: stageTable, deps: { forge, vcs: new GitCli(), agents } })
  const token = randomUUID()
  const http = await startServer({ store: db, scheduler, forge, operatorToken: randomUUID(), port: 0,
    findingsAccess: { repositories: new Set([repo]), token }, repoPathFor: () => dir })
  const store = new Store(join(folder, 'sa.sqlite'))
  const effects = new Effects(store, new HealthBoard())
  try {
    const review = async (sha, prior) => {
      const { runId } = await scheduler.submit({ repo, pr, baseSha: base, headSha: sha, repoPath: dir,
        mode: 'comment', ...(prior ? { since: prior, trigger: 'bot_fix_push' } : {}) })
      const state = await scheduler.start(runId)
      assert.equal(state?.run.status, 'done')
      return { runId, ...(await scheduler.gateConclusion(repo, pr, base, sha, reviewIntent(pull))) }
    }
    const first = await review(head)
    assert.equal(first.conclusion, 'needs_fix', JSON.stringify((await scheduler.inspect(first.runId)).findings.map(f => [f.status, f.title])))
    const item = (await db.listFindings(first.runId)).find(f => f.status === 'blocking')
    assert.ok(item)
    const id = randomUUID(), sessionId = workerSessionId(id), at = new Date().toISOString()
    const url = 'https://gitcode.com/' + repo + '/merge_requests/' + pr, thread = 'github:' + pr
    store.tickets.save({ id, title: pull.title, decisionId: 'fixture', createdAt: at, updatedAt: at,
      mandate: { actor: { source: 'chat', id: 'requester' }, policyVersion: '1', scope: file },
      origin: { triggerId: 'seed', triggerIds: ['seed'] }, execution: { name: 'eligibility', directory: dir },
      channels: [], inputs: [], undelivered: [], follows: [{ thread, own: true }], assignments: [{ id: 'assigned', state: 'running', createdAt: at, startedAt: at }] })
    store.threads.save({ key: thread, ref: { source: 'github', id: String(pr) }, createdAt: at,
      subscriptions: [id], correlated: [], pending: [], meta: { isPr: true, url } })
    const workspace = await ctx.workspaceRegistry.create(dir)
    await ctx.sessionController.create({ sessionId, workspaceId: workspace.id, agentPreset: 's6-repair' })
    const { agent } = await ctx.sessionController.resolveAgent(sessionId)
    assert.ok(agent)
    const tools = agent.ctx.tools
    const edits = []
    const system = '你负责这个工单的代码修复。需求为金额达到门槛时符合资格。收到独立评审后，用 read_candidate 核实当前提交与代码，用 edit_candidate 提交最小的源代码修改。调用工具时保留发现编号。操作成功后结束回合。'
    agent.ctx.systemPrompt.section({ name: 's6-assignment', order: 999, text: system })
    tools.restrict({ allow: [] })
    const tool = (name, description, fields, execute) => tools.register({ name, description,
      parameters: { type: 'object', additionalProperties: false, properties: Object.fromEntries(fields.map(k => [k, { type: 'string' }])), required: fields },
      output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] }, execute })
    let reads = 0
    tool('read_candidate', '读取当前工单的代码和提交号。', [], () => {
      reads++
      return { head: git('rev-parse', 'HEAD'), path: file, source: readFileSync(join(dir, file), 'utf8') }
    })
    tool('edit_candidate', '用 newText 替换文件里唯一匹配的 oldText。仅限当前工单的文件与提交。', ['findingId', 'head', 'oldText', 'newText'], args => {
      assert.ok(reads > 0)
      assert.equal(args.findingId, item.id)
      assert.equal(args.head, git('rev-parse', 'HEAD'))
      const current = readFileSync(join(dir, file), 'utf8')
      assert.ok(args.oldText && current.split(args.oldText).length === 2)
      const next = current.replace(args.oldText, () => args.newText)
      assert.match(next, allowedSource)
      assert.notEqual(next, current)
      writeFileSync(join(dir, file), next)
      edits.push(args.findingId)
      return { changed: file }
    })
    let ended = false
    ctx.on('session/event', (session, event) => { if (session.id === sessionId && event.type === 'turn/end') ended = true })
    const lifetime = AbortSignal.timeout(90000)
    const sessions = new Sessions({ context: ctx, effects, lifetime })
    const executorHost = { context: ctx, sessions, effects, store, lifetime, closing: () => false, paused: () => false }
    const executor = new DshExecutor(executorHost)
    const engine = new Engine({ repo: store, executor })
    executorHost.engine = engine
    effects.start()
    Object.assign(process.env, { DSH_REVIEW_WORKER_ORIGIN: new URL(http.url).origin, DSH_REVIEW_WORKER_REPOSITORY: 'gitcode:' + repo,
      DSH_REVIEW_BOT_LOGIN: 'review-bot', DSH_REVIEW_FINDINGS_TOKEN: token })
    const platformPull = { number: pr, html_url: url, user: { login: pull.author }, state: 'open',
      head: { sha: head, repo: { full_name: repo }, ref: 'agent/eligibility' }, base: { sha: base } }
    await syncReview({ deployment: { repository: repo, github: { platform: 'gitcode', login: pull.author } },
      commands: { withSignal: () => ({ api: async () => platformPull }) },
      atomic: work => store.atomic(work), threads: { get: key => store.threads.get(key), describe: (key, value) => store.threads.describe(key, value) },
      tickets: { open: () => store.tickets.open(), reviewNote: (...args) => engine.note(...args) } }, platformPull)
    await effects.idle()
    const ticket = store.tickets.get(id)
    assert.equal(ticket.inputs.length, 1)
    assert.equal(ticket.undelivered.length, 0, ticket.delivery?.error)
    while (!ended && !lifetime.aborted) await delay(100)
    assert.ok(ended, 'Worker turn timed out')
    assert.deepEqual(edits, [item.id], 'Worker must make one edit carrying the delivered finding ID')
    const fixed = commit('Apply Worker repair')
    const after = await boundaries(git('show', fixed + ':' + file))
    assert.deepEqual(after, expected)
    pull.headSha = fixed
    const old = await fetch(new URL('/review/api/findings?' + new URLSearchParams({ repo, pr: String(pr), head }), http.url),
      { headers: { authorization: 'Bearer ' + token } })
    assert.equal(old.status, 409)
    const second = await review(fixed, head)
    assert.equal(second.conclusion, 'pass')
    return { platform: 'local fixture', ticket: id, sessionId, finding: item.id, reads, edits: edits.length,
      base, head, fixed, before, after, initialReview: first, staleHTTP: old.status, finalReview: second }
  } finally {
    await effects.drain()
    store.close()
    await http.close()
    await db.close()
  }
}
export function apply(ctx) {
  const folder = process.env.S6_REPAIR_DIR
  if (!folder) return
  void run(ctx, folder).then(result => writeFileSync(join(folder, 'result.json'), JSON.stringify(result)),
    error => writeFileSync(join(folder, 'error.txt'), error.stack ?? String(error)))
}
