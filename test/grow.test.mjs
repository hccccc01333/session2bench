import { test } from 'node:test'
import assert from 'node:assert/strict'
import { growSession, growSummary, growReport } from '../src/grow.js'

/** 造一个最小 DSH 会话；每轮依次给 turn/start → user → assistant → turn/end。 */
function makeSession(turns, id = 'session-abcdef12') {
  const events = []
  for (const turn of turns) {
    events.push({ type: 'turn/start', data: { turn: turn.index } })
    if (turn.user !== undefined) {
      events.push({
        type: 'user/message',
        data: { turn: turn.index, source: { kind: 'user' }, content: [{ type: 'text', text: turn.user }] },
      })
    }
    events.push({
      type: 'assistant/message',
      data: { turn: turn.index, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: turn.assistant ?? '已完成' }] } },
    })
    events.push({ type: 'turn/end', data: { turn: turn.index, reason: { kind: 'completed' } } })
  }
  return {
    header: { type: 'session', id, cwd: 'D:/proj' },
    events: events.map((event, index) => ({ seq: index + 1, time: 1_730_000_000_000 + index, ...event })),
    warnings: [],
  }
}

test('漏斗计数：需求轮长出 item，闲聊轮被判为非需求', () => {
  const session = makeSession([
    { index: 1, user: '把 10 分钟经济改成显示为数字，不要留空白' },
    { index: 2, user: '可以' },
  ])
  const grow = growSession(session)
  assert.equal(grow.turns.length, 2)
  assert.equal(grow.turns.filter(turn => turn.isRequirement).length, 1)
  assert.equal(grow.items, 1)
  assert.equal(grow.turns[0].itemId !== null, true)
  assert.equal(grow.turns[1].isRequirement, false)
  assert.equal(grow.turns[1].dropReason, 'not-requirement')
})

test('归因：需求长出题但没有 check -> no-check', () => {
  const session = makeSession([{ index: 1, user: '把赛季列表的排序改成按时间倒序' }])
  const grow = growSession(session)
  assert.equal(grow.turns[0].itemId !== null, true)
  assert.equal(grow.turns[0].hasCheck, false)
  assert.equal(grow.turns[0].dropReason, 'no-check')
})

test('没有用户消息的轮次 -> no-user-message', () => {
  const session = makeSession([{ index: 1 }])
  const grow = growSession(session)
  assert.equal(grow.turns[0].dropReason, 'no-user-message')
})

test('growSummary 汇总漏斗并统计掉队原因', () => {
  const a = growSession(makeSession([
    { index: 1, user: '把 10 分钟经济改成显示为数字' },
    { index: 2, user: '可以' },
  ], 'session-aaaa1111'))
  const b = growSession(makeSession([
    { index: 1, user: '优化一下首页加载速度' },
  ], 'session-bbbb2222'))
  const summary = growSummary([a, b])
  assert.equal(summary.sessions, 2)
  assert.equal(summary.turns, 3)
  assert.equal(summary.requirements, 2)
  assert.equal(summary.withItem, 2)
  assert.ok(summary.drops.get('not-requirement') >= 1)
})

test('报告包含漏斗、掉队原因与逐会话表', () => {
  const grow = growSession(makeSession([
    { index: 1, user: '把 10 分钟经济改成显示为数字' },
    { index: 2, user: '可以' },
  ]), { source: 'x.jsonl' })
  const report = growReport([grow])
  assert.match(report, /第二关：会话能不能长出题/)
  assert.match(report, /## 漏斗/)
  assert.match(report, /## 掉队原因/)
  assert.match(report, /## 逐会话/)
  assert.match(report, /判为需求/)
  assert.match(report, /没有被判为需求/)
})

test('报告：空数组不崩溃', () => {
  assert.match(growReport([]), /没有会话/)
})

test('多会话报告只列前 20 条浪费轮次并给出总数', () => {
  const turns = []
  for (let i = 1; i <= 30; i++) {
    turns.push({ index: i, user: `修复第 ${i} 个模块的边界问题，只改一个文件` })
  }
  const grow = growSession(makeSession(turns))
  const report = growReport([grow])
  assert.match(report, /共 \d+ 条/)
})
