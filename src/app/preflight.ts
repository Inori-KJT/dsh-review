import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, lstatSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { IncomingMessage } from 'node:http'
import type { AgentRunner, ForgePort } from '../core/ports.ts'
import { sanitize } from '../core/sanitize.ts'
import { newRun, runPipeline } from '../core/run.ts'
import { stageTable } from '../stages/index.ts'
import { GitCli, setReadOnly } from '../adapters/git-cli.ts'
import { bundleLimit, importBundle } from '../adapters/preflight-bundle.ts'
import { authorizedBearer, commitSha } from './gate.ts'
import { workerFinding } from './findings.ts'

const hour = 3600000
const deadline = 12 * 60_000
class PreflightError extends Error {
  readonly status: number
  readonly retryAfter?: number
  constructor(status: number, code: string, retryAfter?: number) {
    super(code)
    this.status = status
    this.retryAfter = retryAfter
  }
}
type Target = { repo: string; branch: string; base: string; head: string }
type Receipt = Target & { id: string; owner: string; created: number; state: string; result: string | null }
type Client = { name: string; token: string; repositories: ReadonlySet<string> }
export interface PreflightAccess { service: PreflightService; clients: Client[] }

// The PR-less stages do not need a platform. Fail closed if a future stage starts using it.
const offlineForge = new Proxy({} as ForgePort, { get() { throw Error('preflight_platform_disabled') } })

export class PreflightService {
  private readonly db: DatabaseSync
  private readonly work: string
  private readonly runner: AgentRunner
  private readonly now: () => number
  private readonly active = new Map<string, AbortController>()
  private readonly tasks = new Set<Promise<void>>()
  private uploads = 0
  private closed = false

  constructor(stateDir: string, runner: AgentRunner, now: () => number = Date.now) {
    this.runner = runner
    this.now = now
    const directory = join(stateDir, 'preflight')
    this.work = join(directory, 'work')
    mkdirSync(this.work, { recursive: true, mode: 0o700 })
    for (const name of readdirSync(this.work)) {
      const path = join(this.work, name)
      const info = lstatSync(path, { throwIfNoEntry: false })
      if (name.startsWith('job-') && info && now() - info.mtimeMs > 2 * deadline) {
        try {
          setReadOnly(path, false)
          rmSync(path, { recursive: true, force: true })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
    }
    this.db = new DatabaseSync(join(directory,'receipts.sqlite'))
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY, owner TEXT NOT NULL, repo TEXT NOT NULL,
      branch TEXT NOT NULL, base TEXT NOT NULL, head TEXT NOT NULL, created INTEGER NOT NULL, state TEXT NOT NULL,
      result TEXT, UNIQUE(repo,head)); CREATE INDEX IF NOT EXISTS branch_requests ON receipts(repo,branch,created)`)
  }

  private expire() {
    this.db.prepare("UPDATE receipts SET state='interrupted' WHERE state='pending' AND created<=?").run(this.now()-deadline)
  }

  private reserve(target: Target, owner: string) {
    const { repo, branch, base, head } = target
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.expire()
      const prior = this.db.prepare('SELECT * FROM receipts WHERE repo=? AND head=?').get(repo,head) as Receipt | undefined
      if (prior && (prior.owner !== owner || prior.base !== base || prior.branch !== branch)) {
        throw new PreflightError(409,'head_already_reviewed')
      }
      if (prior) {
        this.db.exec('COMMIT')
        return { id:prior.id, reused:true }
      }
      const now = this.now()
      const window = this.db.prepare('SELECT created FROM receipts WHERE repo=? AND branch=? AND created>? ORDER BY created')
        .all(repo,branch,now-hour)
      if (window.length >= 2) throw new PreflightError(429,'rate_limited',Math.max(1,Math.ceil((Number(window[0].created)+hour-now)/1000)))
      const busy = this.db.prepare("SELECT count(*) AS n FROM receipts WHERE state='pending'").get()
      if (Number(busy?.n) >= 2) throw new PreflightError(503,'preflight_busy',2)
      const id = randomUUID()
      this.db.prepare("INSERT INTO receipts(id,owner,repo,branch,base,head,created,state) VALUES(?,?,?,?,?,?,?,'pending')")
        .run(id,owner,repo,branch,base,head,now)
      this.db.exec('COMMIT')
      return { id, reused:false }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  async submit(request: IncomingMessage, target: Target, owner: string) {
    if (this.closed || this.uploads >= 4) throw new PreflightError(503,'preflight_busy',2)
    if (Number(request.headers['content-length']) > bundleLimit) throw new PreflightError(413,'bundle_too_large')
    this.uploads++
    let directory: string | undefined
    try {
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of request.iterator({ destroyOnReturn:false })) {
        size += chunk.length
        if (size > bundleLimit) throw new PreflightError(413,'bundle_too_large')
        chunks.push(chunk)
      }
      if (!size) throw new PreflightError(400,'empty_bundle')
      directory = mkdtempSync(join(this.work,'job-'))
      writeFileSync(join(directory,'input.bundle'),Buffer.concat(chunks), { mode:0o600 })
      let repoPath: string
      try { repoPath = await importBundle(directory,target.branch,target.base,target.head) } catch { throw new PreflightError(422,'invalid_bundle_or_version') }
      if (this.closed) throw new PreflightError(503,'preflight_unavailable')
      const receipt = this.reserve(target,owner)
      if (!receipt.reused) {
        const task = this.run(receipt.id, target, directory, repoPath)
        directory = undefined // The running review owns its private repository until the runner releases it.
        this.tasks.add(task)
        void task.then(() => this.tasks.delete(task), () => this.tasks.delete(task))
      }
      return receipt
    } finally {
      this.uploads--
      if (directory) rmSync(directory,{recursive:true,force:true})
    }
  }

  private async run(id: string, target: Target, directory: string, repoPath: string) {
    const controller = new AbortController()
    this.active.set(id,controller)
    const timer = setTimeout(() => controller.abort(), deadline)
    try {
      const state = newRun({id,repoPath,repo:target.repo,pr:0,target:{kind:'pr',repo:target.repo,pr:0},
        baseSha:target.base,headSha:target.head,depth:'quick',mode:'record'})
      await runPipeline(state, { agents:this.runner, vcs:new GitCli({localOnly:true,worktreeParent:directory}),
        forge:offlineForge, signal:controller.signal }, stageTable)
      if (state.run.status !== 'done' || controller.signal.aborted) throw Error('incomplete')
      const findings = state.findings.filter(f => ['shown','held','blocking'].includes(f.status)).map(workerFinding)
      const result = { findings, sessions:state.run.usage.sessions, partial:Boolean(state.run.partial || state.skippedPaths.length || state.findings.some(f => f.status === 'unverified')) }
      this.db.prepare("UPDATE receipts SET state='completed',result=? WHERE id=? AND state='pending'")
        .run(JSON.stringify(result),id)
    } catch {
      this.db.prepare("UPDATE receipts SET state=? WHERE id=? AND state='pending'")
        .run(controller.signal.aborted ? 'interrupted' : 'failed', id)
    } finally {
      clearTimeout(timer)
      this.active.delete(id)
      rmSync(directory, {recursive:true,force:true})
    }
  }

  read(id: string, client: Client) {
    this.expire()
    const row = this.db.prepare('SELECT * FROM receipts WHERE id=? AND owner=?').get(id, client.name) as Receipt | undefined
    if (!row || !client.repositories.has(row.repo)) throw new PreflightError(404,'receipt_not_found')
    const { repo, branch, base, head, state } = row
    return {status:state === 'pending' ? 202 : 200, body:{ id, repo, branch, base, head, state, advisory:true,
      ...(row.result ? JSON.parse(row.result) : {}) }}
  }

  async close() {
    this.closed = true
    for (const controller of this.active.values()) controller.abort()
    await Promise.allSettled(this.tasks)
    this.db.close()
  }
}

export async function handlePreflight(access: PreflightAccess | undefined, request: IncomingMessage, url: URL) {
  try {
    if (!access?.clients.length) throw new PreflightError(404,'preflight_disabled')
    const client = access.clients.find(c => authorizedBearer(request.headers.authorization,c.token))
    if (!client) throw new PreflightError(401,'unauthorized')
    const endpoint = '/review/api/preflight'
    if (request.method === 'GET' && url.pathname.startsWith(endpoint + '/')) {
      return access.service.read(url.pathname.slice(endpoint.length+1),client)
    }
    if (request.method !== 'POST' || url.pathname !== endpoint) throw new PreflightError(405,'method_not_allowed')
    if (request.headers['content-type'] !== 'application/x-git-bundle') throw new PreflightError(415,'git_bundle_required')
    const query = url.searchParams
    const keys = ['repo','branch','base','head']
    if ([...query.keys()].some(k => !keys.includes(k)) || keys.some(k => query.getAll(k).length !== 1)) throw new PreflightError(400,'invalid_target')
    const target = {repo:query.get('repo')!,branch:query.get('branch')!,base:query.get('base')!,head:query.get('head')!}
    if (!client.repositories.has(target.repo)) throw new PreflightError(403,'repository_forbidden')
    if (!commitSha.test(target.base) || !commitSha.test(target.head) || target.head.length !== target.base.length ||
        !sanitize(target.repo).clean || !sanitize(target.branch).clean || !target.branch || target.branch.length > 255 || target.branch.startsWith('-') || /[\x00-\x20\x7f]/.test(target.branch)) {
      throw new PreflightError(400,'invalid_target')
    }
    const receipt = await access.service.submit(request,target,client.name)
    const result = access.service.read(receipt.id,client)
    return {...result,body:{ ...result.body,reused:receipt.reused }}
  } catch (error) {
    const known = error instanceof PreflightError
    return {status:known ? error.status : 503, body:{error:known ? error.message : 'preflight_unavailable'},
      retryAfter:known ? error.retryAfter : undefined}
  }
}
