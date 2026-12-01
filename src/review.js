/** 人工复核清单的生成与回写解析。 */

/** 生成带决策区的复核清单。 */
export function reviewText(items) {
  const refined = items.some(item => item.verifier?.refined)
  return [
    '# 待复核 item',
    '',
    `共 ${items.length} 条。${refined ? 'rubric 已由 LLM 精修，但发布前仍建议人工过一遍。' : 'rubric 由规则从对话抽取，建议发布前人工过一遍。'}`,
    '',
    '在每条的「人工决策」后填 `采纳` / `拒绝` / `待定`，可改评分、prompt 和 rubric；改动后运行 `apply-review` 回写。',
    '',
    ...items.flatMap(item => [
      `## ${item.id}`,
      '',
      `- 人工决策：${item.review?.decision ?? '待定'}`,
      `- 人工评分：${item.review?.score ?? ''}`,
      `- 来源：\`${item.source.sessionFile}\` turn ${item.source.turn}`,
      `- 完成状态：${item.verifier.status}${item.verifier.accepted ? `（接受信号：「${item.verifier.acceptanceMessage}」）` : ''}`,
      `- 验证命令：${item.verifier.check ? `\`${item.verifier.check}\`` : '无'}`,
      `- 改动文件：${item.gold.permanentPaths.length ? item.gold.permanentPaths.join(', ') : '（无永久文件改动）'}`,
      '',
      '**需求**',
      '',
      item.prompt,
      '',
      '**修改 prompt**（留空表示不改；填一行覆盖）',
      '',
      '> ',
      '',
      `**${refined && item.verifier?.refined ? '精修后的' : '自动抽取的'} rubric**`,
      '',
      ...item.rubric.map(r => `- ${r}`),
      '',
      '**修改 rubric**（留空表示不改；每行一条，缩进两格）',
      '',
      '>   - ',
      '',
      ...(item.warnings.length ? ['**警告**', '', ...item.warnings.map(w => `- ${w}`), ''] : []),
    ]),
  ].join('\n')
}

const DECISIONS = new Set(['采纳', '拒绝', '待定', 'accept', 'reject'])

/**
 * 解析复核清单里的人工决策。
 * @returns {Map<string, {decision?: string, score?: number, prompt?: string, rubric?: string[]}>}
 */
export function parseReview(markdown) {
  const result = new Map()
  let current = null
  let mode = null
  const flush = () => {
    if (!current) return
    if (current.promptBuffer !== undefined) {
      const text = current.promptBuffer.trim().replace(/^>\s?/u, '').trim()
      if (text) current.prompt = text
      delete current.promptBuffer
    }
    if (current.rubricLines?.length) {
      const lines = current.rubricLines
        .map(line => line.trim().replace(/^>\s*/u, '').replace(/^-\s*/u, '').trim())
        .filter(Boolean)
      if (lines.length) current.rubric = lines
    }
    delete current.rubricLines
    result.set(current.id, current)
    current = null
    mode = null
  }

  for (const raw of String(markdown ?? '').split(/\r?\n/u)) {
    const heading = /^##\s+(.+?)\s*$/u.exec(raw)
    if (heading) {
      flush()
      current = { id: heading[1].trim() }
      continue
    }
    if (!current) continue
    const decision = /^[-*]\s*人工决策[：:]\s*(\S+)/u.exec(raw)
    if (decision) {
      const value = decision[1].trim()
      if (DECISIONS.has(value)) current.decision = value === 'accept' ? '采纳' : value === 'reject' ? '拒绝' : value
      continue
    }
    // 旧正则只认 \d+：95.5 被静默截成 95、-5 直接丢掉，与网页端按
    // Number.isFinite(Number(score)) 接受的口径不一致。这里接受带符号的小数；
    // 越界值由 scoreItem 统一夹到 0-100。
    const score = /^[-*]\s*人工评分[：:]\s*(-?\d+(?:\.\d+)?)/u.exec(raw)
    if (score) {
      current.score = Number(score[1])
      continue
    }
    if (/修改\s*prompt/u.test(raw)) {
      mode = 'prompt'
      current.promptBuffer = ''
      continue
    }
    if (/修改\s*rubric/u.test(raw)) {
      mode = 'rubric'
      current.rubricLines = []
      continue
    }
    if (mode === 'prompt' && /^>\s?/u.test(raw)) {
      current.promptBuffer += raw.replace(/^>\s?/u, '') + '\n'
      continue
    }
    if (mode === 'rubric' && /^\s*(?:>\s*)?[-*]\s/u.test(raw)) {
      current.rubricLines.push(raw)
      continue
    }
    if (/^\*\*/u.test(raw)) mode = null
  }
  flush()
  return result
}

/** 把解析结果应用到 items。 */
export function applyReview(items, reviews, { dropRejected = false } = {}) {
  const applied = []
  const stats = { updated: 0, rejected: 0, dropped: 0 }
  for (const item of items) {
    const review = reviews.get(item.id)
    if (!review) {
      applied.push(item)
      continue
    }
    if (review.decision === '拒绝' && dropRejected) {
      stats.dropped++
      continue
    }
    const next = { ...item }
    if (review.prompt) next.prompt = review.prompt
    // 数组（含空数组）表示人工显式改过 rubric。旧写法用 ?.length，空数组被当成
    // 「没改」静默忽略——网页端想删掉全部验收标准时完全没效果，且不会报错。
    if (Array.isArray(review.rubric)) {
      // 和 polish / applyAudit 一样保留改前版本，供人工追溯；否则人工改完就没法
      // 知道原本的验收标准是什么，doctor 也无法区分「未清理」和「人工重写过」。
      next.rubricOriginal = item.rubricOriginal ?? item.rubric
      next.rubric = review.rubric
      // 人工改了 rubric 后，平行的 kinds 数组长度会失配，直接丢弃让下游按缺省处理
      if (Array.isArray(next.rubricKinds)) delete next.rubricKinds
    }
    next.review = {
      decision: review.decision ?? '待定',
      score: review.score ?? null,
      reviewedAt: new Date().toISOString(),
    }
    // 只要匹配上决策就会写入 review（decision/score 本身就是复核结果），
    // 旧写法只数 prompt/rubric 文本编辑，导致「只填了决策」的常见情况报成「更新 0」。
    stats.updated++
    if (review.decision === '拒绝') stats.rejected++
    applied.push(next)
  }
  return { items: applied, stats }
}
