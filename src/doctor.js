/**
 * 数据集发布前体检。对照 benchmark 格式约束检查 JSONL，问题分 error / warning。
 * error 会导致导出被评测器拒绝或题目不可用，warning 是质量建议。
 */

import { existsSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { cleanRubric } from './polish.js'
import { normalizeCheck } from './checkcmd.js'
import { effectiveExpectedTool } from './trajectory.js'

/** 与 benchmark 的 caseSegment 规则一致：非 [A-Za-z0-9._-] 全部替换成 -，去掉首尾 -。 */
export function caseSegment(value) {
  const safe = String(value ?? '').replace(/[^A-Za-z0-9._-]/gu, '-').replace(/^-+|-+$/gu, '')
  return safe === '' ? 'case' : safe
}

function issue(level, code, id, message) {
  return { level, code, id, message }
}

const VERSION_RE = /\bv\d+\.\d+(?:\.\d+)?\b/giu
/** 没有可验证信息的验收标准：单字/口头确认/纯形容词。 */
const VAGUE_RUBRIC = /^(?:好|行|ok|okay|完成|搞定|修好|通过|正确|可以|搞定|没问题|done|yes|true)[!！。.]*$/iu

/** 返回无法判分的笼统验收标准，供 doctor 与 curate 共用同一判据。 */
export function findVagueRubric(rubric = []) {
  return (Array.isArray(rubric) ? rubric : []).map(String).filter(rule => VAGUE_RUBRIC.test(rule.trim()))
}
/** rubric 里出现、但用户原话/上下文/规则原稿都没提到的版本号。 */
export function findVersionDrift(item, rubric = item?.rubric ?? []) {
  const source = [item?.prompt, ...(item?.context ?? []), ...(item?.rubricRules ?? [])].join('\n')
  const inSource = new Set((source.match(VERSION_RE) ?? []).map(v => v.toLowerCase()))
  const drift = new Set()
  for (const rule of rubric) {
    for (const v of String(rule ?? '').match(VERSION_RE) ?? []) {
      if (!inSource.has(v.toLowerCase())) drift.add(v)
    }
  }
  return [...drift]
}

/** 检查单条 item。 */
export function checkItem(item, { checkWorkspace = false } = {}) {
  const issues = []
  const id = item?.id ?? '(无 id)'

  if (!item?.id || typeof item.id !== 'string' || !item.id.trim()) {
    issues.push(issue('error', 'missing-id', id, '缺少合法的 id'))
  }
  if (typeof item?.prompt !== 'string' || item.prompt.trim().length < 10) {
    issues.push(issue('error', 'short-prompt', id, 'prompt 缺失或短于 10 字，agent 无法理解任务'))
  } else if (item.prompt.length > 2000) {
    // 超长 prompt 几乎都是粘贴进来的整篇文档/会议纪要，不是干净的独立任务。
    // 它们会被 isRequirement 的长度兜底收进来，但作为 benchmark 题需要人工确认。
    issues.push(issue('warning', 'long-prompt', id, `prompt 长达 ${item.prompt.length} 字，疑似粘贴的整篇文档，建议人工确认是否适合作为独立任务`))
  }
  const rubric = Array.isArray(item?.rubric) ? item.rubric : []
  if (!rubric.length) {
    issues.push(issue('warning', 'empty-rubric', id, 'rubric 为空，judge 没有判据'))
  } else {
    const cleaned = cleanRubric(rubric)
    const removed = Object.values(cleaned.meta).reduce((sum, list) => sum + list.length, 0)
    // 只看当前 rubric 是否还有噪音，不能拿 rubricOriginal 是否存在当「已清理」的证明：
    // applyAudit / 人工编辑都会写入 rubricOriginal，但可能留下没清干净的元数据。
    // 真要表达「已清理」，得是 cleanRubric 在当前 rubric 上不再移除任何东西。
    if (removed > 0) {
      issues.push(issue('warning', 'rubric-noise', id, `rubric 含 ${removed} 处元数据（接受信号/执行声明/验证命令），建议先 polish`))
    }
    // 版本号容易被 LLM 精修时凭空补出来（原话只说「定个版本」，条目写死 v1.5.31）。
    // 出现在 rubric 却不在用户原话/规则原稿里的 vX.Y.Z 是强信号，用规则离线抓出来。
    const drift = findVersionDrift(item, rubric)
    if (drift.length) {
      issues.push(issue('warning', 'version-drift', id, `rubric 版本号未见用户原话：[${drift.join(', ')}]，可能是 LLM 编造，建议人工核对`))
    }
    // 太短或纯口号的验收标准无法判分（「完成」「OK」「修好」），judge 只能猜。
    // 只报 warning：真实需求也可能很短，最终由人工/筛选分级决定是否淘汰。
    const vague = findVagueRubric(rubric)
    if (vague.length) {
      issues.push(issue('warning', 'vague-rubric', id, `${vague.length} 条验收标准过于笼统（${vague.slice(0, 3).join('、')}），judge 难以判分`))
    }
  }

  const check = normalizeCheck(item?.verifier?.check)
  const tool = effectiveExpectedTool(item)
  if (!check.command && !tool) {
    issues.push(issue('warning', 'no-grading', id, '既没有可用 check 也没有 expectedTool，评测器无法做脚本化评分'))
  }
  if (check.command && !check.portable) {
    issues.push(issue('warning', 'nonportable-check', id, `check 含平台专有命令：${check.notes.join('；')}`))
  }

  const workspace = item?.workspace?.workspaceDir ?? item?.source?.cwd
  if (workspace && checkWorkspace) {
    if (!isAbsolute(workspace)) {
      issues.push(issue('warning', 'relative-workspace', id, `workspace 是相对路径：${workspace}`))
    } else if (!existsSync(workspace)) {
      issues.push(issue('error', 'missing-workspace', id, `workspace 目录不存在：${workspace}`))
    }
  }
  // 正斜杠的 Windows 路径（D:/work、C:/Users/me/proj）同样暴露真实路径；
  // 旧正则只认反斜杠，导致项目里最常见的正斜杠形式漏过发布前提醒。
  if (!item?.sanitized && workspace && /[A-Za-z]:[\\/]|[\\/]Users[\\/]|[\\/]home[\\/]/u.test(workspace)) {
    issues.push(issue('warning', 'unsanitized', id, 'workspace 含真实路径且未脱敏，发布前请运行 sanitize'))
  }
  return issues
}

/** 全量体检。 */
export function doctor(items, { checkWorkspace = false } = {}) {
  const issues = []
  const bySegment = new Map()
  const ids = new Set()

  for (const item of items) {
    issues.push(...checkItem(item, { checkWorkspace }))
    const id = item?.id
    if (typeof id === 'string' && id) {
      if (ids.has(id)) issues.push(issue('error', 'duplicate-id', id, 'id 重复'))
      ids.add(id)
      // caseSegment(id).toLowerCase() 做碰撞检测（Windows 大小写折叠）。
      // 这里必须同样 lowercase，否则大小写不同的两个 id 会漏过体检、却在导出加载时被拒。
      const segment = caseSegment(id).toLowerCase()
      if (!bySegment.has(segment)) bySegment.set(segment, [])
      bySegment.get(segment).push(id)
    }
  }
  for (const [segment, idsInSegment] of bySegment) {
    if (idsInSegment.length > 1) {
      for (const id of idsInSegment) {
        issues.push(issue('error', 'segment-collision', id, `id 归一化后与其他 case 冲突：${segment}`))
      }
    }
  }

  const errors = issues.filter(i => i.level === 'error')
  const warnings = issues.filter(i => i.level === 'warning')
  return { ok: errors.length === 0, errors, warnings, issues }
}

/** Markdown 报告。 */
export function doctorReport(result, { items = [] } = {}) {
  // 与 checkItem 的判据保持一致：expectedTool 要从轨迹推导，check 要经 normalizeCheck
  // 剥掉展示管道。只数原始字段会把「靠轨迹推导工具名」的条目全漏掉（实测 16/55，真值 38/55）。
  const graded = items.filter(item => {
    const tool = effectiveExpectedTool(item)
    const check = normalizeCheck(item?.verifier?.check)
    return Boolean(tool || check.command)
  }).length
  const lines = [
    '# 数据集体检报告',
    '',
    `- 条目：${items.length}`,
    `- 错误：${result.errors.length}`,
    `- 警告：${result.warnings.length}`,
    `- 可脚本化评分：${graded}/${items.length}`,
    `- 结论：${result.ok ? '可以导出' : '有问题需要先修复'}`,
    '',
  ]
  if (result.errors.length) {
    lines.push('## 错误', '')
    for (const i of result.errors) lines.push(`- [${i.code}] ${i.id}：${i.message}`)
    lines.push('')
  }
  if (result.warnings.length) {
    lines.push('## 警告', '')
    for (const i of result.warnings) lines.push(`- [${i.code}] ${i.id}：${i.message}`)
    lines.push('')
  }
  if (!result.issues.length) lines.push('没有发现问题。', '')
  return lines.join('\n') + '\n'
}
