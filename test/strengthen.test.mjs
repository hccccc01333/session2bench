import test from 'node:test'
import assert from 'node:assert/strict'

import {
  extractAnchors,
  buildStrengthenPrompt,
  parseStrengthenResult,
  strengthenItem,
  strengthenItems,
  strengthenReport,
} from '../src/strengthen.js'

// 全部内联数据 + 注入 chat，零网络、零 LLM、零外部文件依赖。

test('extractAnchors：三类锚点与来源标注；过滤探针、归一化命令、抽数值', () => {
  const item = {
    id: 'anchor-basic',
    prompt: '把阈值改成 ≤ 22.5（对角线 15%），边框 1px，等待 ≥5秒，共 3,386 组数据',
    context: [
      '前置要求：响应要在 500ms 内完成，边框 1px',
      '记录日期是 2026-11-27，不是需求数值；孤立数字 1 也不算锚点',
    ],
    after: {
      'src/config.json': '{"threshold":22.5}',
      '_probe_check.py': 'x = 1',
      '_chk_tmp.py': 'x = 2',
      '_m.py': 'x = 3',
      'src/main.js': 'ok',
    },
    verifier: { check: 'python -m pytest tests -q 2>&1 | Select-Object -Last 30' },
  }
  const anchors = extractAnchors(item)
  assert.deepEqual(anchors.files, [
    { path: 'src/config.json', source: 'after' },
    { path: 'src/main.js', source: 'after' },
  ])
  assert.deepEqual(anchors.commands, [
    { command: 'python -m pytest tests -q', source: 'check' },
  ])
  const texts = anchors.values.map(entry => entry.text)
  assert.ok(texts.some(text => text.includes('≤ 22.5')), texts.join(' | '))
  assert.ok(texts.some(text => text.includes('15%')), texts.join(' | '))
  assert.ok(texts.some(text => text.includes('1px')), texts.join(' | '))
  assert.ok(texts.some(text => text.includes('≥5秒')), texts.join(' | '))
  assert.ok(texts.some(text => text.includes('3,386')), texts.join(' | '))
  assert.ok(texts.some(text => text.includes('500ms')), texts.join(' | '))
  assert.ok(!texts.some(text => /2026|11|27/u.test(text)), texts.join(' | '))
  assert.ok(anchors.values.some(entry => entry.source === 'prompt'))
  assert.ok(anchors.values.some(entry => entry.source === 'context'))
  const dup = extractAnchors({ prompt: '边框 1px，宽度 1px', context: ['还是 1px'] })
  assert.equal(dup.values.length, 1, '重复数值应去重')
  assert.ok(anchors.values.length <= 20)
  assert.equal(anchors.total, anchors.files.length + anchors.commands.length + anchors.values.length)
})

test('extractAnchors：畸形输入不抛异常', () => {
  assert.deepEqual(extractAnchors(null), { files: [], commands: [], values: [], total: 0 })
  assert.deepEqual(extractAnchors(undefined), { files: [], commands: [], values: [], total: 0 })
  assert.deepEqual(extractAnchors('不是对象'), { files: [], commands: [], values: [], total: 0 })
  const weird = extractAnchors({ after: 'oops', context: 'oops', prompt: null, verifier: 42 })
  assert.deepEqual(weird, { files: [], commands: [], values: [], total: 0 })
  const arrayish = extractAnchors({ after: [], context: null, verifier: null, prompt: '阈值 ≤ 22.5' })
  assert.deepEqual(arrayish.files, [])
  assert.deepEqual(arrayish.commands, [])
  assert.equal(arrayish.values.length, 1)
})

test('buildStrengthenPrompt：system 含严禁编造强约束，prompt 含锚点与来源标注', () => {
  const item = {
    prompt: '需求原文：把阈值收紧到 ≤ 22.5',
    context: ['上下文原话：等待 ≥5秒'],
    rubric: ['弱条目一，照着念一遍', '弱条目二，继续补上去'],
    after: { 'src/config.json': '{}' },
    verifier: { check: 'npm test' },
  }
  const { system, prompt } = buildStrengthenPrompt(item, extractAnchors(item))
  assert.match(system, /严禁编造/)
  assert.match(system, /可用锚点/)
  assert.match(system, /evidence/)
  assert.match(system, /reason/)
  assert.match(prompt, /需求原文：把阈值收紧到 ≤ 22\.5/)
  assert.match(prompt, /上下文原话：等待 ≥5秒/)
  assert.match(prompt, /0\. 弱条目一，照着念一遍/)
  assert.match(prompt, /1\. 弱条目二，继续补上去/)
  assert.match(prompt, /\[文件\/after\] src\/config\.json/)
  assert.match(prompt, /\[命令\/check\] npm test/)
  assert.match(prompt, /\[数值\/prompt\]/)
  assert.match(prompt, /\[数值\/context\]/)
})

test('parseStrengthenResult：正常解析 / JSON 围栏 / 非法 index / 无 evidence 且无 reason', () => {
  const json = JSON.stringify({ items: [
    { index: 0, text: '配置文件里的阈值必须 ≤ 22.5，边框保持 1px', evidence: '≤ 22.5', reason: '' },
    { index: 2, text: '这是一条保持原样的验收句子，不需要改写它', evidence: null, reason: '没有可用锚点' },
  ] })
  const parsed = parseStrengthenResult(json, 3)
  assert.deepEqual(parsed.map(entry => entry.index), [0, 2])
  assert.deepEqual(parsed.map(entry => entry.evidence), ['≤ 22.5', null])
  assert.equal(parsed[1].reason, '没有可用锚点')

  const fenced = parseStrengthenResult(`好的，结果如下：\n\`\`\`json\n${json}\n\`\`\``, 3)
  assert.deepEqual(fenced.map(entry => entry.index), [0, 2])

  assert.equal(parseStrengthenResult('{"items":[{"index":9,"text":"这是一条足够长的验收句子啊","evidence":"x"}]}', 3), null)
  assert.equal(parseStrengthenResult('{"items":[{"index":-1,"text":"这是一条足够长的验收句子啊","evidence":"x"}]}', 3), null)
  const dupes = parseStrengthenResult('{"items":[{"index":0,"text":"这是一条足够长的验收句子啊","evidence":"a"},{"index":0,"text":"这是另一条足够长的验收句子啊","evidence":"b"}]}', 3)
  assert.deepEqual(dupes.map(entry => entry.index), [0], '重复 index 只保留第一条，返回数组仍唯一')
  assert.equal(parseStrengthenResult('{"items":[{"index":0,"text":"这是一条足够长的验收句子啊"}]}', 3), null, '无 evidence 且无 reason 必须拒绝')
  assert.equal(parseStrengthenResult('not json', 3), null)
  assert.deepEqual(parseStrengthenResult(json, 2).map(entry => entry.index), [0], '超出 rubricLength 的 index 被丢弃')
  assert.deepEqual(parseStrengthenResult('{"items":[]}', 3), [])
})

test('strengthenItem：弱条目绑定锚点改写，rubricOriginal / rubricRules 保留，changed=true', async () => {
  const item = {
    id: 's1',
    prompt: '把阈值改成 ≤ 22.5，边框 1px',
    rubric: ['接着做吧，赶紧把这些模块补上去', '再测试，测试完毕没有bug就打包'],
    after: { 'src/config.json': '{"threshold":22.5}' },
    verifier: { check: 'python -m pytest tests -q' },
  }
  let seenSystem = ''
  let seenPrompt = ''
  const chat = async (system, prompt) => {
    seenSystem = system
    seenPrompt = prompt
    return JSON.stringify({ items: [
      { index: 0, text: '配置文件 src/config.json 中阈值必须 ≤ 22.5，界面边框为 1px', evidence: '≤ 22.5', reason: '' },
    ] })
  }
  const out = await strengthenItem(item, chat, { model: 'test-model' })
  assert.equal(out.rubric.length, 2)
  assert.equal(out.rubric[0], '配置文件 src/config.json 中阈值必须 ≤ 22.5，界面边框为 1px')
  assert.equal(out.rubric[1], item.rubric[1], '未改写的保持原样')
  assert.deepEqual(out.rubricOriginal, item.rubric)
  assert.deepEqual(out.rubricRules, item.rubric)
  assert.equal(out.rubricStrength.length, 2)
  assert.equal(out.rubricStrength[0].changed, true)
  assert.equal(out.rubricStrength[0].evidence, '≤ 22.5')
  assert.equal(out.rubricStrength[1].changed, false)
  assert.equal(out.verifier.check, item.verifier.check)
  assert.equal(out.verifier.strengthened.by, 'opencode-go-live')
  assert.equal(out.verifier.strengthened.model, 'test-model')
  assert.ok(!Number.isNaN(Date.parse(out.verifier.strengthened.at)))
  assert.match(seenSystem, /严禁编造/)
  assert.match(seenPrompt, /\[文件\/after\]/)
  assert.ok(!Object.hasOwn(item, 'rubricOriginal'), '不修改传入的 item')
  assert.equal(item.verifier.strengthened, undefined)

  const second = await strengthenItem(out, chat)
  assert.deepEqual(second.rubricOriginal, item.rubric, '重跑不覆盖已保存的 rubricOriginal')
  assert.deepEqual(second.rubricRules, item.rubric, '重跑不覆盖已保存的 rubricRules')
})

test('strengthenItem：无锚点条目保持原样并写明 reason，changed=false', async () => {
  const item = {
    id: 'no-anchor',
    prompt: '接着做吧',
    rubric: ['接着做吧，赶紧把这些模块补上去'],
    after: {},
    context: [],
    verifier: {},
  }
  const chat = async () => JSON.stringify({ items: [
    { index: 0, text: '接着做吧，赶紧把这些模块补上去', evidence: null, reason: '没有可用锚点' },
  ] })
  const out = await strengthenItem(item, chat)
  assert.equal(out.rubric[0], item.rubric[0])
  assert.equal(out.rubricStrength[0].changed, false)
  assert.equal(out.rubricStrength[0].evidence, null)
  assert.equal(out.rubricStrength[0].reason, '没有可用锚点')
})

test('strengthenItem：chat 抛错时保留原 item 并写 warning，不中断', async () => {
  const item = { id: 'boom', prompt: '继续', rubric: ['接着做吧，把这些模块补上去'] }
  const chat = async () => { throw new Error('网络挂了') }
  const out = await strengthenItem(item, chat)
  assert.equal(out.rubric, item.rubric)
  assert.equal(out.warnings.length, 1)
  assert.equal(out.warnings[0], 'rubric 强化失败：网络挂了')
  assert.equal(out.verifier, undefined)
  assert.equal(item.warnings, undefined, '不修改传入的 item')

  const retried = await strengthenItem(out, async () => { throw new Error('又挂了') })
  assert.equal(retried.warnings.length, 1, '重跑不累积旧的同类告警')
  assert.equal(retried.warnings[0], 'rubric 强化失败：又挂了')
})

test('strengthenItems：保序、限并发，NaN / 0 守卫到 1', async () => {
  const items = Array.from({ length: 6 }, (_, index) => ({
    id: `b${index}`,
    prompt: `第 ${index} 条需求`,
    rubric: [`这是第 ${index} 条需要强化的验收句子`],
    after: { 'src/a.js': 'x' },
  }))
  const chat = async () => JSON.stringify({ items: [] })
  const concurrencyOf = async (value) => {
    let active = 0
    let peak = 0
    const tracked = async () => {
      active++
      peak = Math.max(peak, active)
      await new Promise(resolve => setTimeout(resolve, 5))
      active--
      return chat()
    }
    const options = value === undefined ? {} : { concurrency: value }
    const out = await strengthenItems(items, tracked, options)
    assert.deepEqual(out.map(entry => entry.id), items.map(entry => entry.id))
    assert.deepEqual(out.map(entry => entry.rubric), items.map(entry => entry.rubric), '顺序与内容都不变')
    return peak
  }
  assert.equal(await concurrencyOf(undefined), 3)
  assert.equal(await concurrencyOf(1), 1)
  assert.equal(await concurrencyOf(0), 1)
  assert.equal(await concurrencyOf(Number.NaN), 1)
  assert.equal(await concurrencyOf(-2), 1)
  assert.deepEqual(await strengthenItems(null, chat), [])
})

test('strengthenReport：统计、明细表、失败列表、固定尾行与空数组说明', async () => {
  const good = await strengthenItem({
    id: 'q1',
    prompt: '阈值 ≤ 22.5',
    rubric: ['接着做吧，赶紧把这些模块补上去', '再测试，测试完毕没有bug就打包'],
    after: { 'src/config.json': '{}' },
  }, async () => JSON.stringify({ items: [
    { index: 0, text: '配置文件 src/config.json 里的阈值必须 ≤ 22.5', evidence: '≤ 22.5', reason: '' },
  ] }))
  const bad = await strengthenItem({ id: 'q2', prompt: '继续', rubric: ['继续把这些模块补上去'] }, async () => {
    throw new Error('网关不可用')
  })
  const markdown = strengthenReport([good, bad])
  assert.match(markdown, /# rubric 锚点强化报告/)
  assert.match(markdown, /总数：2/)
  assert.match(markdown, /强化条数：1\/3/)
  assert.match(markdown, /有 evidence 的条数：1/)
  assert.match(markdown, /## 逐条明细/)
  assert.match(markdown, /\| ID \| 条目 # \| 原条目 \| 改写后 \| evidence \| reason \|/)
  assert.match(markdown, /q1/)
  assert.match(markdown, /q2/)
  assert.match(markdown, /## 失败 item/)
  assert.match(markdown, /网关不可用/)
  assert.ok(markdown.trimEnd().endsWith('强化只引用会话里真实存在的锚点，不编造新数值。'))
  assert.match(strengthenReport([]), /暂无数据/)
  assert.match(strengthenReport(null), /暂无数据/)
  assert.ok(strengthenReport([]).trimEnd().endsWith('强化只引用会话里真实存在的锚点，不编造新数值。'))
})
