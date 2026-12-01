/**
 * 测评集质量筛选：把自动生成的 item 按「对话里有没有验收依据、能不能重放、
 * 是否重复」打分，挑出真正适合进 benchmark 的部分。
 */

import { analyzeTrajectory } from './trajectory.js'
import { findVersionDrift, findVagueRubric } from './doctor.js'
import { normalizeCheck } from './checkcmd.js'
import { analyzeRubric } from './distinguish.js'

/** 去标点、去空白，用于近似去重。 */
export function normalizePrompt(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, '')
    .slice(0, 120)
}

/** 字符 bigram 的 Jaccard 相似度，用于抓改写过的近似需求。 */
export function similarity(a, b) {
  if (!a || !b) return 0
  if (a === b) return 1
  const grams = (text) => {
    const set = new Set()
    for (let i = 0; i < text.length - 1; i++) set.add(text.slice(i, i + 2))
    return set
  }
  const ga = grams(a)
  const gb = grams(b)
  let shared = 0
  for (const g of ga) if (gb.has(g)) shared++
  return shared / (ga.size + gb.size - shared || 1)
}

/** 单条 item 打分，返回 {score, tier, reasons}。 */
export function scoreItem(item, seen = []) {
  const reasons = []
  let score = 50
  const add = (delta, reason) => {
    score += delta
    if (delta !== 0) reasons.push(`${delta > 0 ? '+' : ''}${delta} ${reason}`)
  }

  const status = item.verifier?.status
  if (status === 'accepted') add(25, '有明确接受信号')
  else if (status === 'implicit') add(8, '轮次正常结束')
  else if (status === 'corrected') add(-12, '后续被用户纠正')
  else if (status === 'unresolved') add(-25, '轮次被中断')
  else add(-8, '没有接受信号')
  if (item.verifier?.accepted === true) add(5, 'accepted=true')

  const rubric = item.rubric ?? []
  if (rubric.length >= 3) add(8, `${rubric.length} 条验收标准`)
  else if (rubric.length >= 1) add(3, '有验收标准')
  else add(-20, '没有验收标准')
  // 体检里标出的「完成」「OK」这类标准无法判分，筛选题目时也要扣分，
  // 否则 doctor 报了警告却照样能拿高分进成品。
  const vague = findVagueRubric(rubric)
  if (vague.length) add(-10 * vague.length, `${vague.length} 条笼统验收标准无法判分`)

  // 与 manifest / doctor / 质量报告同口径：纯展示管道或重定向不算可执行 check
  if (normalizeCheck(item.verifier?.check).command) add(10, '有可执行 check')
  if (item.verifier?.refined) add(10, 'rubric 经 LLM 精修')
  // 旧数据里这两个字段偶尔是字符串；直接用 .length 会把一段空话当成
  // 「有原稿/有上下文」加分。统一按数组判定，和 audit/refine 的守卫一致。
  if (Array.isArray(item.rubricRules) && item.rubricRules.length >= 1) add(4, '保留规则原稿')
  if (Array.isArray(item.context) && item.context.length >= 1) add(3, '有前置需求上下文')

  const calls = item.trajectory?.toolCallCount ?? 0
  if (calls >= 1 && calls <= 300) add(3, '轨迹规模适中')
  else if (calls > 1000) add(-5, '轨迹过长，重放成本高')

  const trace = item.traceQuality ?? (item.trajectory ? analyzeTrajectory(item) : null)
  if (typeof trace?.score === 'number') {
    if (trace.score >= 80) add(5, '参考轨迹干净')
    else if (trace.score < 60) add(-8, '参考轨迹有较多无效调用')
  }

  const prompt = String(item.prompt ?? '')
  if (prompt.length >= 15 && prompt.length <= 600) add(4, '需求描述完整')
  else if (prompt.length < 8) add(-15, '需求描述过短')
  // benchmark 的 prompt 应该能被新 agent 独立理解，口语碎片不适合
  const noise = (prompt.match(/[?？!！]|这个|那个|然后|嗯|吧|啊|呢|呀/gu) ?? []).length
  if (noise >= 4) add(-14, '对话口吻过重，缺少独立可读性')
  else if (noise >= 2) add(-7, '含较多口语词')
  if (prompt.length < 30) add(-5, '需求短于 30 字')

  const workspace = item.workspace ?? {}
  if (workspace.baseCommit) add(3, '绑定基线 commit')
  if (workspace.workspaceDir) add(3, '工作区已物化')
  const warnings = Array.isArray(item.warnings) ? item.warnings : []
  if (warnings.length === 0 && workspace.baseCommit) add(6, '无告警')
  else add(-Math.min(10, warnings.length * 2), `${warnings.length} 条告警`)

  const key = normalizePrompt(prompt)
  const duplicate = Boolean(key && seen.some(previous => similarity(previous, key) >= 0.75))
  if (duplicate) add(-35, '与已有需求高度相似')
  // 不在这里写 seen：只有最终入选的条目才该占住去重坑位。
  // 否则一条低分噪声条目会挡住后面质量更高、措辞相近的好条目。

  const validation = item.validation ?? {}
  if (item.verifier?.checkOriginal) add(3, 'check 命令已规范化')
  if (validation.check?.status === 'pass') add(8, 'check 在快照工作区通过')
  else if (validation.check?.status === 'fail' || validation.check?.status === 'error') add(-12, 'check 执行失败')
  if (validation.judge?.status === 'pass') add(10, 'judge 验证 rubric 通过')
  else if (validation.judge?.status === 'fail' || validation.judge?.status === 'error') add(-15, 'judge 验证 rubric 失败')

  if (item.rubricOriginal?.length && item.rubric?.length) add(5, 'rubric 已去除元数据噪音')

  if (item.review?.decision === '采纳') add(10, '人工复核采纳')
  else if (item.review?.decision === '拒绝') add(-40, '人工复核拒绝')
  let capped = Math.max(0, Math.min(100, score))
  if (typeof item.review?.score === 'number' && Number.isFinite(item.review.score)) {
    // 人工评分来自 Markdown 数字或网页输入框，可能是 150、500 这类越界值；
    // 混合后必须重新夹到 0-100，否则评分契约被破坏（tier 永远 A、排序失真）。
    // 权重是自动分 6 : 人工分 4，原文案写成「4:6」是反的。
    capped = Math.max(0, Math.min(100, Math.round(capped * 0.6 + item.review.score * 0.4)))
    reasons.push(`~人工评分 ${item.review.score} 已按 6:4 混入（自动:人工），并限制在 0-100`)
  }
  // 极短 prompt 无法独立理解，任何加分（含人工评分）都不该把它送进测评集。
  // 必须在人工评分混合之后再封顶：否则人工给 100 分能把 40 的上限抬到 64。
  if (prompt.trim().length < 12) {
    capped = Math.min(capped, 40)
    reasons.push('~prompt 过短，强制降到 40 分以下')
  }
  // rubric 里出现用户原话没有的版本号，多半是 LLM 把助手执行声明写成了验收标准，
  // judge 会据此检查一个 agent 无从得知的版本，属于真实缺陷。必须在 clamp 之后扣，
  // 否则原始分超过 100 时会被吸收掉；降到 B 档待人工核对，不直接丢弃。
  const drift = findVersionDrift(item, rubric)
  if (drift.length) {
    capped = Math.max(0, capped - 25)
    reasons.push(`-25 rubric 版本号未见用户原话（${drift.join('、')}），降至待核对`)
  }
  return {
    score: capped,
    tier: capped >= 80 ? 'A' : capped >= 65 ? 'B' : 'C',
    reasons,
    duplicate,
  }
}

/**
 * @returns {{selected: object[], rejected: object[], report: string, stats: object}}
 */
export function curateItems(items, { minScore = 65, dedup = true, distinguish = false, minStrongRate = 0.5 } = {}) {
  // 直接调 API 时没有 CLI 的 numberFlag 保护：NaN 会让所有条目都被淘汰，
  // 字符串 "80" 也会让比较变成 false。早失败比产出空集好排查。
  if (typeof minScore !== 'number' || !Number.isFinite(minScore) || minScore < 0 || minScore > 100) {
    throw new Error(`minScore 必须是 0–100 的数字，收到：${minScore}`)
  }
  // 可区分性筛查是可选的硬门槛：试点实测 80% 的高分题只是让用户复述需求，
  // 模型照着说一遍就满分，没有区分信号。开启后弱 rubric 直接淘汰，
  // 并把 strongRate 写进 quality 供报告查阅。
  const distinction = distinguish ? items.map(item => analyzeRubric(item)) : null
  const seen = []
  const selected = []
  const rejected = []
  for (const [index, item] of items.entries()) {
    const quality = scoreItem(item, dedup ? seen : [])
    if (distinction) {
      const d = distinction[index]
      quality.strongRate = d.strongRate
      quality.rubricVerdict = d.verdict
      // strongRate=null（没有真实验收条目）按 0 处理
      quality.distinguishable = (d.strongRate ?? 0) >= minStrongRate
    }
    const enriched = { ...item, quality }
    const passesDistinction = !distinction || quality.distinguishable
    if (quality.score >= minScore && !quality.duplicate && passesDistinction) {
      selected.push(enriched)
      // 只有入选条目才占住去重坑位，避免被淘汰的噪声条目挡住后面的好条目
      if (dedup) {
        const key = normalizePrompt(item.prompt)
        if (key) seen.push(key)
      }
    } else rejected.push(enriched)
  }
  selected.sort((a, b) => b.quality.score - a.quality.score)
  // 相对分级只在入选集内部做：A 前 25%、B 接下来 35%、C 其余，避免全员 A。
  // 若把淘汰条目也排进来，淘汰项分数必定低于入选项，C 等级会全部落在淘汰集，
  // 导致成品卡的等级分布永远看不到 C（与文档示例 A15/B20/C21 矛盾）。
  selected.forEach((item, index) => {
    const percentile = selected.length <= 1 ? 0 : index / selected.length
    item.quality.tier = percentile < 0.25 ? 'A' : percentile < 0.6 ? 'B' : 'C'
  })

  const counts = { A: 0, B: 0, C: 0 }
  for (const item of selected) counts[item.quality.tier]++
  const accepted = selected.filter(item => item.verifier?.status === 'accepted').length
  // 与 manifest / doctor 口径一致：只剩展示管道或重定向的 check 不算「可执行」
  const withCheck = selected.filter(item => normalizeCheck(item.verifier?.check).command).length
  const lines = [
    '# 测评集质量报告',
    '',
    `- 输入：${items.length} 条`,
    `- 入选：${selected.length} 条（阈值 ${minScore}）`,
    `- 等级：A ${counts.A} / B ${counts.B} / C ${counts.C}`,
    `- 带明确接受信号：${accepted}`,
    `- 带可执行 check：${withCheck}`,
    ...(distinction ? [
      `- 启用可区分性门槛：strongRate ≥ ${minStrongRate}`,
      `- 入选条目 rubric 判定：good ${selected.filter(item => item.quality.rubricVerdict === 'good').length} / 其他 ${selected.filter(item => item.quality.rubricVerdict !== 'good').length}`,
    ] : []),
    '',
    '## 入选明细',
    '',
    '| id | 分数 | 等级 | 需求 | 主要原因 |',
    '|---|---:|---|---|---|',
  ]
  for (const item of selected) {
    const prompt = String(item.prompt ?? '').replace(/\|/gu, '\\|').replace(/\r?\n/gu, ' ').slice(0, 70)
    // 原因里可能带 check 命令里的管道符，不转义会把表格列切乱
    const reasons = item.quality.reasons.slice(0, 4).join('；').replace(/\|/gu, '\\|').replace(/\r?\n/gu, ' ')
    lines.push(`| ${item.id} | ${item.quality.score} | ${item.quality.tier} | ${prompt} | ${reasons} |`)
  }
  lines.push('', '## 淘汰明细', '')
  for (const item of rejected) {
    const reasons = item.quality.reasons.filter(reason => reason.startsWith('-') || reason.startsWith('~')).join('；')
    const distinctionNote = distinction && item.quality.distinguishable === false
      ? `rubric 可区分性不足（strongRate=${item.quality.strongRate ?? 0}）` : ''
    lines.push(`- ${item.id}（${item.quality.score}）：${[reasons || '低于阈值', distinctionNote].filter(Boolean).join('；')}`)
  }
  return { selected, rejected, report: lines.join('\n') + '\n', stats: { total: items.length, selected: selected.length, counts } }
}
