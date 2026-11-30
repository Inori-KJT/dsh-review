/**
 * 轮询触发。只看 head 变化，其余事件一律不建运行。
 *
 * 这是第 1 条不变量的实现位置：评论、回复、线程 resolve 只该写 feedback，
 * 永远不能创建运行。因此本模块只比较 head，不读评论内容做触发。
 *
 * 增量重审的规则也在这里：同一 PR 的新 head 触发第 N+1 轮，`since` 取上一轮的 head。
 */
import type { Depth, PublishMode, ReviewConclusion, Run } from '../core/model.ts'
import type { ForgePort, PullSummary, RepositoryPush } from '../core/ports.ts'
import type { SubmitRequest, SubmitResult } from './scheduler.ts'

export interface TriggerTarget {
  repo: string
  /** 只看基于这些分支的 PR；为空表示不过滤。 */
  baseRefs?: string[]
}

export interface PollingTriggerOptions {
  forge: ForgePort
  /** 提交入口，注入 Scheduler 的 submit。 */
  submit: (request: SubmitRequest) => Promise<SubmitResult>
  /** 查询当前记录，避免在全局历史分页里推断版本。 */
  currentRun?: (repo: string, pr: number) => Promise<Run | undefined>
  listRuns?: () => Promise<Run[]>
  developmentBotLogins?: ReadonlySet<string>
  previousConclusion?: (run: Run) => Promise<ReviewConclusion>
  onPushEventProblem?: (repo: string, message: string) => void
  /** 每个仓库在本地的克隆路径。 */
  repoPathFor: (repo: string) => string
  targets: TriggerTarget[]
  depth?: Depth
  mode?: PublishMode
  modeForRepo?: (repo: string) => PublishMode
  /**
   * 提交之后推进该运行。不给就只提交，运行会停在 queued。
   * 单独拆出来，是为了让"提交"与"推进"各自可测，也便于将来换成队列。
   */
  start?: (runId: string) => Promise<unknown>
}

export interface PollOutcome {
  /** 本次新建或复用的运行。 */
  submitted: Array<{ repo: string; pr: number; headSha: string; runId: string; reused: boolean; round: number; since?: string }>
  /** 被熔断拦下的。 */
  blocked: Array<{ repo: string; pr: number; reason: string }>
  /** 因 head 未变而跳过的。 */
  unchanged: number
}

export class PollingTrigger {
  private readonly options: PollingTriggerOptions
  private awaitingPushEvents = new Set<string>()

  constructor(options: PollingTriggerOptions) {
    this.options = options
  }

  /** 跑一轮：列出所有开放 PR，只对 head 变了的提交评审。 */
  async pollOnce(): Promise<PollOutcome> {
    const outcome: PollOutcome = { submitted: [], blocked: [], unchanged: 0 }
    const runs = await this.options.listRuns?.() ?? []
    const awaiting = new Set<string>()

    for (const target of this.options.targets) {
      const pulls = await this.options.forge.listPulls({ repo: target.repo, state: 'open' })
      let events: Promise<RepositoryPush[]> | undefined
      const readEvents = () => events ??= (this.options.forge.listRecentPushes?.(target.repo) ?? Promise.resolve([]))
        .catch(() => {
          this.options.onPushEventProblem?.(target.repo, '读取平台推送事件失败')
          return []
        })
      for (const pull of pulls) {
        if (pull.headSha.length === 0) continue
        const last = await this.options.currentRun?.(target.repo, pull.number)
          ?? runs.find(run => run.repo === target.repo && run.pr === pull.number && run.status !== 'superseded')
        if (last?.baseSha === pull.baseSha && last.headSha === pull.headSha) {
          outcome.unchanged += 1
          if (last.status === 'queued') await this.options.start?.(last.id)
          continue
        }
        const source = await this.source(target.repo, pull, last, readEvents, awaiting)
        if (!source) continue
        const round = Math.min(3, (last?.round ?? 0) + Number(source === 'bot_fix_push'))
        const since = source === 'rebase' ? undefined : last?.headSha

        const result = await this.options.submit({
          repo: target.repo,
          pr: pull.number,
          baseSha: pull.baseSha,
          headSha: pull.headSha,
          repoPath: this.options.repoPathFor(target.repo),
          since,
          depth: this.options.depth ?? 'standard',
          mode: this.options.modeForRepo?.(target.repo) ?? this.options.mode ?? 'record',
          reviewKind: 'bug',
          round,
          trigger: source,
        })
        if (result.circuitOpen) {
          outcome.blocked.push({ repo: target.repo, pr: pull.number, reason: result.reason ?? '熔断' })
          continue
        }
        outcome.submitted.push({
          repo: target.repo,
          pr: pull.number,
          headSha: pull.headSha,
          runId: result.runId,
          reused: result.reused,
          round,
          since,
        })
        // 新提交的运行立刻推进；复用的不动，它已经在跑或已跑完。
        if (!result.reused && result.runId) {
          await this.options.start?.(result.runId)
        }
      }
    }
    this.awaitingPushEvents = awaiting
    return outcome
  }

  private async source(repo: string, pull: PullSummary, last: Run | undefined,
    readEvents: () => Promise<RepositoryPush[]>, awaiting: Set<string>) {
    if (!last) return 'pr_opened'
    if (last.baseSha !== pull.baseSha) return 'rebase'
    if (pull.changeSource) return pull.changeSource
    const bots = this.options.developmentBotLogins
    if (!bots?.size || pull.headRepository?.toLowerCase() !== repo.toLowerCase() || !pull.headRef) return 'human_push'
    const prior = await this.options.previousConclusion?.(last)
    if (prior !== 'needs_fix' && prior !== 'needs_human') return 'human_push'
    const push = (await readEvents()).find(event => event.branch === pull.headRef && event.headSha === pull.headSha)
    if (push) return bots.has(push.actor.toLowerCase()) ? 'bot_fix_push' : 'human_push'
    const version = JSON.stringify([repo, pull.number, pull.baseSha, pull.headSha])
    if (this.awaitingPushEvents.has(version)) {
      this.options.onPushEventProblem?.(repo, `PR #${pull.number} 未找到对应推送事件，按普通复审处理`)
      return 'human_push'
    }
    awaiting.add(version)
    return undefined
  }

  /** 常驻轮询。返回 stop 函数。 */
  start(intervalMs = 60_000, onError?: (error: unknown) => void): () => void {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async (): Promise<void> => {
      if (stopped) return
      try { await this.pollOnce() } catch (error) { onError?.(error) }
      if (!stopped) timer = setTimeout(tick, intervalMs)
    }
    void tick()
    return () => { stopped = true; if (timer) clearTimeout(timer) }
  }
}
