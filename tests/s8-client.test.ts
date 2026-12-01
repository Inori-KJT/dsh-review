import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

test('S8 CLI 在隔离仓启动一次评审，按当前版本读取，权限与过期版本可诊断', async () => {
  const host = spawn(process.execPath, ['tests/fixtures/s8-service.mjs'], { stdio: ['pipe', 'pipe', 'inherit'] })
  const stopped = once(host, 'exit')
  try {
    const line = await Promise.race([once(createInterface({ input: host.stdout }), 'line'),
      stopped.then(() => { throw new Error('fixture quit before ready') })])
    const { origin, repo, head } = JSON.parse(line[0])
    const env = { ...process.env, DSH_REVIEW_URL: origin, DSH_REVIEW_START_TOKEN: 'fixture-start',
      DSH_REVIEW_FINDINGS_TOKEN: 'fixture-reader' }
    const cli = async (args: string[], override = {}) => JSON.parse((await promisify(execFile)(process.execPath,
      ['bin/dsh-review.mjs', ...args], { env: { ...env, ...override } })).stdout)
    assert.equal((await cli(['doctor', '--repo', repo, '--pr', '1'])).platformReachable, true)
    const args = ['review', '--once', '--repo', repo, '--pr', '1']
    await assert.rejects(cli(args, { DSH_REVIEW_START_TOKEN: '' }), /Missing or invalid DSH_REVIEW_START_TOKEN/)
    await assert.rejects(cli(args, { DSH_REVIEW_START_TOKEN: 'fixture-reader' }), /unauthorized/)
    await assert.rejects(cli(['doctor', '--repo', repo, '--pr', '1'], { DSH_REVIEW_FINDINGS_TOKEN: 'wrong' }), /unauthorized/)
    await assert.rejects(cli(['review', '--repo', 'fixture/other', '--pr', '1']), /repository_forbidden/)
    const started = await cli(args)
    assert.equal(started.head, head)
    assert.equal(started.reused, false)
    const repeated = await cli(args)
    assert.equal(repeated.runId, started.runId)
    assert.equal(repeated.reused, true)
    const find = ['findings', '--repo', repo, '--pr', '1', '--head']
    await assert.rejects(cli([...find, 'a'.repeat(40)]), /stale_version/)
    let found
    for (let i = 0; i < 30; i++) {
      found = await cli([...find, head])
      if (found.state !== 'pending') break
      await delay(100)
    }
    assert.equal(found.runId, started.runId)
    assert.equal(found.findings[0].title, 'Exact minimum is rejected')
    assert.equal(found.findings[0].status, 'blocking')
  } finally {
    host.stdin.end()
    await stopped
  }
})

test('S8 宿主在启动前指出配置字段或缺失的会话能力', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { apply } = await import('../src/index.ts')
  const folder = mkdtempSync(join(tmpdir(), 's8-invalid-'))
  const path = join(folder, 'config.json')
  const previous = process.env.DSH_REVIEW_CONFIG
  process.env.DSH_REVIEW_CONFIG = path
  const host = {} as Parameters<typeof apply>[0]
  try {
    writeFileSync(path, JSON.stringify({ stateDir: folder, repos: [] }))
    await assert.rejects(apply(host), /repos/)
    writeFileSync(path, JSON.stringify({ stateDir: folder, repos: {} }))
    await assert.rejects(apply(host), /sessionController.create\/resolveAgent/)
  } finally {
    if (previous === undefined) delete process.env.DSH_REVIEW_CONFIG
    else process.env.DSH_REVIEW_CONFIG = previous
    rmSync(folder, { recursive: true, force: true })
  }
})

test('S8 MCP 工具列表限于评审，非法版本和非回环地址均返回工具错误', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
  const client = new Client({ name: 'regression', version: '1' })
  const transport = new StdioClientTransport({ command: process.execPath, args: ['bin/dsh-review.mjs', 'mcp'],
    env: { DSH_REVIEW_URL: 'https://example.invalid', DSH_REVIEW_FINDINGS_TOKEN: 'fixture-reader' } })
  try {
    await client.connect(transport)
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['start_review', 'read_findings'])
    for (const [name, args] of [
      ['start_review', { repo: 'fixture/s8', pr: 1 }],
      ['read_findings', { repo: 'fixture/s8', pr: 1, head: 'abc' }],
      ['read_findings', { repo: 'fixture/s8', pr: 1, head: 'a'.repeat(40) }],
    ] as const) assert.equal((await client.callTool({ name, arguments: args })).isError, true)
  } finally {
    await client.close()
  }
})
