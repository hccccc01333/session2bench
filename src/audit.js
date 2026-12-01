/**
 * 验收标准忠实度审计。
 *
 * LLM 精修能把口语需求改写成可判定条目，但也可能把助手的执行声明、
 * 甚至凭空补的细节当成用户要求。这个模块把精修后的每一条 rubric
 * 拿去和「用户原话 + 规则抽取原稿」对照，标出无法追溯的条目。
 *
 * 和 polish（规则清理）互补：polish 抓固定句式，audit 抓语义漂移。
 * 只做标记与可选过滤，原始条目始终保留在 rubricOriginal 里供人工复核。
 */

import { createHash } from 'node:crypto'
import { parseJsonObject } from './llm.js'

/** rubric 指纹：审计结果的 index 只对生成它时的那版 rubric 有效。 */
export function rubricFingerprint(rubric) {
  return createHash('sha256').update(JSON.stringify(Array.isArray(rubric) ? rubric : [])).digest('hex').slice(0, 16)
}

export const AUDIT_SYSTEM = `你是 benchmark 验收标准审计员。给你某轮对话里【用户原话】、【规则抽取原稿】和【精修后的验收标准】。
逐条判断精修标准能否追溯到用户原话或原稿。

判定只分三类：
- supported：原话里明确说了（含同义改写、保留原文数值/文件名）。
- derived：原话没直接说，但由原话合理推出（例如「把图放大」推出「图表主体应占据主要可视空间」）。
- unsupported：原话没有依据，可能是助手执行声明、模型臆造的细节或与需求无关的内容。

特别注意：助手说「我已经加上了 X」不等于用户要求 X；「当前实现为…」是实现现状，不是验收标准。

只输出严格 JSON，不要解释、不要 Markdown 围栏：
{"verdicts":[{"index":0,"verdict":"supported|derived|unsupported","evidence":"引用原话片段或说明无依据"}],"notes":"一句话总结"}`

/** 构造审计请求。 */
export function buildAuditPrompt(item) {
  const rubric = Array.isArray(item.rubric) ? item.rubric : []
  const numbered = rubric.map((rule, index) => `${index}. ${rule}`).join('\n')
  // 旧数据里 rubricRules 偶尔是字符串而不是数组，直接 .join 会让整批审计中断。
  const source = (Array.isArray(item.rubricRules) ? item.rubricRules.join('\n') : '') || '（无原稿）'
  const context = (Array.isArray(item.context) ? item.context : []).join('\n') || '（无前置需求）'
  return [
    `【用户本轮原话】\n${item.prompt ?? ''}`,
    `【用户前置需求】\n${context}`,
    `【规则抽取原稿】\n${source}`,
    `【精修后的验收标准（待审）】\n${numbered}`,
  ].join('\n\n')
}

/** 解析并校验审计结果；返回 null 表示输出不可用。 */
export function parseAuditResult(text, count) {
  const value = parseJsonObject(text)
  if (!value || !Array.isArray(value.verdicts)) return null
  const byIndex = new Map()
  for (const entry of value.verdicts) {
    const rawIndex = entry?.index
    // Number(null) === 0、Number('') === 0：模型漏填 index 时会静默覆盖第 0 条
    // rubric，--filter 因此可能丢掉一条本来没问题的标准。只接受明确的整数或数字串。
    if (typeof rawIndex !== 'number' && !(typeof rawIndex === 'string' && /^\d+$/u.test(rawIndex.trim()))) continue
    const index = Number(rawIndex)
    if (!Number.isInteger(index) || index < 0 || index >= count) continue
    const verdict = ['supported', 'derived', 'unsupported'].includes(entry.verdict) ? entry.verdict : null
    if (!verdict || byIndex.has(index)) continue
    byIndex.set(index, {
      index,
      verdict,
      evidence: typeof entry.evidence === 'string' ? entry.evidence.trim().slice(0, 300) : '',
    })
  }
  // 没被模型覆盖的条目按 derived 处理，避免误当成证据确凿
  const verdicts = Array.from({ length: count }, (_, index) => byIndex.get(index) ?? {
    index, verdict: 'derived', evidence: '模型未给出判定',
  })
  const notes = typeof value.notes === 'string' ? value.notes.trim().slice(0, 300) : ''
  return { verdicts, notes }
}

/** 审计单条 item；失败时返回 error 标记，不改动原 item。 */
export async function auditItem(item, chat, options = {}) {
  const rubric = Array.isArray(item.rubric) ? item.rubric : []
  if (rubric.length === 0) return { id: item.id, verdicts: [], notes: '无 rubric', error: null }
  try {
    const reply = await chat(AUDIT_SYSTEM, buildAuditPrompt(item))
    const result = parseAuditResult(reply, rubric.length)
    if (!result) throw new Error('模型输出无法解析为审计结果')
    return { id: item.id, rubricHash: rubricFingerprint(rubric), ...result, error: null }
  } catch (error) {
    return { id: item.id, verdicts: [], notes: '', error: error.message }
  }
}

/** 并发受限地审计一批 item，保持原顺序。 */
export async function auditItems(items, chat, options = {}) {
  // NaN/0 会让 while 循环里的 cursor 永远不推进，结果数组全是 undefined。
  const rawConcurrency = Number(options.concurrency ?? 3)
  const concurrency = Number.isFinite(rawConcurrency) ? Math.max(1, Math.floor(rawConcurrency)) : 3
  const result = new Array(items.length)
  let cursor = 0
  async function worker() {
    while (true) {
      const index = cursor++
      if (index >= items.length) return
      result[index] = await auditItem(items[index], chat, options)
      if (options.onProgress) options.onProgress(index + 1, items.length)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker))
  return result
}

/**
 * 按审计结果过滤 rubric：只丢 unsupported，且至少保留一条。
 * 返回 { item, removed }，无变化时 removed 为 0。
 */
export function applyAudit(item, audit) {
  if (!audit || !Array.isArray(audit.verdicts) || audit.verdicts.length === 0) return { item, removed: 0 }
  // verdicts 里的 index 指向审计时那版 rubric。若其间 rubric 被 polish / 人工
  // 改过，按旧下标删会删错条目；旧审计文件没有指纹时保持兼容。
  if (typeof audit.rubricHash === 'string' && audit.rubricHash !== rubricFingerprint(item.rubric)) {
    return { item, removed: 0, stale: true }
  }
  const rubric = Array.isArray(item.rubric) ? item.rubric : []
  const drop = new Set(audit.verdicts
    .filter(v => v.verdict === 'unsupported' && Number.isInteger(v.index) && v.index >= 0 && v.index < rubric.length)
    .map(v => v.index))
  if (drop.size === 0) return { item, removed: 0 }
  const kept = rubric.filter((_, index) => !drop.has(index))
  // 全部被判 unsupported：不静默保留坏 rubric，标记出来让调用者决定丢弃还是人工补
  if (kept.length === 0) {
    return { item, removed: 0, allDropped: true, droppedIndices: [...drop] }
  }
  // rubricKinds 是与 rubric 平行的数组，必须同步裁切，否则下游按位置对应会错位
  const keptKinds = Array.isArray(item.rubricKinds)
    ? rubric.map((_, index) => index).filter(index => !drop.has(index)).map(index => item.rubricKinds[index] ?? 'requirement')
    : undefined
  return {
    item: {
      ...item,
      rubricOriginal: item.rubricOriginal ?? item.rubric,
      rubric: kept,
      rubricKinds: keptKinds,
      rubricAudit: { dropped: [...drop], notes: audit.notes ?? '' },
    },
    removed: drop.size,
  }
}

/** 审计报告。 */
export function auditReport(audits) {
  const supported = audits.reduce((sum, a) => sum + (a.verdicts ?? []).filter(v => v.verdict === 'supported').length, 0)
  const derived = audits.reduce((sum, a) => sum + (a.verdicts ?? []).filter(v => v.verdict === 'derived').length, 0)
  const unsupported = audits.reduce((sum, a) => sum + (a.verdicts ?? []).filter(v => v.verdict === 'unsupported').length, 0)
  const errors = audits.filter(a => a.error).length
  const lines = [
    '# Rubric 忠实度审计报告',
    '',
    `- 审计条目：${audits.length}`,
    `- supported：${supported}`,
    `- derived：${derived}`,
    `- unsupported（建议人工复核）：${unsupported}`,
    `- 审计失败：${errors}`,
    '',
    '## 需要复核的条目',
    '',
  ]
  for (const audit of audits) {
    const bad = (audit.verdicts ?? []).filter(v => v.verdict === 'unsupported')
    if (bad.length === 0 && !audit.error) continue
    lines.push(`- ${audit.id}${audit.error ? `：审计失败（${audit.error}）` : ''}`)
    for (const verdict of bad) lines.push(`  - #${verdict.index}：${verdict.evidence || '无依据'}`)
  }
  return lines.join('\n') + '\n'
}
