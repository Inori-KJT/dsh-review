/**
 * SQLite 存储。用 Node 内置的 node:sqlite，不引入第三方依赖。
 *
 * 三条设计决定的理由：
 *   1 保存同一 repo/pr/base/head 的各次尝试，新版本原子替换旧版本。
 *   2 events 只追加不修改，是进度可视化与审计的唯一数据源。
 *   3 findings 带 fingerprint 与 head_sha，使"跨轮次是不是同一个问题"
 *     与"它属于哪个代码版本"可以分别查询。
 *
 * 这个文件属于 adapters，因此允许 import node:*；core 仍然纯净。
 */
import { DatabaseSync } from 'node:sqlite'
import type {
  ConfigVersion, Depth, Feedback, Finding, Run, RunEvent, RunStatus, StageExec, Vote,
} from '../core/model.ts'
import type { StorePort } from '../core/ports.ts'

const SCHEMA_VERSION = 2

const DDL = `
CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  repo_path TEXT NOT NULL,
  pr INTEGER NOT NULL,
  review_kind TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  since_sha TEXT,
  target TEXT NOT NULL,
  depth TEXT NOT NULL,
  mode TEXT NOT NULL,
  round INTEGER NOT NULL,
  status TEXT NOT NULL,
  cursor TEXT NOT NULL,
  config_revision INTEGER NOT NULL,
  trigger TEXT NOT NULL,
  usage TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  progress TEXT
);
CREATE INDEX IF NOT EXISTS runs_status ON runs(status);

CREATE TABLE IF NOT EXISTS stage_execs (
  run_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT,
  session_ids TEXT NOT NULL,
  usage TEXT NOT NULL,
  error TEXT,
  PRIMARY KEY (run_id, stage, attempt)
);

CREATE TABLE IF NOT EXISTS findings (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  fingerprint_version INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  review_kind TEXT NOT NULL,
  category TEXT NOT NULL,
  severity TEXT NOT NULL,
  title TEXT NOT NULL,
  defect_location TEXT NOT NULL,
  trigger_text TEXT NOT NULL,
  outcome_text TEXT NOT NULL,
  causal_evidence TEXT NOT NULL,
  introduced_by_change TEXT NOT NULL,
  finder_profile TEXT NOT NULL,
  finder_session_id TEXT,
  status TEXT NOT NULL,
  reopened_from TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS findings_fingerprint ON findings(fingerprint);
CREATE INDEX IF NOT EXISTS findings_run ON findings(run_id);

CREATE TABLE IF NOT EXISTS votes (
  finding_id TEXT NOT NULL,
  verifier_session_id TEXT NOT NULL,
  verdict TEXT NOT NULL,
  reproduces_on_base TEXT NOT NULL,
  evidence TEXT,
  at TEXT NOT NULL,
  PRIMARY KEY (finding_id, verifier_session_id)
);

CREATE TABLE IF NOT EXISTS feedback (
  finding_id TEXT NOT NULL,
  source TEXT NOT NULL,
  verdict TEXT NOT NULL,
  note TEXT,
  by_who TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (finding_id, source, by_who, at)
);

CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  at TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_run ON events(run_id, seq);

CREATE TABLE IF NOT EXISTS config_versions (
  revision INTEGER PRIMARY KEY,
  json TEXT NOT NULL,
  author TEXT NOT NULL,
  at TEXT NOT NULL
);
`

/** 用 node:sqlite 实现的 StorePort。 */
export class SqliteStore implements StorePort {
  private readonly db: DatabaseSync

  constructor(path: string, initialDepth: Depth = 'standard') {
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA busy_timeout = 5000')
    this.db.exec(DDL)
    const version = this.db.prepare("SELECT value FROM schema_meta WHERE key = 'version'").get()?.value
    if (Number(version ?? 0) < SCHEMA_VERSION) this.migrate()
    // Do not attribute historical runs to a snapshot that did not exist at the time.
    this.db.prepare(`INSERT INTO config_versions(revision,json,author,at)
      SELECT COALESCE((SELECT MAX(config_revision) FROM runs),0)+1, ?, 'DSH', ?
      WHERE NOT EXISTS (SELECT 1 FROM config_versions)`).run(
      JSON.stringify({ depth: initialDepth, note: '首次登记宿主默认档位' }), new Date().toISOString())

  }

  private configFrom(row: Record<string, unknown>): ConfigVersion {
    const data = JSON.parse(String(row.json))
    return { ...data, revision: Number(row.revision), author: String(row.author), at: String(row.at) }
  }

  async activeConfig(): Promise<ConfigVersion> {
    return this.configFrom(this.db.prepare('SELECT * FROM config_versions ORDER BY revision DESC LIMIT 1').get()!)
  }

  async configVersions(): Promise<ConfigVersion[]> {
    return this.db.prepare('SELECT * FROM config_versions ORDER BY revision DESC').all().map(row => this.configFrom(row))
  }

  async appendConfig(version: ConfigVersion, expected: number): Promise<boolean> {
    const { revision, author, at, ...settings } = version
    const result = this.db.prepare(`INSERT INTO config_versions(revision,json,author,at)
      SELECT ?,?,?,? WHERE (SELECT MAX(revision) FROM config_versions)=?`)
      .run(revision, JSON.stringify(settings), author, at, expected)
    return result.changes === 1
  }

  get schemaVersion(): number {
    return Number(this.db.prepare("SELECT value FROM schema_meta WHERE key = 'version'").get()?.value)
  }

  private transaction(action: () => void): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      action()
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private migrate(): void {
    this.transaction(() => {
      const version = this.db.prepare("SELECT value FROM schema_meta WHERE key = 'version'").get()?.value
      if (Number(version ?? 0) >= SCHEMA_VERSION) return
      this.db.exec(`
        ALTER TABLE runs ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE runs ADD COLUMN superseded_by TEXT;
        ALTER TABLE runs ADD COLUMN state_meta TEXT NOT NULL DEFAULT '{}';
        ALTER TABLE findings ADD COLUMN carried_from TEXT;
        ALTER TABLE findings ADD COLUMN carried_status TEXT;
        ALTER TABLE votes ADD COLUMN resolution TEXT;
        UPDATE findings SET status = 'rejected' WHERE status = 'dismissed' AND NOT EXISTS (
          SELECT 1 FROM feedback WHERE finding_id = findings.id AND actor_type = 'human'
        );
        DROP INDEX IF EXISTS runs_identity;
        WITH numbered AS (
          SELECT id, row_number() OVER (PARTITION BY repo, pr, base_sha, head_sha ORDER BY rowid) AS number
          FROM runs
        )
        UPDATE runs SET attempt = (SELECT number FROM numbered WHERE numbered.id = runs.id);
        CREATE UNIQUE INDEX runs_identity ON runs(repo, pr, base_sha, head_sha, attempt);
        CREATE INDEX runs_pr ON runs(repo, pr);
        UPDATE runs SET state_meta = json_set(state_meta, '$.legacyRound', round, '$.recordId', (
          SELECT first.id FROM runs first WHERE first.repo = runs.repo AND first.pr = runs.pr
            AND first.base_sha = runs.base_sha AND first.head_sha = runs.head_sha AND first.attempt = 1
        )), round = 0;
        UPDATE runs AS old SET status = 'superseded', superseded_by = (
          SELECT newer.id FROM runs newer
          WHERE newer.repo = old.repo AND newer.pr = old.pr AND newer.rowid > old.rowid
          ORDER BY newer.rowid DESC LIMIT 1
        ) WHERE old.pr > 0 AND EXISTS (
          SELECT 1 FROM runs newer WHERE newer.repo = old.repo AND newer.pr = old.pr AND newer.rowid > old.rowid
        );
      `)
      this.db.prepare('INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)').run('version', String(SCHEMA_VERSION))
    })
  }

  async insertRun(run: Run): Promise<void> { this.writeRun(run) }

  async recordReview(run: Run, findings: readonly Finding[], supersedes?: string): Promise<void> {
    this.transaction(() => {
      this.writeRun(run)
      if (supersedes) {
        const changed = this.db.prepare(
          "UPDATE runs SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ? AND superseded_by IS NULL",
        ).run(run.id, run.updatedAt, supersedes).changes
        if (!changed) throw new Error('当前评审已更新，请重试')
      }
      for (const finding of findings) this.writeFinding(finding)
    })
  }

  private writeRun(run: Run): void {
    this.db.prepare(`INSERT INTO runs
      (id, repo, repo_path, pr, review_kind, head_sha, base_sha, since_sha, target, depth, mode, round,
       status, cursor, config_revision, trigger, usage, created_at, updated_at, attempt, superseded_by, state_meta)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      run.id, run.repo, run.repoPath, run.pr, run.reviewKind, run.headSha, run.baseSha, run.since ?? null,
      JSON.stringify(run.target), run.depth, run.mode, run.round,
      run.status, run.cursor, run.configRevision, run.trigger, JSON.stringify(run.usage),
      run.createdAt, run.updatedAt, run.attempt ?? 1, run.supersededBy ?? null, runMetadata(run),
    )
  }

  async getRun(runId: string): Promise<Run | undefined> {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as Record<string, unknown> | undefined
    return row ? toRun(row) : undefined
  }

  async findRunByVersion(repo: string, pr: number, base: string, head: string): Promise<Run | undefined> {
    const row = this.db.prepare(
      'SELECT * FROM runs WHERE repo = ? AND pr = ? AND base_sha = ? AND head_sha = ? ORDER BY attempt DESC LIMIT 1',
    ).get(repo, pr, base, head) as Record<string, unknown> | undefined
    return row ? toRun(row) : undefined
  }

  async currentRun(repo: string, pr: number): Promise<Run | undefined> {
    const row = this.db.prepare(
      'SELECT * FROM runs WHERE repo = ? AND pr = ? AND superseded_by IS NULL ORDER BY rowid DESC LIMIT 1',
    ).get(repo, pr) as Record<string, unknown> | undefined
    return row ? toRun(row) : undefined
  }

  async updateRun(run: Run): Promise<void> {
    this.db.prepare(`UPDATE runs SET status = ?, cursor = ?, round = ?, depth = ?, mode = ?,
      usage = ?, updated_at = ?, state_meta = ?, since_sha = ? WHERE id = ? AND superseded_by IS NULL
      AND (status NOT IN ('cancelled', 'paused') OR status = ?)`).run(
      run.status, run.cursor, run.round, run.depth, run.mode,
      JSON.stringify(run.usage), run.updatedAt, runMetadata(run), run.since ?? null, run.id, run.status,
    )
  }

  async listRuns(filter?: { statuses?: RunStatus[]; limit?: number; offset?: number; repo?: string; pr?: number }): Promise<Run[]> {
    const statuses = filter?.statuses
    const limit = filter?.limit ?? 100
    const where: string[] = []
    const params: Array<string | number> = []
    if (statuses?.length) {
      where.push(`status IN (${statuses.map(() => '?').join(',')})`)
      params.push(...statuses)
    }
    if (filter?.repo) { where.push('repo = ?'); params.push(filter.repo) }
    if (filter?.pr !== undefined) { where.push('pr = ?'); params.push(filter.pr) }
    const sql = 'SELECT * FROM runs ' + (where.length ? 'WHERE ' + where.join(' AND ') : '') +
      ' ORDER BY rowid DESC LIMIT ? OFFSET ?'
    const rows = this.db.prepare(sql).all(...params, limit, filter?.offset ?? 0)
    return rows.map(toRun)
  }

  async runsInLast24h(repo: string, pr: number, now: number): Promise<number> {
    const since = new Date(now - 24 * 3_600_000).toISOString()
    const row = this.db.prepare(
      "SELECT COUNT(*) AS n FROM runs WHERE repo = ? AND pr = ? AND created_at >= ? AND json_extract(state_meta, '$.stopReason') IS NULL",
    ).get(repo, pr, since) as { n: number } | undefined
    return row?.n ?? 0
  }

  async recordStage(exec: StageExec): Promise<void> {
    this.db.prepare(`INSERT OR REPLACE INTO stage_execs
      (run_id, stage, attempt, status, started_at, ended_at, session_ids, usage, error)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(
      exec.runId, exec.stage, exec.attempt, exec.status,
      exec.startedAt ?? null, exec.endedAt ?? null,
      JSON.stringify(exec.sessionIds), JSON.stringify(exec.usage), exec.error ?? null,
    )
  }

  async listStages(runId: string): Promise<StageExec[]> {
    const rows = this.db.prepare('SELECT * FROM stage_execs WHERE run_id = ? ORDER BY stage, attempt').all(runId) as Array<Record<string, unknown>>
    return rows.map(row => ({
      runId: String(row.run_id),
      stage: String(row.stage) as StageExec['stage'],
      attempt: Number(row.attempt),
      status: String(row.status) as StageExec['status'],
      startedAt: row.started_at ? String(row.started_at) : undefined,
      endedAt: row.ended_at ? String(row.ended_at) : undefined,
      sessionIds: JSON.parse(String(row.session_ids)) as string[],
      usage: JSON.parse(String(row.usage)) as StageExec['usage'],
      error: row.error ? String(row.error) : undefined,
    }))
  }

  async insertFinding(finding: Finding): Promise<void> { this.writeFinding(finding) }

  private writeFinding(finding: Finding): void {
    this.db.prepare(`INSERT OR REPLACE INTO findings
      (id, run_id, fingerprint, fingerprint_version, head_sha, review_kind, category, severity, title,
       defect_location, trigger_text, outcome_text, causal_evidence, introduced_by_change,
       finder_profile, finder_session_id, status, reopened_from, created_at, updated_at, carried_from, carried_status)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      finding.id, finding.runId, finding.fingerprint, finding.fingerprintVersion, finding.headSha,
      finding.reviewKind, finding.category, finding.severity, finding.title,
      JSON.stringify(finding.defectLocation), finding.trigger, finding.outcome,
      JSON.stringify(finding.causalEvidence), finding.introducedByChange,
      finding.finderProfile, finding.finderSessionId ?? null, finding.status,
      finding.reopenedFrom ?? null, finding.createdAt, finding.updatedAt, finding.carriedFrom ?? null, finding.carriedStatus ?? null,
    )
  }

  async updateFindingStatus(findingId: string, status: Finding['status']): Promise<void> {
    this.db.prepare('UPDATE findings SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, new Date().toISOString(), findingId)
  }

  async listFindings(runId: string): Promise<Finding[]> {
    const rows = this.db.prepare('SELECT * FROM findings WHERE run_id = ? ORDER BY id').all(runId) as Array<Record<string, unknown>>
    return rows.map(toFinding)
  }

  async getFinding(findingId: string): Promise<Finding | undefined> {
    const row = this.db.prepare('SELECT * FROM findings WHERE id = ?').get(findingId) as Record<string, unknown> | undefined
    return row ? toFinding(row) : undefined
  }

  async listPriorFindings(repo: string, pr: number, exceptRun: string): Promise<Finding[]> {
    const rows = this.db.prepare(`
      SELECT f.* FROM findings f JOIN runs r ON r.id = f.run_id
      WHERE r.repo = ? AND r.pr = ? AND r.id != ? ORDER BY r.rowid DESC, f.updated_at DESC
    `).all(repo, pr, exceptRun) as Array<Record<string, unknown>>
    return rows.map(toFinding)
  }

  async recordFindingFeedback(feedback: Feedback, status: Finding['status']): Promise<void> {
    this.transaction(() => {
      this.writeFeedback(feedback)
      this.db.prepare('UPDATE findings SET status = ?, updated_at = ? WHERE id = ?')
        .run(status, feedback.at, feedback.findingId)
    })
  }

  async insertVote(vote: Vote): Promise<void> {
    this.db.prepare(`INSERT OR REPLACE INTO votes
      (finding_id, verifier_session_id, verdict, reproduces_on_base, evidence, at, resolution)
      VALUES (?,?,?,?,?,?,?)`).run(
      vote.findingId, vote.verifierSessionId, vote.verdict, vote.reproducesOnBase,
      vote.evidence ?? null, vote.at, vote.resolution ?? null,
    )
  }

  async listVotes(findingId: string): Promise<Vote[]> {
    const rows = this.db.prepare('SELECT * FROM votes WHERE finding_id = ? ORDER BY at').all(findingId) as Array<Record<string, unknown>>
    return rows.map(row => ({
      findingId: String(row.finding_id),
      verifierSessionId: String(row.verifier_session_id),
      verdict: String(row.verdict) as Vote['verdict'],
      resolution: row.resolution === 'fixed' ? 'fixed' : undefined,
      reproducesOnBase: String(row.reproduces_on_base) as Vote['reproducesOnBase'],
      evidence: row.evidence ? String(row.evidence) : undefined,
      at: String(row.at),
    }))
  }

  async insertFeedback(feedback: Feedback): Promise<void> { this.writeFeedback(feedback) }

  private writeFeedback(feedback: Feedback): void {
    this.db.prepare(`INSERT OR REPLACE INTO feedback
      (finding_id, source, verdict, note, by_who, actor_type, at) VALUES (?,?,?,?,?,?,?)`).run(
      feedback.findingId, feedback.source, feedback.verdict, feedback.note ?? null,
      feedback.by, feedback.actorType, feedback.at,
    )
  }

  async listFeedback(findingId: string): Promise<Feedback[]> {
    const rows = this.db.prepare('SELECT * FROM feedback WHERE finding_id = ? ORDER BY at').all(findingId) as Array<Record<string, unknown>>
    return rows.map(row => ({
      findingId: String(row.finding_id),
      source: String(row.source) as Feedback['source'],
      verdict: String(row.verdict) as Feedback['verdict'],
      note: row.note ? String(row.note) : undefined,
      by: String(row.by_who),
      actorType: String(row.actor_type) as Feedback['actorType'],
      at: String(row.at),
    }))
  }

  async appendEvent(event: Omit<RunEvent, 'seq'>): Promise<number> {
    const info = this.db.prepare('INSERT INTO events (run_id, at, type, payload) VALUES (?,?,?,?)')
      .run(event.runId, event.at, event.type, JSON.stringify(event.payload))
    return Number(info.lastInsertRowid)
  }

  async listEvents(runId: string, sinceSeq = 0): Promise<RunEvent[]> {
    const rows = this.db.prepare('SELECT * FROM events WHERE run_id = ? AND seq > ? ORDER BY seq').all(runId, sinceSeq) as Array<Record<string, unknown>>
    return rows.map(row => ({
      seq: Number(row.seq),
      runId: String(row.run_id),
      at: String(row.at),
      type: String(row.type),
      payload: JSON.parse(String(row.payload)) as Record<string, unknown>,
    }))
  }

  async saveProgress(runId: string, progress: string): Promise<void> {
    this.db.prepare('UPDATE runs SET progress = ? WHERE id = ?').run(progress, runId)
  }

  async loadProgress(runId: string): Promise<string | undefined> {
    const row = this.db.prepare('SELECT progress FROM runs WHERE id = ?').get(runId) as { progress: string | null } | undefined
    return row?.progress ?? undefined
  }
  async close(): Promise<void> {
    this.db.close()
  }
}

function runMetadata(run: Run): string {
  return JSON.stringify({
    recordId: run.recordId ?? run.id, legacyRound: run.legacyRound, failures: run.failures, partial: run.partial,
    partialDecision: run.partialDecision, stopReason: run.stopReason,
  })
}

function toRun(row: Record<string, unknown>): Run {
  const meta = JSON.parse(String(row.state_meta)) as Pick<Run, 'recordId' | 'legacyRound' | 'failures' | 'partial' | 'partialDecision' | 'stopReason'>
  return {
    ...meta,
    id: String(row.id),
    recordId: meta.recordId ?? String(row.id),
    attempt: Number(row.attempt),
    supersededBy: row.superseded_by ? String(row.superseded_by) : undefined,
    target: JSON.parse(String(row.target)) as Run['target'],
    repo: String(row.repo),
    repoPath: String(row.repo_path),
    pr: Number(row.pr),
    baseSha: String(row.base_sha),
    headSha: String(row.head_sha),
    since: row.since_sha ? String(row.since_sha) : undefined,
    reviewKind: String(row.review_kind) as Run['reviewKind'],
    depth: String(row.depth) as Run['depth'],
    mode: String(row.mode) as Run['mode'],
    round: Number(row.round),
    status: String(row.status) as Run['status'],
    cursor: String(row.cursor) as Run['cursor'],
    configRevision: Number(row.config_revision),
    trigger: String(row.trigger) as Run['trigger'],
    usage: JSON.parse(String(row.usage)) as Run['usage'],
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

function toFinding(row: Record<string, unknown>): Finding {
  return {
    id: String(row.id),
    fingerprint: String(row.fingerprint),
    fingerprintVersion: Number(row.fingerprint_version),
    headSha: String(row.head_sha),
    runId: String(row.run_id),
    reviewKind: String(row.review_kind) as Finding['reviewKind'],
    category: String(row.category) as Finding['category'],
    severity: String(row.severity) as Finding['severity'],
    title: String(row.title),
    defectLocation: JSON.parse(String(row.defect_location)) as Finding['defectLocation'],
    trigger: String(row.trigger_text),
    outcome: String(row.outcome_text),
    causalEvidence: JSON.parse(String(row.causal_evidence)) as Finding['causalEvidence'],
    introducedByChange: String(row.introduced_by_change) as Finding['introducedByChange'],
    finderProfile: String(row.finder_profile),
    finderSessionId: row.finder_session_id ? String(row.finder_session_id) : undefined,
    status: String(row.status) as Finding['status'],
    carriedFrom: row.carried_from ? String(row.carried_from) : undefined,
    carriedStatus: (row.carried_status ?? undefined) as Finding['carriedStatus'],
    reopenedFrom: row.reopened_from ? String(row.reopened_from) : undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}
