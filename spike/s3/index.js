/** 在已有 DSH model/profile 上运行经确认的评测清单，仅输出本地 JSON。 */
import { writeFileSync } from 'node:fs'
import { DshAgentRunner, DEFAULT_READ_ONLY_TOOLS } from '../../src/adapters/dsh-agent-runner.ts'
import { BaselineUsageMeter } from '../../src/app/eval-usage.ts'
import { sanitize } from '../../src/core/sanitize.ts'
import { readBaselineManifest, runBaseline } from '../../src/app/run-baseline.ts'

export const name = 'dsh-review-s3'
export const inject = ['sessionController', 'workspaceRegistry']

export async function apply(ctx) {
  const manifestPath = process.env.DSH_REVIEW_BASELINE_MANIFEST
  if (!manifestPath) return
  const out = process.env.DSH_REVIEW_BASELINE_OUT
  const model = process.env.DSH_REVIEW_BASELINE_MODEL
  const depth = process.env.DSH_REVIEW_BASELINE_DEPTH ?? 'standard'
  const kind = process.env.DSH_REVIEW_BASELINE_KIND ?? 'live'
  const configRevision = Number(process.env.DSH_REVIEW_BASELINE_REVISION)
  if (!out || !model || !['live', 'fixture'].includes(kind) || !['quick', 'standard', 'deep'].includes(depth) ||
      !Number.isInteger(configRevision) || configRevision < 1) {
    throw new Error('请配置评测 JSON 输出、实际模型名称、配置版本和档位')
  }
  const meter = new BaselineUsageMeter()
  ctx.on('session/event', (session, event) => meter.observe(session?.id ?? session?.header?.id, event))
  const dsh = new DshAgentRunner(ctx, {
    finderPreset: 'dsh-review-finder', verifierPreset: 'dsh-review-verifier',
    readOnlyTools: DEFAULT_READ_ONLY_TOOLS, onSession: ({ sessionId }) => meter.track(sessionId),
  })
  const runner = {
    async run(request) {
      const result = await dsh.run(request)
      const reported = meter.takeTokens(result.sessionId)
      const tokens = result.ended === 'error' && reported === 0 ? undefined : reported
      return { ...result, usage: { ...result.usage, tokens } }
    },
  }
  void runBaseline({
    manifest: readBaselineManifest(manifestPath), runner, kind, depth, model, configRevision,
    onCase: row => console.info(`[s3] ${row.caseId} ${row.status} ${row.hits}/${row.hints} ${row.wallMs}ms`),
  }).then(result => {
    writeFileSync(out, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 })
    console.info('[s3] 评测完成')
  }).catch(error => {
    console.error('[s3] ' + sanitize(error instanceof Error ? error.message : String(error)).text)
    process.exitCode = 1
  })
}
