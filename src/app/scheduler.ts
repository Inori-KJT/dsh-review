/**
 * 调度器。它是运行状态的唯一写入者。
 *
 * 三条规则，全部可被测试验证：
 *   1 任何状态变化都先写库再写一条事件，界面与 HTTP 只能发请求，不能直接改状态。
 *   2 以仓库、PR、base 和 head 标识审查记录。人工重审在原记录下增加尝试。
 *   3 重启后从库里读 cursor 与已落库的发现，从该阶段继续，不从头重跑。
 *
 * 取消不是"杀进程"，而是给该运行置一个信号；阶段与适配器读到它就地停下，
 * 已提交的结果保留，运行记 cancelled。这样取消本身也是可审计的。
 */
import { randomUUID } from 'node:crypto'
import type { ActorType, ConfigVersion, Depth, Finding, PublishMode, ReviewConclusion, ReviewKind, Run, StageId, Verdict, Vote } from '../core/model.ts'
import type { ForgePort, StorePort } from '../core/ports.ts'
import { newRun, runPipeline, type PipelineState, type RunDeps, type StageTable } from '../core/run.ts'
import { invariantCircuitBreaker, MAX_ROUNDS } from '../core/invariants.ts'
import { blockingState, reviewConclusion } from '../core/review-state.ts'
import { sameReviewIntent, type ReviewIntent } from '../core/review-intent.ts'
import { sanitize } from '../core/sanitize.ts'
import { isTerminal } from '../core/model.ts'
import { mayStartSession } from '../core/budget.ts'
import { nextStage, PRESETS } from '../core/pipeline.ts'

class RetryBudgetExhausted extends Error {}

export interface SubmitRequest {
  repo: string
  pr: number
  baseSha: string
  headSha: string
  repoPath: string
  since?: string
  depth?: Depth
  mode?: PublishMode
  reviewKind?: ReviewKind
  round?: number
  configRevision?: number
  rerun?: boolean
  expectedRunId?: string
  trigger?: Run['trigger']
}

export interface SubmitResult {
  runId: string
  reused: boolean
  /** 被熔断拦下时为 true，此时不新建运行。 */
  circuitOpen?: boolean
  reason?: string
}

export interface SchedulerOptions {
  store: StorePort
  deps: Omit<RunDeps, 'signal'>
  forgeForRun?: (mode: PublishMode) => ForgePort
  table: StageTable
  maxConcurrent?: number
  now?: () => number
  nextId?: () => string
}

interface Controller {
  aborted: boolean
}

export class ReviewStateError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export class Scheduler {
  private readonly store: StorePort
  private readonly deps: Omit<RunDeps, 'signal'>
  private readonly forgeForRun?: SchedulerOptions['forgeForRun']
  private readonly table: StageTable
  private readonly maxConcurrent: number
  private readonly now: () => number
  private readonly nextId: () => string
  private readonly controllers = new Map<string, Controller>()
  private readonly active = new Set<string>()
  private readonly paused = new Set<string>()
  private mutations: Promise<unknown> = Promise.resolve()

  constructor(options: SchedulerOptions) {
    this.store = options.store
    this.deps = options.deps
    this.forgeForRun = options.forgeForRun
    this.table = options.table
    this.maxConcurrent = options.maxConcurrent ?? 4
    this.now = options.now ?? (() => Date.now())
    this.nextId = options.nextId ?? (() => `run-${randomUUID()}`)
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutations.then(operation)
    this.mutations = result.catch(() => {})
    return result
  }

  /** 同一版本的自动请求去重，人工重审共用 recordId 并增加 attempt。 */
  submit(request: SubmitRequest): Promise<SubmitResult> {
    return this.mutate(async () => {
      const { repo, pr, baseSha, headSha } = request
      const existing = await this.store.findRunByVersion(repo, pr, baseSha, headSha)
      const before = pr > 0 ? await this.store.currentRun(repo, pr) : undefined
      if (request.expectedRunId && before?.id !== request.expectedRunId) throw new ReviewStateError(409, '当前版本已变化')
      if (request.rerun && request.trigger !== 'manual') throw new Error('只接受人工显式重审')
      if (existing && !request.rerun && (!before || before.id === existing.id)) {
        return { runId: existing.id, reused: true }
      }

      let trigger = request.trigger ?? 'manual'
      if (trigger === 'poll') trigger = before ? 'human_push' : 'pr_opened'
      const automatic = ['pr_opened', 'bot_fix_push', 'human_push', 'rebase'].includes(trigger)
      let since = pr === 0 ? request.since : undefined
      if (automatic && before && trigger !== 'rebase') {
        if (before.baseSha !== baseSha || !await this.deps.vcs.isAncestor(request.repoPath, before.headSha, headSha).catch(() => false)) {
          trigger = 'rebase'
        } else if (before.status === 'done' && !before.partial) {
          since = before.headSha
        }
      }
      const priorRound = before?.round ?? 0
      const round = trigger === 'bot_fix_push' ? Math.min(priorRound + 1, MAX_ROUNDS) : priorRound
      const repairLimit = trigger === 'bot_fix_push' && priorRound >= MAX_ROUNDS
      const circuit = automatic ? invariantCircuitBreaker(await this.store.runsInLast24h(repo, pr, this.now())) : undefined
      const stopReason = repairLimit ? 'repair_limit' : circuit?.allowed === false ? 'daily_limit'
        : existing && automatic ? 'old_version' : undefined

      const config = await this.store.activeConfig()
      const state = newRun({
        id: this.nextId(), target: { kind: 'pr', repo, pr }, repoPath: request.repoPath,
        repo, pr, baseSha, headSha, since, depth: request.depth ?? config.depth,
        mode: request.mode ?? 'record', reviewKind: request.reviewKind ?? 'bug',
        round, trigger, configRevision: request.configRevision ?? config.revision, now: this.now(),
      })
      const run = state.run
      run.recordId = existing?.recordId ?? existing?.id ?? run.id
      run.attempt = (existing?.attempt ?? 0) + 1
      run.failures = 0
      run.stopReason = stopReason
      run.status = stopReason ? 'needs_human' : 'queued'
      const carried = before ? await this.carryFindings(before, run) : []
      await this.store.recordReview(run, carried, before?.id)
      if (before) {
        const controller = this.controllers.get(before.id)
        if (controller) controller.aborted = true
        await this.event(before.id, 'run.superseded', { by: run.id })
      }
      await this.event(run.id, 'run.created', { repo, pr, base: baseSha, head: headSha, trigger, round, stopReason })
      return { runId: run.id, reused: false, ...(stopReason ? {
        circuitOpen: stopReason === 'daily_limit',
        reason: stopReason === 'repair_limit' ? '机器人修复轮次已用完' : circuit?.reason ?? '历史版本重新出现，需要人工重新评审',
      } : {}) }
    })
  }

  private async carryFindings(before: Run, next: Run): Promise<Finding[]> {
    const carried: Finding[] = []
    for (const finding of await this.store.listFindings(before.id)) {
      const status = blockingState(finding, await this.store.listVotes(finding.id))
      if (!status) continue
      const stale = status === 'blocking' && (
        finding.status === 'stale' || before.baseSha !== next.baseSha || next.trigger === 'rebase' ||
        (!next.since && before.headSha !== next.headSha)
      )
      carried.push({
        ...finding, id: `${next.id}:carry:${finding.fingerprint}`, runId: next.id, headSha: next.headSha,
        status: stale ? 'stale' : status, carriedStatus: status, carriedFrom: finding.id,
        createdAt: next.createdAt, updatedAt: next.updatedAt,
      })
    }
    return carried
  }

  /** 门禁查询由当前版本和发现推导，拒绝读取过期版本的通过结论。 */
  async conclusion(repo: string, pr: number, base: string, head: string): Promise<ReviewConclusion> {
    const data = await this.currentReview(repo, pr, base, head)
    return data ? reviewConclusion(data.run, data.findings, data.votes) : 'missing'
  }

  async gateConclusion(repo: string, pr: number, base: string, head: string, intent: ReviewIntent): Promise<{
    conclusion: ReviewConclusion
    reason?: 'task_basis_unconfirmed' | 'requirements_missing' | 'requirements_unreviewed' | 'requirements_changed'
  }> {
    const data = await this.currentReview(repo, pr, base, head)
    if (!data?.run) return { conclusion: 'missing' }
    const runId = data.run.id
    const conclusion = reviewConclusion(data.run, data.findings, data.votes)
    if (conclusion !== 'pass') return { conclusion }
    if (!intent.hasAcceptanceCriteria) return { conclusion: 'needs_human', reason: intent.taskBasis ? 'task_basis_unconfirmed' : 'requirements_missing' }
    const reviewed = await this.reviewedIntent(runId)
    if ((await this.store.currentRun(repo, pr))?.id !== runId) return { conclusion: 'missing' }
    if (!reviewed) return { conclusion: 'needs_human', reason: 'requirements_unreviewed' }
    if (!sameReviewIntent(reviewed, intent)) return { conclusion: 'needs_human', reason: 'requirements_changed' }
    return { conclusion }
  }

  /** Worker 只读取已完成的当前审查。与提交和裁决串行获取本地快照。 */
  workerReview(repo: string, pr: number, base: string, head: string, intent: ReviewIntent, observedRunId: string | undefined) {
    return this.mutate(async () => {
      const run = await this.store.currentRun(repo, pr)
      if (run?.id !== observedRunId) return { state: 'stale_review' as const }
      if (!run || run.headSha !== head || run.baseSha !== base) return { state: 'pending' as const }
      if (['queued', 'running', 'paused'].includes(run.status)) return { state: 'pending' as const }
      if (run.status !== 'done') return { state: 'unavailable' as const, runStatus: run.status }
      if (!sameReviewIntent(await this.reviewedIntent(run.id), intent)) return { state: 'stale_requirements' as const }
      return { state: 'ready' as const, runId: run.id, mode: run.mode, partial: Boolean(run.partial),
        findings: await this.store.listFindings(run.id) }
    })
  }

  private async reviewedIntent(runId: string): Promise<ReviewIntent | undefined> {
    const progress = await this.store.loadProgress(runId)
    const intent = progress ? (JSON.parse(progress) as Partial<PipelineState>).intent : undefined
    return typeof intent?.hasAcceptanceCriteria === 'boolean' ? intent : undefined
  }

  private async currentReview(repo: string, pr: number, base: string, head: string) {
    const run = await this.store.currentRun(repo, pr)
    if (!run || run.baseSha !== base || run.headSha !== head) return undefined
    const data = await this.inspect(run.id)
    const current = await this.store.currentRun(repo, pr)
    return current?.id === run.id ? data : undefined
  }

  async start(runId: string, from?: StageId): Promise<PipelineState | undefined> {
    if (this.active.has(runId) || this.paused.has(runId)) return undefined
    if (this.active.size >= this.maxConcurrent) {
      await this.event(runId, 'run.queued', { active: this.active.size })
      return undefined
    }
    this.active.add(runId)
    try {
      for (;;) {
        const run = await this.store.getRun(runId)
        if (!run || isTerminal(run.status) || this.paused.has(runId)) return undefined
        try {
          return await this.advance(run, from)
        } catch (error) {
          const latest = await this.store.getRun(runId)
          if (!latest || isTerminal(latest.status) || latest.status === 'paused') return undefined
          latest.failures = (latest.failures ?? 0) + 1
          latest.status = latest.failures >= 3 || error instanceof RetryBudgetExhausted ? 'failed' : 'queued'
          latest.updatedAt = new Date(this.now()).toISOString()
          await this.store.updateRun(latest)
          const message = sanitize(error instanceof Error ? error.message : String(error)).text.slice(0, 1000)
          await this.event(runId, latest.status === 'failed' ? 'run.failed' : 'run.retry', {
            attempt: latest.failures, cursor: latest.cursor, message,
          })
          if (latest.status === 'failed') return undefined
          await new Promise(resolve => setTimeout(resolve, 50 * 2 ** (latest.failures! - 1)))
        }
      }
    } finally {
      this.active.delete(runId)
      this.controllers.delete(runId)
    }
  }

  /** 暂停。已落库的进度保留，恢复时从 cursor 继续。 */
  async pause(runId: string): Promise<void> {
    const run = await this.store.getRun(runId)
    if (!run || isTerminal(run.status)) return
    this.paused.add(runId)
    const controller = this.controllers.get(runId)
    if (controller) controller.aborted = true
    run.status = 'paused'
    run.updatedAt = new Date(this.now()).toISOString()
    await this.store.updateRun(run)
    await this.event(runId, 'run.paused', {})
  }

  /** 取消。给运行置信号，阶段与适配器读到就停，已提交结果保留。 */
  async cancel(runId: string): Promise<void> {
    const controller = this.controllers.get(runId)
    if (controller) controller.aborted = true
    else this.controllers.set(runId, { aborted: true })
    const run = await this.store.getRun(runId)
    if (!run || isTerminal(run.status)) return
    run.status = 'cancelled'
    run.updatedAt = new Date(this.now()).toISOString()
    await this.store.updateRun(run)
    await this.event(runId, 'run.cancelled', {})
  }

  /** 从指定阶段重跑。已落库的阶段记录保留，新增 attempt。 */
  async rerunFrom(runId: string, stage: StageId): Promise<PipelineState | undefined> {
    await this.event(runId, 'run.rerun', { from: stage })
    return this.start(runId, stage)
  }

  /**
   * 重启后恢复。找出所有停在 running / queued 的运行，各自从 cursor 继续。
   * 返回恢复的运行 id 列表，便于调用方记录。
   */
  async resumeAfterRestart(): Promise<string[]> {
    const candidates = await this.store.listRuns({ statuses: ['running', 'queued'] })
    const resumed: string[] = []
    for (const run of candidates) {
      await this.event(run.id, 'run.resumed', { cursor: run.cursor })
      this.controllers.delete(run.id)
      await this.start(run.id)
      resumed.push(run.id)
    }
    return resumed
  }

  /** 运行详情，供面板与测试查询。 */
  async inspect(runId: string): Promise<{ run: Run | undefined; findings: Finding[]; votes: Vote[]; stages: unknown[]; events: unknown[] }> {
    const run = await this.store.getRun(runId)
    const findings = await this.store.listFindings(runId)
    const votes: Vote[] = []
    for (const finding of findings) votes.push(...await this.store.listVotes(finding.id))
    return { run, findings, votes, stages: await this.store.listStages(runId), events: await this.store.listEvents(runId) }
  }

  private async advance(run: Run, from?: StageId): Promise<PipelineState | undefined> {
    const runId = run.id
    const controller: Controller = this.controllers.get(runId) ?? { aborted: false }
    this.controllers.set(runId, controller)

    // 恢复：把已落库的发现与投票读回内存态，避免重跑之前的阶段。
    const persistedFindings = await this.store.listFindings(runId)
    const state = newRun({
      id: run.id,
      target: run.target,
      repoPath: run.repoPath,
      repo: run.repo,
      pr: run.pr,
      baseSha: run.baseSha,
      headSha: run.headSha,
      since: run.since,
      depth: run.depth,
      mode: run.mode,
      reviewKind: run.reviewKind,
      round: run.round,
      configRevision: run.configRevision,
      trigger: run.trigger,
      now: this.now(),
    })
    Object.assign(state.run, run, { cursor: from ?? run.cursor, status: 'running' })
    state.startedAt = Date.parse(run.createdAt)
    if (state.run.cursor === 'collect' && run.pr > 0 && run.since) {
      const prior = await this.store.findRunByVersion(run.repo, run.pr, run.baseSha, run.since)
      if (prior) state.priorIntent = await this.reviewedIntent(prior.id)
    }
    await this.store.updateRun(state.run)
    state.findings = persistedFindings
    // 恢复 collect / plan 的产物，否则从 plan 起会认为"没有 diff"而停下。
    const progress = await this.store.loadProgress(runId)
    if (progress) {
      try {
        const saved = JSON.parse(progress) as Partial<PipelineState>
        if (saved.diff) state.diff = saved.diff
        if (saved.baseRules) state.baseRules = saved.baseRules
        if (saved.intent) state.intent = saved.intent
        if (saved.used) state.used = saved.used
        if (saved.submitted) state.submitted = saved.submitted
        state.overflow = saved.overflow ?? false
        state.ruleFilesTouched = saved.ruleFilesTouched ?? []
        state.oversized = saved.oversized ?? false
        state.selectedPaths = saved.selectedPaths ?? []
        state.skippedPaths = saved.skippedPaths ?? []
        state.notes = (saved.notes ?? []).concat(state.notes)
      } catch { await this.event(runId, 'run.progressUnreadable', {}) }
    }
    for (const finding of persistedFindings) {
      state.votes.push(...await this.store.listVotes(finding.id))
    }
    await this.loadPriorFindings(state)

    try {
      // 阶段执行记录：每次尝试一行，重跑就是 attempt 递增，旧行不覆盖。
      const attempts = new Map<string, number>()
      for (const exec of await this.store.listStages(runId)) {
        attempts.set(exec.stage, Math.max(attempts.get(exec.stage) ?? 0, exec.attempt))
      }
      let previousUsed = { ...state.used }
      const forge = this.forgeForRun?.(run.mode) ?? this.deps.forge
      const result = await runPipeline(state, { ...this.deps, forge, signal: controller }, this.table, {
        from: from ?? run.cursor,
        afterStage: async (stage, current) => {
          if (controller.aborted) return
          if (current.run.status !== 'waiting') current.run.cursor = nextStage(current.run.depth, stage) ?? stage
          await this.persist(current)
          const attempt = (attempts.get(stage) ?? 0) + 1
          attempts.set(stage, attempt)
          // 按阶段记增量，不是累计值；否则无法从表里看出哪一阶段花了多少。
          const delta = {
            sessions: current.used.sessions - previousUsed.sessions,
            turns: current.used.turns - previousUsed.turns,
            durationMs: Math.max(0, current.used.elapsedMs - previousUsed.elapsedMs),
          }
          previousUsed = { ...current.used }
          const sessionIds = current.findings
            .map(finding => finding.finderSessionId)
            .filter((id): id is string => typeof id === 'string')
          await this.store.recordStage({
            runId,
            stage,
            attempt,
            status: 'done',
            startedAt: new Date(current.startedAt).toISOString(),
            endedAt: new Date(this.now()).toISOString(),
            sessionIds,
            usage: delta,
          })
          await this.event(runId, 'stage.done', { stage, attempt, status: current.run.status, usage: delta })
        },
      })
      const latest = await this.store.getRun(runId)
      if (latest?.status === 'superseded' || latest?.status === 'paused') return undefined
      if (controller.aborted) result.run.status = 'cancelled'
      await this.persist(result)
      await this.event(runId, 'run.finished', { status: result.run.status, notes: result.notes })
      return result
    } catch (error) {
      const latest = await this.store.getRun(runId)
      if (!controller.aborted && latest && !isTerminal(latest.status) && latest.status !== 'paused') {
        const progress = await this.store.loadProgress(runId)
        let saved: Partial<PipelineState> = {}
        try { if (progress) saved = JSON.parse(progress) as Partial<PipelineState> } catch {}
        await this.store.saveProgress(runId, JSON.stringify({ ...saved, used: state.used }))
        if (state.run.cursor === 'find' || state.run.cursor === 'verify') {
          const budget = mayStartSession(PRESETS[state.run.depth].limits, state.used)
          if (budget) {
            const message = error instanceof Error ? error.message : String(error)
            throw new RetryBudgetExhausted(`${message}，重试停止：${budget}`, { cause: error })
          }
        }
      }
      throw error
    } finally {
      this.controllers.delete(runId)
    }
  }

  /** 把内存态写回库。发现与投票按主键覆盖，因此可重复调用。 */
  private async persist(state: PipelineState): Promise<void> {
    state.run.updatedAt = new Date(this.now()).toISOString()
    for (const finding of state.findings) await this.store.insertFinding(finding)
    for (const vote of state.votes) await this.store.insertVote(vote)
    await this.store.saveProgress(state.run.id, JSON.stringify({
      diff: state.diff,
      baseRules: state.baseRules,
      intent: state.intent,
      ruleFilesTouched: state.ruleFilesTouched,
      oversized: state.oversized,
      selectedPaths: state.selectedPaths,
      skippedPaths: state.skippedPaths,
      notes: state.notes,
      used: state.used,
      overflow: state.overflow,
      submitted: state.submitted,
    }))
    await this.store.updateRun(state.run)
  }

  private async loadPriorFindings(state: PipelineState): Promise<void> {
    state.priorFindingIds = new Map()
    for (const finding of await this.store.listPriorFindings(state.run.repo, state.run.pr, state.run.id)) {
      if (state.priorFindings.has(finding.fingerprint)) continue
      if (finding.status === 'dismissed' || finding.status === 'resolved' || ['published', 'shown', 'blocking', 'held', 'stale', 'awaiting_adjudication'].includes(finding.status)) {
        const status = finding.status === 'resolved' && finding.headSha !== state.run.headSha ? 'resolved'
          : finding.status === 'dismissed' ? 'dismissed' : 'open'
        state.priorFindings.set(finding.fingerprint, status)
        state.priorFindingIds.set(finding.fingerprint, finding.id)
      }
    }
  }

  changeConfig(expected: number, depth: unknown, restore: number | undefined, note: string, author: string): Promise<ConfigVersion> {
    return this.mutate(async () => {
      const current = await this.store.activeConfig()
      if (current.revision !== expected) throw new ReviewStateError(409, '配置已更新，请重新核对差异后提交')
      const reason = sanitize(note.trim()).text
      if (!reason || reason.length > 2000) throw new ReviewStateError(400, '请填写 1 至 2000 字的变更理由')
      if (restore !== undefined) {
        if (depth !== undefined) throw new ReviewStateError(400, '回滚时只能选择历史版本')
        const source = (await this.store.configVersions()).find(version => version.revision === restore)
        if (!source) throw new ReviewStateError(404, '找不到选定的配置版本')
        depth = source.depth
      }
      if (depth !== 'quick' && depth !== 'standard' && depth !== 'deep') throw new ReviewStateError(400, '未知评审档位')
      if (depth === current.depth) throw new ReviewStateError(400, '所选参数与当前配置相同')
      const version = { revision: expected + 1, depth, note: reason, author, at: new Date(this.now()).toISOString(),
        ...(restore === undefined ? {} : { restoredFrom: restore }) } satisfies ConfigVersion
      if (!await this.store.appendConfig(version, expected)) throw new ReviewStateError(409, '配置已更新，请重新核对差异后提交')
      return version
    })
  }

  adjudicate(findingId: string, verdict: Verdict, note: string, actor: { type: ActorType; name: string }): Promise<Finding['status']> {
    return this.mutate(async () => {
      const finding = await this.store.getFinding(findingId)
      const run = finding && await this.store.getRun(finding.runId)
      if (!finding || !run) throw new ReviewStateError(404, '未找到发现')
      if (run.status === 'superseded' || this.active.has(run.id) || !['done', 'waiting', 'needs_human', 'partial'].includes(run.status)) {
        throw new ReviewStateError(409, '只能处置当前已完成的审查发现')
      }
      if (actor.type !== 'human' && !(actor.type === 'developer_agent' && verdict === 'declined')) {
        throw new ReviewStateError(403, '该操作需要人工裁决')
      }
      const reason = sanitize(note.trim()).text
      if (!reason) throw new ReviewStateError(400, '请填写理由')
      const valid = ['valid', 'false-positive', 'intended', 'unimportant', 'fixed', 'declined']
      if (!valid.includes(verdict)) throw new ReviewStateError(400, '未知裁决')
      if (verdict === 'declined' && !blockingState(finding, await this.store.listVotes(finding.id))) {
        throw new ReviewStateError(409, '只有待处理的阻断项可请求裁决')
      }
      const status = verdict === 'valid' ? (finding.status === 'awaiting_adjudication' ? 'blocking' : finding.status) : verdict === 'fixed' ? 'resolved'
        : verdict === 'declined' ? 'awaiting_adjudication' : 'dismissed'
      const at = new Date(this.now()).toISOString()
      await this.store.recordFindingFeedback({
        findingId, source: actor.type === 'human' ? 'panel' : 'pr_reply', verdict, note: reason.slice(0, 2000),
        by: actor.name, actorType: actor.type, at,
      }, status)
      await this.event(run.id, 'finding.adjudicated', { findingId, status, verdict })
      return status
    })
  }

  acceptPartial(runId: string, note: string, actor: { type: ActorType; name: string }): Promise<void> {
    return this.mutate(async () => {
      const run = await this.store.getRun(runId)
      if (!run) throw new ReviewStateError(404, '未找到审查运行')
      if (actor.type !== 'human') throw new ReviewStateError(403, '需要人工裁决')
      if (!note.trim()) throw new ReviewStateError(400, '请填写理由')
      if (run.status !== 'done' || !run.partial) throw new ReviewStateError(409, '当前审查没有待裁决的预算缺口')
      const at = new Date(this.now()).toISOString()
      run.partialDecision = { by: actor.name, note: sanitize(note.trim()).text.slice(0, 2000), at }
      await this.store.updateRun(run)
      await this.event(run.id, 'run.partialAccepted', { by: actor.name })
    })
  }

  private async event(runId: string, type: string, payload: Record<string, unknown>): Promise<void> {
    await this.store.appendEvent({ runId, at: new Date(this.now()).toISOString(), type, payload })
  }
}
