import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyFailure, gateB, gateC, loopReport, FAILURE_KINDS } from '../src/loop.js'

const MODULE_OUTPUT = "E   ModuleNotFoundError: No module named 'data_source_health'\n1 error in 0.31s"
const FILE_OUTPUT = 'ERROR: file or directory not found: tests/test_abc_init_block.py\nno tests ran in 0.00s'
const COLLECT_OUTPUT = 'ERROR tests/test_env.py - RuntimeError: fixture broken\nInterrupted: 1 error during collection'
const RAN_OUTPUT = '3 failed, 1 warning in 4.14s'
const FAILED_OUTPUT = 'FAILED tests/test_a.py::test_x - AssertionError'

test('classifyFailure 认得出五类失败', () => {
  assert.equal(classifyFailure(FILE_OUTPUT), 'missing-test-file')
  assert.equal(classifyFailure(MODULE_OUTPUT), 'missing-module')
  assert.equal(classifyFailure(COLLECT_OUTPUT), 'collection-error')
  assert.equal(classifyFailure('no tests ran in 0.00s'), 'no-test-run')
  assert.equal(classifyFailure(RAN_OUTPUT), 'tests-failed')
  assert.equal(classifyFailure(FAILED_OUTPUT), 'tests-failed')
  assert.equal(classifyFailure('完全看不懂的输出'), 'unknown')
  assert.equal(classifyFailure(null), 'unknown')
})

test('文件不存在优先于 no tests ran：空判据要报「测试文件不存在」而不是「没跑用例」', () => {
  // 这段输出同时命中两条规则，顺序保证了更容易定位的那条胜出
  assert.equal(classifyFailure(FILE_OUTPUT), 'missing-test-file')
})

test('gateB：初始态是环境性失败 -> fail', () => {
  const result = gateB({ verdict: 'false-negative', initial: { output: MODULE_OUTPUT }, gold: { output: RAN_OUTPUT } })
  assert.equal(result.status, 'fail')
  assert.equal(result.rule, 'deps-tracked')
})

test('gateB：初始态正常失败（测试跑起来了）-> pass', () => {
  const result = gateB({ verdict: 'reliable', initial: { output: RAN_OUTPUT }, gold: { output: '' } })
  assert.equal(result.status, 'pass')
})

test('gateB：skipped -> skip，error -> fail', () => {
  assert.equal(gateB({ verdict: 'skipped', reason: '没有工作区' }).status, 'skip')
  assert.equal(gateB({ verdict: 'error', initial: { output: '' } }).status, 'fail')
})

test('gateC：只有 reliable 算通过', () => {
  assert.equal(gateC({ verdict: 'reliable' }).status, 'pass')
  assert.equal(gateC({ verdict: 'false-positive' }).status, 'fail')
  const fn = gateC({ verdict: 'false-negative', gold: { output: MODULE_OUTPUT } })
  assert.equal(fn.status, 'fail')
  assert.equal(fn.kind, 'missing-module')
  assert.equal(gateC({ verdict: 'skipped' }).status, 'skip')
  assert.equal(gateC({ verdict: 'error' }).status, 'warn')
})

test('回退建议：deps-tracked 已进 health，不再标「待补」', () => {
  const health = [
    { id: 'a', score: 100, verdict: 'ok' },
    { id: 'b', score: 60, verdict: 'block' },
  ]
  const records = [
    { id: 'a', verdict: 'reliable', initial: { output: RAN_OUTPUT }, gold: { output: '' } },
    { id: 'b', verdict: 'false-negative', initial: { output: RAN_OUTPUT }, gold: { output: MODULE_OUTPUT } },
  ]
  const report = loopReport({ health, records })
  assert.match(report, /导入的模块不存在/)
  // 上一轮循环长出来的规则已经补进 health，所以这次应标「是」
  assert.doesNotMatch(report, /否，待补/)
})

test('回退建议：认不出的失败会标成待补，提示补规则', () => {
  const health = [{ id: 'z', score: 90, verdict: 'warn' }]
  const records = [{ id: 'z', verdict: 'false-negative', initial: { output: RAN_OUTPUT }, gold: { output: '完全看不懂的输出' } }]
  const report = loopReport({ health, records })
  assert.match(report, /未知失败/)
  assert.match(report, /否，待补/)
  assert.match(report, /这正是循环要补的下一版规则/)
})

test('回退建议：全通过时不出现待补提示', () => {
  const health = [{ id: 'a', score: 100, verdict: 'ok' }]
  const records = [{ id: 'a', verdict: 'reliable', initial: { output: RAN_OUTPUT }, gold: { output: '' } }]
  const report = loopReport({ health, records })
  assert.match(report, /无失败条目/)
  assert.doesNotMatch(report, /待补/)
  assert.match(report, /\| a \| 100 \| 通过 \| 通过 \| 通过 \| — \|/)
})

test('gateB 与 gateC 的规则键都能在 FAILURE_KINDS 里找到出处', () => {
  for (const kind of ['missing-test-file', 'missing-module', 'collection-error', 'no-test-run', 'tests-failed', 'unknown']) {
    const entry = FAILURE_KINDS[kind]
    assert.ok(entry?.rule, `${kind} 缺少 rule`)
    assert.ok(entry?.advice, `${kind} 缺少 advice`)
  }
})

test('回退建议：同一题在 B、C 两关报同一原因时只计一次', () => {
  const health = [{ id: 'x', score: 42, verdict: 'block' }]
  const records = [{
    id: 'x',
    verdict: 'false-negative',
    // 初始态与 gold 态都是同一类环境失败，B、C 会各报一次
    initial: { output: MODULE_OUTPUT },
    gold: { output: MODULE_OUTPUT },
  }]
  const report = loopReport({ health, records })
  const row = report.split('\n').find(line => line.startsWith('| 导入的模块不存在'))
  assert.ok(row, '应出现模块不存在的回退建议')
  // 次数应为 1（按题计），例子只出现一次
  assert.match(row, /\|\s*1\s*\|/)
  const occurrences = (row.match(/\|x\|/gu) ?? []).length + (row.match(/、x/gu) ?? []).length + (row.match(/\|\s*x\s*\|$/u) ? 1 : 0)
  assert.equal((report.match(/x、x/gu) ?? []).length, 0, '例子不应重复')
})

test('空输入不崩溃', () => {
  assert.match(loopReport({}), /没有可评估的条目/)
})
