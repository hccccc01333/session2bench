/**
 * trial：多次作答实测。
 *
 * 对每道题让 chat 作答 times 次，每次再用 chat 按 rubric 逐条判分，
 * 产出 runs.jsonl 供 reliability / gate 消费。
 *
 * 与 validate.js 的区别：这里只有文本答复，没有 gold 文件状态，
 * 因此 judge 按 rubric 文本判定，不等同于在真实环境跑通验收命令。
 */

import { createOpencodeGoChat, loadApiKey, parseJsonObject } from './llm.js'
import { passAtK, passPowK } from './reliability.js'

const ANSWER_SYSTEM = [
  '你是一个软件工程助手。用户会给出一段需求。请针对每一条要求，给出明确、具体、可执行的答复或方案。',
  '不要泛泛而谈，不要只说「好的」。直接说明你会怎么做、做成什么样、给出关键细节或数值。',
].join('\n')

const JUDGE_SYSTEM = [
  '你是严格测评判官。给定用户需求、验收标准和候选答复，逐条判断候选答复是否满足该条标准。',
  '判定要严格：只有答复里明确给出该条要求的实际内容或具体方案，才算 pass；泛泛承诺或空话算 fail。',
  '只输出 JSON：{"pass": boolean, "perRule": [{"rule": string, "pass": boolean, "evidence": string}]}',
].join('\n')

/** 过滤元数据条目和空串：这些是会话状态/验证手段，不是待验收的需求。 */
function cleanRubric(rubric) {
  const list = Array.isArray(rubric) ? rubric : []
  return list
    .filter(rule => typeof rule === 'string' && rule.trim()
      && !/用户接受信号|执行声明|可执行验证|用户已接受/u.test(rule))
    .map(rule => rule.trim())
}

/** 作答提示词：逐条点到真实验收要求。 */
function buildAnswerPrompt(item) {
  const rules = cleanRubric(item?.rubric)
  return [
    `需求：${item?.prompt ?? ''}`,
    '',
    '请逐条回应以下验收要求：',
    ...rules.map((rule, index) => `${index + 1}. ${rule}`),
  ].join('\n')
}

/** 判分提示词：把候选答复和同一份清理后的 rubric 一起交给 judge。 */
function buildJudgePrompt(item, answer) {
  const rules = cleanRubric(item?.rubric)
  return [
    `需求：${item?.prompt ?? ''}`,
    '',
    '验收标准：',
    ...rules.map((rule, index) => `${index + 1}. ${rule}`),
    '',
    '候选答复：',
    String(answer ?? ''),
    '',
    '逐条判断并输出 JSON。',
  ].join('\n')
}

/**
 * 单轮判分：解析 judge 的 JSON，再按清理后的 rubric 逐条对齐。
 * perRule 有条目时以逐条结果为准（缺项算 fail），否则退回整体 pass。
 */
async function judgeOnce(item, answer, chat) {
  const rules = cleanRubric(item?.rubric)
  const raw = await chat(JUDGE_SYSTEM, buildJudgePrompt(item, answer))
  const parsed = parseJsonObject(raw) ?? {}
  const perRule = Array.isArray(parsed.perRule) ? parsed.perRule : []
  const pass = perRule.length
    ? rules.every((_, index) => perRule[index]?.pass === true)
    : parsed.pass === true
  return { pass, perRule: perRule.slice(0, rules.length) }
}

/**
 * 批量多次作答实测。
 * 每题每轮两次 chat：一次作答、一次判分；API 失败只记 false，不中断整批。
 * onProgress 的 index 是题目在输入里的 0 基下标，total 是实际处理的题数。
 */
export async function runTrials(items, options = {}) {
  const times = options.times ?? 3
  // NaN / 小数 / 0 / 负数会让 trials 数量与 runs.jsonl 的口径错位，提前拦下。
  if (!Number.isInteger(times) || times < 1) throw new Error(`times 必须是正整数，收到：${times}`)
  const list = Array.isArray(items) ? items : []
  const limit = options.limit
  const scoped = Number.isInteger(limit) && limit >= 0 ? list.slice(0, limit) : list
  if (!scoped.length) return []

  let chat = options.chat
  if (typeof chat !== 'function') {
    // 没注入 seam 才真的建网关客户端（会调 API），测试必须注入 chat。
    const apiKey = options.apiKey ?? await loadApiKey()
    chat = createOpencodeGoChat({ apiKey, model: options.model, timeoutMs: options.timeoutMs })
  }
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null
  const total = scoped.length
  const results = []

  for (let index = 0; index < total; index++) {
    const item = scoped[index] ?? {}
    const id = item?.id
    const runs = []
    const trials = []
    let errors = 0
    for (let trial = 1; trial <= times; trial++) {
      try {
        const answer = await chat(ANSWER_SYSTEM, buildAnswerPrompt(item))
        const verdict = await judgeOnce(item, answer, chat)
        runs.push(verdict.pass === true)
        trials.push({
          trial,
          pass: verdict.pass,
          answerLen: String(answer ?? '').length,
          rulePass: verdict.perRule.map(entry => entry?.pass === true),
          evidence: verdict.perRule.map(entry => String(entry?.evidence ?? '').slice(0, 120)),
        })
        // onProgress 只是观测用的回调，自身抛错不应把整批实测带崩。
        if (onProgress) {
          try { onProgress({ index, total, id, trial, pass: verdict.pass }) } catch { /* 忽略回调故障 */ }
        }
      } catch (error) {
        const message = error?.message ? String(error.message) : String(error)
        errors++
        runs.push(false)
        trials.push({ trial, error: message, pass: false })
        if (onProgress) {
          try { onProgress({ index, total, id, trial, pass: false, error: message }) } catch { /* 同上 */ }
        }
      }
    }
    const successCount = runs.filter(Boolean).length
    results.push({
      id,
      runs,
      trials,
      errors,
      rate: runs.length ? successCount / runs.length : null,
      successCount,
    })
  }
  return results
}

/** 百分比格式化：null / 非法值显示占位符，否则保留 1 位小数。 */
function pct(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '-'
  return `${(value * 100).toFixed(1)}%`
}

/** Markdown 单元格：转义竖线，避免破坏表格。 */
function cell(value) {
  return String(value ?? '').replace(/\|/gu, '\\|')
}

/** runs.jsonl：每行一条精简记录，不含 trials 明细；空数组返回空串。 */
export function trialsJsonl(runs) {
  const list = Array.isArray(runs) ? runs : []
  return list.map(row => JSON.stringify({
    id: row?.id,
    runs: Array.isArray(row?.runs) ? row.runs : [],
    rate: row?.rate ?? null,
    successCount: row?.successCount ?? 0,
    errors: row?.errors ?? 0,
  })).join('\n')
}

/** 实测报告：总览 + 逐题表格 + judge 口径提醒。 */
export function trialsReport(runs) {
  const list = Array.isArray(runs) ? runs : []
  // 每轮固定两次 chat：作答 + 判分。
  const totalCalls = list.reduce((sum, row) => sum + (Array.isArray(row?.runs) ? row.runs.length : 0) * 2, 0)
  const rates = list
    .map(row => row?.rate)
    .filter(value => typeof value === 'number' && Number.isFinite(value))
  const avgRate = rates.length ? rates.reduce((sum, value) => sum + value, 0) / rates.length : null
  const informative = rates.filter(rate => rate > 0 && rate < 1).length
  const lines = [
    '# 多次作答实测报告（trial）',
    '',
    `- 题数：${list.length}`,
    `- 总调用次数：${totalCalls}`,
    `- 平均 pass rate：${pct(avgRate)}`,
    `- informative 题数（0<rate<1）：${informative}`,
    '',
  ]
  if (!list.length) {
    lines.push('暂无数据：没有可做实测的题目。', '')
  } else {
    lines.push('| ID | n | 成功数 | rate | pass@2 | pass^2 |')
    lines.push('| --- | --- | --- | --- | --- | --- |')
    for (const row of list) {
      const runList = Array.isArray(row?.runs) ? row.runs : []
      lines.push(`| ${cell(row?.id)} | ${runList.length} | ${row?.successCount ?? 0} | ${pct(row?.rate)} | ${pct(passAtK(runList, 2))} | ${pct(passPowK(runList, 2))} |`)
    }
    lines.push('')
  }
  lines.push('提醒：本报告的 pass 由 LLM judge 按 rubric 文本判定，不等同于在真实环境跑通验收命令', '')
  return lines.join('\n')
}
