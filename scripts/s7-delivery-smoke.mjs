// Run against a SuperAgent checkout with the S7 Worker patch and its test dependencies installed.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { FakeAgentRunner, FakeForge, FakeVcs, sampleDiff, sampleFinding } from '../src/adapters/fakes.ts'
import { SqliteStore } from '../src/adapters/sqlite-store.ts'
import { Scheduler } from '../src/app/scheduler.ts'
import { startServer } from '../src/app/http.ts'
import { stageTable } from '../src/stages/index.ts'

if (!process.argv[2]) throw new Error('请输入已应用 Worker 补丁的 SuperAgent 路径')
const checkout = resolve(process.argv[2])
const useFlash = process.argv.includes('--flash')
const { DEEPSEEK_API_KEY: flashKey, ...hostEnv } = process.env
if (useFlash && !flashKey) throw new Error('Flash 验证需要 DEEPSEEK_API_KEY')
const repo = 'acme/widgets', base = 'a'.repeat(40), head = 'b'.repeat(40)
const pull = { number: 42, baseSha: base, headSha: head, title: 'Threshold',
  description: '## 验收条件\n保留最小值。', author: 'agent-bot', updatedAt: '', isOpen: true }
const forge = new FakeForge({ details: { 42: pull } })
forge.publicationLogin = async () => 'review-bot'
const agents = new FakeAgentRunner({ finders: { correctness: [sampleFinding({ severity: 'nit',
  evidence: [{ path: 'src/a.ts', startLine: 15, endLine: 15 }] })] } })
const store = new SqliteStore(':memory:')
const scheduler = new Scheduler({ store, table: stageTable, deps: { agents, forge, vcs: new FakeVcs({ diff: sampleDiff() }) } })
const server = await startServer({ store, scheduler, forge, operatorToken: 'fixture-operator',
  findingsAccess: { repositories: new Set([repo]), token: 'fixture-read' }, repoPathFor: () => '/fixture', port: 0 })
const folder = mkdtempSync(join(tmpdir(), 'review-delivery-'))
const receipt = join(folder, 'note')
try {
  const { runId } = await scheduler.submit({ repo, pr: 42, baseSha: base, headSha: head, repoPath: '/fixture', mode: 'comment' })
  assert.equal((await scheduler.start(runId))?.run.status, 'done')
  const [item] = await store.listFindings(runId)
  assert.equal(item?.status, 'shown')
  const child = spawn(join(checkout, 'node_modules/.bin/vitest'), ['run', 'tests/review-delivery.spec.ts'], {
    cwd: checkout, stdio: 'inherit', env: { ...hostEnv, DSH_REVIEW_TEST_RECEIPT: receipt, DSH_REVIEW_TEST_ORIGIN: new URL(server.url).origin, DSH_REVIEW_TEST_FINDING: item.id },
  })
  const [code] = await once(child, 'exit')
  assert.equal(code, 0, 'Worker delivery tests failed')
  if (useFlash) {
    const request = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST', signal: AbortSignal.timeout(30000), redirect: 'error',
      headers: { authorization: 'Bearer ' + flashKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-flash', thinking: { type: 'disabled' }, max_tokens: 180,
        response_format: { type: 'json_object' }, messages: [
          { role: 'system', content: '从收到的工单消息提取意见，输出 JSON。id 是发现编号，path 是文件，line 是行号（整数），requiresFix 是该建议是否强制修复（布尔值）。' },
          { role: 'user', content: readFileSync(receipt, 'utf8') },
        ] }),
    })
    if (!request.ok) throw new Error('Flash HTTP ' + request.status)
    const reply = await request.json()
    console.log(JSON.stringify({ model: reply.model, usage: reply.usage }))
    assert.deepEqual(JSON.parse(reply.choices[0].message.content), {
      id: item.id, path: item.defectLocation.path, line: item.defectLocation.startLine, requiresFix: false,
    })
    console.log('Flash identified the finding, location and advisory status.')
  }
} finally {
  rmSync(folder, { recursive: true, force: true })
  await server.close()
  await store.close()
}
