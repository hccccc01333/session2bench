import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scoreHealth, healthReport, graderPaths, extractImports, HEALTH_RULES } from '../src/health.js'

/** 造一条健康 item，各用例在此基础上改一处，验证单条规则是否被正确触发。 */
function healthyItem(overrides = {}) {
  return {
    id: 'ok-1',
    prompt: '把折扣阈值口径改成 >50%',
    rubric: ['折扣阈值口径必须 >50%，输出 JSON 的 threshold 字段值为 50'],
    verifier: { check: 'python -m pytest tests/test_half.py -q', accepted: true, status: 'accepted' },
    gold: {
      files: [
        { path: 'tests/test_half.py', contentPreview: 'x'.repeat(100), contentLength: 100 },
        { path: 'half.py', contentPreview: 'y'.repeat(200), contentLength: 200 },
      ],
    },
    ...overrides,
  }
}

function statusOf(result, key) {
  return result.checks.find(check => check.key === key)?.status
}

test('六条规则都在结果里各出现一次', () => {
  const result = scoreHealth(healthyItem())
  assert.equal(result.checks.length, HEALTH_RULES.length)
  assert.deepEqual(result.checks.map(c => c.key), HEALTH_RULES.map(r => r.key))
})

test('健康题满分且 verdict=ok', () => {
  const result = scoreHealth(healthyItem())
  assert.equal(result.verdict, 'ok')
  assert.equal(result.score, 100)
  assert.equal(result.predictedGrader, 'likely')
  assert.deepEqual(result.blockers, [])
})

test('check 跨轮次：跑 3 个测试但只改 2 个文件 -> check-scoped fail', () => {
  const item = healthyItem({
    verifier: {
      check: 'python -m pytest tests/test_half.py tests/test_other.py tests/test_more.py -q',
      accepted: true,
      status: 'accepted',
    },
  })
  const result = scoreHealth(item)
  assert.equal(statusOf(result, 'check-scoped'), 'fail')
  assert.equal(result.verdict, 'block')
  // 假阴性预测：这是实地踩过的坑，必须被预判出来
  assert.equal(result.predictedGrader, 'unlikely')
  assert.ok(result.fixes.length > 0)
})

test('gold 只有片段（preview 短于 contentLength）-> gold-complete fail', () => {
  const item = healthyItem({
    gold: {
      files: [
        { path: 'tests/test_half.py', contentPreview: 'x'.repeat(10), contentLength: 100 },
        { path: 'half.py', contentPreview: 'y'.repeat(20), contentLength: 200 },
      ],
    },
  })
  const result = scoreHealth(item)
  assert.equal(statusOf(result, 'gold-complete'), 'fail')
  assert.equal(result.predictedGrader, 'unlikely')
})

test('多数文件完整、少数截断 -> gold-complete warn 而非 fail', () => {
  const files = [
    { path: 'a.py', contentPreview: 'a'.repeat(100), contentLength: 100 },
    { path: 'b.py', contentPreview: 'b'.repeat(100), contentLength: 100 },
    { path: 'c.py', contentPreview: 'c'.repeat(100), contentLength: 100 },
    { path: 'd.py', contentPreview: 'd'.repeat(100), contentLength: 100 },
    { path: 'e.py', contentPreview: 'e'.repeat(10), contentLength: 100 },
  ]
  const result = scoreHealth(healthyItem({ gold: { files } }))
  assert.equal(statusOf(result, 'gold-complete'), 'warn')
})

test('改动 6 个文件 -> small-diff fail', () => {
  const files = Array.from({ length: 6 }, (_, i) => ({
    path: `f${i}.py`, contentPreview: 'z'.repeat(10), contentLength: 10,
  }))
  const result = scoreHealth(healthyItem({ gold: { files } }))
  assert.equal(statusOf(result, 'small-diff'), 'fail')
  assert.ok(result.blockers.includes('small-diff'))
})

test('改动 3 个文件 -> small-diff warn', () => {
  const files = Array.from({ length: 3 }, (_, i) => ({
    path: `f${i}.py`, contentPreview: 'z'.repeat(10), contentLength: 10,
  }))
  const result = scoreHealth(healthyItem({ gold: { files } }))
  assert.equal(statusOf(result, 'small-diff'), 'warn')
})

test('没有 check -> check-scoped skip，has-verifier warn', () => {
  const result = scoreHealth(healthyItem({ verifier: { accepted: true, status: 'accepted' } }))
  assert.equal(statusOf(result, 'check-scoped'), 'skip')
  assert.equal(statusOf(result, 'has-verifier'), 'warn')
  assert.equal(result.verdict, 'warn')
})

test('空 rubric 且无 check -> requirement-specific 与 has-verifier 双 fail', () => {
  const result = scoreHealth({
    id: 'bad', prompt: '优化一下', rubric: [], verifier: { accepted: false, status: 'implicit' },
    gold: { files: [] },
  })
  assert.equal(statusOf(result, 'requirement-specific'), 'fail')
  assert.equal(statusOf(result, 'has-verifier'), 'fail')
  assert.equal(result.verdict, 'block')
})

test('rubric 只是复述 prompt -> requirement-specific fail', () => {
  const result = scoreHealth(healthyItem({
    prompt: '优化一下',
    rubric: ['优化一下'],
  }))
  assert.equal(statusOf(result, 'requirement-specific'), 'fail')
})

test('implicit 接受状态 -> accepted warn', () => {
  const result = scoreHealth(healthyItem({ verifier: { check: 'python -m pytest tests/test_half.py -q', accepted: false, status: 'implicit' } }))
  assert.equal(statusOf(result, 'accepted'), 'warn')
})

test('graderPaths 提取测试文件，忽略非测试与无路径 token', () => {
  const paths = graderPaths("& '.\\venv\\python.exe' -m pytest tests/test_a.py tests\\test_b.py -q 2>&1 | Select-Object -Last 3")
  assert.deepEqual(paths, ['tests/test_a.py', 'tests/test_b.py'])
  assert.deepEqual(graderPaths(null), [])
  assert.deepEqual(graderPaths('python -m pytest -q'), [])
})

test('报告：违例排行按阻断数降序，且包含每条规则的修复建议', () => {
  const rows = [
    scoreHealth(healthyItem({ id: 'Good' })),
    scoreHealth(healthyItem({ id: 'BadDiff', gold: { files: Array.from({ length: 7 }, (_, i) => ({ path: `f${i}.py`, contentPreview: 'z', contentLength: 1 })) } })),
    scoreHealth(healthyItem({ id: 'BadDiff2', gold: { files: Array.from({ length: 8 }, (_, i) => ({ path: `g${i}.py`, contentPreview: 'z', contentLength: 1 })) } })),
  ]
  const report = healthReport(rows)
  assert.match(report, /会话健康度报告/)
  assert.match(report, /规则违例排行/)
  assert.match(report, /健康 1/)
  // 出现次数最多的规则（small-diff 阻断 2 次）应排在表的第一数据行
  const firstRow = report.split('\n').find(line => line.startsWith('| 改动范围小'))
  assert.ok(firstRow, '改动范围小 应出现在排行表里')
  assert.match(firstRow, /\|\s*2\s*\|/)
})

test('extractImports 抠出顶层模块名并去重', () => {
  const names = extractImports("import pytest\nimport data_source_health\nfrom scripts.decode import build\nfrom . import local\nimport os\n")
  assert.deepEqual(names.sort(), ['data_source_health', 'os', 'pytest', 'scripts'])
})

test('依赖可解析：模块既不在改动里也不在工作区 -> 降级为 warn，不阻断', () => {
  const item = healthyItem({
    workspace: { workspaceDir: 'D:/__no_such_workspace__' },
    gold: {
      files: [
        { path: 'tests/test_half.py', contentPreview: 'import pytest\nimport ghost_module\n', contentLength: 34 },
      ],
    },
  })
  const result = scoreHealth(item)
  // 静态检查分不清标准库/第三方/真缺失，所以只提醒、不拦题
  assert.equal(statusOf(result, 'deps-tracked'), 'warn')
  assert.match(result.checks.find(c => c.key === 'deps-tracked').detail, /ghost_module/)
  assert.equal(result.verdict, 'warn')
})

test('依赖可解析：标准库不应被当成缺失依赖', () => {
  const item = healthyItem({
    workspace: { workspaceDir: 'D:/__no_such_workspace__' },
    gold: {
      files: [
        { path: 'tests/test_half.py', contentPreview: 'from __future__ import annotations\nimport ast\n', contentLength: 50 },
      ],
    },
  })
  assert.equal(statusOf(scoreHealth(item), 'deps-tracked'), 'pass')
})

test('依赖可解析：模块就在本轮改动里 -> 通过', () => {
  const item = healthyItem({
    workspace: { workspaceDir: 'D:/__no_such_workspace__' },
    gold: {
      files: [
        { path: 'tests/test_half.py', contentPreview: 'import helper\n', contentLength: 14 },
        { path: 'helper.py', contentPreview: 'x = 1\n', contentLength: 6 },
      ],
    },
  })
  assert.equal(statusOf(scoreHealth(item), 'deps-tracked'), 'pass')
})

test('依赖可解析：没有物化工作区时只能 skip，不误判', () => {
  const item = healthyItem({
    gold: {
      files: [{ path: 'tests/test_half.py', contentPreview: 'import ghost\n', contentLength: 13 }],
    },
  })
  assert.equal(statusOf(scoreHealth(item), 'deps-tracked'), 'skip')
})

test('报告：空数组不崩溃', () => {
  assert.match(healthReport([]), /没有条目/)
})
