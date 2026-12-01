/**
 * 端口：core 与外部世界之间唯一的连接面。
 *
 * 每个端口对应一种可替换的实现，因此"变体是配置或适配器，不是分支"。
 * 后续阶段的接口在这里先声明出来，只写类型不写实现。
 */
import type {
  Category, CodeLocation, ConfigVersion, Depth, Feedback, Finding, ReviewKind, Run, RunEvent, RunStatus,
  RunTarget, Severity, StageExec, Vote,
} from './model.ts'
import type { FingerprintInput } from './fingerprint.ts'

export interface ForgeCapabilities {
  requiredCustomStatus: boolean
  pipelineGate: boolean
  inlineComments: boolean
  resolveThreads: boolean
  webhookOnPush: boolean
  approvalResetOnPush: boolean
  requireUpToDate: boolean
}

/** 代码托管平台。能力需要在目标仓库配置后验证。 */
export interface PlatformApproval {
  state: 'observed' | 'stale' | 'unavailable'
  reviewers?: Array<{ login: string; decision: 'approved' | 'changes_requested' | 'pending' | 'unknown' }>
}

export interface ForgePort {
  readApproval?(repo: string, pr: number, base: string, head: string): Promise<PlatformApproval>
  readonly capabilities?: Readonly<ForgeCapabilities>
  /** 发评审评论的凭据身份，用来在重试时核对已有评论作者。 */
  publicationLogin?(): Promise<string>
  listPulls(query: { repo: string; state: 'open' | 'all'; updatedSince?: string }): Promise<PullSummary[]>
  listRecentPushes?(repo: string): Promise<RepositoryPush[]>
  getPull(repo: string, pr: number): Promise<PullDetail | undefined>
  listComments(repo: string, pr: number, since?: string): Promise<CommentSummary[]>
  /** 以下三个只允许在可写仓库和允许发布的运行中调用。 */
  postInline(repo: string, pr: number, finding: Finding, base?: string): Promise<void>
  postSummary(repo: string, pr: number, body: string): Promise<void>
  setStatus(repo: string, sha: string, state: 'pending' | 'success' | 'failed', description: string): Promise<void>
  readMergeable(repo: string, pr: number): Promise<{ mergeable: boolean; conflictPassed: boolean }>
  /** 预留：PR 回复与线程 resolve 写入反馈。 */
  listReplies(repo: string, pr: number, since?: string): Promise<CommentSummary[]>
}

export interface PullSummary {
  number: number
  headSha: string
  baseSha: string
  author: string
  updatedAt: string
  headRef?: string
  headRepository?: string
  /** 来自可信平台事件的明确分类。按作者猜测不能证明这是机器人修复。 */
  changeSource?: 'bot_fix_push' | 'human_push' | 'rebase'
}

export interface RepositoryPush {
  actor: string
  branch: string
  headSha: string
}

export interface PullDetail extends PullSummary {
  title: string
  description: string
  taskBasis?: import('./review-intent.ts').TaskBasis
  isOpen?: boolean
}

export interface CommentSummary {
  id: string
  author: string
  body: string
  at: string
  /** 行内评论才有位置。 */
  location?: CodeLocation
}

/** 仓库访问。v1 用 git CLI 实现。 */
export interface VcsPort {
  diff(repoPath: string, base: string, head: string): Promise<DiffSummary>
  readPatch(repoPath: string, base: string, head: string, paths: string[]): Promise<string>
  blame(repoPath: string, sha: string, path: string): Promise<BlameLine[]>
  readFileAt(repoPath: string, sha: string, path: string): Promise<string | undefined>
  listRuleFiles(repoPath: string, base: string): Promise<string[]>
  isAncestor(repoPath: string, before: string, head: string): Promise<boolean>
  withReviewTree<T>(repoPath: string, head: string, use: (cwd: string) => Promise<T>): Promise<T>
  /** 预留：V2 的合并候选版本。 */
  buildCandidate(repoPath: string, base: string, prs: number[]): Promise<{ sha: string; conflicts: string[] }>
}

export interface DiffSummary {
  changedFiles: string[]
  changedLines: number
  hunks: Array<{ path: string; oldStart: number; oldLines?: number; newStart: number; lines: number }>
}

export interface BlameLine {
  line: number
  sha: string
  author: string
  originLine?: number
  originPath?: string
}

/** 一次 agent 调用的请求与结果。 */
export interface AgentRunnerRequest<T> {
  role: 'finder' | 'verifier'
  profile: string
  prompt: string
  cwd: string
  readOnlyTools: string[]
  submit: { name: string; schema: unknown; max: number }
  /** 可用编号同时约束工具入口和核实阶段。 */
  findingIds?: readonly string[]
  readBaseFile?: (path: string) => Promise<string | undefined>
  budget: { maxTurns: number; maxMs: number }
  /** 取消信号。置位后适配器应尽快停止并如实报告 ended。 */
  signal?: { readonly aborted: boolean }
}

export interface AgentRunnerResult<T> {
  sessionId: string
  items: T[]
  usage: { turns: number; durationMs: number; tokens?: number }
  ended: 'done' | 'budget' | 'error'
}

export interface AgentRunner {
  run<T>(request: AgentRunnerRequest<T>): Promise<AgentRunnerResult<T>>
}

/** 一条历史发现在本 PR 上的状态，供第 4 条不变量使用。 */
export type PriorFindingState = 'open' | 'false-positive' | 'intended' | 'unimportant' | 'resolved' | 'dismissed'

/**
 * 持久化端口。
 *
 * 唯一写入者是 Scheduler：界面、HTTP 接口、来源轮询都只向它发请求，
 * 由它写库并记事件。这条规定让"运行状态只有一个写入者"可被验证。
 */
export interface StorePort {
  activeConfig(): Promise<ConfigVersion>
  configVersions(): Promise<ConfigVersion[]>
  appendConfig(version: ConfigVersion, expected: number): Promise<boolean>
  insertRun(run: Run): Promise<void>
  getRun(runId: string): Promise<Run | undefined>
  findRunByVersion(repo: string, pr: number, base: string, head: string): Promise<Run | undefined>
  currentRun(repo: string, pr: number): Promise<Run | undefined>
  /** 原子保存新记录、旧记录替换关系及需要继续处理的发现。 */
  recordReview(run: Run, findings: readonly Finding[], supersedes?: string): Promise<void>
  updateRun(run: Run): Promise<void>
  listRuns(filter?: { statuses?: RunStatus[]; limit?: number; offset?: number; repo?: string; pr?: number }): Promise<Run[]>
  /** 熔断用：该 PR 近 24 小时起了几次运行。 */
  runsInLast24h(repo: string, pr: number, now: number): Promise<number>

  recordStage(exec: StageExec): Promise<void>
  listStages(runId: string): Promise<StageExec[]>

  insertFinding(finding: Finding): Promise<void>
  updateFindingStatus(findingId: string, status: Finding['status']): Promise<void>
  listFindings(runId: string): Promise<Finding[]>
  getFinding(findingId: string): Promise<Finding | undefined>
  listPriorFindings(repo: string, pr: number, exceptRun: string): Promise<Finding[]>
  /** 原子记录裁决和对应的发现状态。 */
  recordFindingFeedback(feedback: Feedback, status: Finding['status']): Promise<void>

  insertVote(vote: Vote): Promise<void>
  listVotes(findingId: string): Promise<Vote[]>
  insertFeedback(feedback: Feedback): Promise<void>
  listFeedback(findingId: string): Promise<Feedback[]>

  appendEvent(event: Omit<RunEvent, 'seq'>): Promise<number>
  listEvents(runId: string, sinceSeq?: number): Promise<RunEvent[]>

  /**
   * 保存可恢复的中间态。
   *
   * 需要它的理由：从 plan 阶段恢复时，collect 产出的 diff 与规则快照已经不在内存里，
   * 若不持久化，plan 会认为"没有 diff"而停下。发现与投票已有独立表，因此这里只存
   * 那些无法从表里还原的字段。
   */
  saveProgress(runId: string, progress: string): Promise<void>
  loadProgress(runId: string): Promise<string | undefined>

  close(): Promise<void>
}

/** 通知。v1 不启用，预留 WeLink。 */
export interface Notifier {
  notify(message: { title: string; body: string; needsHuman: boolean }): Promise<void>
}

/** 预留：把风险分成档，v1 用路径规则加改动量，将来换模型分类器。 */
export interface RiskClassifier {
  classify(diff: DiffSummary): Promise<Depth>
}

/** 预留：合并治理只输出建议，不执行合并。 */
export interface MergeAdvisor {
  advise(input: { repo: string; pr: number; base: string; head: string }): Promise<{ ok: boolean; reasons: string[] }>
}

/** 指纹策略的再导出，便于 adapters 只依赖 ports。 */
export type { FingerprintInput }

/** 一个提交上来的原始发现，尚未经引擎补全身份。 */
export interface SubmittedFinding {
  title: string
  path: string
  line: number
  category: Category
  severity: Severity
  trigger: string
  outcome: string
  evidence?: CodeLocation[]
  introducedByChange: 'yes' | 'no' | 'unknown'
  confidence: 'high' | 'medium' | 'low'
  /** 产生它的 finder profile，由 find 阶段补入。 */
  finderProfile?: string
  sanitizedHeld?: boolean
}

/** 一次核实意见。 */
export interface SubmittedVerdict {
  findingId: string
  verdict: 'stands' | 'rejected' | 'uncertain'
  reproducesOnBase: 'yes' | 'no' | 'unknown'
  evidence?: string
  resolution?: 'fixed'
}

export type { RunTarget, ReviewKind }
