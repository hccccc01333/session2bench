import test from 'node:test'
import assert from 'node:assert/strict'
import { judgeAgreement, validationReport } from '../src/validate.js'

// 构造只带验证/复核字段的最小 item，避免依赖真实工作区或 LLM
function makeItem(id, validation, review) {
  return { id, validation, review }
}

test('check 一致：check pass + judge pass', () => {
  const result = judgeAgreement([
    makeItem('a', { check: { status: 'pass' }, judge: { status: 'pass' } }),
  ])
  assert.equal(result.total, 1)
  assert.equal(result.checkComparable, 1)
  assert.equal(result.checkAgree, 1)
  assert.equal(result.checkRate, 1)
})

test('check 不一致：check fail + judge pass', () => {
  const result = judgeAgreement([
    makeItem('b', { check: { status: 'fail' }, judge: { status: 'pass' } }),
  ])
  assert.equal(result.checkComparable, 1)
  assert.equal(result.checkAgree, 0)
  assert.equal(result.checkRate, 0)
})

test('不可比状态：check error / judge inconclusive / judge skipped 不进分母', () => {
  const result = judgeAgreement([
    makeItem('e1', { check: { status: 'error' }, judge: { status: 'pass' } }),
    makeItem('e2', { check: { status: 'pass' }, judge: { status: 'inconclusive' } }),
    makeItem('e3', { check: { status: 'fail' }, judge: { status: 'skipped' } }),
    // status 为 inconclusive 时即便带 pass: true 也不算可比
    makeItem('e4', { check: { status: 'pass' }, judge: { status: 'inconclusive', pass: true } }),
    // 完全没有 check / judge 字段同样不可比
    makeItem('e5', {}),
  ])
  assert.equal(result.total, 5)
  assert.equal(result.checkComparable, 0)
  assert.equal(result.checkAgree, 0)
  assert.equal(result.checkRate, null)
})

test('人工层：采纳+pass 一致，拒绝+fail 一致，待定不可比', () => {
  const result = judgeAgreement([
    makeItem('h1', { judge: { status: 'pass' } }, { decision: '采纳', score: 90 }),
    makeItem('h2', { judge: { status: 'fail' } }, { decision: '拒绝' }),
    makeItem('h3', { judge: { status: 'pass' } }, { decision: '待定' }),
    makeItem('h4', { judge: { status: 'fail' } }, { decision: '采纳' }),
  ])
  assert.equal(result.humanComparable, 3)
  assert.equal(result.humanAgree, 2)
  assert.ok(Math.abs(result.humanRate - 2 / 3) < 1e-12)
})

test('分层：有 check 与 judgeOnly 两组分别统计', () => {
  const result = judgeAgreement([
    makeItem('c1', { check: { status: 'pass' }, judge: { status: 'pass' } }),
    makeItem('c2', { check: { status: 'fail' }, judge: { status: 'fail' } }),
    makeItem('j1', { check: { status: 'skipped' }, judge: { status: 'pass' } }, { decision: '采纳' }),
    makeItem('j2', { judge: { status: 'fail' } }, { decision: '拒绝' }),
    makeItem('j3', { judge: { status: 'pass' } }, { decision: '拒绝' }),
  ])
  assert.equal(result.checkComparable, 2)
  assert.equal(result.checkAgree, 2)
  assert.equal(result.byLayer.withCheck.comparable, 2)
  assert.equal(result.byLayer.withCheck.agree, 2)
  // 仅 judge 层没有客观判据，借人工复核做参照
  assert.equal(result.byLayer.judgeOnly.comparable, 3)
  assert.equal(result.byLayer.judgeOnly.agree, 2)
})

test('validationReport 追加校准段落，且旧有文字仍在', () => {
  const report = validationReport([
    makeItem('v1', { check: { status: 'pass' }, judge: { status: 'fail' } }),
  ])
  assert.match(report, /judge 失败：1/u, '旧报告行不能被改动')
  assert.match(report, /Judge 一致性校准/u)
  assert.match(report, /一致率/u)
  assert.match(report, /与确定性 check 的一致率：0\/1/u)
  assert.match(report, /人工采纳≠题目正确，仅供参考/u)
  assert.match(report, /有 check 层/u)
  assert.match(report, /仅 judge 层/u)
  assert.match(report, /应优先信任确定性判据并抽查 judge 失败原因/u)
})

test('空数组：所有 rate 为 null，报告不崩溃', () => {
  const result = judgeAgreement([])
  assert.equal(result.total, 0)
  assert.equal(result.checkRate, null)
  assert.equal(result.humanRate, null)
  assert.deepEqual(result.byLayer, {
    withCheck: { comparable: 0, agree: 0 },
    judgeOnly: { comparable: 0, agree: 0 },
  })
  const report = validationReport([])
  assert.match(report, /Judge 一致性校准/u)
  assert.ok(report.includes('无可比样本'))
})
