export interface ForgeHttpOptions {
  apiBase?: string
  token?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
  writesEnabled?: boolean
}

export class NotEnabled extends Error {
  constructor(what: string) {
    super(`${what} 在只读模式下未启用`)
    this.name = 'NotEnabled'
  }
}

export class ForgeResponseError extends Error {
  readonly status: number

  constructor(platform: string, path: string, status: number) {
    super(`${platform} ${path} 返回 ${status}`)
    this.status = status
  }
}

export class ForgeHttp {
  private readonly base: string
  private readonly fetchImpl: typeof fetch
  private readonly platform: string
  private readonly token: string
  private readonly options: ForgeHttpOptions

  constructor(
    platform: string,
    base: string,
    token: string,
    options: ForgeHttpOptions,
  ) {
    this.platform = platform
    this.token = token
    this.options = options
    this.base = (options.apiBase ?? base).replace(/\/+$/, '')
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  async get<T>(path: string, query: Record<string, string | number> = {}): Promise<T> {
    return await this.request(path, query) as T
  }

  async pages<T>(path: string, query: Record<string, string | number> = {}): Promise<T[]> {
    const results: T[] = []
    for (let page = 1; ; page += 1) {
      const batch = await this.get<T[]>(path, { ...query, per_page: 100, page })
      results.push(...batch)
      if (batch.length < 100) return results
    }
  }

  assertWritable(): void {
    if (!this.options.writesEnabled) throw new NotEnabled('平台写操作')
  }

  async post(path: string, body: object): Promise<void> {
    this.assertWritable()
    await this.request(path, {}, body)
  }

  private async request(path: string, query: Record<string, string | number>, body?: object): Promise<unknown> {
    const url = new URL(`${this.base}${path}`)
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value))
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 20_000)
    try {
      const accept = this.platform === 'GitHub' ? 'application/vnd.github+json' : 'application/json'
      const headers: Record<string, string> = { accept, authorization: `Bearer ${this.token}` }
      if (body) headers['content-type'] = 'application/json'
      const response = await this.fetchImpl(url, {
        method: body ? 'POST' : 'GET', signal: controller.signal, redirect: 'error', headers,
        body: body ? JSON.stringify(body) : undefined,
      })
      if (!response.ok) throw new ForgeResponseError(this.platform, path, response.status)
      if (!body) return await response.json()
      await response.body?.cancel()
    } finally {
      clearTimeout(timer)
    }
  }
}

export function repoPath(repo: string): string {
  const parts = repo.split('/')
  if (parts.length !== 2 || parts.some(part => !/^[\p{L}\p{N}_.-]+$/u.test(part) || /^\.{1,2}$/.test(part))) {
    throw new Error('仓库名必须是 owner/repo')
  }
  return `/repos/${parts.map(encodeURIComponent).join('/')}`
}

export function pullPath(repo: string, pr: number): string {
  if (!Number.isSafeInteger(pr) || pr < 1) throw new Error('需要合法的 PR 编号')
  return `${repoPath(repo)}/pulls/${pr}`
}

export function commitStatusPath(repo: string, sha: string): string {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) throw new Error('状态需要完整提交 SHA')
  return `${repoPath(repo)}/statuses/${sha}`
}
