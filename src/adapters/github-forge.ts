import type { Finding } from '../core/model.ts'
import type { CommentSummary, ForgeCapabilities, ForgePort, PlatformApproval, PullDetail, PullSummary } from '../core/ports.ts'
import { inlineBody } from '../core/review-comment.ts'
import { sanitize } from '../core/sanitize.ts'
import { commitStatusPath, ForgeHttp, ForgeResponseError, pullPath, repoPath, type ForgeHttpOptions } from './forge-http.ts'

export class GitHubForge implements ForgePort {
  readonly capabilities: Readonly<ForgeCapabilities> = Object.freeze({
    requiredCustomStatus: true, pipelineGate: true, inlineComments: true, resolveThreads: true,
    webhookOnPush: true, approvalResetOnPush: true, requireUpToDate: true,
  })
  private readonly http: ForgeHttp

  constructor(options: ForgeHttpOptions = {}) {
    const token = options.token ?? process.env.GITHUB_TOKEN
    if (!token) throw new Error('未提供 GitHub 令牌：设置 GITHUB_TOKEN')
    this.http = new ForgeHttp('GitHub', 'https://api.github.com', token, options)
  }

  async listPulls(query: Parameters<ForgePort['listPulls']>[0]): Promise<PullSummary[]> {
    const rows = await this.http.pages<GitHubPull>(`${repoPath(query.repo)}/pulls`, { state: query.state })
    return rows.map(toPull).filter(pull => pull.headSha && (!query.updatedSince ||
      Date.parse(pull.updatedAt) >= Date.parse(query.updatedSince)))
  }

  async getPull(repo: string, pr: number): Promise<PullDetail | undefined> {
    try {
      return toPull(await this.http.get<GitHubPull>(pullPath(repo, pr)))
    } catch (error) {
      if (error instanceof ForgeResponseError && error.status === 404) return undefined
      throw error
    }
  }

  async listComments(repo: string, pr: number, since?: string): Promise<CommentSummary[]> {
    const query = since ? { since } : undefined
    const [conversation, inline] = await Promise.all([
      this.http.pages<GitHubComment>(issueCommentsPath(repo, pr), query),
      this.http.pages<GitHubComment>(`${pullPath(repo, pr)}/comments`, query),
    ])
    return [...conversation, ...inline].map(toComment)
  }

  listReplies(repo: string, pr: number, since?: string): Promise<CommentSummary[]> {
    return this.listComments(repo, pr, since)
  }

  async readApproval(repo: string, pr: number, base: string, head: string): Promise<PlatformApproval> {
    const reviews = await this.http.pages<{ user?: { login?: string }; state?: string; commit_id?: string }>(
      pullPath(repo, pr) + '/reviews')
    const pull = await this.getPull(repo, pr)
    if (!pull || pull.number !== pr || pull.baseSha !== base || pull.headSha !== head) return { state: 'stale' }
    const latest = new Map<string, 'approved' | 'changes_requested'>()
    for (const review of reviews) {
      const login = review.user?.login
      if (!login || !['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state ?? '')) continue
      if (review.commit_id !== head || review.state === 'DISMISSED') latest.delete(login)
      else latest.set(login, review.state === 'APPROVED' ? 'approved' : 'changes_requested')
    }
    return { state: 'observed', reviewers: [...latest].map(([login, decision]) => ({ login, decision })) }
  }

  async readMergeable(repo: string, pr: number): Promise<{ mergeable: boolean; conflictPassed: boolean }> {
    const row = await this.http.get<GitHubPull>(pullPath(repo, pr))
    return { mergeable: row.mergeable === true && row.mergeable_state === 'clean', conflictPassed: row.mergeable === true }
  }

  async postInline(repo: string, pr: number, finding: Finding): Promise<void> {
    this.http.assertWritable()
    await this.http.post(`${pullPath(repo, pr)}/comments`, {
      body: inlineBody(finding), commit_id: finding.headSha,
      path: finding.defectLocation.path, line: finding.defectLocation.startLine, side: 'RIGHT',
    })
  }

  async postSummary(repo: string, pr: number, body: string): Promise<void> {
    this.http.assertWritable()
    await this.http.post(issueCommentsPath(repo, pr), { body: sanitize(body).text })
  }

  async setStatus(repo: string, sha: string, state: 'pending' | 'success' | 'failed', description: string): Promise<void> {
    this.http.assertWritable()
    await this.http.post(commitStatusPath(repo, sha), {
      state: state === 'failed' ? 'failure' : state, context: 'ai-review', description: sanitize(description).text.slice(0, 140),
    })
  }

  async publicationLogin(): Promise<string> {
    return (await this.http.get<{ login?: string }>('/user')).login ?? ''
  }
}

interface GitHubPull {
  number: number
  title?: string
  body?: string | null
  state?: string
  mergeable?: boolean | null
  mergeable_state?: string
  head?: { sha?: string }
  base?: { sha?: string }
  user?: { login?: string }
  updated_at?: string
}

interface GitHubComment {
  id: number
  user?: { login?: string }
  body?: string
  updated_at?: string
  created_at?: string
  path?: string
  start_line?: number | null
  line?: number | null
  side?: string
}

function issueCommentsPath(repo: string, pr: number): string {
  return pullPath(repo, pr).replace(/\/pulls\/(\d+)$/, '/issues/$1/comments')
}

function toPull(row: GitHubPull): PullDetail {
  return {
    number: row.number, headSha: row.head?.sha ?? '', baseSha: row.base?.sha ?? '',
    title: row.title ?? '', description: row.body ?? '', author: row.user?.login ?? '', updatedAt: row.updated_at ?? '',
    isOpen: row.state ? row.state === 'open' : undefined,
  }
}

function toComment(row: GitHubComment): CommentSummary {
  return {
    id: String(row.id), author: row.user?.login ?? '', body: row.body ?? '', at: row.updated_at ?? row.created_at ?? '',
    ...(row.path && row.line && row.side === 'RIGHT' ? {
      location: { path: row.path, startLine: row.start_line ?? row.line, endLine: row.line },
    } : {}),
  }
}
