/**
 * 服务端渲染的视图。纯函数：给数据，出 HTML 字符串。
 *
 * 所有操作通过标准表单完成；运行列表在无人编辑时刷新，详情和配置页面保留未提交的输入。
 * 面板上看到的内容形态就是将来评论的形态，所以发现正文按"位置 + 一句话结论 +
 * 触发条件 + 错误结果"排，与 publish 阶段生成的摘要保持一致。
 */
import type { ConfigVersion, Depth, Feedback, Finding, Run, StageExec, Vote } from '../core/model.ts'
import type { PlatformApproval } from '../core/ports.ts'
import { PRESETS } from '../core/pipeline.ts'
import { sanitize } from '../core/sanitize.ts'
import type { ReviewIntent } from '../core/review-intent.ts'
import { blockingState, reviewConclusion } from '../core/review-state.ts'
import { heldFindingLabel } from '../core/review-comment.ts'

export interface RunRow {
  run: Run
  findingCount: number
  heldCount: number
}

export interface RunsPageData {
  repo?: string
  pr?: number
  page: number
  hasMore: boolean
  writable: boolean
  waiting: RunRow[]
  running: RunRow[]
  finished: RunRow[]
  repos: string[]
  now: string
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const STYLE = `
:root {color-scheme:light;--ink:#182d30;--muted:#465e61;--teal:#075d60;--line:#cbd7d5}
* {box-sizing:border-box}
body {margin:0;background:#f4f7f6;color:var(--ink);font:15px/1.6 "Source Sans 3","Microsoft YaHei",system-ui,sans-serif}
main,nav {max-width:1180px;margin:auto;padding:16px clamp(12px,3vw,40px)}
header {background:#17373a;color:white} nav {display:flex;align-items:center;gap:24px} nav a {color:white}
a {color:var(--teal);text-underline-offset:.2em} h1 {font-size:clamp(23px,3vw,32px);margin:.5em 0 .2em}
h2 {margin:1.6em 0 .5em;font-size:19px;border-bottom:2px solid var(--line)} h3 {font-size:16px}
.meta,.why,.empty,small {color:var(--muted)} .empty {padding:.4em 0}
.scroll {overflow-x:auto} table {width:100%;border-collapse:collapse;background:white}
td,th {padding:9px;text-align:left;vertical-align:top;border-bottom:1px solid var(--line);overflow-wrap:anywhere}
th {background:#e4eeec;font-size:.9em}
button,select,input,textarea {font:inherit;border:1px solid #839997;border-radius:4px;padding:5px 9px;max-width:100%}
button {background:white;color:var(--teal);font-weight:600;cursor:pointer} button:hover {background:#e1efec}
:focus-visible {outline:3px solid #126c9a;outline-offset:2px} form {display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.tag {display:inline-block;padding:1px 6px;background:#e2e9e8;border-radius:4px;font-size:.83em}
.held,.wait {color:#61320b;background:#ffe1bc} .done {background:#d8eadf} code,.loc {font: .88em/1.5 "IBM Plex Mono",monospace;overflow-wrap:anywhere}
article {background:white;border-left:4px solid var(--line);padding:12px 16px;margin:12px 0;overflow-wrap:anywhere}
article.attention {border-color:#ba6b26} article h3 {margin:0} details {margin:.65em 0} summary {cursor:pointer;color:var(--teal)}
.controls {display:flex;gap:12px;flex-wrap:wrap}.notice {background:#e4eeec;padding:10px 14px}
@media(max-width:600px){nav{gap:12px}td,th{padding:5px}main{padding:12px}.scroll table{min-width:565px}form{align-items:stretch}}
`
const readOnlyNotice = '<p class="notice">面板只读。需要操作时，请由部署人员配置 DSH_REVIEW_OPERATOR_TOKEN 后重启宿主。</p>'
const depthLabels = { quick: '快速', standard: '标准', deep: '深度' }
const statusLabels: Record<string, string> = { queued: '排队中', running: '进行中', waiting: '等待处理', done: '已完成',
  failed: '评审失败', cancelled: '已取消', superseded: '已被替换', needs_human: '需要人工', partial: '部分完成',
  circuit_open: '已达限制', blocking: '需要修复', held: '待人工核对', awaiting_adjudication: '等待裁决', shown: '建议',
  stale: '待复核', resolved: '已解决', dismissed: '已处置', pass: '通过', needs_fix: '需要修复',
  task_basis_unconfirmed: '工单依据待确认', requirements_missing: '缺少已确认的验收条件',
  requirements_unreviewed: '当前验收条件尚未评审', requirements_changed: '验收条件已变化，请重新评审',
  stale_version: 'PR 已关闭或版本已变化，请核对平台记录', stale_requirements: '读取期间需求发生变化，请刷新',
  review_unavailable: '服务不可用，无法核对', review_failed: '评审失败', missing: '尚无结论' }
const label = (key: string) => escapeHtml(statusLabels[key] ?? key)
const verdictLabels: Record<string, string> = { valid:'成立', 'false-positive':'误报', intended:'有意为之',
  unimportant:'不重要', fixed:'已修复', declined:'请求人工裁决' }

/** 运行列表页。 */
export function renderRunsPage(data: RunsPageData): string {
  const pageUrl = (page: number) => '/review/ui?' + escapeHtml(new URLSearchParams({
    ...(data.repo ? { repo: data.repo } : {}), ...(data.pr ? { pr: String(data.pr) } : {}), page: String(page),
  }).toString())
  return page('dsh-review 面板', `
<h1>评审工作台</h1>
<div class="meta">最近刷新 ${escapeHtml(data.now)} · <a href="${pageUrl(data.page)}">刷新列表</a></div>

<form method="get" action="/review/ui" aria-label="筛选记录"><label>筛选仓库 <input name="repo" list="repos" value="${escapeHtml(data.repo ?? '')}" placeholder="owner/name"></label>
<label>PR 编号 <input name="pr" type="number" min="1" value="${data.pr ?? ''}"></label><button>筛选记录</button><a href="/review/ui">清除筛选</a></form>
<datalist id="repos">${data.repos.map(repo => `<option value="${escapeHtml(repo)}"></option>`).join('')}</datalist>
<h2>等你处理（${data.waiting.length}）</h2>
${runsTable(data.waiting, 'wait')}

<h2>进行中</h2>
${runsTable(data.running, 'run')}

<h2>已完成</h2>
${runsTable(data.finished, 'done')}

<p class="controls">第 ${data.page} 页 ${data.page > 1 ? `<a href="${pageUrl(data.page - 1)}">上一页</a>` : ''} ${data.hasMore ? `<a href="${pageUrl(data.page + 1)}">下一页</a>` : ''}</p>
${data.writable ? `<h2>手动发起评审</h2>
<form method="post" action="/review/api/runs-form">
  <label>仓库 <input name="repo" required list="repos" placeholder="owner/name" size="34" value="${escapeHtml(data.repos[0] ?? '')}"></label>
  <label>PR <input name="pr" required type="number" min="1" size="6" placeholder="312"></label>
  <label>单次档位
    <select name="depth">
      <option value="">使用当前配置</option>
      <option value="quick">快速</option><option value="standard">标准</option><option value="deep">深度</option>
    </select>
  </label>
  <button type="submit">发起</button>
</form>
<div class="meta">相同代码版本会打开已有记录。如需用新配置再审，请到记录详情点击「人工重新评审」。</div>` : readOnlyNotice}
${data.running.length ? `<script>
let editing = false;
document.addEventListener('input', () => { editing = true });
setTimeout(() => { if (!editing && !document.activeElement?.closest('form') && !document.hidden) location.reload() }, 5000)
</script>` : ''}

`)
}

function runsTable(rows: RunRow[], kind: 'wait' | 'run' | 'done'): string {
  if (rows.length === 0) return '<div class="empty">（无）</div>'
  const body = rows.map(row => {
    const run = row.run
    return `<tr>
  <td><a href="/review/ui/run?id=${encodeURIComponent(run.id)}">${escapeHtml(run.repo)} #${run.pr}</a></td>
  <td><span class="tag ${kind}">${label(run.status)}</span></td>
  <td>${run.round}</td>
  <td>${escapeHtml(run.depth)}</td>
  <td>${escapeHtml(run.headSha.slice(0, 10))}</td>
  <td>${row.findingCount}${row.heldCount > 0 ? ` <span class="tag held">${row.heldCount} 待确认</span>` : ''}</td>
  <td class="meta">${escapeHtml(run.updatedAt.replace('T', ' ').slice(0, 19))}</td>
</tr>`
  }).join('\n')
  return `<div class="scroll"><table>
<thead><tr><th>PR</th><th>状态</th><th>轮次</th><th>档位</th><th>head</th><th>发现</th><th>更新</th></tr></thead>
<tbody>${body}</tbody></table></div>`
}

export interface StageRow extends StageExec {
  sessionCount: number
}

export interface RunDetailData {
  run: Run
  stages: StageRow[]
  findings: Finding[]
  votesByFinding: Record<string, Vote[]>
  feedbackByFinding: Record<string, Feedback[]>
  writable: boolean
  approval: PlatformApproval
  reviewUrl?: string
  gateStatus?: string
  intent?: ReviewIntent
  notes: string[]
  now: string
}

/** 运行详情页：阶段导轨、发现表、处置按钮。 */
export function renderRunDetail(data: RunDetailData): string {
  const { run } = data
  const runPath = `/review/api/runs/${encodeURIComponent(run.id)}`
  const conclusion = reviewConclusion(run, data.findings, Object.values(data.votesByFinding).flat())
  const pending = data.findings.filter(finding => blockingState(finding, data.votesByFinding[finding.id]))
  const others = data.findings.filter(finding => !pending.includes(finding))
  const basis = data.intent?.taskBasis
  const reviewedText = basis?.state === 'confirmed' ? basis.criteria : data.intent?.description
  const approvalLabels = { approved: '已同意', changes_requested: '要求修改', pending: '待同意', unknown: '状态未知' }
  const approval = data.approval.state === 'stale' ? '平台版本已变化，请打开最新评审。'
    : data.approval.state === 'unavailable' ? '无法核实，请在代码平台查看。'
    : data.approval.reviewers?.map(person => escapeHtml(person.login) + ' · ' + approvalLabels[person.decision]).join('，')
      || '平台未返回此版本的正式审查记录。'
  return page(`${run.repo} #${run.pr}`, `
<h1>${escapeHtml(run.repo)} #${run.pr} · 自动修复 ${run.round} 轮 · 尝试 ${run.attempt ?? 1}</h1>
<div class="meta">
  状态 ${label(run.status)} · 代码评审结论 ${label(conclusion)} · 触发 ${escapeHtml(run.trigger)} ·
  档位 ${depthLabels[run.depth]} · <a href="/review/ui/config?from=${run.configRevision}">配置 v${run.configRevision}</a> · 模式 ${escapeHtml(run.mode)} ·
  base ${escapeHtml(run.baseSha.slice(0, 10))} · head ${escapeHtml(run.headSha.slice(0, 10))}
  ${run.since ? ` · since ${escapeHtml(run.since.slice(0, 10))}` : ''} ·
  会话 ${run.usage.sessions} · token 用量未采集 · 耗时 ${Math.round(run.usage.durationMs / 1000)} 秒
</div>
<div class="meta"><a href="/review/ui">返回列表</a></div>

<h2>平台审查</h2>
<p>DR 当前版本核对　<strong>${data.gateStatus ? label(data.gateStatus) : '历史记录'}</strong></p>
<p>${approval} ${data.reviewUrl ? `<a href="${escapeHtml(data.reviewUrl)}" target="_blank" rel="noopener noreferrer">打开 PR</a>` : ''}</p>
<p class="meta">代码平台记录人员审批。DR 单独记录评审发现与裁决，合入请在平台核对。</p>
<details><summary>本次评审采用的需求依据</summary>
<p>${escapeHtml(data.intent?.title || '未记录需求标题')}</p>
${basis?.state === 'confirmed' ? `<p>工单 ${escapeHtml(basis.ticket)} · 确认人 ${escapeHtml(basis.confirmedBy)} · 记录 ${escapeHtml(basis.confirmation)}
 · 关联 PR ${basis.relatedPRs.map(n => '#' + n).join('、') || '无'}</p>` : ''}
<p style="white-space:pre-wrap">${escapeHtml(sanitize(reviewedText || '未记录需求正文').text)}</p></details>
<h2>阶段导轨</h2>
${stagesRail(data.stages)}

${data.notes.length > 0 ? `<h2>运行说明</h2><ul>${data.notes.map(note => `<li class="why">${escapeHtml(note)}</li>`).join('')}</ul>` : ''}

<h2>扣下与待处理（${pending.length}）</h2>
${pending.map(f => findingRow(f, data)).join('') || '<div class="empty">本次没有待处理项。</div>'}
<h2>其他发现（${others.length}）</h2>
${others.map(f => findingRow(f, data)).join('') || '<div class="empty">本次没有其他发现。</div>'}

<h2>操作</h2>
${data.writable ? '' : readOnlyNotice}
${run.stopReason ? `<p>${({ repair_limit: '机器人修复轮次已用完，请人工接手。', daily_limit: '已达每日上限，请核对用量。', old_version: '历史版本再次出现，请人工复审。' })[run.stopReason]}</p>` : ''}
${run.partialDecision ? `<p>已接受未覆盖范围 · ${escapeHtml(run.partialDecision.by)} · ${escapeHtml(run.partialDecision.note)}</p>` : ''}
${run.supersededBy ? `<a href="/review/ui/run?id=${encodeURIComponent(run.supersededBy)}">查看替换本次运行的记录</a>` : ''}
${data.writable && run.pr > 0 && !run.supersededBy ? `<form method="post" action="${runPath}/rerun-form"><button type="submit">人工重新评审</button></form>` : ''}
${data.writable && run.status === 'done' && run.partial && !run.partialDecision
  ? `<form method="post" action="${runPath}/accept-partial-form"><input required name="note" placeholder="人工检查及理由"><button type="submit">接受未覆盖范围</button></form>`
  : ''}
${data.writable && (run.status === 'running' || run.status === 'queued')
  ? `<form method="post" action="/review/api/runs/${encodeURIComponent(run.id)}/cancel-form"><button type="submit">取消本次运行</button></form>`
  : ''}
`)
}

function stagesRail(stages: StageRow[]): string {
  if (stages.length === 0) return '<div class="empty">（还没有阶段记录）</div>'
  const items = stages.map(stage => {
    const ms = stage.endedAt && stage.startedAt
      ? Math.max(0, new Date(stage.endedAt).getTime() - new Date(stage.startedAt).getTime())
      : 0
    return `<tr>
  <td>${escapeHtml(stage.stage)}</td>
  <td><span class="tag">${escapeHtml(stage.status)}</span></td>
  <td>${stage.attempt}</td>
  <td>${stage.sessionCount}</td>
  <td>${ms} ms</td><td>${stage.error ? escapeHtml(sanitize(stage.error).text) : '—'}</td>
</tr>`
  }).join('\n')
  return `<table>
<thead><tr><th>阶段</th><th>状态</th><th>尝试</th><th>会话</th><th>耗时</th><th>失败原因</th></tr></thead>
<tbody>${items}</tbody></table>`
}

function findingRow(finding: Finding, data: RunDetailData): string {
  const votes = data.votesByFinding[finding.id] ?? []
  const stands = votes.filter(vote => vote.verdict === 'stands').length
  const rejected = votes.filter(vote => vote.verdict === 'rejected').length
  const feedback = data.feedbackByFinding[finding.id] ?? []
  const id = encodeURIComponent(finding.id)
  const state = blockingState(finding, votes)
  const reason = state === 'held' ? heldFindingLabel(finding) : state === 'awaiting_adjudication' ? '作者已提交理由，等待人工裁决'
    : finding.status === 'stale' ? '先前的发现需要在本次代码上重新核实' : state === 'blocking' ? '已核实的重要发现需要修复或裁决' : ''
  const evidence = finding.causalEvidence.map(item => escapeHtml(item.path) + ':' + item.startLine + '–' + item.endLine)
  const actionable = data.writable && !data.run.supersededBy && ['done','waiting','needs_human','partial'].includes(data.run.status)
  return `<article id="finding-${escapeHtml(finding.id)}" class="${state ? 'attention' : ''}"><h3>${escapeHtml(finding.title)}</h3>
  <span class="tag">${label(finding.status)}</span> ${escapeHtml(finding.severity)} · ${escapeHtml(finding.category)}
  · <code>${escapeHtml(finding.defectLocation.path)}:${finding.defectLocation.startLine}</code>
  ${reason ? `<p><strong>${escapeHtml(reason)}</strong></p>` : ''}
  <p>触发条件　${escapeHtml(finding.trigger)}<br>实际后果　${escapeHtml(finding.outcome)}</p>
  <details><summary>证据与核实意见（${stands} 成立，${rejected} 否决）</summary>
  <p>发现编号　<code>${escapeHtml(finding.id)}</code><br>证据位置　${evidence.join('、') || '未记录'}</p>
  ${votes.map(v => `<p>${escapeHtml(v.verdict)} · 基线复现 ${escapeHtml(v.reproducesOnBase)} · ${escapeHtml(sanitize(v.evidence ?? '').text)}</p>`).join('')}</details>
  ${feedback.length ? `<details open><summary>裁决记录（${feedback.length}）</summary><ul>${feedback.map(f =>
    `<li>${escapeHtml(verdictLabels[f.verdict] ?? f.verdict)} · ${escapeHtml(f.by)} · ${escapeHtml(f.at)}<br>${escapeHtml(f.note || '历史记录无理由')}</li>`).join('')}</ul></details>` : ''}
  ${actionable ? `<form method="post" action="/review/api/findings/${id}/feedback-form">
    <label>裁决 <select name="verdict" aria-label="裁决" required><option value="" selected>选择处置方式</option>${Object.entries(verdictLabels).filter(([v]) => v !== 'declined').map(([v,t]) =>
      `<option value="${v}">${t}</option>`).join('')}</select></label>
    <label>理由 <input required maxlength="2000" name="note"></label><button>记录裁决</button></form>` : ''}
  </article>`
}

/** 极简错误页。 */
export function renderMessage(title: string, message: string): string {
  return page(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><p class="meta"><a href="/review/ui">返回列表</a></p>`)
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">

<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<header><nav aria-label="主导航"><strong>dsh-review</strong><a href="/review/ui">评审工作台</a><a href="/review/ui/config">配置与历史</a></nav></header>
<main>${body}</main>
</body>
</html>`
}

export function renderConfig(versions: ConfigVersion[], writable: boolean, from?: string | null, to?: string | null): string {
  const current = versions[0]
  const lookup = (id: string | null | undefined, fallback: ConfigVersion) =>
    id ? versions.find(v => String(v.revision) === id) : fallback
  const a = lookup(from, versions[1] ?? current)
  const b = lookup(to, current)
  const versionOptions = (selected?: ConfigVersion) => versions.map(v =>
    `<option value="${v.revision}" ${v === selected ? 'selected' : ''}>v${v.revision} · ${depthLabels[v.depth]}</option>`).join('')
  const settings = (depth: Depth) => {
    const p = PRESETS[depth]
    return [depthLabels[depth], p.finderProfiles.join('、'), String(p.limits.candidateCap), String(p.limits.sessionCap),
      String(p.limits.tokenCap), String(p.limits.timeCapMs / 60000)]
  }
  const fields = ['档位','审查方向','最多候选项','最多会话','token 上限','时限（分钟）']
  const compare = a && b ? `<table><thead><tr><th>参数</th><th>v${a.revision}</th><th>v${b.revision}</th></tr></thead>
    <tbody><tr><th>默认档位</th><td>${depthLabels[a.depth]}</td><td>${depthLabels[b.depth]}</td></tr></tbody></table>`
    : '<p>此版本没有可追溯的配置快照。早期运行仍可在详情查看实际档位。</p>'
  const reason = '<label>变更理由 <input required maxlength="2000" name="note"></label>'
  const expected = `<input type="hidden" name="expected" value="${current.revision}">`
  return page('配置与历史', `<h1>配置与历史</h1>
    <p class="notice">当前 v${current.revision} · ${depthLabels[current.depth]}。配置作用于本实例各仓库的新评审；手动指定的单次档位优先。已有记录保留原版本。</p>
    <h2>批准新配置</h2>
<details><summary>本安装版本各档位的覆盖范围与用量上限</summary><div class="scroll"><table><thead><tr><th>参数</th>${Object.values(depthLabels).map(v => `<th>${v}</th>`).join('')}</tr></thead><tbody>
${fields.slice(1).map((field,i) => `<tr><th>${field}</th>${(['quick','standard','deep'] as const).map(d => `<td>${settings(d)[i+1]}</td>`).join('')}</tr>`).join('')}</tbody></table></div></details>
    ${writable ? `<form method="post" action="/review/api/config-form">${expected}
      <label>默认档位 <select name="depth">${Object.entries(depthLabels).map(([k,v]) => `<option value="${k}" ${k === current.depth ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      ${reason}<button>批准并应用</button></form>` : '<p>配置为只读。请在宿主配置操作员凭据后重新打开面板。</p>'}
    <h2>比较版本</h2><form method="get" action="/review/ui/config">
    <label>从 <select name="from">${versionOptions(a)}</select></label><label>到 <select name="to">${versionOptions(b)}</select></label>
    <button>查看差异</button></form>${compare}
    <h2>版本记录</h2>${versions.map(v => `<article><h3>v${v.revision} · ${depthLabels[v.depth]}</h3>
      <p>${escapeHtml(v.note)}</p><p class="meta">${escapeHtml(v.author)} · ${escapeHtml(v.at)}${v.restoredFrom ? ' · 恢复自 v' + v.restoredFrom : ''}</p>
      ${writable && v.depth !== current.depth ? `<form method="post" action="/review/api/config-form">${expected}<input type="hidden" name="restore" value="${v.revision}">
        ${reason}<button>恢复 v${v.revision} 的参数</button></form>` : ''}</article>`).join('')}`)
}
