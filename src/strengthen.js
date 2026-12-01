/**
 * rubric 锚点强化。
 *
 * 试点实测：绝大多数 rubric 只是「复述用户说过什么」，模型照念一遍就满分。
 * refine.js 第 3 条禁止编造原文没有的数值/文件名/命令——这条防幻觉原则不能推翻，
 * 所以强化不靠让 LLM 凭空造数值，而是从会话里真实存在的证据抽取「可判定锚点」，
 * 再让 LLM 把复述型 rubric 改写成绑定锚点的验收句。
 *
 * 证据只有三处：item.after（快照最终文件）、item.verifier.check（会话真跑过的命令）、
 * item.prompt / item.context 里用户原话明确给出的数值。
 */

import { normalizeCheck } from './checkcmd.js'
import { parseJsonObject } from './llm.js'

/** 临时探针文件：它们是一次性验证脚本，不是用户要求交付的产物。 */
const TEMP_PROBE = /(?:^|\/)(?:_probe_[^/]*|_chk_[^/]*|_[^/]*\.py)$/iu

/** 数值锚点：数值 + 可选比较符 + 可选单位；逗号千分位（3,386）也算。 */
const VALUE_RE = /((?:≤|≥|<=|>=|<|>|=)?\s*\d+(?:[.,]\d+)*\s*(?:%|％|px|像素|秒|分钟|小时|天|组|场|个|次|条|局|点|分|元|ms|KB|MB|GB)?)/giu
const VALUE_CORE_RE = /(≤|≥|<=|>=|<|>|=)?\s*(\d+(?:[.,]\d+)*)\s*(%|％|px|像素|秒|分钟|小时|天|组|场|个|次|条|局|点|分|元|ms|KB|MB|GB)?/iu

/** 日期片段里的数字不是锚点，先圈出这些区间。
 *  不能用 \d{1,2}[-/.]\d{1,2} 这种宽泛写法：它会把 22.5 这类小数当日期吃掉。
 */
const DATE_RES = [
  /\d{4}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}\s*日?/gu,
  /\d{1,2}\s*月\s*\d{1,2}\s*日/gu,
]

/** 把一段用户原话里的数值锚点追加到 out，按 token 去重，最多 20 条。 */
function collectValues(text, source, seen, out) {
  if (typeof text !== 'string' || text.length === 0) return
  const excluded = []
  for (const re of DATE_RES) {
    for (const match of text.matchAll(re)) excluded.push([match.index, match.index + match[0].length])
  }
  for (const match of text.matchAll(VALUE_RE)) {
    if (out.length >= 20) return
    const token = match[0].trim()
    if (!token) continue
    const start = match.index
    const end = start + match[0].length
    if (excluded.some(([from, to]) => start < to && end > from)) continue
    const core = VALUE_CORE_RE.exec(token)
    if (!core) continue
    const [, comparison, digits, unit = ''] = core
    // 纯年份（2026）不是需求数值
    if (!unit && !comparison && /^(?:19|20)\d{2}$/u.test(digits)) continue
    const value = Number(digits.replace(/,/gu, ''))
    // 孤立的小数字（<2 且无单位无比较符）没有区分度
    if (!unit && !comparison && value < 2) continue
    const key = token.replace(/\s+/gu, '')
    if (seen.has(key)) continue
    seen.add(key)
    const before = text.slice(Math.max(0, start - 12), start).replace(/[\r\n]+/gu, ' ')
    const after = text.slice(end, end + 12).replace(/[\r\n]+/gu, ' ')
    out.push({ text: `${before}${token}${after}`.trim(), source })
  }
}

/**
 * 抽取三类可判定锚点。对畸形输入防御处理，不抛异常、不修改 item。
 * @returns {{files: Array<{path: string, source: string}>, commands: Array<{command: string, source: string}>, values: Array<{text: string, source: string}>, total: number}}
 */
export function extractAnchors(item) {
  const source = item && typeof item === 'object' && !Array.isArray(item) ? item : {}
  const after = source.after && typeof source.after === 'object' && !Array.isArray(source.after) ? source.after : {}
  const files = Object.keys(after)
    .filter(path => path !== '' && !TEMP_PROBE.test(path))
    .map(path => ({ path, source: 'after' }))

  const verifier = source.verifier && typeof source.verifier === 'object' && !Array.isArray(source.verifier) ? source.verifier : {}
  const commands = []
  if (typeof verifier.check === 'string' && verifier.check.trim() !== '') {
    const normalized = normalizeCheck(verifier.check)
    if (normalized && typeof normalized.command === 'string' && normalized.command.trim() !== '') {
      commands.push({ command: normalized.command, source: 'check' })
    }
  }

  const values = []
  const seen = new Set()
  collectValues(source.prompt, 'prompt', seen, values)
  const context = Array.isArray(source.context) ? source.context : []
  for (const entry of context) collectValues(entry, 'context', seen, values)

  return { files, commands, values, total: files.length + commands.length + values.length }
}

export const STRENGTHEN_SYSTEM = `你是 benchmark rubric 锚点强化器。输入是复述型 rubric 与从真实会话抽取的可判定锚点，把弱条目改写成第三方可判定的验收句。

硬性要求：
1. 只能使用【可用锚点】里给出的值（文件路径、命令、数值），严禁编造任何新数值、新文件名、新命令；这条防幻觉原则不可推翻，宁可不改也不能编。
2. 每条改写必须绑定至少一个锚点，并在 evidence 字段原样给出该锚点原文；evidence 必须是非空字符串。
3. 没有合适锚点的条目保持原文不变，并在 reason 字段写明原因（例如「没有可用锚点」）。
4. 不改变条目原意，只把它写成可判定的验收句；每条 8-300 字。
5. 只输出严格 JSON，不要解释、不要 Markdown 围栏：
{"items":[{"index":0,"text":"...","evidence":"锚点原文或 null","reason":"..."}]}
   index 是输入 rubric 的 0 基下标；没有 evidence 的条目必须写 reason。`

/** 构造强化请求：rubric 列表 + 三类锚点（标注来源）+ 需求原文。 */
export function buildStrengthenPrompt(item, anchors) {
  const source = item && typeof item === 'object' && !Array.isArray(item) ? item : {}
  const rubric = Array.isArray(source.rubric) ? source.rubric : []
  const list = anchors && typeof anchors === 'object' ? anchors : {}
  const files = Array.isArray(list.files) ? list.files : []
  const commands = Array.isArray(list.commands) ? list.commands : []
  const values = Array.isArray(list.values) ? list.values : []
  const context = Array.isArray(source.context) ? source.context : []

  const lines = [
    '【待强化 rubric】',
    ...rubric.map((rule, index) => `${index}. ${typeof rule === 'string' ? rule : String(rule ?? '')}`),
    '',
    '【可用锚点】（只能引用这里的原文，严禁引入其他值）',
    '文件路径（来源 after：快照重放出的最终文件状态）',
    ...(files.length ? files.map(file => `- [文件/after] ${file?.path ?? ''}`) : ['（无）']),
    '命令（来源 check：会话里真实跑过的检查命令，已归一化）',
    ...(commands.length ? commands.map(entry => `- [命令/check] ${entry?.command ?? ''}`) : ['（无）']),
    '数值（来源 prompt/context：用户原话明确给出的数值，保留前后各 12 字上下文）',
    ...(values.length ? values.map(entry => `- [数值/${entry?.source ?? ''}] ${entry?.text ?? ''}`) : ['（无）']),
    '',
    `【需求原文】\n${String(source.prompt ?? '')}`,
  ]
  if (context.length) lines.push(`【前置需求（用户原话）】\n${context.map(entry => String(entry ?? '')).join('\n')}`)
  return { system: STRENGTHEN_SYSTEM, prompt: lines.join('\n') }
}

/**
 * 解析并校验强化结果。
 * 返回长度 <= rubricLength、index 合法且唯一、text 8-300 字的记录数组；不合法返回 null。
 */
export function parseStrengthenResult(text, rubricLength) {
  const limit = Number.isFinite(rubricLength) ? Math.max(0, Math.floor(rubricLength)) : 0
  const parsed = parseJsonObject(text)
  if (!parsed || !Array.isArray(parsed.items)) return null

  const seen = new Set()
  const result = []
  for (const entry of parsed.items) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const index = entry.index
    if (!Number.isInteger(index) || index < 0 || index >= limit || seen.has(index)) continue
    const rule = typeof entry.text === 'string' ? entry.text.trim() : ''
    if (rule.length < 8 || rule.length > 300) continue
    const evidence = typeof entry.evidence === 'string' ? entry.evidence.trim() : ''
    const reason = typeof entry.reason === 'string' ? entry.reason.trim() : ''
    // 有 evidence 才算绑定锚点；没有 evidence 就必须写 reason，否则是模型偷懒
    if (!evidence && !reason) continue
    seen.add(index)
    result.push({ index, text: rule, evidence: evidence || null, reason })
  }
  if (parsed.items.length > 0 && result.length === 0) return null
  return result.length <= limit ? result : null
}

/** 保留原 item 并写强化失败告警；同一轮重跑时先清掉旧的同类告警。 */
function failedItem(source, error) {
  const warnings = Array.isArray(source.warnings) ? source.warnings : []
  const retained = warnings.filter(warning => typeof warning !== 'string' || !warning.startsWith('rubric 强化失败'))
  return { ...source, warnings: [...retained, `rubric 强化失败：${error?.message ?? String(error)}`] }
}

/** 强化一条 item；chat 是注入的 (system, prompt) => text seam。 */
export async function strengthenItem(item, chat, options = {}) {
  const source = item && typeof item === 'object' && !Array.isArray(item) ? item : {}
  const opts = options && typeof options === 'object' ? options : {}
  const model = opts.model ?? 'hy4-flash-free'
  const rubric = Array.isArray(source.rubric) ? source.rubric : []
  const originals = rubric.map(rule => typeof rule === 'string' ? rule : String(rule ?? ''))
  try {
    if (typeof chat !== 'function') throw new Error('chat 必须是函数')
    const anchors = extractAnchors(source)
    const { system, prompt } = buildStrengthenPrompt(source, anchors)
    const parsed = parseStrengthenResult(await chat(system, prompt), originals.length)
    if (!parsed) throw new Error('模型输出无法解析为强化结果')

    const byIndex = new Map(parsed.map(entry => [entry.index, entry]))
    // 缺失 index 的条目用原文本补齐，保证 rubric.length 与强化前严格相等
    const records = originals.map((original, index) => {
      const entry = byIndex.get(index)
      if (!entry) {
        return {
          index,
          original,
          text: original,
          evidence: null,
          reason: anchors.total === 0 ? '没有可用锚点' : '模型未返回该条目的改写',
          changed: false,
        }
      }
      return {
        index,
        original,
        text: entry.text,
        evidence: entry.evidence,
        reason: entry.reason || (entry.evidence ? '' : '没有可用锚点'),
        changed: entry.text !== original,
      }
    })

    const strengthened = { ...source }
    // 首次强化时 rubric 还是规则抽取稿；重跑时 rubric 已是上一轮稿，
    // 若此时覆盖 rubricOriginal / rubricRules 就会丢掉真正的原稿。
    strengthened.rubricOriginal = source.rubricOriginal ?? source.rubric
    strengthened.rubricRules = source.rubricRules?.length ? source.rubricRules : source.rubric
    strengthened.rubric = records.map(record => record.text)
    strengthened.rubricStrength = records
    const warnings = Array.isArray(source.warnings) ? source.warnings : []
    strengthened.warnings = warnings.filter(warning =>
      typeof warning === 'string' && !warning.startsWith('rubric 强化失败'))
    strengthened.verifier = {
      ...(source.verifier ?? {}),
      strengthened: { by: 'opencode-go-live', model, at: new Date().toISOString() },
    }
    return strengthened
  } catch (error) {
    return failedItem(source, error)
  }
}

/** 并发受限地强化一批 item，保持输入顺序并返回新数组。 */
export async function strengthenItems(items, chat, options = {}) {
  const list = Array.isArray(items) ? items : []
  const opts = options && typeof options === 'object' ? options : {}
  // 缺省 3；显式传入的 NaN / 0 / 负数一律降到 1，避免把批次打散成空数组或无限并发。
  const raw = opts.concurrency === undefined ? 3 : Number(opts.concurrency)
  const concurrency = Number.isFinite(raw) ? Math.max(1, Math.floor(raw)) : 1
  const result = new Array(list.length)
  let cursor = 0
  async function worker() {
    while (true) {
      const index = cursor++
      if (index >= list.length) return
      result[index] = await strengthenItem(list[index], chat, opts)
      if (opts.onProgress) opts.onProgress(index + 1, list.length)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, worker))
  return result
}

/** Markdown 表格单元格：转义竖线并把换行压成空格。 */
function cell(value) {
  return String(value ?? '').replace(/\|/gu, '\\|').replace(/[\r\n]+/gu, ' ')
}

/** Markdown 报告：统计、逐条明细、失败 item 与固定尾行。 */
export function strengthenReport(results) {
  const list = Array.isArray(results) ? results : []
  let totalRubric = 0
  let changed = 0
  let evidenced = 0
  const rows = []
  const failed = []

  for (const result of list) {
    if (!result || typeof result !== 'object') continue
    const warnings = Array.isArray(result.warnings) ? result.warnings : []
    const errors = warnings.filter(warning => typeof warning === 'string' && warning.startsWith('rubric 强化失败'))
    if (errors.length) failed.push({ id: result.id ?? '', warning: errors.join('；') })
    const records = Array.isArray(result.rubricStrength) ? result.rubricStrength : []
    // 失败 item 没有 rubricStrength，但它的原 rubric 仍在，分母要算进去才诚实
    totalRubric += records.length || (Array.isArray(result.rubric) ? result.rubric.length : 0)
    for (const record of records) {
      if (!record || typeof record !== 'object') continue
      if (record.changed) changed++
      if (typeof record.evidence === 'string' && record.evidence.trim() !== '') evidenced++
      rows.push({
        id: cell(result.id ?? ''),
        index: Number.isInteger(record.index) ? record.index + 1 : '',
        original: cell(record.original),
        text: cell(record.text),
        evidence: cell(record.evidence),
        reason: cell(record.reason),
      })
    }
  }

  const lines = [
    '# rubric 锚点强化报告',
    '',
    `- 总数：${list.length}`,
    `- 强化条数：${changed}/${totalRubric}`,
    `- 有 evidence 的条数：${evidenced}`,
    '',
  ]
  if (list.length === 0) {
    lines.push('暂无数据：没有可统计的强化结果。', '')
  } else {
    lines.push('## 逐条明细', '')
    if (rows.length === 0) {
      lines.push('没有可展示的强化明细。', '')
    } else {
      lines.push('| ID | 条目 # | 原条目 | 改写后 | evidence | reason |')
      lines.push('| --- | --- | --- | --- | --- | --- |')
      for (const row of rows) {
        lines.push(`| ${row.id} | #${row.index} | ${row.original} | ${row.text} | ${row.evidence} | ${row.reason} |`)
      }
      lines.push('')
    }
    lines.push('## 失败 item', '')
    if (failed.length === 0) lines.push('无。', '')
    else for (const entry of failed) lines.push(`- ${entry.id}：${cell(entry.warning)}`)
    lines.push('')
  }
  lines.push('强化只引用会话里真实存在的锚点，不编造新数值。')
  return lines.join('\n')
}
