/**
 * 插件入口。把前面八个 T 攒出来的部件装成一个能常驻运行的东西。
 *
 * 装配顺序即依赖顺序：存储 → 平台与仓库适配 → 会话适配 → 调度器 → HTTP → 轮询。
 *
 * 配置从一个 JSON 文件读，路径由 DSH_REVIEW_CONFIG 给出。不用宿主配置框架，
 * 理由是这个插件的配置项会随调参频繁变化，而文件形式让"改了哪一项"在 git diff 里可见。
 */
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { appendFileSync, readFileSync } from 'node:fs'

import { buildDeps, type CliDeps } from './app/cli.ts'
import { startServer, type StartedServer } from './app/http.ts'
import { PreflightService } from './app/preflight.ts'
import { PollingTrigger } from './app/trigger.ts'
import type { Depth, PublishMode } from './core/model.ts'
import type { SessionHost } from './adapters/dsh-agent-runner.ts'

export const name = 'dsh-review'
export const inject = ['sessionController', 'workspaceRegistry']

export interface ReviewConfig {
  platform?: 'gitcode' | 'github'
  /** 状态目录；插件在这里放 SQLite 与运行期文件。 */
  stateDir: string
  /** 面板端口。 */
  port?: number
  /** 仓库 → 本地克隆路径。轮询与 worktree 都用它。 */
  repos: Record<string, string>
  /** 允许发布的仓库，缺省为空。 */
  writableRepos?: string[]
  /** 显式启用评审评论的仓库。其余仓库只记录。 */
  commentRepos?: string[]
  /** 允许流水线读取结论的仓库。凭据从 DSH_REVIEW_GATE_TOKEN 读取。 */
  gateRepos?: string[]
  /** 每个提交前自审调用方有独立的身份、凭据和仓库名单。 */
  preflightClients?: Record<string, { tokenEnv: string; repos: string[] }>
  startRepos?: string[]
  findingsRepos?: string[]
  taskIntentSources?: Record<string, string>
  /** 独立的开发机器人账号，用于 GitCode 推送事件的修复轮次归因。 */
  developmentBotLogins?: string[]
  /** 只监听这些仓库；缺省为 repos 的全部键。 */
  targets?: string[]
  /** 轮询间隔，秒。 */
  pollSeconds?: number
  /** 门禁评审的档位。 */
  depth?: Depth
  /** GitCode 令牌所在文件，格式 { "token": "..." }。 */
  tokenConfigPath?: string
  /** 启动后是否立刻恢复上次未跑完的运行。 */
  resumeOnStart?: boolean
}

/**
 * 文件探针。存在理由：宿主这条启动路径上 ctx.logger 的输出不可见，
 * 而"插件装了但没生效"与"生效了但某步抛错"必须能区分。
 */
const PROBE_PATH = process.env.DSH_REVIEW_PROBE ?? '/root/zhaochi/t9-plugin.log'
function probe(message: string): void {
  try { appendFileSync(PROBE_PATH, new Date().toISOString() + ' ' + message + '\n') } catch {}
}

export async function apply(ctx: {
  sessionController: SessionHost['sessionController']
  workspaceRegistry: SessionHost['workspaceRegistry']
  on?: (event: string, listener: (...args: unknown[]) => void) => void
  effect?: (setup: () => () => void) => void
  logger?: { info: (message: string, ...args: unknown[]) => void; warn: (...args: unknown[]) => void }
}): Promise<void> {
  probe('apply entered')
  const configPath = process.env.DSH_REVIEW_CONFIG
  if (!configPath) {
    probe('no DSH_REVIEW_CONFIG; not starting')
    ctx.logger?.warn('dsh-review 未启动：没有设置 DSH_REVIEW_CONFIG')
    return
  }
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as ReviewConfig
  if (typeof config?.stateDir !== 'string' || !config.stateDir.trim()) throw new Error('dsh-review 配置需要 stateDir 路径')
  if (!config.repos || typeof config.repos !== 'object' || Array.isArray(config.repos) ||
      Object.entries(config.repos).some(([name, path]) => !name.trim() || typeof path !== 'string' || !path.trim())) {
    throw new Error('dsh-review repos 必须把仓库名映射到本地克隆路径')
  }
  if (config.depth !== undefined && !['quick', 'standard', 'deep'].includes(config.depth)) {
    throw new Error('dsh-review depth 必须是 quick、standard 或 deep')
  }
  const gateToken = process.env.DSH_REVIEW_GATE_TOKEN
  const findingsToken = process.env.DSH_REVIEW_FINDINGS_TOKEN
  const scopedAccess = (repos: string[] | undefined, token: string | undefined, field: string) => {
    if (repos === undefined) return undefined
    if (!Array.isArray(repos) || repos.some(repo => typeof repo !== 'string' || !Object.hasOwn(config.repos, repo))) {
      throw new Error(field + ' 必须位于已配置的仓库内')
    }
    if (!repos.length) return undefined
    if (!token || /[\s,]/.test(token)) throw new Error(field + ' 需要有效的独立查询凭据')
    return { token, repositories: new Set(repos) }
  }
  const startToken = process.env.DSH_REVIEW_START_TOKEN
  const startAccess = scopedAccess(config.startRepos, startToken, 'startRepos')
  const gate = scopedAccess(config.gateRepos, gateToken, 'gateRepos')
  const findingsAccess = scopedAccess(config.findingsRepos, findingsToken, 'findingsRepos')
  probe('config loaded: ' + Object.keys(config).join(','))

  if (config.platform !== undefined && config.platform !== 'gitcode' && config.platform !== 'github') {
    throw new Error('dsh-review platform 必须是 gitcode 或 github')
  }
  if (config.writableRepos !== undefined && (!Array.isArray(config.writableRepos) ||
      config.writableRepos.some(repo => typeof repo !== 'string' || !Object.hasOwn(config.repos, repo)))) {
    throw new Error('dsh-review writableRepos 必须位于 repos')
  }
  const writable = new Set(config.writableRepos ?? [])
  if (config.commentRepos !== undefined && (!Array.isArray(config.commentRepos) ||
      config.commentRepos.some(repo => !writable.has(repo) || !Object.hasOwn(config.repos, repo)))) {
    throw new Error('dsh-review commentRepos 必须同时位于 repos 和 writableRepos')
  }
  const commented = new Set(config.commentRepos ?? [])
  const operatorToken = process.env.DSH_REVIEW_OPERATOR_TOKEN
  if ((gate || findingsAccess || startAccess || commented.size > 0) && !operatorToken) {
    throw new Error('启用服务查询或评论发布时需要 DSH_REVIEW_OPERATOR_TOKEN')
  }
  if (operatorToken && operatorToken === gateToken) throw new Error('面板与门禁需使用不同的凭据')
  if (findingsAccess && (findingsToken === operatorToken || findingsToken === gateToken)) {
    throw new Error('Worker、门禁与面板需使用不同的凭据')
  }
  if (startAccess && [operatorToken, findingsToken, gateToken].includes(startToken)) {
    throw new Error('startRepos 需要独立于面板、发现和门禁的凭据')
  }
  const reserved = new Set([operatorToken, gateToken, findingsToken, startToken].filter(Boolean))
  if (config.preflightClients !== undefined && (!config.preflightClients || typeof config.preflightClients !== 'object' ||
      Array.isArray(config.preflightClients))) throw new Error('preflightClients 必须按调用方名称配置')
  const clients = Object.entries(config.preflightClients ?? {}).map(([name, client]) => {
    if (!/^[a-zA-Z0-9_-]+$/.test(name) || !/^DSH_REVIEW_PREFLIGHT_[A-Z0-9_]+$/.test(client?.tokenEnv)) {
      throw new Error('preflightClients 需要独立身份与专用令牌环境变量名')
    }
    const access = scopedAccess(client.repos, process.env[client.tokenEnv], 'preflightClients')
    if (!access || reserved.has(access.token)) throw new Error('preflightClients 需要非空仓库名单和各自独立的凭据')
    reserved.add(access.token)
    return { name, ...access }
  })
  const modeForRepo = (repo: string): PublishMode => commented.has(repo) ? 'comment' : 'record'
  if (config.developmentBotLogins !== undefined && (!Array.isArray(config.developmentBotLogins) ||
      config.developmentBotLogins.some(login => typeof login !== 'string' || !/^[\w.-]+$/.test(login)))) {
    throw new Error('dsh-review developmentBotLogins 必须是平台登录名列表')
  }

  if (typeof ctx.sessionController?.create !== 'function' || typeof ctx.sessionController?.resolveAgent !== 'function' ||
      typeof ctx.workspaceRegistry?.create !== 'function') {
    throw new Error('DSH 宿主接口不兼容，需要 sessionController.create/resolveAgent 和 workspaceRegistry.create')
  }
  let dshVersion: string | null = null
  try {
    const hostRequire = createRequire(resolve(process.argv[1]))
    dshVersion = hostRequire('@deepseek-ai/dsh/package.json').version
  } catch { /* Embedded hosts may not expose the DSH CLI package. */ }
  probe('building deps')
  const deps: CliDeps = buildDeps({
    initialDepth: config.depth,
    statePath: config.stateDir + '/dsh-review.sqlite',
    sessionHost: {
      sessionController: ctx.sessionController, workspaceRegistry: ctx.workspaceRegistry, on: ctx.on?.bind(ctx),
    },
    repoPaths: config.repos,
    taskIntentSources: config.taskIntentSources,
    platform: config.platform,
    tokenConfigPath: config.tokenConfigPath,
    writableRepos: config.commentRepos,
    maxConcurrent: 2,
  })
  probe('deps built')

  probe('starting panel')
  const preflight = clients.length ? { clients, service:new PreflightService(config.stateDir, deps.runner) } : undefined
  const server: StartedServer = await startServer({
    preflight,
    store: deps.store,
    scheduler: deps.scheduler,
    forge: deps.forge,
    gate,
    findingsAccess, startAccess, repositories: Object.keys(config.repos),
    hostInfo: { dshVersion, platform: config.platform ?? 'gitcode', dbVersion: deps.store.schemaVersion,
      configSource: 'DSH_REVIEW_CONFIG' },
    operatorToken,
    modeForRepo,
    repoPathFor: repo => config.repos[repo] ?? '',
    port: config.port ?? 3087,
  })
  probe('panel up: ' + server.url)
  ctx.logger?.info('dsh-review 面板：%s', server.url)

  const targets = (config.targets ?? Object.keys(config.repos)).map(repo => ({ repo }))
  const trigger = new PollingTrigger({
    forge: deps.forge,
    submit: request => deps.scheduler.submit(request),
    currentRun: (repo, pr) => deps.store.currentRun(repo, pr),
    developmentBotLogins: new Set(config.developmentBotLogins?.map(login => login.toLowerCase())),
    previousConclusion: run => deps.scheduler.conclusion(run.repo, run.pr, run.baseSha, run.headSha),
    onPushEventProblem: (repo, message) => ctx.logger?.warn('dsh-review %s：%s', repo, message),
    repoPathFor: repo => config.repos[repo] ?? '',
    targets,
    modeForRepo,
    start: runId => deps.scheduler.start(runId),
  })

  if (config.resumeOnStart !== false) {
    const resumed = await deps.scheduler.resumeAfterRestart()
    probe('resumed ' + resumed.length + ' runs')
    if (resumed.length > 0) ctx.logger?.info('dsh-review 恢复了 %d 次未跑完的运行', resumed.length)
  }

  const intervalMs = (config.pollSeconds ?? 60) * 1000
  const stop = trigger.start(intervalMs, error => {
    probe('poll failed: ' + String(error))
    ctx.logger?.warn('dsh-review 轮询失败：%s', String(error))
  })
  probe('polling started every ' + intervalMs + 'ms')

  // cordis 的 effect 接受一个 setup，setup 返回清理函数；清理函数在部件卸载时才被调用。
  // 写成"setup 里直接清理"会让面板与数据库在启动瞬间就被关掉，症状是端口不监听、
  // 随后每个轮询都报 database is not open。
  ctx.effect?.(() => () => {
    stop()
    void server.close().finally(async () => { await preflight?.service.close(); await deps.close() })
  })

  probe('started: ' + targets.length + ' targets')
  ctx.logger?.info('dsh-review 已启动：%d 个仓库，每 %d 秒轮询', targets.length, config.pollSeconds ?? 60)
}
