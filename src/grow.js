/**
 * 第二关：会话能不能长出题。
 *
 * 前两版都从 items.jsonl 开始，等于默认「题已经长出来了」。实际上一段会话到题
 * 之间有一条漏斗，绝大多数轮次在任何关卡之前就已经掉光了：
 *
 *   轮次 → 被判为需求 → 生成 item → 带可执行 check → 改动足够小
 *
 * 本模块量化这条漏斗，并对掉队的原因做归因，让「帮别人会话长出题」这件事可解释。
 */

import { buildTurns } from './turns.js'
import { buildItems } from './items.js'
import { isRequirement } from './rubric.js'
import { scoreHealth } from './health.js'

/** 从一轮的用户消息里找出被判定为需求的那句。 */
function pickRequirement(texts) {
  for (const text of texts) {
    if (isRequirement(text)) return text
  }
  return null
}

/**
 * 分析单个会话的产出漏斗。
 * @param {object} session readSession 的结果
 * @param {{source?: string}} [meta]
 */
export function growSession(session, meta = {}) {
  const header = session?.header ?? {}
  const turns = buildTurns(session)
  const items = buildItems(session)
  const byTurn = new Map()
  for (const item of items) byTurn.set(item.source?.turn, item)

  const rows = turns.map(turn => {
    const texts = (turn.userMessages ?? []).map(message => message.text).filter(Boolean)
    const requirement = pickRequirement(texts)
    const item = byTurn.get(turn.index) ?? null
    const health = item ? scoreHealth(item) : null
    const hasCheck = Boolean(item?.verifier?.check)
    const changedFiles = Array.isArray(item?.gold?.files) ? item.gold.files.length : 0

    // 归因：这一轮为什么没走到「可用的题」
    let dropReason = null
    if (texts.length === 0) dropReason = 'no-user-message'
    else if (!requirement) dropReason = 'not-requirement'
    else if (!item) dropReason = 'no-item'
    else if (!hasCheck) dropReason = 'no-check'
    else if (changedFiles > 4) dropReason = 'large-diff'
    else if (health?.verdict === 'block') dropReason = 'health-blocked'

    return {
      turn: turn.index,
      sessionId: header.id ?? 'unknown',
      text: requirement ?? texts[0] ?? '',
      isRequirement: Boolean(requirement),
      itemId: item?.id ?? null,
      hasCheck,
      changedFiles,
      health,
      dropReason,
    }
  })

  return {
    sessionId: header.id ?? 'unknown',
    cwd: header.cwd ?? '',
    source: meta.source ?? '',
    turns: rows,
    items: items.length,
  }
}

const DROP_LABELS = {
  'no-user-message': '这一轮没有用户消息',
  'not-requirement': '没有被判为需求（多为接受信号/闲聊/追问）',
  'no-item': '判为需求但没抽出 item',
  'no-check': '长出了题，但没有可执行 check',
  'large-diff': '改动超过 4 个文件，目标模型够不着',
  'health-blocked': '会话健康度有阻断项',
}

/** 汇总多个会话的漏斗。 */
export function growSummary(grows) {
  const list = Array.isArray(grows) ? grows : []
  const turns = list.flatMap(grow => grow.turns)
  const requirements = turns.filter(turn => turn.isRequirement)
  const withItem = turns.filter(turn => turn.itemId)
  const withCheck = turns.filter(turn => turn.hasCheck)
  const healthy = turns.filter(turn => turn.health && turn.health.verdict !== 'block')

  const drops = new Map()
  for (const turn of turns) {
    if (!turn.dropReason) continue
    drops.set(turn.dropReason, (drops.get(turn.dropReason) ?? 0) + 1)
  }

  return {
    sessions: list.length,
    turns: turns.length,
    requirements: requirements.length,
    withItem: withItem.length,
    withCheck: withCheck.length,
    healthy: healthy.length,
    drops,
  }
}

function pct(value, total) {
  if (!total) return '—'
  return `${(value / total * 100).toFixed(1)}%`
}

/** 生成第二关报告。 */
export function growReport(grows) {
  const list = Array.isArray(grows) ? grows : []
  if (list.length === 0) return '# 会话产出报告\n\n没有会话。\n'
  const s = growSummary(list)
  const lines = []

  lines.push('# 第二关：会话能不能长出题')
  lines.push('')
  lines.push(`- 会话：${s.sessions}`)
  lines.push(`- 轮次：${s.turns}`)
  lines.push(`- 判定为需求：${s.requirements}（${pct(s.requirements, s.turns)}）`)
  lines.push(`- 长出 item：${s.withItem}（占轮次 ${pct(s.withItem, s.turns)}，占需求 ${pct(s.withItem, s.requirements)}）`)
  lines.push(`- 带可执行 check：${s.withCheck}（占 item ${pct(s.withCheck, s.withItem)}）`)
  lines.push(`- 会话健康度不阻断：${s.healthy}（占 item ${pct(s.healthy, s.withItem)}）`)
  lines.push('')

  lines.push('## 漏斗')
  lines.push('')
  lines.push('| 阶段 | 数量 | 占轮次 |')
  lines.push('|---|---:|---:|')
  lines.push(`| 全部轮次 | ${s.turns} | 100% |`)
  lines.push(`| 判为需求 | ${s.requirements} | ${pct(s.requirements, s.turns)} |`)
  lines.push(`| 生成 item | ${s.withItem} | ${pct(s.withItem, s.turns)} |`)
  lines.push(`| 带 check | ${s.withCheck} | ${pct(s.withCheck, s.turns)} |`)
  lines.push(`| 健康不阻断 | ${s.healthy} | ${pct(s.healthy, s.turns)} |`)
  lines.push('')

  // 掉队归因 —— 这是「教你怎么写会话」的直接依据
  lines.push('## 掉队原因')
  lines.push('')
  if (s.drops.size === 0) {
    lines.push('- 没有掉队的轮次。')
  } else {
    lines.push('| 原因 | 轮次数 | 占比 |')
    lines.push('|---|---:|---:|')
    for (const [reason, count] of [...s.drops].sort((a, b) => b[1] - a[1])) {
      lines.push(`| ${DROP_LABELS[reason] ?? reason} | ${count} | ${pct(count, s.turns)} |`)
    }
  }
  lines.push('')

  lines.push('## 逐会话')
  lines.push('')
  lines.push('| 会话 | 轮次 | 需求 | item | 带 check | 健康 |')
  lines.push('|---|---:|---:|---:|---:|---:|')
  for (const grow of list) {
    const rows = grow.turns ?? []
    const req = rows.filter(turn => turn.isRequirement).length
    const items = rows.filter(turn => turn.itemId).length
    const check = rows.filter(turn => turn.hasCheck).length
    const ok = rows.filter(turn => turn.health && turn.health.verdict !== 'block').length
    lines.push(`| ${grow.sessionId} | ${rows.length} | ${req} | ${items} | ${check} | ${ok} |`)
  }
  lines.push('')

  // 只列「本来是需求、却没能变成可用题」的轮次，方便直接定位
  const wasted = list.flatMap(grow => (grow.turns ?? [])
    .filter(turn => turn.isRequirement && turn.dropReason)
    .map(turn => ({ ...turn, sessionId: grow.sessionId })))
  if (wasted.length > 0) {
    lines.push('## 需求轮次里没长成可用题的部分')
    lines.push('')
    lines.push('| 会话 | 轮 | 原因 | 需求原文 |')
    lines.push('|---|---:|---|---|')
    for (const turn of wasted.slice(0, 20)) {
      const text = String(turn.text ?? '').replace(/\s+/gu, ' ').slice(0, 48)
      lines.push(`| ${turn.sessionId} | ${turn.turn} | ${DROP_LABELS[turn.dropReason] ?? turn.dropReason} | ${text} |`)
    }
    if (wasted.length > 20) lines.push(`\n> 只列前 20 条，共 ${wasted.length} 条。`)
    lines.push('')
  }

  return lines.join('\n')
}
