import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { GuardedForge, WriteNotAllowed } from '../src/adapters/guarded-forge.ts'
import { buildDeps } from '../src/app/cli.ts'
import type { Finding } from '../src/core/model.ts'
import type { ForgePort } from '../src/core/ports.ts'

const repo = 'team/review-test'
const finding: Finding = {
  id: 'finding-1', fingerprint: 'fingerprint-1', fingerprintVersion: 1, headSha: 'head', runId: 'run-1',
  reviewKind: 'bug', category: 'correctness', severity: 'important', title: '空输入导致异常',
  defectLocation: { path: 'src/example.ts', startLine: 7, endLine: 7 },
  trigger: '传入空输入', outcome: '读取缺失属性时报错', causalEvidence: [], introducedByChange: 'yes',
  finderProfile: 'correctness', status: 'verified', createdAt: '2026-11-27', updatedAt: '2026-11-27',
}

const pull = { number: 7, headSha: 'head', baseSha: 'base', author: 'author', updatedAt: '2026-11-27', title: '示例', description: '' }
const comments = [{ id: '1', author: 'author', body: '说明', at: '2026-11-27' }]
const mergeable = { mergeable: true, conflictPassed: true }

function fake() {
  const reads: unknown[][] = []
  const writes: unknown[][] = []
  const forge: ForgePort = {
    async listPulls(...args) { reads.push(['listPulls', ...args]); return [pull] },
    async getPull(...args) { reads.push(['getPull', ...args]); return pull },
    async listComments(...args) { reads.push(['listComments', ...args]); return comments },
    async readMergeable(...args) { reads.push(['readMergeable', ...args]); return mergeable },
    async listReplies(...args) { reads.push(['listReplies', ...args]); return comments },
    async postInline(...args) { writes.push(['postInline', ...args]) },
    async postSummary(...args) { writes.push(['postSummary', ...args]) },
    async setStatus(...args) { writes.push(['setStatus', ...args]) },
  }
  return { forge, reads, writes }
}

function write(guard: ForgePort, target = repo) {
  return [
    guard.postInline(target, pull.number, finding),
    guard.postSummary(target, pull.number, '摘要'),
    guard.setStatus(target, pull.headSha, 'failed', '有待处理的发现'),
  ]
}

test('空白名单拒绝三种写操作，包含不带 PR 号的状态写入', async () => {
  const { forge, writes } = fake()
  const guard = new GuardedForge(forge).forRun('comment')
  await Promise.all(write(guard).map(result => assert.rejects(result, {
    name: 'WriteNotAllowed', message: /team\/review-test.*不在可写白名单/,
  })))
  assert.deepEqual(writes, [])
})

test('名单内的 record 拒绝三种写操作', async () => {
  const { forge, writes } = fake()
  const guard = new GuardedForge(forge, [repo])
  await Promise.all(write(guard).map(result => assert.rejects(result, {
    name: 'WriteNotAllowed', message: /team\/review-test.*发布模式 "record"/,
  })))
  assert.deepEqual(writes, [])
})

test('名单内的 comment 转发完整参数，且不改变 record 运行的权限', async () => {
  const { forge, writes } = fake()
  const guard = new GuardedForge(forge, [repo])
  await Promise.all([
    ...write(guard.forRun('comment')),
    ...write(guard).map(result => assert.rejects(result, WriteNotAllowed)),
    ...write(guard.forRun('block'), 'team/other').map(result => assert.rejects(result, WriteNotAllowed)),
  ])
  assert.deepEqual(writes, [
    ['postInline', repo, pull.number, finding],
    ['postSummary', repo, pull.number, '摘要'],
    ['setStatus', repo, pull.headSha, 'failed', '有待处理的发现'],
  ])
})

test('空白名单和 record 模式下五种读取原样转发', async () => {
  const { forge, reads } = fake()
  const guard = new GuardedForge(forge)
  const query = { repo, state: 'open' as const, updatedSince: '2026-11-26' }
  assert.deepEqual(await guard.listPulls(query), [pull])
  assert.equal(await guard.getPull(repo, pull.number), pull)
  assert.equal(await guard.listComments(repo, pull.number, query.updatedSince), comments)
  assert.equal(await guard.readMergeable(repo, pull.number), mergeable)
  assert.equal(await guard.listReplies(repo, pull.number, query.updatedSince), comments)
  assert.deepEqual(reads, [
    ['listPulls', query], ['getPull', repo, pull.number], ['listComments', repo, pull.number, query.updatedSince],
    ['readMergeable', repo, pull.number], ['listReplies', repo, pull.number, query.updatedSince],
  ])
})

test('CLI 装配不会将注入的底层客户端暴露给调用方', async () => {
  const { forge, writes } = fake()
  const deps = buildDeps({
    statePath: ':memory:', repoPaths: {}, forge, writableRepos: [repo],
    sessionHost: {
      sessionController: { async resolveAgent() { return { error: 'unused' } }, async create() {} },
      workspaceRegistry: { async create() { return { id: 'unused' } } },
    },
  })
  try {
    assert.equal(await deps.forge.getPull(repo, pull.number), pull)
    await assert.rejects(deps.forge.postSummary(repo, pull.number, '摘要'), WriteNotAllowed)
    assert.deepEqual(writes, [])
  } finally {
    await deps.close()
  }
})

test('src 中只有 GuardedForge 和适配器自身能引用或直接构造 GitCodeForge', () => {
  const root = join(import.meta.dirname, '../src')
  const allowed = new Set([join('adapters', 'guarded-forge.ts'), join('adapters', 'gitcode-forge.ts')])
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(path => /\.[cm]?[jt]sx?$/.test(path))
  const violations = files.filter(path => !allowed.has(path) &&
    /\bGitCodeForge\b|['"][^'"\n]*\/gitcode-forge(?:\.[cm]?[jt]s)?['"]/.test(readFileSync(join(root, path), 'utf8')))
  assert.deepEqual(violations, [])
})
