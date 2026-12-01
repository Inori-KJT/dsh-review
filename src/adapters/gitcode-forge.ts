/**
 * GitCode 平台适配器。发布须由 GuardedForge 为已授权的运行启用。
 *
 * 认证用访问令牌，从 GITCODE_TOKEN 环境变量或 GITCODE_CONFIG 指向的 JSON 文件读。
 * 令牌通过 Authorization 请求头发送。
 */
import { readFileSync } from 'node:fs'

import type {
  CommentSummary, ForgeCapabilities, ForgePort, PlatformApproval, PullDetail, PullSummary, RepositoryPush,
} from '../core/ports.ts'
import type { Finding } from '../core/model.ts'
import { inlineBody } from '../core/review-comment.ts'
import { sanitize } from '../core/sanitize.ts'
import { commitStatusPath, ForgeHttp, ForgeResponseError, pullPath, repoPath, type ForgeHttpOptions } from './forge-http.ts'

export { NotEnabled } from './forge-http.ts'
export type GitCodeOptions = ForgeHttpOptions & { tokenConfigPath?: string }

function readToken(options: GitCodeOptions): string {
  if (options.token) return options.token
  const fromEnv = process.env.GITCODE_TOKEN
  if (fromEnv) return fromEnv
  const configPath = options.tokenConfigPath ?? process.env.GITCODE_CONFIG
  if (!configPath) throw new Error('未提供 GitCode 令牌：设置 GITCODE_TOKEN 或 GITCODE_CONFIG')
  const raw = JSON.parse(readFileSync(configPath, 'utf8')) as { token?: string }
  if (!raw.token) throw new Error(`${configPath} 里没有 token 字段`)
  return raw.token
}

export class GitCodeForge implements ForgePort {
  readonly capabilities: Readonly<ForgeCapabilities> = Object.freeze({
    requiredCustomStatus: false, pipelineGate: true, inlineComments: true, resolveThreads: true,
    webhookOnPush: true, approvalResetOnPush: true, requireUpToDate: true,
  })
  private readonly http: ForgeHttp

  constructor(options: GitCodeOptions = {}) {
    this.http = new ForgeHttp('GitCode', 'https://api.gitcode.com/api/v5', readToken(options), options)
  }

  async listPulls(query: { repo: string; state: 'open' | 'all'; updatedSince?: string }): Promise<PullSummary[]> {
    const rows = await this.http.pages<GitCodePull>(`${repoPath(query.repo)}/pulls`, {
      state: query.state, ...(query.updatedSince ? { since: query.updatedSince } : {}),
    })
    return rows.map(toSummary).filter(pull => pull.headSha.length > 0)
  }

  async getPull(repo: string, pr: number): Promise<PullDetail | undefined> {
    try {
      const row = await this.http.get<GitCodePull>(pullPath(repo, pr))
      return { ...toSummary(row), title: row.title ?? '', description: row.body ?? '', isOpen: row.state ? row.state === 'open' : undefined }
    } catch (error) {
      if (error instanceof ForgeResponseError && error.status === 404) return undefined
      throw error
    }
  }

  async listRecentPushes(repo: string): Promise<RepositoryPush[]> {
    const response = await this.http.get<GitCodeEvent[] | { events?: GitCodeEvent[] }>(`${repoPath(repo)}/events`,
      { filter: 'push', per_page: 100 })
    const rows = Array.isArray(response) ? response : response?.events
    if (!Array.isArray(rows)) throw new Error('GitCode 推送事件返回格式无效')
    return rows.flatMap(row => {
      const event = row.push_data
      const actor = row.author_username ?? row.author?.username
      if (event?.ref_type !== 'branch' || !['created', 'pushed'].includes(event.action ?? '') ||
          !actor || !event.ref || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(event.commit_to ?? '')) return []
      return [{ actor, branch: event.ref, headSha: event.commit_to! }]
    })
  }

  async listComments(repo: string, pr: number, since?: string): Promise<CommentSummary[]> {
    let rows: GitCodeComment[]
    try {
      rows = await this.http.pages<GitCodeComment>(`${pullPath(repo, pr)}/comments`)
    } catch (error) {
      if (!(error instanceof ForgeResponseError) || error.status !== 404) throw error
      try {
        rows = await this.http.pages<GitCodeComment>(`${repoPath(repo)}/issues/${pr}/comments`)
      } catch (fallbackError) {
        if (fallbackError instanceof ForgeResponseError && fallbackError.status === 404) return []
        throw fallbackError
      }
    }
    return rows.filter(row => !since || Date.parse(row.updated_at ?? row.created_at ?? '') >= Date.parse(since))
      .map(toComment)
  }

  async readApproval(repo: string, pr: number, base: string, head: string): Promise<PlatformApproval> {
    const row = await this.http.get<GitCodePull>(pullPath(repo, pr))
    if (row.number !== pr || row.head?.sha !== head || row.base?.sha !== base) return { state: 'stale' }
    if (!Array.isArray(row.assignees)) return { state: 'unavailable' }
    return { state: 'observed', reviewers: row.assignees.map(person => ({
      login: person.login ?? person.username ?? '未知用户',
      decision: person.accept === true ? 'approved' : person.accept === false ? 'pending' : 'unknown',
    })) }
  }

  async readMergeable(repo: string, pr: number): Promise<{ mergeable: boolean; conflictPassed: boolean }> {
    const row = await this.http.get<GitCodePull>(pullPath(repo, pr))
    return { mergeable: row.mergeable === true, conflictPassed: (row.mergeable_state?.conflict_passed ?? row.conflict_passed) === true }
  }

  async postInline(repo: string, pr: number, finding: Finding, base?: string): Promise<void> {
    this.http.assertWritable()
    const current = await this.getPull(repo, pr)
    if (current?.headSha !== finding.headSha || current.isOpen === false || (base && current.baseSha !== base)) {
      throw new Error('行内评论的 PR 版本已过期')
    }
    await this.http.post(`${pullPath(repo, pr)}/comments`, {
      body: inlineBody(finding), path: finding.defectLocation.path,
      position: finding.defectLocation.startLine, position_type: 'text',
    })
  }

  async postSummary(repo: string, pr: number, body: string): Promise<void> {
    this.http.assertWritable()
    await this.http.post(`${pullPath(repo, pr)}/comments`, { body: sanitize(body).text })
  }

  async setStatus(repo: string, sha: string, state: 'pending' | 'success' | 'failed', description: string): Promise<void> {
    this.http.assertWritable()
    await this.http.post(commitStatusPath(repo, sha), { state, context: 'ai-review', description: sanitize(description).text.slice(0, 140) })
  }

  listReplies(repo: string, pr: number, since?: string): Promise<CommentSummary[]> {
    return this.listComments(repo, pr, since)
  }

  async publicationLogin(): Promise<string> {
    const user = await this.http.get<{ login?: string; username?: string }>('/user')
    return user.login ?? user.username ?? ''
  }
}

interface GitCodePull {
  assignees?: Array<{ login?: string; username?: string; accept?: boolean | null }>
  number: number
  title?: string
  body?: string
  state?: string
  mergeable?: boolean
  conflict_passed?: boolean
  mergeable_state?: { conflict_passed?: boolean }
  head?: { sha?: string; ref?: string; repo?: { full_name?: string } }
  base?: { sha?: string; ref?: string }
  user?: { login?: string; username?: string }
  updated_at?: string
}

interface GitCodeEvent {
  author_username?: string
  author?: { username?: string }
  push_data?: { action?: string; commit_to?: string; ref?: string; ref_type?: string }
}

interface GitCodeComment {
  id: number | string
  body?: string
  user?: { login?: string; username?: string }
  created_at?: string
  updated_at?: string
  position?: { new_path?: string; new_line?: number }
}

function toComment(row: GitCodeComment): CommentSummary {
  const { new_path: path, new_line: line } = row.position ?? {}
  return {
    id: String(row.id), author: row.user?.login ?? row.user?.username ?? '', body: row.body ?? '',
    at: row.updated_at ?? row.created_at ?? '',
    ...(path && line ? { location: { path, startLine: line, endLine: line } } : {}),
  }
}

function toSummary(row: GitCodePull): PullSummary {
  return {
    number: row.number,
    headSha: row.head?.sha ?? '',
    baseSha: row.base?.sha ?? '',
    author: row.user?.login ?? row.user?.username ?? '',
    updatedAt: row.updated_at ?? '',
    headRef: row.head?.ref,
    headRepository: row.head?.repo?.full_name,
  }
}
