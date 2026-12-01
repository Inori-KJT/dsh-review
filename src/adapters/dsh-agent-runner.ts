/**
 * DSH 会话适配器：把一个 AgentRunnerRequest 变成一次真实的 DSH 会话。
 *
 * 这个文件里的每一条写法都来自 T0b 的实测，不是从文档推的：
 *   - 建会话用 sessionController.create（不是 createSession）
 *   - restrict 的允许名单只能写全局工具名，自己注册的工具对限制免疫
 *   - 注册工具时 output 必须同时给 schema 与 render
 *   - 守卫读 execution.arguments，不是 execution.args
 *   - 投递来源必须用 user-rpc，自定义来源会被静默丢弃
 *   - 等待空闲后根据宿主 turn/end 判定完成、失败或耗尽预算
 *
 * 只依赖结构类型，不 import 任何 @deepseek-ai 包，因此可以用假宿主单测。
 */
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

import type { AgentRunner, AgentRunnerRequest, AgentRunnerResult } from '../core/ports.ts'
import { sanitize } from '../core/sanitize.ts'

/* ---------- 宿主的结构类型 ---------- */

export interface ToolScope {
  restrict?(filter: { allow: string[] }): () => void
  guard?(guard: (execution: { name?: string; arguments?: unknown }) => string | undefined): () => void
  register?(tool: {
    name: string
    description: string
    parameters: unknown
    output: { schema: unknown; render: (args: unknown, value: unknown) => unknown }
    execute: (args: unknown, execution?: unknown) => unknown
  }): () => void
}

export interface AgentLike {
  id: string
  status: string
  session?: { header?: { cwd?: string; agentPreset?: string } }
  ctx?: { tools?: ToolScope }
  followup(message: unknown): void
  cancel?(): void
}

export interface SessionHost {
  sessionController: {
    resolveAgent(sessionId: string): Promise<{ agent?: AgentLike } | { error: unknown }>
    create(request: { sessionId: string; workspaceId: string; agentPreset?: string }): Promise<unknown>
    rename?(request: { sessionId: string; title: string }): Promise<unknown>
  }
  workspaceRegistry: { create(cwd: string): Promise<{ id: string }> }
  on?: (event: 'session/event', listener: (...args: unknown[]) => void) => void
}

/* ---------- 选项 ---------- */

export interface DshAgentRunnerOptions {
  /** 会话预设名，由 cordis.patch.yml 定义。 */
  finderPreset: string
  verifierPreset: string
  /** 允许的只读全局工具，只能写全局名。 */
  readOnlyTools: string[]
  /** 一个步骤内轮询 agent.status 的间隔。 */
  pollMs?: number
  /** 起会话之后、发提示词之前的额外装饰（例如设置模型）。 */
  decorate?: (agent: AgentLike, request: AgentRunnerRequest<unknown>) => Promise<void>
  /** 会话追踪：把 sessionId 与标题交出去，供面板跳转。 */
  onSession?: (info: { sessionId: string; role: string; profile: string; title: string }) => void
  /** 回合数读取器，由宿主从 session/event 统计后注入。 */
  turnCounter?: (sessionId: string) => number
}

export const DEFAULT_READ_ONLY_TOOLS = ['glob', 'grep', 'working_directory']

type TurnProgress = { started: number; ended?: 'done' | 'error' | 'budget' }

/* ---------- 路径围栏 ---------- */

/**
 * 把任意输入路径解析到 worktree 内的真实路径；越界返回 undefined。
 * 做两道判断：字面规范化，以及 realpath 复核，后者挡住指向外部的符号链接。
 */
export function containPath(root: string, raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined
  const rootReal = safeRealpath(root) ?? resolve(root)
  const contained = (path: string) => {
    const rel = relative(rootReal, path)
    return !isAbsolute(rel) && !rel.split(sep).some(part => part === '..' || part === '.git')
  }
  const candidate = isAbsolute(raw) ? raw : resolve(rootReal, raw)
  const lexical = resolve(candidate)
  if (!contained(lexical)) return undefined
  const real = safeRealpath(lexical)
  if (real === undefined) {
    // 文件不存在时 realpath 会失败；此时只认字面判断的结果，且要求它确实在 root 内。
    return lexical
  }
  return contained(real) ? real : undefined
}

function safeRealpath(path: string): string | undefined {
  try {
    return realpathSync(path)
  } catch {
    return undefined
  }
}

/* ---------- 运行器 ---------- */

export class DshAgentRunner implements AgentRunner {
  private readonly host: SessionHost
  private readonly options: DshAgentRunnerOptions
  private readonly active = new Map<string, TurnProgress>()
  private seq = 0

  constructor(host: SessionHost, options: DshAgentRunnerOptions) {
    this.host = host
    this.options = options
    host.on?.('session/event', (source, payload) => {
      const session = source as { id?: string; header?: { id?: string } } | undefined
      const event = payload as { type?: string; data?: { reason?: { kind?: string } } } | undefined
      const progress = this.active.get(session?.id ?? session?.header?.id ?? '')
      if (!progress) return
      if (event?.type === 'turn/start') {
        progress.started += 1
        progress.ended = undefined
      }
      if (event?.type === 'turn/end') {
        const kind = event.data?.reason?.kind
        progress.ended = kind === 'completed' ? 'done' : kind === 'max-tokens' ? 'budget' : 'error'
      }
    })
  }

  async run<T>(request: AgentRunnerRequest<T>): Promise<AgentRunnerResult<T>> {
    const startedAt = Date.now()
    const preset = request.role === 'finder' ? this.options.finderPreset : this.options.verifierPreset
    const sessionId = `dsh-review-${request.role}-${(this.seq += 1).toString().padStart(3, '0')}-${startedAt}`
    const items: T[] = []
    const submittedIds = new Set<string>()
    const disposers: Array<() => void> = []
    let ended: AgentRunnerResult<T>['ended'] = 'error'

    if (request.signal?.aborted) {
      return { sessionId, items, usage: { turns: 0, durationMs: 0 }, ended: 'error' }
    }

    const agent = await this.ensureAgent(sessionId, request.cwd, preset, request)
    if (!agent) return { sessionId, items, usage: { turns: 0, durationMs: Date.now() - startedAt }, ended: 'error' }
    const progress = this.host.on ? { started: 0 } : undefined
    if (progress) this.active.set(sessionId, progress)

    try {
      // 1 限制工具：只写全局工具名；自己注册的工具对限制免疫。
      const allow = request.readOnlyTools.filter(name => this.options.readOnlyTools.includes(name))
      const tools = agent.ctx?.tools
      if (request.readBaseFile && (!tools?.restrict || !tools.guard || !tools.register)) {
        throw new Error('评审会话缺少必需的工具隔离接口')
      }
      if (tools?.restrict) disposers.push(tools.restrict({ allow }))

      // 2 守卫：读 execution.arguments，越界即拒。
      if (tools?.guard) {
        disposers.push(tools.guard(execution => {
          const args = (execution?.arguments ?? {}) as Record<string, unknown>
          const raw = args.path ?? args.file_path ?? args.filePath
          if (typeof raw !== 'string') return undefined
          return containPath(request.cwd, raw) ? undefined : `拒绝访问工作目录之外的路径: ${raw}`
        }))
      }

      // 3 自注册只读工具，把路径判断放在引擎侧，不依赖宿主行为。
      if (tools?.register) {
        const readParameters = {
          type: 'object', additionalProperties: false, required: ['path'],
          properties: { path: { type: 'string' }, startLine: { type: 'integer', minimum: 1 }, limit: { type: 'integer', minimum: 1 } },
        }
        disposers.push(tools.register({
          name: 'read_file',
          description: '读取工作目录内某个相对路径的文本。只接受相对路径，越界一律拒绝。',
          parameters: readParameters,
          output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
          },
          execute: args => {
            const input = args as { path?: string; startLine?: number; limit?: number }
            const target = input.path && !isAbsolute(input.path) && containPath(request.cwd, input.path)
            if (!target) throw new Error(`拒绝：${String(input.path)} 在允许范围之外`)
            if (!statSync(target).isFile()) throw new Error(`不是文件: ${String(input.path)}`)
            const text = excerpt(readFileSync(target, 'utf8'), input.startLine, input.limit)
            return { path: relative(request.cwd, target), text }
          },
        }))
        if (request.readBaseFile) {
          disposers.push(tools.register({
            name: 'search_files',
            description: '在 head 工作目录中列出文件，或按 literal 文本查找。不会跟随链接。',
            parameters: {
              type: 'object', additionalProperties: false,
              properties: { path: { type: 'string' }, text: { type: 'string', maxLength: 256 } },
            },
            output: {
              schema: { type: 'object', additionalProperties: true },
              render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
            },
            execute: args => searchFiles(request.cwd, args as { path?: string; text?: string }),
          }))
          const readBaseFile = request.readBaseFile
          disposers.push(tools.register({
            name: 'read_base_file',
            description: '读取本次 PR 的固定 base 版本中的相对路径。',
            parameters: readParameters,
            output: {
              schema: { type: 'object', additionalProperties: true },
              render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
            },
            execute: async args => {
              const { path, startLine, limit } = args as { path?: string; startLine?: number; limit?: number }
              if (!path || isAbsolute(path) || path.split(/[/\\]/).some(part => part === '..' || part === '.git') || path.includes('\0')) {
                throw new Error('base 文件只接受工作目录内的相对路径')
              }
              const text = await readBaseFile(path)
              return text === undefined ? { path, missing: true } : { path, text: excerpt(text, startLine, limit) }
            },
          }))
        }

        let declaredClean = false
        if (request.role === 'finder') {
          disposers.push(tools.register({
            name: 'finish_without_findings',
            description: '已检查完本次分配的范围且没有可报告的缺陷。返回后结束会话。',
            parameters: { type: 'object', additionalProperties: false, properties: {} },
            output: {
              schema: { type: 'object', properties: { count: { type: 'integer' } } },
              render: () => [{ type: 'text', text: '零项已记录，检查结束。' }],
            },
            execute: () => {
              if (items.length) throw new Error('本会话已有发现')
              declaredClean = true
              return { count: 0 }
            },
          }))
        }

        // 4 提交工具：结构化入口，参数由适配器再校验一遍。
        disposers.push(tools.register({
          name: request.submit.name,
          description: request.role === 'finder'
            ? '提交一条评审发现。trigger 是触发条件，outcome 是错误结果，两者必填。'
            : '提交一条核实意见。verdict 与 reproducesOnBase 必填。',
          parameters: request.submit.schema as Record<string, unknown>,
          output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
          },
          execute: args => {
            if (declaredClean) throw new Error('本会话已声明零项')
            if (items.length >= request.submit.max) {
              throw new Error(`已达本次上限 ${request.submit.max} 条`)
            }
            if (request.findingIds) {
              const vote = args as { findingId?: string; verdict?: string; reproducesOnBase?: string } | undefined
              if (typeof vote?.findingId !== 'string' || !request.findingIds.includes(vote.findingId)) {
                throw new Error('findingId 不属于本批')
              }
              if (submittedIds.has(vote.findingId)) throw new Error('本会话已经提交该 findingId')
              if (!['stands', 'rejected', 'uncertain'].includes(vote.verdict ?? '') ||
                  !['yes', 'no', 'unknown'].includes(vote.reproducesOnBase ?? '')) throw new Error('核实意见缺少有效结论')
              submittedIds.add(vote.findingId)
            }
            items.push(args as T)
            return { accepted: true, count: items.length }
          },
        }))
      }

      // 5 发提示词。来源必须是 user-rpc，否则消息会被静默丢弃。
      const message = {
        id: `dsh-review-${sessionId}`,
        role: 'user',
        content: [{ type: 'text', text: request.prompt }],
        source: { kind: 'user-rpc', rpcId: `dsh-review-${sessionId}` },
      }
      agent.followup(message)

      // 6 等待：running → idle，或超时/取消。
      const wait = await this.waitDone(agent, request, startedAt, progress)
      ended = wait.ended
      if (wait.ended === 'budget' || wait.ended === 'error') {
        try { agent.cancel?.() } catch {}
      }
    } finally {
      this.active.delete(sessionId)
      for (const dispose of disposers) {
        try { if (typeof dispose === 'function') dispose() } catch {}
      }
    }

    return {
      sessionId,
      items,
      usage: {
        turns: progress?.started ?? this.options.turnCounter?.(sessionId) ?? 0,
        durationMs: Date.now() - startedAt,
      },
      ended,
    }
  }

  private async ensureAgent(
    sessionId: string,
    cwd: string,
    preset: string,
    request: AgentRunnerRequest<unknown>,
  ): Promise<AgentLike | undefined> {
    const resolved = await this.host.sessionController.resolveAgent(sessionId)
    let agent = 'agent' in resolved ? resolved.agent : undefined
    if (!agent) {
      const workspace = await this.host.workspaceRegistry.create(cwd)
      await this.host.sessionController.create({ sessionId, workspaceId: workspace.id, agentPreset: preset })
      const again = await this.host.sessionController.resolveAgent(sessionId)
      agent = 'agent' in again ? again.agent : undefined
    }
    if (!agent) return undefined
    try {
      await this.host.sessionController.rename?.({
        sessionId,
        title: `dsh-review ${request.role}/${request.profile}`,
      })
    } catch {}
    this.options.onSession?.({
      sessionId,
      role: request.role,
      profile: request.profile,
      title: `dsh-review ${request.role}/${request.profile}`,
    })
    if (this.options.decorate) await this.options.decorate(agent, request)
    return agent
  }

  private async waitDone(
    agent: AgentLike,
    request: AgentRunnerRequest<unknown>,
    startedAt: number,
    progress?: TurnProgress,
  ): Promise<{ ended: 'done' | 'budget' | 'error' }> {
    const pollMs = this.options.pollMs ?? 500
    const deadline = startedAt + request.budget.maxMs
    let sawRunning = false
    while (Date.now() < deadline) {
      if (request.signal?.aborted) return { ended: 'error' }
      const status = agent.status
      if (status === 'running' || status === 'working' || status === 'busy') sawRunning = true
      if (status === 'idle') {
        if (progress && (progress.ended || sawRunning)) return { ended: progress.ended ?? 'error' }
        if (!progress && sawRunning) return { ended: 'done' }
      }
      const turns = progress?.started ?? this.options.turnCounter?.(agent.id) ?? 0
      if (request.budget.maxTurns > 0 && turns >= request.budget.maxTurns) return { ended: 'budget' }
      await new Promise(resolveSleep => setTimeout(resolveSleep, pollMs))
    }
    return { ended: 'budget' }
  }
}

function excerpt(text: string, startLine = 1, limit = 200): string {
  if (!Number.isSafeInteger(startLine) || startLine < 1 || !Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('行号和行数必须为正整数')
  }
  return sanitize(text.split('\n').slice(startLine - 1, startLine - 1 + Math.min(limit, 200)).join('\n').slice(0, 16000)).text
}

function searchFiles(root: string, input: { path?: string; text?: string }) {
  const path = input.path ?? '.'
  const directory = !isAbsolute(path) && containPath(root, path)
  if (!directory || !statSync(directory).isDirectory()) throw new Error('只能在工作目录内搜索')
  if (input.text !== undefined && (typeof input.text !== 'string' || !input.text || input.text.length > 256)) {
    throw new Error('搜索文本必须包含 1 至 256 字符')
  }
  const directories = [directory]
  const results: Array<{ path: string; line?: number; text?: string }> = []
  let visited = 0
  let truncated = false
  while (directories.length > 0) {
    const parent = directories.pop()!
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (++visited > 2000 || results.length >= 50) return { results, truncated: true }
      if (entry.name === '.git' || entry.isSymbolicLink()) continue
      const full = join(parent, entry.name)
      if (entry.isDirectory()) directories.push(full)
      if (!entry.isFile()) continue
      const relativePath = relative(root, full)
      if (input.text === undefined) {
        results.push({ path: relativePath })
        continue
      }
      if (statSync(full).size > 256_000) {
        truncated = true
        continue
      }
      const text = readFileSync(full, 'utf8')
      if (text.includes('\0')) continue
      const lines = text.split('\n')
      for (let index = 0; index < lines.length; index += 1) {
        if (!lines[index].includes(input.text)) continue
        results.push({ path: relativePath, line: index + 1, text: sanitize(lines[index].slice(0, 400)).text })
        if (results.length >= 50) return { results, truncated: true }
      }
    }
  }
  return { results, truncated }
}
