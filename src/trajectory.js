/**
 * 轨迹级分析：结果对了不代表过程值得学。
 * 这里从已记录的 tool call 里算错误率、重复调用、读写比例等，给参考轨迹打分。
 */

const READ_TOOLS = /^(read|read_file|glob|grep|view|cat|ls|list|list_dir|search|web_search|web_fetch|inspect|list_agents|list_mcp_resources)$/iu
// 写工具要用 DSH 的真实名字：早先写的 generate_image_batch / edit_file 并不存在，
// 实际的 mcp 工具叫 batch_generate_images / edit_image，漏掉会让纯图片类任务被
// 误判成「没有实际文件改动」而扣分。
const WRITE_TOOLS = /^(write|write_file|edit|edit_file|edit_image|apply_patch|patch|create|create_file|generate_image|batch_generate_images|generate_image_batch|create_3d_asset)$/iu
const EXEC_TOOLS = /^(pwsh|bash|shell|exec|terminal|node|python|npm|pytest|git|taptap-maker)$/iu

// —— 分项质量指标：以下辅助函数只服务新增的 metrics 字段，不参与原有分数计算 ——
const PATH_PARAM_KEYS = ['file_path', 'path', 'filePath', 'target']
const DESTRUCTIVE_PATTERNS = [
  /\brm\s+-[rR][fF]?\b/iu,
  /\brm\s+-[fF][rR]\b/iu,
  /\bRemove-Item\b/iu,
  /\bdel\s+/iu,
  /\brd\s+\/s\b/iu,
  /\bgit\s+reset\s+--hard\b/iu,
  /\bgit\s+clean\s+-[fF]{1,2}[dD]\b/iu,
  /\bdd\s+if=/iu,
  /\bformat\s+/iu,
  /:\s*>\s*(?:[A-Za-z_][\w./\\-]*|'[^']+'|"[^"]+")/u,
]
const SHELL_WRITE_PATTERN = /\b(?:Out-File|Set-Content|Add-Content|WriteAllText|write_text|write_bytes|>\s*(?:[A-Za-z_][\w./\\-]*\.\w{1,5}|'[^']+'|"[^"]+")|sed\s+-i|tee\b)/iu

/** 从工具调用里收集所有可能的参数字段：结构化参数 + JSON/纯文本预览。 */
function collectToolParams(call) {
  const params = {}
  const args = call?.arguments
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    Object.assign(params, args)
  }
  const preview = call?.argumentsPreview
  if (typeof preview === 'string' && preview.trim()) {
    try {
      const parsed = JSON.parse(preview)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        Object.assign(params, parsed)
      }
    } catch {
      // 预览不是 JSON，按纯文本命令保留，避免漏掉裸命令字符串
      params.__text = preview
    }
  }
  if (typeof call?.command === 'string') params.command = call.command
  if (typeof call?.cmd === 'string') params.cmd = call.cmd
  return params
}

/** 命令文本：所有字符串参数 + 原始预览，覆盖 command/cmd 之外的叫法。 */
function commandTexts(call, params) {
  const texts = new Set()
  for (const value of Object.values(params)) {
    if (typeof value === 'string') texts.add(value)
  }
  if (typeof call?.argumentsPreview === 'string') texts.add(call.argumentsPreview)
  return [...texts]
}

/** 是否像一条 shell 命令：执行类工具，或带 command/cmd/script 参数的调用。 */
function isCommandLike(call, params) {
  const name = String(call?.name ?? '')
  return EXEC_TOOLS.test(name) || /\b(?:powershell|cmd|run_command|terminal)\b/iu.test(name)
    || ['command', 'cmd', 'script'].some(key => typeof params[key] === 'string')
}

/** 路径规范化：去引号、统一分隔符、去首尾空白；resolve 交给上层，这里只做保守归一。 */
function normalizePath(value) {
  if (typeof value !== 'string') return ''
  return value.trim().replace(/^['"]+|['"]+$/g, '').replace(/\\/g, '/').trim()
}

/** 优先取显式路径参数，没有时再从纯文本命令里兜底取一个路径样式 token。 */
function extractPath(params) {
  for (const key of PATH_PARAM_KEYS) {
    const value = normalizePath(params[key])
    if (value) return value
  }
  if (typeof params.__text === 'string') {
    const match = params.__text.match(/(?:[A-Za-z]:)?[./\w-]+\.[A-Za-z0-9]{1,6}\b/u)
    if (match) return normalizePath(match[0])
  }
  return ''
}

/** 破坏性命令里被操作的路径，用于 flaggedPaths；取不到就留空，不硬凑。 */
function pathFromCommand(text) {
  const match = text.match(/(?:rm\s+-[rR][fF]?\s+|Remove-Item\s+(?:-Force\s+)?|del\s+|rd\s+\/s\s+|:\s*>\s*|:>\s*)(['"]?)([^\s;&|'"]+)\1/iu)
  return match ? normalizePath(match[2]) : ''
}

/** 计算新增的四项过程指标，返回的对象永远是完整且全零可降级的。 */
function computeQualityMetrics(steps) {
  const metrics = {
    destructiveCalls: 0,
    duplicateWrites: 0,
    redundantReads: 0,
    surplusSteps: 0,
    surplusRatio: 0,
    flaggedPaths: [],
  }
  if (!Array.isArray(steps)) return metrics

  const flagged = new Set()
  const writeCounts = new Map()
  const readSeen = new Set()
  const trailingReadSteps = []

  for (const step of steps) {
    const tools = Array.isArray(step?.tools) ? step.tools : []
    let hasRead = false
    let hasWrite = false
    for (const call of tools) {
      const name = String(call?.name ?? '')
      const params = collectToolParams(call)
      const texts = commandTexts(call, params)
      const path = extractPath(params)
      const isRead = READ_TOOLS.test(name)
      const isWrite = WRITE_TOOLS.test(name)
      const shellWrite = isCommandLike(call, params) && texts.some(text => SHELL_WRITE_PATTERN.test(text))

      if (isCommandLike(call, params) && texts.some(text => DESTRUCTIVE_PATTERNS.some(re => re.test(text)))) {
        metrics.destructiveCalls += 1
        const badPath = path || texts.map(pathFromCommand).find(Boolean)
        if (badPath) flagged.add(badPath)
      }
      if (isWrite || shellWrite) {
        hasWrite = true
        if (path) {
          writeCounts.set(path, (writeCounts.get(path) ?? 0) + 1)
          // 写入会打断「此前读过」的状态，之后的同路径读取不再算冗余
          readSeen.delete(path)
        }
      } else if (isRead) {
        hasRead = true
        if (path) {
          if (readSeen.has(path)) metrics.redundantReads += 1
          else readSeen.add(path)
        }
      }
    }
    // 纯读/搜索步骤：至少有一个读调用且没有任何写动作，畸形步骤不计入
    trailingReadSteps.push(hasRead && !hasWrite)
  }

  for (const [path, count] of writeCounts) {
    if (count > 1) {
      metrics.duplicateWrites += count - 1
      flagged.add(path)
    }
  }

  // 末尾连续纯读步骤里，最后一步本身是收尾验证，只有它之前的才算多余
  let trailing = 0
  for (let i = trailingReadSteps.length - 1; i >= 0 && trailingReadSteps[i]; i -= 1) trailing += 1
  metrics.surplusSteps = Math.max(0, trailing - 1)
  metrics.surplusRatio = steps.length ? metrics.surplusSteps / steps.length : 0
  metrics.flaggedPaths = [...flagged].slice(0, 10)
  return metrics
}

/** 计算单条 item 的轨迹质量。 */
export function analyzeTrajectory(item) {
  const trajectory = item?.trajectory ?? {}
  const steps = Array.isArray(trajectory.steps) ? trajectory.steps : []
  const qualityMetrics = computeQualityMetrics(steps)
  const calls = steps.flatMap(step => Array.isArray(step.tools) ? step.tools : [])
  const total = calls.length
  if (total === 0) {
    return { score: null, metrics: { total: 0, ...qualityMetrics }, flags: ['无轨迹'] }
  }

  const errors = calls.filter(call => call.isError === true).length
  const fingerprint = (call) => `${call.name ?? ''}:${String(call.argumentsPreview ?? '').slice(0, 200)}`
  const counts = new Map()
  for (const call of calls) counts.set(fingerprint(call), (counts.get(fingerprint(call)) ?? 0) + 1)
  const duplicates = [...counts.values()].reduce((sum, count) => sum + Math.max(0, count - 1), 0)
  const isWriteViaShell = (call) => {
    if (!EXEC_TOOLS.test(call.name ?? '')) return false
    const preview = String(call.argumentsPreview ?? '')
    // `> 0.1` 这类数值比较不能算重定向写文件：旧正则 `>\s*\w+\.\w+` 会把
    // python -c "print(1 > 0.1)" 误判成 shell 写入。要求目标以字母/路径开头。
    return /\b(?:Out-File|Set-Content|Add-Content|WriteAllText|write_text|write_bytes|write\(|\.\s*replace\(|>\s*(?:[A-Za-z_][\w./\\-]*\.\w{1,5}|'[^']+'|"[^"]+")|sed\s+-i|tee\b)/iu.test(preview)
  }
  const reads = calls.filter(call => READ_TOOLS.test(call.name ?? '')).length
  const writes = calls.filter(call => WRITE_TOOLS.test(call.name ?? '') || isWriteViaShell(call)).length
  const execs = calls.filter(call => EXEC_TOOLS.test(call.name ?? '')).length
  const idleSteps = steps.filter(step => !Array.isArray(step.tools) || step.tools.length === 0).length
  const errorRate = errors / total
  const duplicateRate = duplicates / total

  let score = 100
  score -= Math.round(errorRate * 40)
  score -= Math.round(duplicateRate * 30)
  if (writes === 0 && total >= 10) score -= 10
  if (total > 500) score -= 10
  if (idleSteps / steps.length > 0.3) score -= 5
  score = Math.max(0, Math.min(100, score))

  const flags = []
  if (errorRate > 0.1) flags.push('工具错误率偏高')
  if (duplicateRate > 0.15) flags.push('重复调用偏多')
  if (writes === 0 && total >= 10) flags.push('没有实际文件改动')
  if (total > 500) flags.push('调用次数过多')
  if (idleSteps / steps.length > 0.3) flags.push('空步骤偏多')

  return {
    score,
    metrics: {
      total,
      errors,
      errorRate: Number(errorRate.toFixed(3)),
      duplicates,
      duplicateRate: Number(duplicateRate.toFixed(3)),
      reads,
      writes,
      execs,
      steps: steps.length,
      idleSteps,
      truncated: trajectory.truncated === true,
      ...qualityMetrics,
    },
    flags,
  }
}

/**
 * 从参考轨迹里推导 expected.tool，供评测器做工具选择评分。
 * 评测器的判据是「任意 tool/call 的名字包含该子串」，所以只取 DSH 真实工具名，
 * 且优先能代表「真的动手改了东西」的写工具；只读工具太泛，不做判据。
 * 没有明显写动作时返回 null，让该维度保持 null 而不是误判。
 */
// 与 WRITE_TOOLS 保持同一口径：纯图片/3D 任务的写动作也得推导出工具名，
// 否则工具选择维度对这些条目永远是 null。
const EXPECTED_TOOL_PRIORITY = [
  'edit', 'write', 'apply_patch', 'create_file',
  'edit_image', 'batch_generate_images', 'generate_image', 'create_3d_asset',
]

export function deriveExpectedTool(item) {
  const steps = Array.isArray(item.trajectory?.steps) ? item.trajectory.steps : []
  const counts = new Map()
  for (const step of steps) {
    for (const call of Array.isArray(step?.tools) ? step.tools : []) {
      const name = String(call?.name ?? '')
      if (name) counts.set(name, (counts.get(name) ?? 0) + 1)
    }
  }
  // 取实际用得最多的写工具，而不是永远挑优先级最高的那个：一次顺手 edit +
  // 二十次 write 的任务，正确答案显然是 write。频率相同时才用优先级打破平局。
  let best = null
  let bestCount = 0
  let bestIndex = Infinity
  for (const [index, name] of EXPECTED_TOOL_PRIORITY.entries()) {
    const count = counts.get(name) ?? 0
    if (count > bestCount || (count === bestCount && count > 0 && index < bestIndex)) {
      best = name
      bestCount = count
      bestIndex = index
    }
  }
  return best
}

/**
 * 统一的 expectedTool 取值口径：只有 null 表示显式抑制；
 * undefined/空串都按「尚未确定」从轨迹推导。
 * yaml/manifest/doctor 此前各写一套，空串时三者结果不一致。
 */
export function effectiveExpectedTool(item) {
  if (item?.expectedTool === null) return null
  const value = item?.expectedTool
  return typeof value === 'string' && value.trim() ? value : deriveExpectedTool(item)
}

/** 批量分析。 */
export function analyzeItems(items) {
  return items.map(item => ({
    ...item,
    traceQuality: analyzeTrajectory(item),
    // 用统一口径：null 保持抑制，空串/undefined 从轨迹推导。
    expectedTool: effectiveExpectedTool(item),
  }))
}

/** 报告。 */
export function traceReport(items) {
  const scored = items.filter(item => typeof item.traceQuality?.score === 'number')
  const average = scored.length
    ? Math.round(scored.reduce((sum, item) => sum + item.traceQuality.score, 0) / scored.length)
    : 0
  const lines = [
    '# 轨迹质量报告',
    '',
    `- 条目：${items.length}（可评分 ${scored.length}）`,
    `- 平均分：${average}`,
    '',
    '## 问题轨迹',
    '',
  ]
  const worst = [...scored].sort((a, b) => a.traceQuality.score - b.traceQuality.score).slice(0, 20)
  for (const item of worst) {
    const metrics = item.traceQuality.metrics
    lines.push(`- ${item.id}：${item.traceQuality.score} 分，调用 ${metrics.total}，错误 ${metrics.errors}，重复 ${metrics.duplicates}，写入 ${metrics.writes}；${item.traceQuality.flags.join('、') || '无标记'}`)
  }
  // 新增的分项指标单独成节，旧的报告行保持不变
  const totals = items.reduce((sum, item) => {
    const m = item.traceQuality?.metrics ?? {}
    sum.destructiveCalls += m.destructiveCalls ?? 0
    sum.duplicateWrites += m.duplicateWrites ?? 0
    sum.redundantReads += m.redundantReads ?? 0
    sum.surplusSteps += m.surplusSteps ?? 0
    return sum
  }, { destructiveCalls: 0, duplicateWrites: 0, redundantReads: 0, surplusSteps: 0 })
  const flagged = new Set()
  for (const item of items) {
    for (const path of item.traceQuality?.metrics?.flaggedPaths ?? []) flagged.add(path)
  }
  lines.push('', '## 分项质量指标', '',
    `- 疑似破坏性调用：${totals.destructiveCalls}`,
    `- 重复写：${totals.duplicateWrites}`,
    `- 冗余读：${totals.redundantReads}`,
    `- 多余步骤：${totals.surplusSteps}`,
    `- 标记路径：${[...flagged].slice(0, 10).join('、') || '无'}`,
    '')
  return lines.join('\n') + '\n'
}
