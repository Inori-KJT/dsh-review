/**
 * 用 git 命令行实现的 VcsPort。
 *
 * 三条决定：
 *   1 diff 用 --unified=0 解析 hunk 头，只取行号范围，不保存整段文本，
 *      因为引擎只需要"哪些行变了"，需要内容时按 sha 单独读。
 *   2 readFileAt 一律按 sha 读（git show sha:path），保证读到的是那个版本，
 *      不受工作区当前状态影响。规则文件必须从 base 读，靠的就是这一点。
 *   3 worktree 建出来后设为只读（去掉写位），运行结束再恢复并清理。
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { BlameLine, DiffSummary, VcsPort } from '../core/ports.ts'
import type { CommitView } from '../app/eval.ts'

export interface GitCliOptions {
  /** 需要时用来取私有仓库的令牌；只用于 fetch。 */
  token?: string
  /** 远端地址；令牌存在时用它拼带凭据的临时 URL。 */
  remoteUrl?: string
  /** 本地包只读模式下，禁用远端和宿主 Git 配置。 */
  localOnly?: boolean
  worktreeParent?: string
  /** 单条 git 命令的超时。 */
  timeoutMs?: number
}

export function isolatedGitEnv(): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
}

export class GitCli implements VcsPort {
  private readonly options: GitCliOptions

  constructor(options: GitCliOptions = {}) {
    this.options = options
  }

  private git(repoPath: string, args: string[], allowFailure = false): string {
    try {
      return execFileSync('git', ['--no-replace-objects', '-C', repoPath, ...args], {
        env: this.options.localOnly ? isolatedGitEnv() : undefined,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: this.options.timeoutMs ?? 120000,
        maxBuffer: 64 * 1024 * 1024,
      })
    } catch (error) {
      if (allowFailure) return ''
      throw error
    }
  }

  /** 确保本地有该 sha；没有就 fetch。 */
  async ensureSha(repoPath: string, sha: string): Promise<void> {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha)) throw new Error('审查需要完整提交 SHA')
    try {
      this.git(repoPath, ['cat-file', '-e', `${sha}^{commit}`])
      return
    } catch {}
    if (this.options.localOnly) throw new Error('提交不在自审包内')
    const remote = this.options.remoteUrl ?? this.git(repoPath, ['remote', 'get-url', 'origin']).trim()
    const url = this.options.token && remote.startsWith('https://')
      ? remote.replace('https://', `https://oauth2:${this.options.token}@`)
      : remote
    this.git(repoPath, ['fetch', '--no-tags', '--quiet', '--', url, sha])
  }

  async diff(repoPath: string, base: string, head: string): Promise<DiffSummary> {
    await this.ensureSha(repoPath, base)
    await this.ensureSha(repoPath, head)
    const changedFiles = this.git(repoPath, ['diff', '--name-only', '-z', '--no-renames', base, head, '--']).split('\0').filter(Boolean)
    const raw = this.git(repoPath, ['-c', 'core.quotePath=false', 'diff', '--unified=0', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', base, head, '--'])
    const hunks: DiffSummary['hunks'] = []
    const headers = new Map<string, string>(changedFiles.flatMap(path => [
      [`diff --git a/${path} b/${path}`, path] as const,
      [`diff --git ${JSON.stringify('a/' + path)} ${JSON.stringify('b/' + path)}`, path] as const,
    ]))
    let changedLines = 0
    let current: string | undefined

    for (const line of raw.split('\n')) {
      if (line.startsWith('diff --git ')) {
        current = headers.get(line)
        continue
      }
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
      if (hunk && current) {
        const newStart = Number(hunk[3])
        const lines = Number(hunk[4] ?? 1)
        const oldLines = Number(hunk[2] ?? 1)
        hunks.push({ path: current, oldStart: Number(hunk[1]), oldLines, newStart, lines })
        changedLines += Math.max(lines, oldLines)
      }
    }
    return { changedFiles, changedLines, hunks }
  }

  async readPatch(repoPath: string, base: string, head: string, paths: string[]): Promise<string> {
    if (paths.length === 0) return ''
    await this.ensureSha(repoPath, base)
    await this.ensureSha(repoPath, head)
    return this.git(repoPath, ['--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', base, head, '--', ...paths])
  }

  async listRuleFiles(repoPath: string, base: string): Promise<string[]> {
    await this.ensureSha(repoPath, base)
    return this.git(repoPath, ['ls-tree', '-r', '-z', '--name-only', base, '--', '.dsh-review/']).split('\0').filter(Boolean)
  }

  async blame(repoPath: string, sha: string, path: string): Promise<BlameLine[]> {
    const raw = this.git(repoPath, ['-c', 'core.quotePath=false', 'blame', '--line-porcelain', sha, '--', path], true)
    if (!raw) return []
    const lines: BlameLine[] = []
    let current: BlameLine | undefined
    for (const line of raw.split('\n')) {
      const header = /^([a-f0-9]{40}|[a-f0-9]{64}) (\d+) (\d+)(?: \d+)?$/.exec(line)
      if (header) {
        current = { sha: header[1], originLine: Number(header[2]), line: Number(header[3]), author: '' }
        continue
      }
      if (!current) continue
      if (line.startsWith('author ')) current.author = line.slice(7)
      if (line.startsWith('filename ')) {
        const filename = line.slice(9)
        if (filename.startsWith('"')) {
          try { current.originPath = JSON.parse(filename) as string } catch {}
        } else {
          current.originPath = filename
        }
      }
      if (line.startsWith('\t')) {
        lines.push(current)
        current = undefined
      }
    }
    return lines
  }

  async readFileAt(repoPath: string, sha: string, path: string): Promise<string | undefined> {
    await this.ensureSha(repoPath, sha)
    const text = this.git(repoPath, ['show', `${sha}:${path}`], true)
    return text.length > 0 ? text : undefined
  }

  async isAncestor(repoPath: string, before: string, head: string): Promise<boolean> {
    await this.ensureSha(repoPath, head)
    try {
      await this.ensureSha(repoPath, before)
      this.git(repoPath, ['merge-base', '--is-ancestor', before, head])
      return true
    } catch {
      return false
    }
  }

  async withReviewTree<T>(repoPath: string, sha: string, use: (cwd: string) => Promise<T>): Promise<T> {
    await this.ensureSha(repoPath, sha)
    const directory = mkdtempSync(join(this.options.worktreeParent ?? tmpdir(), 'dsh-review-'))
    const tree = join(directory, 'tree')
    let added = false
    try {
      this.git(repoPath, ['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', tree, sha])
      added = true
      setReadOnly(tree, true)
      return await use(tree)
    } finally {
      try {
        if (added) {
          setReadOnly(tree, false)
          this.git(repoPath, ['worktree', 'remove', '--force', tree])
        }
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    }
  }

  async buildCandidate(): Promise<{ sha: string; conflicts: string[] }> {
    throw new Error('buildCandidate 属于 V2 的合并候选版本，MVP 未实现')
  }
}

/** 递归设置或恢复写位。只改权限位，不改时间戳。 */
export function setReadOnly(root: string, readOnly: boolean): void {
  walk(root)
  function walk(path: string): void {
    const info = lstatSync(path)
    if (info.isSymbolicLink()) return
    if (!readOnly && info.isDirectory()) chmodSync(path, (info.mode & 0o777) | 0o700)
    if (info.isDirectory()) {
      for (const entry of readdirSync(path)) {
        if (entry === '.git') continue
        walk(join(path, entry))
      }
    }
    if (readOnly) chmodSync(path, info.mode & 0o555)
  }
}

/**
 * 读提交历史，供评测集挖掘用。
 *
 * 一次 `git log -p` 拿全：提交头用不可见分隔符切分，hunk 头给出行范围。
 * 分两次调用会需要 N 次 git show，历史稍长就慢到不可用。
 */
export function readCommitViews(repoPath: string, limit = 400): CommitView[] {
  const raw = execFileSync('git', [
    '-C', repoPath, 'log', `-n${limit}`, '--unified=0', '--no-color', '--no-ext-diff',
    '--date=iso-strict',
    '--pretty=format:@@DSHREVIEW@@%H%x09%P%x09%aI%x09%s%x09%b%x1e',
    '-p',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 })

  const commits: CommitView[] = []
  const blocks = raw.split('@@DSHREVIEW@@').slice(1)
  for (const block of blocks) {
    const marker = block.indexOf('\u001e')
    if (marker < 0) continue
    const header = block.slice(0, marker)
    const diffText = block.slice(marker + 1)
    const fields = header.split('\t')
    const sha = fields[0]?.trim() ?? ''
    if (!sha) continue
    const parents = (fields[1] ?? '').trim().split(/\s+/).filter(Boolean)
    const at = fields[2]?.trim() ?? ''
    const subject = fields[3]?.trim() ?? ''
    const body = (fields[4] ?? '').trim()

    const changes: CommitView['changes'] = []
    let current: string | undefined
    for (const line of diffText.split('\n')) {
      if (line.startsWith('diff --git ')) {
        const match = / b\/(.+)$/.exec(line)
        current = match?.[1]
        continue
      }
      if (line.startsWith('rename to ')) { current = line.slice('rename to '.length).trim(); continue }
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)
      if (hunk && current) {
        changes.push({ path: current, newStart: Number(hunk[1]), lines: Number(hunk[2] ?? 1) })
      }
    }
    commits.push({ sha, parents, subject, body, at, changes })
  }
  return commits
}
