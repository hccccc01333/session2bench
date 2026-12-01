import test from 'node:test'
import assert from 'node:assert/strict'

import { buildDecisionPoints, decisionPointsReport, decisionPointsJsonl } from '../src/decisionpoints.js'

/** 造一步轨迹；tools 参数原样塞进去，方便测畸形输入。 */
function step(assistant, tools) {
  return { assistantPreview: assistant, tools }
}

/** 造一条 item；steps 原样塞进 trajectory。 */
function makeItem(id, steps, extra = {}) {
  return {
    id,
    prompt: `需求：${id}`,
    context: ['上一轮需求原话'],
    rubric: ['标准一', '标准二'],
    trajectory: { steps },
    workspace: { workspaceDir: '/tmp/ws' },
    ...extra,
  }
}

test('基本生成：只有带工具调用的步骤成为决策点，id 带 stepIndex', () => {
  const item = makeItem('it1', [
    step('先想清楚', null),
    step('读取文件', [{ name: 'read', arguments: { file_path: 'a.py' } }]),
    step('修改文件', [{ name: 'edit', arguments: { file_path: 'a.py' } }]),
  ])
  const points = buildDecisionPoints([item])
  assert.equal(points.length, 2)
  assert.deepEqual(points.map(point => point.id), ['it1@2', 'it1@3'])
  assert.deepEqual(points.map(point => point.stepIndex), [1, 2])
  assert.deepEqual(points.map(point => point.itemId), ['it1', 'it1'])
  assert.ok(points.every(point => point.source === 'decision-point'))
  assert.ok(points.every(point => point.prompt === item.prompt))
  assert.deepEqual(points[0].priorSteps.map(s => s.index), [0])
})

test('maxPoints：超限时保留靠后的决策点，输出仍按 stepIndex 升序', () => {
  const steps = Array.from({ length: 5 }, (_, i) => step(`第 ${i} 步`, [{ name: `t${i}` }]))
  const item = makeItem('it2', steps)
  assert.deepEqual(buildDecisionPoints([item], { maxPoints: 1 }).map(p => p.id), ['it2@5'])
  assert.deepEqual(buildDecisionPoints([item], { maxPoints: 2 }).map(p => p.id), ['it2@4', 'it2@5'])
  assert.deepEqual(buildDecisionPoints([item], { maxPoints: 3 }).map(p => p.stepIndex), [2, 3, 4])
  // 默认上限 8：10 个决策点只留最后 8 个
  const many = makeItem('many', Array.from({ length: 10 }, (_, i) => step(`s${i}`, [{ name: 't' }])))
  assert.deepEqual(buildDecisionPoints([many]).map(p => p.stepIndex), [2, 3, 4, 5, 6, 7, 8, 9])
  assert.equal(buildDecisionPoints([item], { maxPoints: 0 }).length, 0)
})

test('priorSteps：只含更早步骤，数量受限且助手文本被截断', () => {
  const steps = Array.from({ length: 7 }, (_, i) => step(`assistant-${i}`, [{ name: `tool${i}` }]))
  const points = buildDecisionPoints([makeItem('it3', steps)], {
    maxPriorSteps: 2,
    maxAssistantChars: 4,
  })
  const last = points.at(-1)
  assert.equal(last.stepIndex, 6)
  assert.deepEqual(last.priorSteps.map(s => s.index), [4, 5])
  assert.ok(last.priorSteps.every(s => s.index < last.stepIndex))
  assert.deepEqual(last.priorSteps.map(s => s.assistant), ['assi', 'assi'])
  assert.deepEqual(last.priorSteps.map(s => s.tools), [['tool4'], ['tool5']])
  assert.ok(last.priorSteps.every(s => s.assistant.length <= 4))
  // 首条决策点没有前置步骤
  assert.deepEqual(points[0].priorSteps, [])
  assert.equal(buildDecisionPoints([makeItem('z', steps)], { maxPriorSteps: 0 })[0].priorSteps.length, 0)
})

test('currentAction：助手文本与工具名/参数正确抽取，兼容 arguments 和 args', () => {
  const item = makeItem('it4', [
    step('第一步', [{ name: 'read', arguments: { file_path: 'a.py' }, resultPreview: '忽略我' }]),
    {
      // 没有 assistantPreview 时回退到 assistant 字段
      assistant: '旧字段回退',
      tools: [
        { name: 'edit', args: { file_path: 'b.py' } },
        { name: 'pwsh', arguments: { command: 'python -m pytest -q' } },
        { name: 'no-args' },
      ],
    },
  ])
  const points = buildDecisionPoints([item])
  assert.equal(points[0].currentAction.assistant, '第一步')
  assert.deepEqual(points[0].currentAction.tools, [
    { name: 'read', arguments: { file_path: 'a.py' } },
  ])
  assert.equal(points[1].currentAction.assistant, '旧字段回退')
  assert.deepEqual(points[1].currentAction.tools, [
    { name: 'edit', arguments: { file_path: 'b.py' } },
    { name: 'pwsh', arguments: { command: 'python -m pytest -q' } },
    { name: 'no-args', arguments: null },
  ])
})

test('畸形输入：非数组 steps / 非对象 item / 非数组 tools 都不崩溃、不产出垃圾样本', () => {
  const good = makeItem('good', [step('x', [{ name: 'edit', arguments: {} }])])
  const inputs = [
    null,
    '字符串',
    42,
    { id: 'no-steps', trajectory: { steps: 'not-an-array' } },
    { id: 'no-trajectory' },
    makeItem('bad-tools', [step('x', 'not-an-array'), step('y', [{ name: 'read' }])]),
    // tools 数组里的 null/字符串条目要被过滤，不能混进 currentAction
    makeItem('mixed', [step('z', [null, 'oops', { name: 'write', arguments: { content: 'ok' } }])]),
    good,
  ]
  const points = buildDecisionPoints(inputs)
  assert.deepEqual(points.map(point => point.itemId), ['bad-tools', 'mixed', 'good'])
  assert.deepEqual(points.find(p => p.itemId === 'mixed').currentAction.tools, [
    { name: 'write', arguments: { content: 'ok' } },
  ])
  assert.equal(buildDecisionPoints(null).length, 0)
  assert.equal(buildDecisionPoints('not-an-array').length, 0)
  assert.equal(buildDecisionPoints([]).length, 0)
})

test('report：包含样本总数、工具名预览与平均前置步骤数；空样本有明确说明', () => {
  const item = makeItem('rep', [
    step('a', [{ name: 'edit', arguments: {} }]),
    step('b', [{ name: 'read', arguments: {} }, { name: 'edit', arguments: {} }]),
  ])
  const report = decisionPointsReport(buildDecisionPoints([item]))
  assert.match(report, /# 决策点样本报告/u)
  assert.match(report, /样本总数：2/u)
  assert.match(report, /涉及 item 数：1/u)
  assert.match(report, /平均前置步骤数/u)
  assert.match(report, /工具名 TOP5/u)
  assert.match(report, /edit：2/u)
  assert.match(report, /read：1/u)
  assert.match(report, /rep@1/u)
  const empty = decisionPointsReport([])
  assert.match(empty, /没有决策点样本/u)
  assert.match(decisionPointsReport('bad'), /没有决策点样本/u)
})

test('jsonl：每行可 JSON.parse、条数正确，空数组返回空字符串', () => {
  const items = [
    makeItem('j1', [step('a', [{ name: 'edit', arguments: { file_path: 'a.py' } }])]),
    makeItem('j2', [step('b', [{ name: 'read', arguments: {} }])]),
  ]
  const points = buildDecisionPoints(items)
  const jsonl = decisionPointsJsonl(points)
  const lines = jsonl.split('\n')
  assert.equal(lines.length, points.length)
  for (const [index, line] of lines.entries()) {
    assert.deepEqual(JSON.parse(line), points[index])
  }
  assert.equal(decisionPointsJsonl([]), '')
  assert.equal(decisionPointsJsonl(null), '')
})

test('rubric 沿用 item 级标准，workspace 有兜底路径', () => {
  const item = makeItem('r1', [step('a', [{ name: 'edit' }])], {
    rubric: ['缓存必须命中', '结果保持正确'],
    workspace: { workspaceDir: '/real/ws' },
  })
  const points = buildDecisionPoints([item])
  assert.deepEqual(points[0].rubric, item.rubric)
  assert.strictEqual(points[0].rubric, item.rubric)
  assert.equal(points[0].workspace, '/real/ws')
  // 没有 workspaceDir 时回退到 source.cwd，再没有则 null
  const fallback = makeItem('r2', [step('a', [{ name: 'edit' }])], {
    rubric: undefined,
    workspace: undefined,
    source: { cwd: '/fallback/cwd' },
  })
  const fallbackPoint = buildDecisionPoints([fallback])[0]
  assert.deepEqual(fallbackPoint.rubric, [])
  assert.equal(fallbackPoint.workspace, '/fallback/cwd')
  const bare = makeItem('r3', [step('a', [{ name: 'edit' }])], { rubric: undefined, workspace: undefined })
  assert.equal(buildDecisionPoints([bare])[0].workspace, null)
})

test('多个 item 保序，item 内按 stepIndex 升序', () => {
  const a = makeItem('a', [
    step('a0', [{ name: 'read' }]),
    step('a1', []),
    step('a2', [{ name: 'edit' }]),
  ])
  const b = makeItem('b', [
    step('b0', [{ name: 'write' }]),
    step('b1', [{ name: 'read' }]),
  ])
  const points = buildDecisionPoints([b, a])
  assert.deepEqual(points.map(point => point.id), ['b@1', 'b@2', 'a@1', 'a@3'])
  // 空的 tools 数组不算决策点
  assert.ok(!points.some(point => point.stepIndex === 1 && point.itemId === 'a'))
})
