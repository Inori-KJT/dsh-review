import type { Finding, PublishMode } from '../core/model.ts'
import type { ForgePort } from '../core/ports.ts'
import { GitCodeForge, type GitCodeOptions } from './gitcode-forge.ts'
import { GitHubForge } from './github-forge.ts'
import type { ReadTaskBasis } from './task-basis.ts'
import type { ForgeHttpOptions } from './forge-http.ts'

export class WriteNotAllowed extends Error {
  constructor(repo: string, reason: string) {
    super(`拒绝写入 ${JSON.stringify(repo)}：${reason}`)
    this.name = 'WriteNotAllowed'
  }
}

export class GuardedForge implements ForgePort {
  readonly #forge: ForgePort
  readonly #writableRepos: ReadonlySet<string>
  readonly #mode: PublishMode

  readonly #readBasis?: ReadTaskBasis

  constructor(forge: ForgePort, writableRepos: Iterable<string> = [], mode: PublishMode = 'record', readBasis?: ReadTaskBasis) {
    this.#readBasis = readBasis
    this.#forge = forge
    this.#writableRepos = new Set(writableRepos)
    this.#mode = mode
  }

  static gitCode(options: GitCodeOptions, writableRepos?: readonly string[], readBasis?: ReadTaskBasis): GuardedForge {
    return new GuardedForge(new GitCodeForge({ ...options, writesEnabled: Boolean(writableRepos?.length) }), writableRepos, 'record', readBasis)
  }

  static gitHub(options: ForgeHttpOptions, writableRepos?: readonly string[], readBasis?: ReadTaskBasis): GuardedForge {
    return new GuardedForge(new GitHubForge({ ...options, writesEnabled: Boolean(writableRepos?.length) }), writableRepos, 'record', readBasis)
  }

  /** 每次运行单独绑定模式，避免并发运行共享可变的发布权限。 */
  forRun(mode: PublishMode): ForgePort {
    return new GuardedForge(this.#forge, this.#writableRepos, mode, this.#readBasis)
  }

  get capabilities() {
    return this.#forge.capabilities
  }

  listPulls(query: Parameters<ForgePort['listPulls']>[0]) {
    return this.#forge.listPulls(query)
  }

  async listRecentPushes(repo: string) {
    return await this.#forge.listRecentPushes?.(repo) ?? []
  }

  async getPull(repo: string, pr: number) {
    const pull = await this.#forge.getPull(repo, pr)
    if (!pull || !this.#readBasis) return pull
    const taskBasis = await this.#readBasis(repo, pr, pull.author, this.#forge)
    return taskBasis ? { ...pull, taskBasis } : pull
  }

  listComments(repo: string, pr: number, since?: string) {
    return this.#forge.listComments(repo, pr, since)
  }

  async readApproval(repo: string, pr: number, base: string, head: string) {
    return await this.#forge.readApproval?.(repo, pr, base, head) ?? { state: 'unavailable' as const }
  }

  readMergeable(repo: string, pr: number) {
    return this.#forge.readMergeable(repo, pr)
  }

  listReplies(repo: string, pr: number, since?: string) {
    return this.#forge.listReplies(repo, pr, since)
  }

  async publicationLogin(): Promise<string> {
    return await this.#forge.publicationLogin?.() ?? ''
  }

  async postInline(repo: string, pr: number, finding: Finding, ...version: [base?: string]): Promise<void> {
    this.#assertWritable(repo)
    await this.#forge.postInline(repo, pr, finding, ...version)
  }

  async postSummary(repo: string, pr: number, body: string): Promise<void> {
    this.#assertWritable(repo)
    await this.#forge.postSummary(repo, pr, body)
  }

  async setStatus(repo: string, sha: string, state: Parameters<ForgePort['setStatus']>[2], description: string): Promise<void> {
    this.#assertWritable(repo)
    await this.#forge.setStatus(repo, sha, state, description)
  }

  #assertWritable(repo: string): void {
    if (!this.#writableRepos.has(repo)) throw new WriteNotAllowed(repo, '仓库不在可写白名单中')
    if (this.#mode !== 'comment' && this.#mode !== 'block') {
      throw new WriteNotAllowed(repo, `发布模式 ${JSON.stringify(this.#mode)} 未授权写入`)
    }
  }
}
