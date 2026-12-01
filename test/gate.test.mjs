import test from 'node:test'
import assert from 'node:assert/strict'

import { evaluateGate, gateReport } from '../src/gate.js'

const KEYS = ['fidelity', 'grader', 'discrimination', 'judge', 'contamination', 'reproducibility']
const NAMES = ['转化保真度', '判分器可靠性', '区分度', '裁判可靠性', '去污染与安全', '可复现性']

/** 造一条六维都能达标的 item：rubric 原稿、gold 快照、审计证据、gold 态 check 都齐。 */
function makeItem(index) {
  return {
    id: `q${index}`,
    prompt: '把配置里的超时改成 30 秒并补上对应测试',
    rubric: ['超时为 30 秒', '有对应测试'],
    rubricRules: ['把超时改成 30 秒', '补上对应测试'],
    rubricMeta: {},
    rubricAudit: { dropped: [], notes: '均可追溯到原话' },
    after: { 'config.json': '{"timeout":30}' },
    gold: { permanentPaths: ['config.json'] },
    validation: { check: { status: 'pass' }, judge: { status: 'pass', pass: true } },
    review: { decision: '采纳' },
  }
}

/** 全 PASS 的输入夹具；每次都是新对象，测试之间互不影响。 */
function base() {
  const items = Array.from({ length: 5 }, (_, index) => makeItem(index + 1))
  return {
    items,
    doctor: { ok: true, errors: [], warnings: [] },
    verify: { ok: true, errors: [], warnings: [], report: '', counts: {} },
    gradeAudit: items.map(item => ({ id: item.id, verdict: 'reliable', reason: '' })),
    runs: [
      { id: 'q1', runs: [true, false, true] },
      { id: 'q2', runs: [true, false, false] },
      { id: 'q3', runs: [false, false, true] },
      { id: 'q4', runs: [true, true, false] },
      { id: 'q5', runs: [{ success: true }, { status: 'fail' }] },
    ],
    split: {
      train: ['q1', 'q2', 'q3', 'q4'],
      holdout: ['q5'],
      clusters: items.map(item => [item.id]),
      actualHoldoutRatio: 0.2,
    },
    manifest: { schemaVersion: 1, judgePromptVersion: 'judge-v1', itemCount: items.length },
    options: { humanKappa: 0.9 },
  }
}

function statusOf(result, key) {
  return result.dimensions.find(d => d.key === key)?.status
}

test('全 PASS：GO、score 100、六维 key/name 顺序固定', () => {
  const result = evaluateGate(base())
  assert.equal(result.verdict, 'GO')
  assert.equal(result.score, 100)
  assert.deepEqual(result.dimensions.map(d => d.key), KEYS)
  assert.deepEqual(result.dimensions.map(d => d.name), NAMES)
  assert.ok(result.dimensions.every(d => d.status === 'PASS'))
  assert.deepEqual(result.blockers, [])
  assert.deepEqual(result.warnings, [])
})

test('证据串批：runs 全属于别的题时区分度 FAIL，不再静默用错数据算分', () => {
  const input = base()
  input.runs = [
    { id: 'other-1', runs: [true, false] },
    { id: 'other-2', runs: [false, true] },
  ]
  const result = evaluateGate(input)
  const dimension = result.dimensions.find(d => d.key === 'discrimination')
  assert.equal(dimension.status, 'FAIL')
  assert.equal(result.verdict, 'NO-GO')
  assert.equal(dimension.metrics.orphanRuns, 2)
  assert.equal(dimension.metrics.measuredItems, 0)
  assert.match(dimension.detail, /证据串批/)
})

test('证据不齐：部分 runs 串批/缺 run 时区分度 WARN，只对匹配题算分', () => {
  const input = base()
  input.runs = [
    { id: 'q1', runs: [true, false] },
    { id: 'q2', runs: [false, true] },
    { id: 'q3', runs: [true, true] },
    { id: 'other-1', runs: [false, false] },
  ]
  const result = evaluateGate(input)
  const dimension = result.dimensions.find(d => d.key === 'discrimination')
  assert.equal(dimension.status, 'WARN')
  assert.equal(dimension.metrics.measuredItems, 3)
  assert.equal(dimension.metrics.orphanRuns, 1)
  assert.equal(dimension.metrics.uncoveredItems, 2)
  assert.match(dimension.detail, /证据不齐/)
  assert.equal(result.verdict, 'GO')
})

test('样本不足：匹配题少于门槛时只提示样本不足，不下区分度不足的结论', () => {
  const input = base()
  input.runs = [
    { id: 'q1', runs: [true, true] },
    { id: 'q2', runs: [true, true] },
    { id: 'other', runs: [false, false] },
  ]
  const result = evaluateGate(input)
  const dimension = result.dimensions.find(d => d.key === 'discrimination')
  assert.equal(dimension.status, 'WARN')
  assert.equal(dimension.metrics.measuredItems, 2)
  assert.match(dimension.detail, /样本不足/)
  assert.doesNotMatch(dimension.detail, /区分度不足/)
  assert.equal(result.verdict, 'GO')
})

test('items 为空时不核对 id，runs 仍可独立评估（向后兼容）', () => {
  const result = evaluateGate({
    items: [], runs: [{ id: 'standalone', runs: [true, false] }, { id: 'x', runs: [false, true] }],
    doctor: null, verify: null, manifest: null,
  })
  const dimension = result.dimensions.find(d => d.key === 'discrimination')
  assert.equal(dimension.status, 'PASS')
  assert.equal(dimension.metrics.measuredItems, 2)
  assert.equal(dimension.metrics.orphanRuns, 0)
})

test('gradeAudit 串批时判分器 FAIL', () => {
  const input = base()
  input.gradeAudit = [{ id: 'wrong', verdict: 'reliable' }]
  const result = evaluateGate(input)
  const dimension = result.dimensions.find(d => d.key === 'grader')
  assert.equal(dimension.status, 'FAIL')
  assert.equal(dimension.metrics.orphanAudit, 1)
  assert.match(dimension.detail, /串批/)
})

test('判分器 FAIL：checkPassRate=0 或 reliableRate=0 都阻断发布', () => {
  const byCheck = base()
  byCheck.items = byCheck.items.map(item => ({
    ...item,
    validation: { ...item.validation, check: { status: 'fail' } },
  }))
  const r1 = evaluateGate(byCheck)
  assert.equal(statusOf(r1, 'grader'), 'FAIL')
  assert.equal(r1.verdict, 'NO-GO')
  assert.ok(r1.blockers.some(line => line.includes('grader')))
  assert.equal(r1.dimensions.find(d => d.key === 'grader').metrics.checkPassRate, 0)

  const byAudit = base()
  byAudit.gradeAudit = byAudit.gradeAudit.map(record => ({ ...record, verdict: 'false-positive' }))
  const r2 = evaluateGate(byAudit)
  assert.equal(statusOf(r2, 'grader'), 'FAIL')
  assert.equal(r2.verdict, 'NO-GO')
  assert.equal(r2.dimensions.find(d => d.key === 'grader').metrics.reliableRate, 0)
})

test('区分度 FAIL：runs 全成功或全失败（informativeRate=0）', () => {
  for (const outcome of [true, false]) {
    const input = base()
    input.runs = input.runs.map(group => ({ ...group, runs: [outcome, outcome, outcome] }))
    const result = evaluateGate(input)
    const dimension = result.dimensions.find(d => d.key === 'discrimination')
    assert.equal(dimension.status, 'FAIL')
    assert.equal(dimension.metrics.informativeRate, 0)
    assert.equal(result.verdict, 'NO-GO')
    assert.ok(result.blockers.some(line => line.includes('discrimination')))
  }
})

test('未实测 WARN：runs 为空且缺 doctor/verify/manifest，仍可 GO', () => {
  const input = base()
  input.runs = []
  input.doctor = null
  input.verify = null
  input.manifest = null
  const result = evaluateGate(input)
  for (const key of ['discrimination', 'contamination', 'reproducibility']) {
    assert.equal(statusOf(result, key), 'WARN', `${key} 应为 WARN`)
  }
  assert.equal(result.verdict, 'GO')
  assert.deepEqual(result.blockers, [])
  assert.equal(result.warnings.length, 3)
  assert.ok(result.score >= 0 && result.score <= 100)
})

test('污染 FAIL：doctor.errors 或 verify.errors 非空都阻断', () => {
  const byDoctor = base()
  byDoctor.doctor = {
    ok: false,
    errors: [{ level: 'error', code: 'duplicate-id', id: 'q1', message: 'id 重复' }],
    warnings: [],
  }
  const r1 = evaluateGate(byDoctor)
  assert.equal(statusOf(r1, 'contamination'), 'FAIL')
  assert.equal(r1.verdict, 'NO-GO')
  assert.match(r1.blockers.join('\n'), /doctor error 1/)

  const byVerify = base()
  byVerify.verify = {
    ok: false,
    errors: [{ level: 'error', code: 'split-overlap', message: 'train/holdout 重叠' }],
    warnings: [],
  }
  const r2 = evaluateGate(byVerify)
  assert.equal(statusOf(r2, 'contamination'), 'FAIL')
  assert.equal(r2.dimensions.find(d => d.key === 'contamination').metrics.leak, 1)
})

test('同源簇跨切分（split.leaks）也算污染 FAIL', () => {
  const input = base()
  input.split = { train: ['q1'], holdout: ['q2'], clusters: [], leaks: [['q1', 'q2']] }
  const result = evaluateGate(input)
  assert.equal(statusOf(result, 'contamination'), 'FAIL')
  assert.equal(result.dimensions.find(d => d.key === 'contamination').metrics.sameSourceClusters, 1)
})

test('阈值覆盖：options 调高阈值让原本 PASS 的维度变 FAIL', () => {
  const input = base()
  input.options = { ...input.options, fidelityGoldMin: 1.01, checkPassMin: 1.01 }
  const result = evaluateGate(input)
  assert.equal(statusOf(result, 'fidelity'), 'FAIL')
  assert.equal(statusOf(result, 'grader'), 'FAIL')
  assert.equal(result.verdict, 'NO-GO')
  assert.equal(result.blockers.length, 2)
})

test('指标接近阈值（+0.05 内）是 WARN 而不是 PASS/FAIL', () => {
  const items = Array.from({ length: 10 }, (_, index) => {
    const item = makeItem(index + 1)
    // 9/10 = 0.9，阈值也设 0.9：没 FAIL，但落在 0.9~0.95 内应提示。
    // 两种锚点都要去掉，只删 rubricRules 时 rubricMeta 仍算有原稿。
    if (index === 9) {
      delete item.rubricRules
      delete item.rubricMeta
    }
    return item
  })
  const input = base()
  input.items = items
  input.gradeAudit = items.map(item => ({ id: item.id, verdict: 'reliable' }))
  input.runs = items.map(item => ({ id: item.id, runs: [true, false] }))
  input.manifest = { schemaVersion: 1, judgePromptVersion: 'judge-v1', itemCount: items.length }
  input.options = { humanKappa: 0.9, fidelityRubricAnchorMin: 0.9 }
  const result = evaluateGate(input)
  assert.equal(statusOf(result, 'fidelity'), 'WARN')
  assert.equal(result.verdict, 'GO')
})

test('分母为 0：items=[] 且各报告为空时不崩溃、不算 FAIL', () => {
  const result = evaluateGate({
    items: [], doctor: null, verify: null, gradeAudit: [], runs: [], split: null, manifest: null,
  })
  assert.equal(result.verdict, 'GO')
  assert.deepEqual(result.blockers, [])
  assert.equal(result.warnings.length, 6)
  assert.ok(result.dimensions.every(d => d.status === 'WARN'))
  const byKey = Object.fromEntries(result.dimensions.map(d => [d.key, d]))
  assert.equal(byKey.fidelity.metrics.rubricAnchorRate, null)
  assert.equal(byKey.fidelity.metrics.goldCoverage, null)
  assert.equal(byKey.grader.metrics.checkPassRate, null)
  assert.equal(byKey.grader.metrics.reliableRate, null)
  assert.equal(byKey.judge.metrics.checkAgreement, null)
  assert.ok(Number.isFinite(result.score) && result.score >= 0 && result.score <= 100)
})

test('gateReport：GO/NO-GO、六维名称、阻断项、改进建议与固定尾行', () => {
  const good = gateReport(evaluateGate(base()))
  assert.match(good, /# 质量画像/)
  assert.match(good, /GO（可发布）/)
  assert.match(good, /\| 维度 \| 状态 \| 关键指标 \| 说明 \|/)
  for (const name of NAMES) assert.ok(good.includes(name), `报告缺少维度名 ${name}`)
  assert.match(good, /## 阻断项/)
  assert.match(good, /（无）/)
  assert.match(good, /## 改进建议/)
  assert.ok(good.endsWith('质量画像只汇总已有证据；未实测的维度不会自动 PASS。'))

  const badInput = base()
  badInput.doctor = { ok: false, errors: [{ level: 'error', code: 'duplicate-id', id: 'q1', message: '重复' }], warnings: [] }
  const bad = gateReport(evaluateGate(badInput))
  assert.match(bad, /NO-GO（不可发布）/)
  assert.match(bad, /\[contamination\]/)
  assert.match(bad, /修复 doctor \/ verify 报出的 error/)
  assert.match(bad, /下一步——/)
  assert.ok(bad.endsWith('质量画像只汇总已有证据；未实测的维度不会自动 PASS。'))
})

test('WARN 的改进建议按维度给出具体下一步', () => {
  const input = base()
  input.runs = []
  input.doctor = null
  input.verify = null
  input.manifest = null
  const report = gateReport(evaluateGate(input))
  assert.match(report, /文本口径给每题多跑几次 trial/)
  assert.match(report, /修复 doctor \/ verify 报出的 error/)
  assert.match(report, /在 manifest 写全/)
})

test('agentRuns 扁平成功/失败记录被归一化成分组并标注工具执行口径', () => {
  const input = base()
  // 扁平结构：每题两次执行，run-agent 的真实输出形态。
  input.runs = []
  input.agentRuns = [
    { id: 'q1', success: true }, { id: 'q1', success: false },
    { id: 'q2', finalCheck: { status: 'pass' } }, { id: 'q2', finalCheck: { status: 'fail' } },
    { id: 'q3', success: true }, { id: 'q3', success: true },
    { id: 'q4', success: false }, { id: 'q4', success: false },
    { id: 'q5', success: true }, { id: 'q5', success: false },
  ]
  const result = evaluateGate(input)
  const dimension = result.dimensions.find(d => d.key === 'discrimination')
  assert.equal(dimension.metrics.basis, '工具执行')
  assert.equal(dimension.metrics.measuredItems, 5)
  assert.equal(dimension.metrics.informativeRate, 0.6)
  assert.equal(dimension.metrics.passProportion, 0.8)
  assert.equal(dimension.status, 'PASS')
  assert.match(dimension.detail, /\[工具执行\]/)
  assert.match(dimension.detail, /题集通过比例 80.0%/)
})

test('agentRuns 分组结构（多次执行）直接消费，不重复计数', () => {
  const input = base()
  input.runs = []
  input.agentRuns = [
    { id: 'q1', runs: [true, false, true] },
    { id: 'q2', runs: [{ success: true }, { status: 'fail' }] },
    { id: 'q3', runs: [false, true] },
    { id: 'q4', runs: [true, true] },
    { id: 'q5', runs: [false, true, true] },
  ]
  const result = evaluateGate(input)
  const dimension = result.dimensions.find(d => d.key === 'discrimination')
  assert.equal(dimension.metrics.measuredItems, 5)
  assert.equal(dimension.metrics.informativeRate, 0.8)
  assert.equal(dimension.metrics.basis, '工具执行')
})

test('agentRuns 优先于文本 runs：两者都给时不混算口径', () => {
  const input = base()
  // runs 全是 informative，agentRuns 全对——结论必须以 agentRuns 为准。
  input.agentRuns = [
    { id: 'q1', success: true }, { id: 'q2', success: true },
    { id: 'q3', success: true }, { id: 'q4', success: true }, { id: 'q5', success: true },
  ]
  const result = evaluateGate(input)
  const dimension = result.dimensions.find(d => d.key === 'discrimination')
  assert.equal(dimension.metrics.basis, '工具执行')
  assert.equal(dimension.metrics.informativeRate, 0)
  assert.equal(dimension.status, 'FAIL')
  assert.equal(result.verdict, 'NO-GO')
})

test('agentRuns 无可用 success 时回落到文本 runs 口径', () => {
  const input = base()
  input.agentRuns = [{ id: 'q1', error: 'fetch failed' }, { id: 'q2' }]
  const result = evaluateGate(input)
  const dimension = result.dimensions.find(d => d.key === 'discrimination')
  assert.equal(dimension.metrics.basis, '文本作答')
  assert.equal(dimension.metrics.measuredItems, 5)
})

test('工具执行判据：题集全过或全不过都判区分度不足（跨题无难度差）', () => {
  for (const outcome of [true, false]) {
    const input = base()
    input.runs = []
    input.agentRuns = input.items.map(item => ({ id: item.id, success: outcome }))
    const result = evaluateGate(input)
    const dimension = result.dimensions.find(d => d.key === 'discrimination')
    assert.equal(dimension.status, 'FAIL')
    assert.equal(dimension.metrics.passProportion, outcome ? 1 : 0)
    assert.equal(dimension.metrics.spreadMargin, 0)
    assert.match(dimension.detail, /过于极端/)
  }
})

test('工具执行判据：难度分布合理时 PASS，走跨题指标而非 informativeRate', () => {
  const input = base()
  input.runs = []
  // 5 题里 3 过 2 不过：同题完全确定（informativeRate=0），但跨题有难度差。
  input.agentRuns = [
    { id: 'q1', success: true }, { id: 'q2', success: true }, { id: 'q3', success: true },
    { id: 'q4', success: false }, { id: 'q5', success: false },
  ]
  const result = evaluateGate(input)
  const dimension = result.dimensions.find(d => d.key === 'discrimination')
  assert.equal(dimension.status, 'PASS')
  assert.equal(dimension.metrics.informativeRate, 0)
  assert.equal(dimension.metrics.passProportion, 0.6)
  assert.equal(dimension.metrics.spreadMargin, 0.4)
  assert.match(dimension.detail, /题集通过比例 60.0%/)
})

test('agentRuns 只认 success/finalCheck.status，不读 trial 的 pass 字段', () => {
  const input = base()
  input.runs = []
  input.agentRuns = [
    { id: 'q1', pass: true }, { id: 'q2', pass: false },
    { id: 'q3', pass: true }, { id: 'q4', pass: false }, { id: 'q5', pass: true },
  ]
  const result = evaluateGate(input)
  const dimension = result.dimensions.find(d => d.key === 'discrimination')
  assert.equal(dimension.metrics.measuredItems, 0)
  assert.equal(dimension.status, 'WARN')
  assert.match(dimension.detail, /未实测/)
})
