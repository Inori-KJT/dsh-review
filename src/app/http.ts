/**
 * HTTP 接口与面板服务。
 *
 * 两条硬规则：
 *   1 只监听 127.0.0.1，因此本机以外不可达。
 *   2 所有写请求做同源检查：Host 必须是监听地址之一，POST 若带 Origin 必须与 Host 一致。
 *      这样即使有人在本机别的端口起了页面，也无法用表单或脚本改状态。
 *
 * 路由分两类：/review/api/* 返回 JSON，供脚本与将来的 CLI 用；
 * /review/*-form 与 /review/ui 返回 HTML，供浏览器直接用。两者的业务逻辑是同一份。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createHash, timingSafeEqual } from 'node:crypto'

import type { Depth, PublishMode, Run, Verdict } from '../core/model.ts'
import { reviewDisposition } from '../core/review-disposition.ts'
import type { ForgePort, PullDetail, StorePort } from '../core/ports.ts'
import { ReviewStateError, type Scheduler } from './scheduler.ts'
import { reviewConclusion } from '../core/review-state.ts'
import { authorizedBearer, commitSha, currentGate, readGate, type GateAccess } from './gate.ts'

import { handlePreflight, type PreflightAccess } from './preflight.ts'
import { readFindings } from './findings.ts'
import {
  renderConfig, renderMessage, renderRunDetail, renderRunsPage,
  type RunDetailData, type RunRow, type StageRow,
} from './views.ts'

const panelActor = { type: 'human', name: 'panel-user' } as const

export interface HttpDeps {
  store: StorePort
  scheduler: Scheduler
  /** 取 PR 的 base/head 用。 */
  forge: ForgePort
  /** 私有提交前自审的调用身份和回执服务。 */
  preflight?: PreflightAccess
  /** 凭当前版本查询结论的服务身份及仓库授权。 */
  gate?: GateAccess
  /** Worker 只读身份及其获授权的仓库。 */
  startAccess?: GateAccess
  hostInfo?: { platform: string; dshVersion: string | null; dbVersion: number; configSource: string }
  findingsAccess?: GateAccess
  /** 操作面板的独立凭据。启用发布或门禁时，插件配置要求提供。 */
  operatorToken?: string
  repositories?: string[]
  defaultDepth?: Depth
  modeForRepo?: (repo: string) => PublishMode
  /** 地图：仓库 → 本地克隆路径。 */
  repoPathFor: (repo: string) => string
  /** 允许的 Host，默认只允许 127.0.0.1 与本机 hostname。 */
  allowedHosts?: string[]
  now?: () => number
}

export interface HttpServerOptions extends HttpDeps {
  port?: number
  host?: string
}

export interface StartedServer {
  url: string
  close: () => Promise<void>
}

/** 起一个只看本机的服务。port 传 0 时由系统分配，实际端口从 address() 读回。 */
export async function startServer(options: HttpServerOptions): Promise<StartedServer> {
  const host = options.host ?? '127.0.0.1'
  const requested = options.port ?? 3087
  let allowedHosts: string[] = options.allowedHosts ?? []
  let actualPort = requested

  const handler = makeHandler({
    ...options,
    get allowedHosts() { return allowedHosts.length > 0 ? allowedHosts : [`${host}:${actualPort}`] },
  } as unknown as HttpDeps & { allowedHosts: string[] })

  const server = createServer((request, response) => {
    handler(request, response).catch(error => {
      respondJson(response, 500, { error: String(error?.message ?? error) })
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(requested, host, () => {
      const address = server.address()
      if (address && typeof address === 'object') actualPort = address.port
      if (allowedHosts.length === 0) allowedHosts = [`${host}:${actualPort}`, `localhost:${actualPort}`]
      resolve()
    })
  })

  return {
    url: `http://${host}:${actualPort}/review/ui`,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

export function makeHandler(deps: HttpDeps & { allowedHosts: string[] }) {
  const now = deps.now ?? (() => Date.now())
  const digest = (value: string) => createHash('sha256').update(value).digest()
  const operatorDigest = deps.operatorToken ? digest(`operator:${deps.operatorToken}`) : undefined

  return async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const method = request.method ?? 'GET'
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? '127.0.0.1'}`)
    const path = url.pathname

    // 同源检查：Host 必须在允许名单里。
    const hostHeader = request.headers.host ?? ''
    if (!deps.allowedHosts.includes(hostHeader)) {
      respondJson(response, 403, { error: `不受信任的 Host: ${hostHeader}` })
      return
    }
    if (method !== 'GET' && method !== 'HEAD') {
      const origin = request.headers.origin
      if (origin && !deps.allowedHosts.some(allowed => origin === `http://${allowed}`)) {
        respondJson(response, 403, { error: `跨源请求被拒: ${origin}` })
        return
      }
    }

    try {
      if (path === '/review/api/preflight' || path.startsWith('/review/api/preflight/')) {
        response.setHeader('Cache-Control', 'no-store')
        const result = await handlePreflight(deps.preflight, request, url)
        if ('retryAfter' in result && result.retryAfter) response.setHeader('Retry-After', result.retryAfter)
        if (result.status === 401) response.setHeader('WWW-Authenticate', 'Bearer')
        respondJson(response, result.status, result.body)
        return
      }
      if (method === 'GET' && (path === '/review/api/gate' || path === '/review/api/findings')) {
        response.setHeader('Cache-Control', 'no-store')
        const read = path === '/review/api/gate' ? readGate : readFindings
        const result = await read(deps, request.headers.authorization, url.searchParams)
        if (result.status === 401) response.setHeader('WWW-Authenticate', 'Bearer')
        respondJson(response, result.status, result.body)
        return
      }

      // ---------- 健康检查 ----------
      if (method === 'GET' && path === '/review/api/health') {
        respondJson(response, 200, { ok: true, at: new Date(now()).toISOString() })
        return
      }

      if (method === 'GET' && path === '/review/api/doctor') {
        respondJson(response, 200, { service: 'dsh-review', apiVersion: 1, node: process.version,
          ...deps.hostInfo, adapterCapabilities: deps.forge.capabilities ?? null,
          startEnabled: Boolean(deps.startAccess), findingsEnabled: Boolean(deps.findingsAccess) })
        return
      }

      if ((method === 'GET' || method === 'POST') && path === '/review/api/start') {
        response.setHeader('Cache-Control', 'no-store')
        if (!deps.startAccess) { respondJson(response, 404, { error: 'start_disabled' }); return }
        if (!authorizedBearer(request.headers.authorization, deps.startAccess.token)) {
          respondJson(response, 401, { error: 'unauthorized' }); return
        }
        const repo = url.searchParams.get('repo') ?? ''
        const number = url.searchParams.get('pr') ?? ''
        const pr = Number(number)
        if (!repo || !/^[1-9][0-9]*$/.test(number) || !Number.isSafeInteger(pr) ||
            ['repo', 'pr'].some(key => url.searchParams.getAll(key).length !== 1)) {
          respondJson(response, 400, { error: 'invalid_target' }); return
        }
        if (!deps.startAccess.repositories.has(repo)) {
          respondJson(response, 403, { error: 'repository_forbidden' }); return
        }
        let pull
        try { pull = await deps.forge.getPull(repo, pr) } catch {
          respondJson(response, 503, { error: 'platform_unavailable' }); return
        }
        if (!pull || pull.number !== pr || pull.isOpen !== true || !commitSha.test(pull.baseSha) || !commitSha.test(pull.headSha)) {
          respondJson(response, 409, { error: 'open_pr_version_unavailable' }); return
        }
        const version = { repo, pr, base: pull.baseSha, head: pull.headSha }
        if (method === 'GET') { respondJson(response, 200, version); return }
        const result = await createRun(deps, { repo, pr, depth: deps.defaultDepth,
          mode: deps.modeForRepo?.(repo) ?? 'record' }, pull)
        respondJson(response, 200, { ...version, ...result })
        return
      }

      if (operatorDigest) {
        const basic = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(request.headers.authorization ?? '')?.[1]
        if (!basic || !timingSafeEqual(digest(Buffer.from(basic, 'base64').toString('utf8')), operatorDigest)) {
          response.setHeader('WWW-Authenticate', 'Basic realm="dsh-review operator", charset="UTF-8"')
          respondJson(response, 401, { error: 'operator_unauthorized' })
          return
        }
        response.setHeader('Cache-Control', 'no-store')
      }

      if (method === 'POST' && !operatorDigest) throw new ReviewStateError(403, '面板只读，请为宿主配置 DSH_REVIEW_OPERATOR_TOKEN')
      if (method === 'GET' && (path === '/review/ui/config' || path === '/review/api/config')) {
        const versions = await deps.store.configVersions()
        if (path.endsWith('/api/config')) respondJson(response, 200, { versions })
        else respondHtml(response, 200, renderConfig(versions, Boolean(operatorDigest), url.searchParams.get('from'), url.searchParams.get('to')))
        return
      }
      if (method === 'POST' && (path === '/review/api/config' || path === '/review/api/config-form')) {
        const form = path.endsWith('-form')
        const body = form ? parseForm(await readBody(request)) : parseJson(await readBody(request))
        const version = await deps.scheduler.changeConfig(Number(body.expected), body.depth,
          body.restore === undefined ? undefined : Number(body.restore), typeof body.note === 'string' ? body.note : '', panelActor.name)
        if (form) redirect(response, '/review/ui/config')
        else respondJson(response, 200, version)
        return
      }

      // ---------- 面板首页 ----------
      if (method === 'GET' && path === '/review/ui') {
        respondHtml(response, 200, renderRunsPage(await runsPageData(deps, now, url.searchParams)))
        return
      }

      // ---------- 运行详情页 ----------
      if (method === 'GET' && path === '/review/ui/run') {
        const id = url.searchParams.get('id') ?? ''
        const detail = await runDetail(deps, id)
        if (!detail) {
          respondHtml(response, 404, renderMessage('找不到该运行', id))
          return
        }
        respondHtml(response, 200, renderRunDetail(detail))
        return
      }

      // ---------- JSON 接口 ----------
      if (method === 'GET' && path === '/review/api/runs') {
        const data = await runsPageData(deps, now)
        respondJson(response, 200, { waiting: data.waiting.length, running: data.running.length, finished: data.finished.length })
        return
      }

      const runIdMatch = /^\/review\/api\/runs\/([^/]+)$/.exec(path)
      if (method === 'GET' && runIdMatch) {
        const detail = await runDetail(deps, decodeURIComponent(runIdMatch[1]))
        if (!detail) { respondJson(response, 404, { error: 'not found' }); return }
        respondJson(response, 200, {
          run: detail.run,
          conclusion: reviewConclusion(detail.run, detail.findings, Object.values(detail.votesByFinding).flat()),
          stages: detail.stages.map(stage => ({ stage: stage.stage, status: stage.status, attempt: stage.attempt, sessions: stage.sessionCount })),
          findings: detail.findings.map(finding => ({
            id: finding.id, path: finding.defectLocation.path, line: finding.defectLocation.startLine,
            title: finding.title, severity: finding.severity, status: finding.status,
            disposition: reviewDisposition(finding, detail.votesByFinding[finding.id] ?? []),
            votes: (detail.votesByFinding[finding.id] ?? []).length,
          })),
          approval: detail.approval, notes: detail.notes,
        })
        return
      }

      // ---------- 发起评审 ----------
      if (method === 'POST' && (path === '/review/api/runs' || path === '/review/api/runs-form')) {
        const body = path.endsWith('-form') ? parseForm(await readBody(request)) : parseJson(await readBody(request))
        const repo = String(body.repo ?? '')
        const pr = Number(body.pr ?? 0)
        const depth = body.depth ? String(body.depth) as Depth : deps.defaultDepth
        if (depth && !['quick', 'standard', 'deep'].includes(depth)) throw new ReviewStateError(400, '未知评审档位')
        if (deps.repositories && !deps.repositories.includes(repo)) throw new ReviewStateError(403, '仓库未配置')
        const mode = deps.modeForRepo?.(repo) ?? 'record'
        if (!repo || !Number.isSafeInteger(pr) || pr <= 0) {
          respondJson(response, 400, { error: '需要 repo 与 pr' })
          return
        }
        const result = await createRun(deps, { repo, pr, depth, mode })
        if (path.endsWith('-form')) { redirect(response, '/review/ui/run?id=' + encodeURIComponent(result.runId)); return }
        respondJson(response, 200, result)
        return
      }

      // ---------- 取消 ----------
      const cancelMatch = /^\/review\/api\/runs\/([^/]+)\/cancel(-form)?$/.exec(path)
      if (method === 'POST' && cancelMatch) {
        const id = decodeURIComponent(cancelMatch[1])
        await deps.scheduler.cancel(id)
        if (cancelMatch[2]) { redirect(response, `/review/ui/run?id=${encodeURIComponent(id)}`); return }
        respondJson(response, 200, { ok: true })
        return
      }

      const rerunMatch = /^\/review\/api\/runs\/([^/]+)\/rerun(-form)?$/.exec(path)
      if (method === 'POST' && rerunMatch) {
        const source = await deps.store.getRun(decodeURIComponent(rerunMatch[1]))
        if (!source || source.pr === 0) throw new ReviewStateError(404, '未找到 PR 审查')
        const result = await createRun(deps, {
          repo: source.repo, pr: source.pr, mode: deps.modeForRepo?.(source.repo) ?? source.mode, expectedRunId: source.id,
        })
        if (rerunMatch[2]) { redirect(response, `/review/ui/run?id=${encodeURIComponent(result.runId)}`); return }
        respondJson(response, 200, result)
        return
      }

      const partialMatch = /^\/review\/api\/runs\/([^/]+)\/accept-partial(-form)?$/.exec(path)
      if (method === 'POST' && partialMatch) {
        const id = decodeURIComponent(partialMatch[1])
        const body = partialMatch[2] ? parseForm(await readBody(request)) : parseJson(await readBody(request))
        await deps.scheduler.acceptPartial(id, typeof body.note === 'string' ? body.note : '', panelActor)
        if (partialMatch[2]) { redirect(response, `/review/ui/run?id=${encodeURIComponent(id)}`); return }
        respondJson(response, 200, { ok: true })
        return
      }

      const feedbackMatch = /^\/review\/api\/findings\/([^/]+)\/(feedback|release)(-form)?$/.exec(path)
      if (method === 'POST' && feedbackMatch) {
        const id = decodeURIComponent(feedbackMatch[1])
        const body = feedbackMatch[3] ? parseForm(await readBody(request)) : parseJson(await readBody(request))
        const verdict = feedbackMatch[2] === 'release' ? 'intended' : String(body.verdict ?? '')
        if (!['valid', 'false-positive', 'intended', 'unimportant', 'fixed'].includes(verdict)) {
          throw new ReviewStateError(400, '未知的人工裁决')
        }
        const status = await deps.scheduler.adjudicate(id, verdict as Verdict, typeof body.note === 'string' ? body.note : '', panelActor)
        if (feedbackMatch[3]) {
          const finding = await deps.store.getFinding(id)
          redirect(response, '/review/ui/run?id=' + encodeURIComponent(finding!.runId) + '#finding-' + encodeURIComponent(id))
          return
        }
        respondJson(response, 200, { ok: true, status })
        return
      }

      respondJson(response, 404, { error: `没有这个路由: ${method} ${path}` })
    } catch (error) {
      const status = error instanceof ReviewStateError ? error.status : 500
      const message = String((error as Error)?.message ?? error)
      if (path.endsWith('-form')) respondHtml(response, status, renderMessage('操作未完成', message))
      else respondJson(response, status, { error: message })
    }
  }
}

async function createRun(deps: HttpDeps, input: { repo: string; pr: number; depth?: Depth; mode: PublishMode; expectedRunId?: string }, currentPull?: PullDetail) {
  // 面板只给仓库与 PR 号；base/head 必须从平台取，不能猜。
  const pull = currentPull ?? await deps.forge.getPull(input.repo, input.pr)
  if (!pull || pull.isOpen === false) throw new ReviewStateError(404, `找不到 PR ${input.repo}#${input.pr}`)
  const submitted = await deps.scheduler.submit({
    repo: input.repo,
    pr: input.pr,
    baseSha: pull.baseSha,
    headSha: pull.headSha,
    repoPath: deps.repoPathFor(input.repo),
    depth: input.depth,
    mode: input.mode,
    trigger: 'manual',
    rerun: Boolean(input.expectedRunId),
    expectedRunId: input.expectedRunId,
  })
  // 发起后立即推进；面板每 5 秒刷新，因此不必等它跑完。
  if (!submitted.reused && submitted.runId) {
    void deps.scheduler.start(submitted.runId).catch(() => {})
  }
  return submitted
}

async function runsPageData(deps: HttpDeps, now: () => number, query = new URLSearchParams()) {
  const repo = query.get('repo')?.trim() || undefined
  const pr = query.get('pr') ? Number(query.get('pr')) : undefined
  const page = Number(query.get('page') ?? '1')
  const size = 200
  if (!Number.isSafeInteger(page * size) || page < 1 || !Number.isInteger(page) ||
      (pr !== undefined && (!Number.isSafeInteger(pr) || pr < 1))) throw new ReviewStateError(400, 'PR 和页码需要正整数')
  const runs = await deps.store.listRuns({ repo, pr, limit: size + 1, offset: (page - 1) * size })
  const hasMore = runs.length > size
  if (hasMore) runs.pop()
  const rows: RunRow[] = []
  for (const run of runs) {
    const findings = await deps.store.listFindings(run.id)
    rows.push({ run, findingCount: findings.length, heldCount: findings.filter(finding => ['held', 'awaiting_adjudication', 'blocking', 'stale'].includes(finding.status)).length })
  }
  const waiting = rows.filter(row => row.run.status !== 'superseded' && (['waiting', 'needs_human', 'failed'].includes(row.run.status) ||
    (row.run.partial && !row.run.partialDecision) || row.heldCount > 0))
  const running = rows.filter(row => !waiting.includes(row) && (row.run.status === 'running' || row.run.status === 'queued'))
  const finished = rows.filter(row => !waiting.includes(row) && !running.includes(row))
  return {
    waiting, running, finished, repo, pr, page, hasMore, writable: Boolean(deps.operatorToken),
    repos: deps.repositories ?? [...new Set(runs.map(run => run.repo))],
    now: new Date(now()).toISOString().replace('T', ' ').slice(0, 19),
  }
}

async function runDetail(deps: HttpDeps, runId: string): Promise<RunDetailData | undefined> {
  const run = await deps.store.getRun(runId)
  if (!run) return undefined
  const findings = await deps.store.listFindings(runId)
  const stages: StageRow[] = (await deps.store.listStages(runId)).map(stage => ({
    ...stage,
    sessionCount: stage.sessionIds.length,
  }))
  const votesByFinding: RunDetailData['votesByFinding'] = {}
  const feedbackByFinding: RunDetailData['feedbackByFinding'] = {}
  for (const finding of findings) {
    votesByFinding[finding.id] = await deps.store.listVotes(finding.id)
    feedbackByFinding[finding.id] = await deps.store.listFeedback(finding.id)
  }
  let notes: string[] = []
  let intent: RunDetailData['intent']
  try {
    const raw = await deps.store.loadProgress(runId)
    if (raw) {
      const saved = JSON.parse(raw)
      notes = saved.notes ?? []
      intent = saved.intent
    }
  } catch {}
  const gate = !run.supersededBy && run.pr > 0 ? (await currentGate(deps, run.repo, run.pr, run.baseSha, run.headSha)).body : undefined
  const approval = await deps.forge.readApproval?.(run.repo, run.pr, run.baseSha, run.headSha)
    .catch(() => ({ state: 'unavailable' as const }))
  const platform = deps.hostInfo?.platform
  const reviewUrl = /^(?:[\w.-]+)\/[\w.-]+$/.test(run.repo) && run.pr > 0
    ? platform === 'gitcode' ? `https://gitcode.com/${run.repo}/merge_requests/${run.pr}`
      : platform === 'github' ? `https://github.com/${run.repo}/pull/${run.pr}` : undefined : undefined
  return {
    writable: Boolean(deps.operatorToken), gateStatus: gate && ('error' in gate ? gate.error : gate.reason ?? gate.conclusion),
    approval: approval ?? { state: 'unavailable' }, reviewUrl,
    run: run as Run,
    stages,
    findings,
    votesByFinding,
    feedbackByFinding,
    notes, intent,
    now: new Date().toISOString(),
  }
}

/* ---------- 传输层小工具 ---------- */

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

function parseJson(text: string): Record<string, unknown> {
  if (text.trim().length === 0) return {}
  try { return JSON.parse(text) as Record<string, unknown> } catch { return {} }
}

function parseForm(text: string): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of new URLSearchParams(text)) result[key] = value
  return result
}

function respondJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  response.end(body)
}

function respondHtml(response: ServerResponse, status: number, html: string): void {
  response.setHeader('Content-Security-Policy', "frame-ancestors 'none'; form-action 'self'; base-uri 'none'")
  response.setHeader('Cache-Control', 'no-store')
  response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(html) })
  response.end(html)
}

function redirect(response: ServerResponse, location: string): void {
  response.writeHead(303, { location })
  response.end()
}
