import test from 'node:test'
import assert from 'node:assert/strict'

import {
  analyzeRubric,
  distinguishes,
  filterDistinguishable,
  distinguishReport,
} from '../src/distinguish.js'

// 全部用内联数据，不依赖 pilot-items.jsonl / 网络 / LLM。

test('meta 条目识别：接受信号 / 执行声明 / 可执行验证不算验收条目', () => {
  const result = analyzeRubric({
    id: 'meta',
    prompt: '把按钮改成蓝色',
    rubric: [
      '用户接受信号：「继续」',
      '执行声明：我已经加上了按钮',
      '可执行验证：`python -m pytest tests -q`',
      '按钮改成蓝色',
    ],
  })
  assert.equal(result.total, 4)
  assert.equal(result.meta, 3)
  assert.equal(result.substantive, 1)
  assert.equal(result.weakItems.length, 1)
})

test('strong 条目识别：数值阈值 / px / 文件路径 / 字段与接口', () => {
  const result = analyzeRubric({
    id: 'strong',
    prompt: '按要求调整',
    rubric: [
      '集结＝中/野/辅三人两两距离 ≤ 22.5（对角线 15%）且持续 ≥ 5 秒',
      '卡片边框 1px',
      '把配置写进 config/settings.json',
      '字段 id 需要暴露出来',
    ],
  })
  assert.equal(result.strong, 4)
  assert.equal(result.weak, 0)
  assert.equal(result.strongRate, 1)
  assert.equal(result.verdict, 'good')
})

test('weak 条目识别：prompt 直接复述 / 泛化动词 / 纯口语', () => {
  const prompt = '现在开始验证V3版本所有功能的逻辑，数据落地，前后端有没有bug。懂吗？然后接着做吧，赶紧把这些模块补上去。'
  const result = analyzeRubric({
    id: 'weak',
    prompt,
    rubric: [
      '现在开始验证V3版本所有功能的逻辑，数据落地，前后端有没有bug',
      '接着做吧，赶紧把这些模块补上去',
      '懂吗',
    ],
  })
  assert.equal(result.weak, 3)
  assert.equal(result.strong, 0)
  assert.equal(result.weakRate, 1)
  assert.equal(result.verdict, 'weak')
  assert.deepEqual(result.weakItems.map(item => item.reason).map(reason => reason.length > 0), [true, true, true])
})

test('strong 优先于 weak：带数值的口语条目判 strong', () => {
  const result = analyzeRubric({
    id: 'priority',
    prompt: '懂吗？接着做吧',
    rubric: ['懂吗，接着做吧，把间距改成 ≤ 22.5', '懂吗，继续处理一下'],
  })
  assert.equal(result.strong, 1)
  assert.equal(result.weak, 1)
  assert.equal(result.strongRate, 1 / 2)
})

test('verdict 四态：good / mixed / weak / empty', () => {
  const good = analyzeRubric({ rubric: ['阈值 ≤ 22.5', '字段 id 必须暴露'] })
  assert.equal(good.verdict, 'good')
  assert.equal(distinguishes({ rubric: ['阈值 ≤ 22.5', '字段 id 必须暴露'] }), true)

  const mixed = analyzeRubric({ rubric: ['阈值 ≤ 22.5', '这是一段中等长度的描述性要求但没有数值'] })
  assert.equal(mixed.verdict, 'mixed')
  assert.equal(mixed.strong, 1)
  assert.equal(mixed.weak, 0)

  const weak = analyzeRubric({
    prompt: '接着做吧，把这些模块补上去',
    rubric: ['接着做吧，把这些模块补上去', '继续', '懂吗'],
  })
  assert.equal(weak.verdict, 'weak')
  assert.equal(distinguishes({ prompt: '接着做吧', rubric: ['接着做吧'] }), false)

  const empty = analyzeRubric({ rubric: ['用户接受信号：「可以」'] })
  assert.equal(empty.verdict, 'empty')
  assert.equal(empty.substantive, 0)
  assert.equal(empty.weakRate, null)
  assert.equal(empty.strongRate, null)
})

test('filterDistinguishable：按 minStrongRate 过滤、保序、removed 带 reason', () => {
  const items = [
    { id: 'a', prompt: '', rubric: ['阈值 ≤ 22.5', '字段 id 暴露', '表格输出'] }, // strongRate 1
    { id: 'b', prompt: '接着做吧', rubric: ['接着做吧', '懂吗'] }, // strongRate 0
    { id: 'c', prompt: '', rubric: ['阈值 ≤ 22.5', '这是一段中等长度的描述性要求'] }, // strongRate 0.5
  ]
  const filtered = filterDistinguishable(items, { minStrongRate: 0.5 })
  assert.deepEqual(filtered.kept.map(item => item.id), ['a', 'c'])
  assert.deepEqual(filtered.removed.map(entry => entry.item.id), ['b'])
  assert.match(filtered.removed[0].reason, /strongRate/)
  assert.deepEqual(filtered.stats, { total: 3, kept: 2, removed: 1 })

  const strict = filterDistinguishable(items, { minStrongRate: 0.9 })
  assert.deepEqual(strict.kept.map(item => item.id), ['a'])
})

test('dropEmpty=false 保留空 rubric item，默认则移除并说明原因', () => {
  const empty = { id: 'e', prompt: '任意', rubric: ['用户接受信号：「可以」'] }
  const kept = filterDistinguishable([empty], { dropEmpty: false })
  assert.equal(kept.kept.length, 1)
  assert.equal(kept.kept[0], empty)
  assert.equal(kept.removed.length, 0)

  const dropped = filterDistinguishable([empty])
  assert.equal(dropped.kept.length, 0)
  assert.equal(dropped.removed[0].reason, '没有真实验收条目')
})

test('distinguishReport：含弱条目、判据说明与空数组说明', () => {
  const results = [
    analyzeRubric({ id: 'q1', prompt: '懂吗？接着做吧', rubric: ['懂吗', '接着做吧', '用户接受信号：「可以」'] }),
    analyzeRubric({ id: 'q2', prompt: '', rubric: ['阈值 ≤ 22.5'] }),
  ]
  const markdown = distinguishReport(results)
  assert.match(markdown, /# rubric 可区分性报告/)
  assert.match(markdown, /总数：2/)
  assert.match(markdown, /weak：1/)
  assert.match(markdown, /good：1/)
  assert.match(markdown, /## 弱条目 TOP10/)
  assert.match(markdown, /q1/)
  assert.match(markdown, /懂吗/)
  assert.match(markdown, /## 弱条目判定规则/)
  assert.match(markdown, /prompt 的直接复述/)
  assert.match(markdown, /泛化动词/)
  assert.match(markdown, /strong 优先于 weak/)

  assert.match(distinguishReport([]), /暂无数据/)
  assert.match(distinguishReport(null), /暂无数据/)
})

test('畸形输入：null / 非数组 / 空 prompt 都不抛异常且不修改原对象', () => {
  assert.equal(analyzeRubric(null).verdict, 'empty')
  assert.equal(analyzeRubric(null).total, 0)
  assert.deepEqual(analyzeRubric(null).weakItems, [])
  assert.equal(distinguishes(null), false)

  const bad = analyzeRubric({ prompt: '', rubric: null })
  assert.equal(bad.total, 0)
  assert.equal(bad.substantive, 0)
  assert.equal(bad.strongRate, null)
  assert.equal(analyzeRubric('不是对象').total, 0)
  assert.equal(analyzeRubric({ rubric: [null, 42] }).total, 2)

  assert.deepEqual(filterDistinguishable(null).kept, [])
  assert.deepEqual(filterDistinguishable(null).stats, { total: 0, kept: 0, removed: 0 })
  assert.match(distinguishReport(null), /暂无数据/)

  const frozen = Object.freeze({
    id: 'f',
    prompt: '懂吗',
    rubric: Object.freeze(['懂吗', '用户接受信号：「可以」']),
  })
  const before = JSON.stringify(frozen)
  analyzeRubric(frozen)
  filterDistinguishable([frozen])
  assert.equal(JSON.stringify(frozen), before)
})

test('试点真实例子回归：t28 / t1 判弱，t31 判好', () => {
  const t28 = {
    id: 's027af074-t28',
    prompt: '这个版本和分段是可以处理的，版本的话，某竞技游戏他每周都会发公告，就是说它更新会有一个时间。懂吗？然后接着做吧，赶紧把这些把这几个模块补上去。对，把这些模块补上去。然后再测试，测试完毕没有bug就打包，然后上传，然后国内外都上传更新。一气呵成。',
    rubric: [
      '版本和分段是可以处理的，版本的话，某竞技游戏他每周都会发公告，就是说它更新会有一个时间',
      '接着做吧，赶紧把这些把这几个模块补上去',
      '再测试，测试完毕没有bug就打包，然后上传，然后国内外都上传更新',
      '执行声明：原因：版本组每周公告与更新窗口已写入需求文档',
    ],
  }
  const a28 = analyzeRubric(t28)
  assert.ok(['weak', 'mixed'].includes(a28.verdict), `t28 verdict=${a28.verdict}`)
  assert.equal(a28.meta, 1)
  assert.equal(a28.weak, 3)
  assert.equal(distinguishes(t28), false)

  const t1 = {
    id: 's1d3a4f62-t1',
    prompt: '现在开始验证V3版本所有功能的逻辑，数据落地，前后端有没有bug。就是没有交互错误，会跟着变动改变。这种采集到全部路线测试。作为上线最后全面测评。',
    rubric: [
      '现在开始验证V3版本所有功能的逻辑，数据落地，前后端有没有bug',
      '没有交互错误，会跟着变动改变',
      '这种采集到全部路线测试',
      '用户接受信号：「继续」',
      '可执行验证：`python -m pytest tests -q 2>&1 | Select-Object -Last 30`',
    ],
  }
  const a1 = analyzeRubric(t1)
  assert.ok(['weak', 'mixed'].includes(a1.verdict), `t1 verdict=${a1.verdict}`)
  assert.equal(a1.meta, 2)
  assert.equal(a1.weak, 3)
  assert.equal(distinguishes(t1), false)

  const t31 = {
    id: 's404538b2-t31',
    prompt: '不要最长集结，平均间距\n\n资源改成红蓝buff具体的数字，建筑改成具体上中下/一塔，二塔，高地这种。\n然后"集结＝中/野/辅三人两两距离 ≤ 22.5（对角线 15%）且持续 ≥ 5 秒；入侵结果按团战账本的击杀与官方事件里的资源/建筑归因，不插值经济"删除\n\n然后卡片变大，一针见血。',
    rubric: [
      '资源改成红蓝buff具体的数字，建筑改成具体上中下/一塔，二塔，高地这种',
      '“集结＝中/野/辅三人两两距离 ≤ 22.5（对角线 15%）且持续 ≥ 5 秒；',
      '入侵结果按团战账本的击杀与官方事件里的资源/建筑归因，不插值经济”删除',
      '反馈修正：能不能还是原先的可视化',
      '用户接受信号：「可以」',
    ],
  }
  const a31 = analyzeRubric(t31)
  assert.equal(a31.verdict, 'good', `t31 strongRate=${a31.strongRate}`)
  assert.equal(a31.meta, 1)
  assert.ok(a31.strongRate >= 0.6)
  assert.equal(distinguishes(t31), true)
})
