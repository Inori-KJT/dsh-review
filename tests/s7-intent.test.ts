import assert from 'node:assert/strict'
import { test } from 'node:test'
import { reviewIntent, sameReviewIntent } from '../src/core/review-intent.ts'

const confirmed = { state: 'confirmed' as const, ticket: 'T7', confirmation: 'message-3', confirmedBy: 'chat:alice',
  requirement: '保留历史订单', criteria: '过期订单也可查看。', relatedPRs: [12] }

test('S7-意图 空 PR 描述能引用已确认的工单与旧 PR，更新确认记录使旧快照失效', () => {
  const pull = { title: '订单', description: '', taskBasis: confirmed }
  const result = reviewIntent(pull)
  assert.equal(result.hasAcceptanceCriteria, true)
  assert.deepEqual(result.taskBasis, confirmed)
  assert.equal(sameReviewIntent(result, reviewIntent({ ...pull, taskBasis: { ...confirmed, confirmation: 'message-4' } })), false)
})

test('S7-意图 工单不可读取或与 PR 要求相异时仍保留 PR 数据供代码审查', () => {
  const pull = { title: '订单', description: '## 验收条件\n只展示活跃订单。' }
  for (const taskBasis of [confirmed, { state: 'unavailable' as const }]) {
    const result = reviewIntent({ ...pull, taskBasis })
    assert.equal(result.hasAcceptanceCriteria, false)
    assert.equal(result.description, pull.description)
  }
})

test('S7-意图 PR 与工单的验收正文一致才接受双来源，代码示例的差异需人确认', () => {
  const basis = { ...confirmed, criteria: '校验边界。\n```js\nx >= 1\n```' }
  const pull = { title: '边界', description: '## 验收条件\n' + basis.criteria + '\n## 实现\n整数判断', taskBasis: basis }
  assert.equal(reviewIntent(pull).hasAcceptanceCriteria, true)
  assert.equal(reviewIntent({ ...pull, description: pull.description.replace('>=', '>') }).hasAcceptanceCriteria, false)
})

test('S7-意图 关联旧 PR 的决定在同一提交上更新后必须重新确认', () => {
  const pull = { title: '订单', description: '', taskBasis: { ...confirmed, history: [{ pr: 12, title: '状态', description: '可查' }] } }
  const previous = reviewIntent(pull)
  const next = reviewIntent({ ...pull, taskBasis: { ...confirmed, history: [{ pr: 12, title: '状态', description: '不可查' }] } })
  assert.equal(sameReviewIntent(previous, next), false)
})
