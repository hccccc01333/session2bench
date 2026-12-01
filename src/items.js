/**
 * 把会话轮次变成 benchmark item。
 *
 * 一条 item = 一个真人需求（一轮）+ 从后续对话抽出的 rubric + 该轮 edit/write
 * 工具调用还原出的 gold patch + 压缩后的执行轨迹。
 */

import { posix, win32 } from 'node:path'
import { buildTurns, argsOf } from './turns.js'
import { isRequirement, isAcceptance, isCorrection, buildRubric, findCheckCommand } from './rubric.js'

const EDIT_TOOLS = /^(write|write_file|edit|edit_file|apply_patch|patch|create_file|save_file)$/iu
const TEMP_FILE = /(^|[\\/])\.tmp_|~$|\.log$/iu

/**
 * 路径相对化并统一成正斜杠。
 * 工作区之外的绝对路径（例如写到 D:/caches/temp 的临时脚本）不可在快照里复现，
 * 一律排除；否则它会混进 gold.permanentPaths，最后让物化因「快照路径非法」失败。
 */
function displayPath(file, cwd) {
  if (typeof file !== 'string' || file === '') return null
  const normalized = file.replace(/\\/gu, '/')
  // 会话可能来自另一个平台：Windows 会话在 Linux 上分析（或反过来）。
  // path.isAbsolute() 按运行平台判定，会把 `D:\work\a.py` 当成相对路径，
  // 结果工作区外的绝对路径混进 gold、相对路径也算错。所以按路径形状选 API。
  const windowsStyle = /^[A-Za-z]:[\\/]/u.test(file) || file.startsWith('\\\\')
  const api = windowsStyle ? win32 : posix
  if (cwd && api.isAbsolute(file)) {
    const rel = api.relative(cwd, file).split(/[\\/]/u).join('/')
    // rel 可能恰好是 '..'（写到 cwd 的父目录本身），它不以 '../' 开头，
    // 旧判断会放行这个非法路径；虽然快照层还会拦一次，但源头就该拒绝。
    if (!rel || rel === '..' || rel.startsWith('../') || api.isAbsolute(rel)) return null
    return rel
  }
  if (normalized.split('/').includes('..')) return null
  return normalized
}

/** 从一轮的工具调用里还原改动文件。 */
function extractGold(calls, cwd) {
  const files = []
  for (const call of calls) {
    if (!EDIT_TOOLS.test(call.name ?? '')) continue
    const args = argsOf(call.arguments)
    const file = displayPath(args.file_path ?? args.path ?? args.filePath ?? args.target, cwd)
    // 同一个文件在一轮里被改多次时不能只留第一次：最后一次的内容预览才接近
    // 最终状态，judge 和快照核对都要看到它。路径列表另做去重。
    if (!file) continue
    // apply_patch / diff 类工具把改动放在 patch/input/diff 里；漏掉这些字段会让
    // gold 的 contentPreview 恒为空，快照和 judge 都看不到实际改了什么。
    const content = args.content ?? args.new_content ?? args.text ?? args.new_string
      ?? args.patch ?? args.input ?? args.diff ?? ''
    const entry = {
      path: file,
      op: /^(write|write_file|create_file|save_file)$/iu.test(call.name) ? 'write' : 'edit',
      temporary: TEMP_FILE.test(file),
      contentPreview: typeof content === 'string' ? content.slice(0, 12000) : '',
      contentLength: typeof content === 'string' ? content.length : 0,
      oldPreview: typeof args.old_string === 'string' ? args.old_string.slice(0, 1200) : null,
    }
    files.push(entry)
  }
  return {
    files,
    touchedPaths: [...new Set(files.map(f => f.path))],
    permanentPaths: [...new Set(files.filter(f => !f.temporary).map(f => f.path))],
  }
}

/** 压缩工具调用，避免 item 体积失控。 */
function compactCalls(calls) {
  return calls.map(call => ({
    name: call.name,
    argumentsPreview: JSON.stringify(call.arguments ?? {}).slice(0, 400),
    isError: call.isError === true,
    resultPreview: call.result ? call.result.slice(0, 200) : null,
  }))
}

/** 压缩轨迹。 */
function compactTrajectory(turn) {
  const steps = turn.steps.map(step => ({
    step: step.index,
    assistantPreview: (step.assistant ?? '').slice(0, 800),
    model: step.model ?? null,
    tools: compactCalls(step.toolCalls),
  }))
  const allCalls = turn.steps.flatMap(s => s.toolCalls)
  // 超长轨迹不能只留开头：收尾步骤通常才是最终 write/edit 和验证命令，
  // 全砍掉会让 expectedTool、轨迹质量分析都基于半截工作做判断。首尾各留一半。
  const MAX_STEPS = 150
  const kept = steps.length > MAX_STEPS
    ? [...steps.slice(0, Math.ceil(MAX_STEPS / 2)), ...steps.slice(-Math.floor(MAX_STEPS / 2))]
    : steps
  return {
    steps: kept,
    stepCount: steps.length,
    toolCallCount: allCalls.length,
    errorCount: allCalls.filter(c => c.isError).length,
    truncated: steps.length > MAX_STEPS,
  }
}

/**
 * @param {object} session readSession 的结果
 * @param {object} [options]
 * @returns {object[]} items
 */
export function buildItems(session, options = {}) {
  const turns = buildTurns(session)
  const cwd = session.header?.cwd ?? ''
  const sessionId = session.header?.id ?? 'unknown'
  const shortId = sessionId.replace(/^session-/u, '').slice(0, 8)

  // 标记哪些轮是需求，并给每轮配上它的后续反馈。
  const requirementTurns = turns.map(turn => {
    const texts = turn.userMessages.map(m => m.text)
    const requirementIndex = texts.findIndex(t => isRequirement(t))
    const requirement = requirementIndex >= 0 ? texts[requirementIndex] : null
    return { turn, texts, requirement, requirementIndex, isRequirement: requirement !== null }
  })

  const items = []
  for (let i = 0; i < requirementTurns.length; i++) {
    const current = requirementTurns[i]
    if (!current.isRequirement) continue

    const feedback = []
    // 同一轮里需求之后的用户消息（「不对，改成蓝色」「可以了」）也是反馈。
    // 旧代码只看后续轮次，这些同轮修正/接受信号被整段丢掉，导致状态误判成
    // unresolved、rubric 也漏掉用户当场补充的约束。
    if (current.requirementIndex >= 0) {
      feedback.push(...current.texts.slice(current.requirementIndex + 1))
    }
    for (let j = i + 1; j < requirementTurns.length; j++) {
      if (requirementTurns[j].isRequirement) break
      feedback.push(...requirementTurns[j].texts)
    }
    const accepted = feedback.some(text => isAcceptance(text))
    const corrected = feedback.some(text => isCorrection(text) && !isAcceptance(text))
    const endCompleted = current.turn.endReason?.kind === 'completed'
    const status = accepted ? 'accepted' : corrected ? 'corrected' : endCompleted ? 'implicit' : 'unresolved'
    if (!accepted && options.requireAcceptance) continue

    const calls = current.turn.steps.flatMap(s => s.toolCalls)
    const check = findCheckCommand(calls)
    const finalStep = current.turn.steps[current.turn.steps.length - 1]
    const extracted = buildRubric({
      requirement: current.requirement,
      feedback,
      assistantFinal: finalStep?.assistant ?? '',
      calls,
      check,
    })
    const rubric = extracted.bullets

    const context = requirementTurns
      .slice(Math.max(0, i - 6), i)
      .filter(entry => entry.isRequirement)
      .map(entry => entry.requirement)

    const warnings = []
    if (!accepted) warnings.push('未找到明确接受信号（可能是中途放弃或被下一步需求打断）')
    if (current.turn.endReason?.kind === 'aborted') warnings.push('该轮被用户中断')
    if (current.turn.endReason?.kind === 'error') warnings.push('该轮以错误结束')
    if (!rubric.length) warnings.push('未能从对话抽出 rubric，建议人工补充')
    else if (extracted.strongCount === 0) warnings.push('rubric 主要来自原始需求描述，没有后续修正或可执行检查，建议人工补充')

    items.push({
      schemaVersion: 1,
      id: `s${shortId}-t${current.turn.index}`,
      source: {
        sessionId,
        sessionFile: session.path,
        cwd,
        turn: current.turn.index,
        seqRange: [current.turn.seqStart, current.turn.seqEnd],
        startTime: current.turn.startTime,
        endTime: current.turn.endTime,
        model: current.turn.model ?? session.header?.agentPreset ?? null,
        createdAt: session.header?.createdAt ?? null,
      },
      prompt: current.requirement,
      context,
      rubric,
      verifier: {
        kind: accepted ? 'rubric+acceptance' : 'rubric',
        accepted,
        status,
        acceptanceMessage: feedback.find(text => isAcceptance(text)) ?? null,
        check,
        rubricStrength: extracted.strongCount,
      },
      gold: extractGold(calls, cwd),
      trajectory: compactTrajectory(current.turn),
      warnings,
    })
  }
  return items
}

/** 把多个会话变成 items。 */
export async function buildFromSessions(sessions, options = {}) {
  const items = []
  for (const session of sessions) items.push(...buildItems(session, options))
  return items
}
