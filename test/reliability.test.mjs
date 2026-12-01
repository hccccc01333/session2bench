import test from 'node:test'
import assert from 'node:assert/strict'

import { passAtK, passPowK, summarizeRuns, summarizeReliability, reliabilityReport } from '../src/reliability.js'

/** 组合公式的结果有浮点误差，比较时留一点容差。 */
function near(actual, expected) {
  assert.ok(Number.isFinite(actual), `期望有限数值，实际为 ${actual}`)
  assert.ok(Math.abs(actual - expected) < 1e-12, `期望 ${expected}，实际为 ${actual}`)
}

test('passAtK 用组合公式算「至少一次成功」', () => {
  const runs = [false, false, true] // n=3, f=1
  near(passAtK(runs, 1), 1 / 3)
  near(passAtK(runs, 2), 2 / 3)
  assert.equal(passAtK(runs, 3), 1) // 全取必然包含那次成功
  assert.equal(passAtK([false, false, false], 2), 0)
})

test('passPowK 用组合公式算「全部成功」', () => {
  const runs = [true, true, false] // n=3, f=2
  near(passPowK(runs, 2), 1 / 3) // C(2,2)/C(3,2)
  assert.equal(passPowK(runs, 3), 0)
  assert.equal(passPowK([true, true, true], 2), 1)
})

test('k 越界、空数组、非数组都返回 null 而不抛错', () => {
  assert.equal(passAtK([true, false], 3), null)
  assert.equal(passPowK([true, false], 3), null)
  assert.equal(passAtK([true, false], 0), null)
  assert.equal(passPowK([true, false], -1), null)
  assert.equal(passAtK([true, false], null), null)
  assert.equal(passPowK([true, false], 2.5), null)
  assert.equal(passAtK([], 1), null)
  assert.equal(passPowK([], 1), null)
  assert.equal(passAtK(null, 1), null)
  assert.equal(passPowK('不是数组', 1), null)
})

test('对象输入与非法项：成功/失败按规则计数，非法项跳过', () => {
  const runs = [
    true,
    { success: true },
    { status: 'pass' },
    false,
    { success: false },
    { status: 'fail' },
    { status: 'error' },
    null,
    undefined,
    'yes',
    1,
    {},
  ]
  const summary = summarizeRuns(runs)
  assert.equal(summary.n, 7)
  assert.equal(summary.successes, 3)
  assert.equal(summary.failures, 4)
  near(summary.rate, 3 / 7)
  near(passAtK(runs, 2), 1 - 4 / 7 * 3 / 6)
})

test('summarizeRuns 给出 n/successes/rate 和 pass@1/2/4/8', () => {
  const summary = summarizeRuns([true, false, true, true])
  assert.equal(summary.n, 4)
  assert.equal(summary.successes, 3)
  assert.equal(summary.failures, 1)
  assert.equal(summary.rate, 3 / 4)
  near(summary.pass1, 3 / 4)
  assert.equal(summary.pass2, 1)
  assert.equal(summary.pass4, 1)
  assert.equal(summary.pass8, null)
  const empty = summarizeRuns([])
  assert.equal(empty.n, 0)
  assert.equal(empty.rate, null)
  assert.equal(empty.pass1, null)
})

test('summarizeReliability 多组汇总：空组忽略、行保序、平均忽略 null', () => {
  const groups = [
    { id: 'a', runs: [true, false] }, // n=2，pass@4 / pass^4 为 null
    { id: 'b', runs: [true, true, true, true] },
    { id: 'c', runs: [] }, // 无运行记录，不参与平均
  ]
  const summary = summarizeReliability(groups)
  assert.equal(summary.total, 3)
  assert.equal(summary.withRuns, 2)
  assert.deepEqual(summary.rows.map(row => row.id), ['a', 'b', 'c'])
  assert.equal(summary.rows[0].rate, 1 / 2)
  assert.equal(summary.rows[2].rate, null)
  assert.equal(summary.rows[2].passPow4, null)
  assert.equal(summary.rows[1].passPow1, 1)
  assert.equal(summary.rows[1].passPow4, 1)
  near(summary.avgPass1, 3 / 4) // (0.5 + 1) / 2
  assert.equal(summary.avgPass4, 1) // 仅 b 有效
  assert.equal(summary.avgPassPow4, 1)
  // 非数组输入同样安全
  assert.equal(summarizeReliability(null).total, 0)
})

test('reliabilityReport 含表头与百分比格式，空数据给出说明', () => {
  const markdown = reliabilityReport([{ id: 'q1', runs: [true, true, false, false] }])
  assert.match(markdown, /# 可靠性报告/)
  assert.match(markdown, /平均 pass@1：50\.0%/)
  assert.match(markdown, /\| ID \| n \| 成功数 \| pass@1 \| pass@4 \| pass\^4 \|/)
  assert.match(markdown, /\| q1 \| 4 \| 2 \| 50\.0% \| 100\.0% \| 0\.0% \|/)
  const empty = reliabilityReport([])
  assert.match(empty, /暂无数据/)
  assert.match(reliabilityReport(null), /暂无数据/)
})

test('大样本下组合公式保持有限且在 [0,1] 内', () => {
  const runs = Array.from({ length: 200 }, (_, i) => i < 100) // n=200, f=100
  const at4 = passAtK(runs, 4)
  const pow4 = passPowK(runs, 4)
  assert.ok(Number.isFinite(at4) && at4 >= 0 && at4 <= 1)
  assert.ok(Number.isFinite(pow4) && pow4 >= 0 && pow4 <= 1)
  near(at4, 1 - 100 / 200 * 99 / 199 * 98 / 198 * 97 / 197)
  near(pow4, 100 / 200 * 99 / 199 * 98 / 198 * 97 / 197)
})

test('pass@1 与成功率一致，pass^1 与 pass@1 一致', () => {
  const runs = [true, false, true, false]
  const summary = summarizeRuns(runs)
  near(summary.pass1, summary.rate)
  near(passPowK(runs, 1), summary.rate)
  assert.equal(reliabilityReport(null).includes('NaN'), false)
})
