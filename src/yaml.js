/** 极简 YAML 输出：只用到 benchmark 通用格式需要的标量、数组和块字符串。 */

import { cleanRubric } from './polish.js'
import { normalizeCheck } from './checkcmd.js'
import { effectiveExpectedTool } from './trajectory.js'

/** 脱敏后的占位路径不能当 workspace 用，导出时当作没有。 */
function usableWorkspace(value) {
  return typeof value === 'string' && value !== '' && !value.startsWith('<')
}

export function scalar(value) {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(String(value))
}

export function block(value, indent) {
  const pad = ' '.repeat(indent)
  const lines = String(value ?? '').split(/\r?\n/u)
  return '|\n' + lines.map(line => pad + line).join('\n')
}

/**
 * 拼出给 agent 的任务提示。
 * context 是前几轮真人原话，直接全量塞进去会被长篇口语淹没（实测单条最长 1.8 万字）。
 * 验收标准已经从对话里提炼过，所以这里给 context 设预算并去重，保住开头要点即可。
 */
export function buildPrompt(item, options = {}) {
  const rubric = cleanRubric(item.rubric ?? []).rubric
  const maxEntry = options.maxContextEntry ?? 240
  const maxTotal = options.maxContextChars ?? 1200
  // NaN 会让 slice(0, NaN) 变成空串，prompt 塞进一串空的「前置需求」条目。
  for (const [name, value] of [['maxContextEntry', maxEntry], ['maxContextChars', maxTotal]]) {
    if (!Number.isInteger(value) || value < 1) throw new Error(`${name} 必须是正整数，收到：${value}`)
  }
  const seen = new Set()
  const kept = []
  let used = 0
  for (const raw of (Array.isArray(item.context) ? item.context : [])) {
    const text = String(raw ?? '').replace(/\s+/gu, ' ').trim()
    if (!text || seen.has(text)) continue
    seen.add(text)
    if (used >= maxTotal) break
    const allowance = Math.min(maxEntry, maxTotal - used)
    const clipped = text.length > allowance ? text.slice(0, allowance - 1) + '…' : text
    kept.push(`- ${clipped}`)
    used += clipped.length
  }
  // 阅读顺序：本轮任务 → 前置需求（解释任务里指代的东西）→ 验收标准。
  // 像「把两个结合一下」这种指代前文的 prompt，先给背景再看标准才读得通。
  return [
    item.prompt,
    kept.length ? `\n【前置需求（前几轮摘要）】\n${kept.join('\n')}` : '',
    rubric.length > 0 ? `\n【验收标准】\n${rubric.map(r => `- ${r}`).join('\n')}` : '',
  ].filter(Boolean).join('\n')
}

/** 把一条 item 变成可被标准评测器加载的 benchmark YAML。 */
export function itemToBenchmarkYaml(item, options = {}) {
  if (!item || typeof item !== 'object') throw new Error('缺少可导出的 item')
  const prompt = buildPrompt(item, options)

  const lines = [
    `name: ${scalar(options.name ?? `bench-${item.id}`)}`,
    `model: ${scalar(options.model ?? item.source?.model ?? 'default')}`,
    'profile: "headless"',
    'command:',
    '  - "dsh"',
    '  - "--profile"',
    '  - "headless"',
    'trials: 1',
    'concurrency: 1',
    'timeoutMs: 600000',
    'seed: 0',
    'judge:',
    `  provider: ${scalar(options.judgeProvider ?? 'deepseek')}`,
    `  model: ${scalar(options.judgeModel ?? options.model ?? item.source?.model ?? 'default')}`,
    '  maxScore: 10',
    '  rubric: ' + block(options.judgeRubric ?? '逐条核对 prompt 里的【验收标准】；只依据任务、轨迹与工作区结果打分，返回严格 JSON。', 4),
    'cases:',
    '  - id: ' + scalar(item.id),
    '    prompt: ' + block(prompt, 6),
    ...(usableWorkspace(item.workspace?.workspaceDir ?? item.source?.cwd)
      ? ['    workspace: ' + scalar(item.workspace?.workspaceDir ?? item.source?.cwd)]
      : []),
  ]
  appendExpected(lines, item, '    ')
  return lines.join('\n') + '\n'
}

/** 写 expected 段：评测器要求至少有一个 tool 或 check。 */
function appendExpected(lines, item, indent) {
  const check = normalizeCheck(item.verifier?.check).command
  const tool = effectiveExpectedTool(item)
  if (!check && !tool) return
  lines.push(indent + 'expected:')
  if (tool) lines.push(indent + '  tool: ' + scalar(tool))
  if (check) lines.push(indent + '  check: ' + scalar(check))
}

/** 把多条 item 合成一份 benchmark YAML。 */
export function itemsToBenchmarkYaml(items, options = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('没有可导出的条目：拒绝生成 cases 为空的 YAML（评测器会跑 0 条并显示成功）')
  }
  // 单条也必须走和多条完全一致的口径：此前直接委托 itemToBenchmarkYaml，
  // 导致 name 默认成 bench-<id>、judge.rubric 文案也不同——同一份数据只因条目
  // 数量不同就生成了语义不同的 benchmark。
  if (items.length === 1) {
    return itemToBenchmarkYaml(items[0], {
      ...options,
      name: options.name ?? 'session-benchmark',
      judgeRubric: options.judgeRubric ?? '逐条核对每条 case 的【验收标准】；返回严格 JSON。',
    })
  }
  const first = items[0]
  const lines = [
    `name: ${scalar(options.name ?? 'session-benchmark')}`,
    `model: ${scalar(options.model ?? first?.source?.model ?? 'default')}`,
    'profile: "headless"',
    'command:',
    '  - "dsh"',
    '  - "--profile"',
    '  - "headless"',
    'trials: 1',
    'concurrency: 1',
    'timeoutMs: 600000',
    'seed: 0',
    'judge:',
    `  provider: ${scalar(options.judgeProvider ?? 'deepseek')}`,
    `  model: ${scalar(options.judgeModel ?? options.model ?? first?.source?.model ?? 'default')}`,
    '  maxScore: 10',
    '  rubric: ' + block('逐条核对每条 case 的【验收标准】；返回严格 JSON。', 4),
    'cases:',
  ]
  for (const item of items) {
    const prompt = buildPrompt(item, options)
    lines.push('  - id: ' + scalar(item.id))
    lines.push('    prompt: ' + block(prompt, 6))
    const ws = item.workspace?.workspaceDir ?? item.source?.cwd
    if (usableWorkspace(ws)) lines.push('    workspace: ' + scalar(ws))
    appendExpected(lines, item, '    ')
  }
  return lines.join('\n') + '\n'
}
