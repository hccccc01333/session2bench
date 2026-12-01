import test from 'node:test'
import assert from 'node:assert/strict'

import { runTrials, trialsJsonl, trialsReport } from '../src/trial.js'

/** 按调用顺序返回队列里的值；Error 实例表示这次 chat 失败。 */
function queueChat(sequence) {
  let cursor = 0
  const calls = []
  const chat = async (system, prompt) => {
    calls.push({ system, prompt })
    if (cursor >= sequence.length) throw new Error(`chat 调用超出预期：第 ${cursor + 1} 次`)
    const next = sequence[cursor++]
    if (next instanceof Error) throw next
    return next
  }
  return { chat, calls }
}

/** 造一份 judge JSON：perRule 条目顺序即 rubric 顺序。 */
function verdict(passList, overall) {
  return JSON.stringify({
    pass: overall ?? passList.every(Boolean),
    perRule: passList.map((pass, index) => ({
      rule: `规则${index + 1}`,
      pass,
      evidence: pass ? '答复中给出了明确细节' : '答复只有空泛承诺',
    })),
  })
}

test('times=1 基本流程：先答复再 judge，runs=[true] 且 trials 带证据', async () => {
  const items = [{ id: 'q1', prompt: '做一个 CLI', rubric: ['必须支持 --help', '必须输出 JSON'] }]
  const { chat, calls } = queueChat([
    '我会实现 --help 并把结果输出为 JSON',
    verdict([true, true]),
  ])
  const runs = await runTrials(items, { times: 1, chat })
  assert.equal(runs.length, 1)
  assert.deepEqual(runs[0].runs, [true])
  assert.equal(runs[0].successCount, 1)
  assert.equal(runs[0].rate, 1)
  assert.equal(runs[0].errors, 0)
  assert.equal(runs[0].trials.length, 1)
  assert.equal(runs[0].trials[0].trial, 1)
  assert.equal(runs[0].trials[0].pass, true)
  assert.deepEqual(runs[0].trials[0].rulePass, [true, true])
  assert.deepEqual(runs[0].trials[0].evidence, ['答复中给出了明确细节', '答复中给出了明确细节'])
  assert.ok(runs[0].trials[0].answerLen > 0)
  assert.equal(calls.length, 2)
  assert.match(calls[0].system, /软件工程助手/u)
  assert.match(calls[1].system, /严格测评判官/u)
})

test('times=3 混合结果：队列式 chat 产出正确 runs / rate', async () => {
  const items = [{ id: 'mix', prompt: '实现缓存', rubric: ['给出缓存键规则'] }]
  const { chat, calls } = queueChat([
    '答复1', verdict([true]),
    '答复2', verdict([false]),
    '答复3', verdict([true]),
  ])
  const [row] = await runTrials(items, { times: 3, chat })
  assert.deepEqual(row.runs, [true, false, true])
  assert.equal(row.successCount, 2)
  assert.equal(row.rate, 2 / 3)
  assert.equal(row.errors, 0)
  assert.deepEqual(row.trials.map(entry => entry.trial), [1, 2, 3])
  assert.deepEqual(row.trials.map(entry => entry.pass), [true, false, true])
  assert.equal(calls.length, 6, '每题 3 轮 × 每轮 2 次调用')
})

test('元数据 rubric 被过滤：不进作答与 judge 提示词', async () => {
  const meta = ['用户接受信号：可以', '执行声明：我已经加上了', '可执行验证：npm test', '用户已接受这个方案']
  const real = '按钮必须显示计数'
  const items = [{ id: 'meta', prompt: '加个按钮', rubric: [...meta, real] }]
  const { chat, calls } = queueChat(['答复', verdict([true])])
  const [row] = await runTrials(items, { times: 1, chat })
  assert.deepEqual(row.runs, [true])
  for (const text of meta) {
    assert.equal(calls[0].prompt.includes(text), false, `作答提示词不应含元数据：${text}`)
    assert.equal(calls[1].prompt.includes(text), false, `judge 提示词不应含元数据：${text}`)
  }
  assert.match(calls[1].prompt, /按钮必须显示计数/u)
  assert.deepEqual(row.trials[0].rulePass, [true])
})

test('API 失败容错：记 error 与 false，不中断后续题', async () => {
  const items = [
    { id: 'a', prompt: 'A', rubric: ['规则A'] },
    { id: 'b', prompt: 'B', rubric: ['规则B'] },
  ]
  const progress = []
  const { chat, calls } = queueChat([
    'A 答复1', new Error('网关超时'),
    'A 答复2', verdict([true]),
    'B 答复1', verdict([true]),
    'B 答复2', verdict([true]),
  ])
  const rows = await runTrials(items, { times: 2, chat, onProgress: info => progress.push(info) })
  assert.equal(rows.length, 2)
  assert.deepEqual(rows[0].runs, [false, true])
  assert.equal(rows[0].errors, 1)
  assert.equal(rows[0].rate, 0.5)
  assert.equal(rows[0].trials[0].pass, false)
  assert.match(rows[0].trials[0].error, /网关超时/u)
  assert.equal('error' in rows[0].trials[1], false)
  assert.deepEqual(rows[1].runs, [true, true])
  assert.equal(rows[1].errors, 0)
  assert.equal(calls.length, 8, '2 题 × 2 轮 × 2 次调用')
  assert.equal(progress.length, 4)
  assert.equal(progress[0].pass, false)
  assert.match(progress[0].error, /网关超时/u)
})

test('times 非法抛错；items 非数组返回空数组', async () => {
  const noop = async () => ''
  for (const bad of [0, -1, 1.5, NaN]) {
    await assert.rejects(runTrials([{ id: 'x', rubric: [] }], { times: bad, chat: noop }), /times 必须是正整数/u)
  }
  assert.deepEqual(await runTrials('不是数组', { chat: noop }), [])
  assert.deepEqual(await runTrials(null, { chat: noop }), [])
  assert.deepEqual(await runTrials(undefined, { chat: noop }), [])
})

test('limit 只处理前 N 条且保序', async () => {
  const items = [
    { id: 'q1', prompt: '唯一需求1', rubric: ['规则1'] },
    { id: 'q2', prompt: '唯一需求2', rubric: ['规则2'] },
    { id: 'q3', prompt: '唯一需求3', rubric: ['规则3'] },
  ]
  const noop = async () => ''
  const { chat, calls } = queueChat(['a1', verdict([true]), 'a2', verdict([true])])
  const rows = await runTrials(items, { times: 1, limit: 2, chat })
  assert.deepEqual(rows.map(row => row.id), ['q1', 'q2'])
  assert.equal(calls.length, 4)
  assert.equal(calls.some(call => call.prompt.includes('唯一需求3')), false)
  assert.deepEqual(await runTrials(items, { limit: 0, chat: noop }), [])
})

test('onProgress 每题每轮调用一次，字段齐全', async () => {
  const items = [{ id: 'a', rubric: ['r1'] }, { id: 'b', rubric: ['r2'] }]
  const { chat } = queueChat([
    'a1', verdict([true]), 'a2', verdict([false]),
    'b1', verdict([true]), 'b2', verdict([true]),
  ])
  const seen = []
  await runTrials(items, { times: 2, chat, onProgress: info => seen.push(info) })
  assert.equal(seen.length, 4, 'times=2 × 2 题 = 4 次')
  assert.deepEqual(seen.map(info => info.index), [0, 0, 1, 1])
  assert.deepEqual(seen.map(info => info.total), [2, 2, 2, 2])
  assert.deepEqual(seen.map(info => info.id), ['a', 'a', 'b', 'b'])
  assert.deepEqual(seen.map(info => info.trial), [1, 2, 1, 2])
  assert.deepEqual(seen.map(info => info.pass), [true, false, true, true])
  assert.equal(seen.some(info => 'error' in info), false)
})

test('空 rubric 退回整体 pass，JSON 围栏可解析', async () => {
  const items = [{ id: 'empty', prompt: '随便做', rubric: [] }]
  const { chat, calls } = queueChat(['答复', '```json\n{"pass": true, "perRule": []}\n```'])
  const [row] = await runTrials(items, { times: 1, chat })
  assert.deepEqual(row.runs, [true])
  assert.deepEqual(row.trials[0].rulePass, [])
  assert.equal(calls[0].prompt.includes('请逐条回应'), true)
  assert.equal(calls[1].prompt.includes('验收标准：'), true)
})

test('trialsJsonl 只留精简字段；trialsReport 含表格与口径提醒', () => {
  const runs = [
    { id: 'q1', runs: [true, false], rate: 0.5, successCount: 1, errors: 0, trials: [{ trial: 1, pass: true }] },
    { id: 'q2', runs: [true, true], rate: 1, successCount: 2, errors: 0, trials: [] },
    { id: 'q3', runs: [false, false], rate: 0, successCount: 0, errors: 0, trials: [] },
  ]
  const lines = trialsJsonl(runs).split('\n')
  assert.equal(lines.length, 3)
  for (const line of lines) {
    const obj = JSON.parse(line)
    assert.deepEqual(Object.keys(obj).sort(), ['errors', 'id', 'rate', 'runs', 'successCount'])
    assert.equal(obj.trials, undefined, '不写 trials 明细')
  }
  assert.equal(trialsJsonl([]), '')
  assert.equal(trialsJsonl(null), '')

  const report = trialsReport(runs)
  assert.match(report, /# 多次作答实测报告/u)
  assert.match(report, /- 题数：3/u)
  assert.match(report, /- 总调用次数：12/u, '3 题 × 2 轮 × 2 次调用')
  assert.match(report, /- 平均 pass rate：50\.0%/u)
  assert.match(report, /- informative 题数（0<rate<1）：1/u)
  assert.match(report, /\| ID \| n \| 成功数 \| rate \| pass@2 \| pass\^2 \|/u)
  assert.match(report, /\| q1 \| 2 \| 1 \| 50\.0% \| 100\.0% \| 0\.0% \|/u)
  assert.match(report, /本报告的 pass 由 LLM judge 按 rubric 文本判定，不等同于在真实环境跑通验收命令/u)

  const empty = trialsReport([])
  assert.match(empty, /暂无数据/u)
  assert.match(empty, /本报告的 pass 由 LLM judge/u)
  assert.match(trialsReport(null), /暂无数据/u)
})
