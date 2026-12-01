/**
 * 清理 rubric 里的非验收性内容。
 *
 * 从会话自动抽出来的 rubric 常混入三类噪音：
 * - 「用户接受信号：可以」——这是元数据，不是待办；
 * - 「执行声明：我已经加上了……」——助手的自我陈述，不是用户要求；
 * - 「可执行验证：pytest …」——验证手段属于 expected.check。
 *
 * LLM 精修后这些噪音会换个说法重新出现（「用户接受信号为继续，完成状态 accepted」），
 * 而且常和真实需求挤在同一行。所以这里先按分句切开，逐句判断，只丢元数据分句，
 * 保住同一行里的真实需求。
 */

/** 整行都是元数据时的快速判据。 */
const LINE_PATTERNS = {
  acceptance: /^(?:(?:用户|会话|对话|本轮验收)?(?:中)?(?:的)?用户?)?接受信号|^用户明确(?:接受|确认|反馈)/u,
  execution: /^执行声明[：:]|^助手声明[：:]|^实现说明[：:]/u,
  verification: /^可执行验证[：:]|^验证命令[：:]|^测试命令[：:]/u,
}

/** 分句级元数据判据：这些分句讲的是会话状态，不是待办。 */
const CLAUSE_META = {
  // 分句里讲「用户已接受/确认」「验收时以 X 作为信号」都是会话状态，不是待办。
  // 必须带「已/已经」过去式或「验收时以…作为…信号/依据」，避免误删「用户确认后再提交」这类真实需求。
  acceptance: /(?:接受信号|完成状态|状态为\s*accepted|视为(?:用户)?(?:明确)?接受|用户回复[「"'].*[」"']?即视为接受|(?:用户|助手|会话|本轮|模型)(?:已|已经)(?:接受|确认|认可|满意|通过)|验收时以[^。；;]{0,60}(?:作为|视为)[^。；;]{0,40}(?:信号|依据))/u,
  // 「执行 python -m pytest …」「运行 npm run build …」——不管有没有反引号
  verification: /^(?:执行|运行)\s+(?:\S+\s+){0,3}(?:python|npm|pnpm|pytest|go|cargo|make|dotnet|mvn|gradle|bash|sh|pwsh|node)\b/u,
}

/** 分句开头的元数据前缀，剥掉后剩下的才是真实需求。 */
const CLAUSE_PREFIX = /^(?:执行声明|助手声明|实现说明)[^，,；。]{0,80}[，,]\s*/u
// 接受状态也常和真实需求用逗号挤在同一个分句里（「用户接受信号为继续，交付说明必须…」）。
// 旧实现只按顿号/分号切句，整句会被判成 acceptance 一起丢掉，真实需求随之消失。
// 这里只剥「用户接受信号为…」「完成状态为…」「用户已确认…」这类明确的元数据前缀；
// 只认「用户接受信号为…」「完成状态为…」这两个明确的元数据标签；
// 「用户已接受…」不加进来，因为其后常跟「并说明…」这类同属元数据的延续，
// 剥前缀反而会把「并说明当前正在打包」误当成真实需求留下。
const ACCEPTANCE_PREFIX = /^(?:用户接受信号|完成状态)(?:为|：|:)?[^，,；。]{0,60}[，,]\s*/u

/** 按中文标点切分，保留分隔符以便还原。 */
function splitClauses(line) {
  return String(line).split(/(?<=[。；;!?！？])/u).map(part => part.trim()).filter(Boolean)
}

/** 判断单个分句属于哪类元数据（可多类，取第一个命中）。 */
function classifyClause(clause) {
  if (LINE_PATTERNS.acceptance.test(clause) || CLAUSE_META.acceptance.test(clause)) return 'acceptance'
  if (LINE_PATTERNS.execution.test(clause) || CLAUSE_PREFIX.test(clause)) return 'execution'
  if (LINE_PATTERNS.verification.test(clause) || CLAUSE_META.verification.test(clause)) return 'verification'
  return null
}

/**
 * 把 rubric 拆成真正的需求与元数据。
 * 整行元数据直接丢；混合行只丢元数据分句，保留剩余需求。
 */
export function cleanRubric(rubric = []) {
  // JSONL 里 rubric 偶尔是字符串或 null（人工编辑、旧版本数据）；直接 .entries()
  // 会让 polish / doctor / YAML 导出整批崩掉。按空数组处理，让体检给出警告即可。
  if (!Array.isArray(rubric)) return { rubric: [], keptIndices: [], meta: { acceptance: [], execution: [], verification: [] }, changed: false, fallback: false }
  const keep = []
  const keptIndices = []
  const meta = { acceptance: [], execution: [], verification: [] }
  for (const [index, raw] of rubric.entries()) {
    const line = String(raw ?? '').trim()
    if (!line) continue

    // 旧式「执行声明：…」「可执行验证：…」整行都是元数据，直接丢
    if (/^(?:执行声明|助手声明|实现说明|可执行验证|验证命令|测试命令)[：:]/u.test(line)) {
      const kind = /验证|命令/.test(line.slice(0, 12)) ? 'verification' : 'execution'
      meta[kind].push(line)
      continue
    }

    // 按分句清理：即使整行以「用户接受信号」开头，后面的真实需求也要保住
    const clauses = splitClauses(line)
    const kept = []
    for (const originalClause of clauses) {
      let clause = originalClause
      // 元数据出现在逗号之后时（「修复缓存，用户已确认通过」），整句会被判成
      // acceptance 一起丢掉，前面的真实需求随之消失。先按逗号拆开，只丢命中的子片段。
      if (classifyClause(clause) && clause.includes('，') && !classifyClause(clause.split('，')[0])) {
        // 第一段不是元数据时才拆：「用户已接受，并说明当前正在打包…」的第一段
        // 是元数据，其后的「并说明…」也属于会话状态，仍应整句丢弃。
        const pieces = clause.split('，').map(piece => piece.trim()).filter(Boolean)
        for (const piece of pieces) {
          const kind = classifyClause(piece)
          if (kind) meta[kind].push(piece)
        }
        const keptPieces = pieces.filter(piece => !classifyClause(piece))
        if (!keptPieces.length) continue
        clause = keptPieces.join('，')
      }
      const prefix = CLAUSE_PREFIX.exec(clause) ?? ACCEPTANCE_PREFIX.exec(clause)
      if (prefix) {
        meta[CLAUSE_PREFIX.test(clause) ? 'execution' : 'acceptance'].push(prefix[0])
        clause = clause.slice(prefix[0].length)
        if (!clause.trim()) continue
      }
      const kind = classifyClause(clause)
      if (kind) meta[kind].push(originalClause)
      else kept.push(clause)
    }
    if (kept.length) {
      keep.push(kept.join(''))
      keptIndices.push(index)
    }
  }

  // 极端情况下不要清空 rubric，否则这条 item 没法判分
  if (!keep.length && rubric.length) {
    return { rubric: [...rubric], keptIndices: rubric.map((_, i) => i), meta, changed: false, fallback: true }
  }
  return {
    rubric: keep,
    keptIndices,
    meta,
    changed: keep.length !== rubric.length || keep.some((line, index) => line !== rubric[index]),
    fallback: false,
  }
}

/** 按保留下来的下标裁切 rubricKinds，保持与 rubric 一一对应。 */
export function alignRubricKinds(rubricKinds, keptIndices, fallbackLength) {
  if (!Array.isArray(rubricKinds)) return undefined
  const indices = Array.isArray(keptIndices) && keptIndices.length ? keptIndices : Array.from({ length: fallbackLength }, (_, i) => i)
  return indices.map(i => rubricKinds[i] ?? 'requirement')
}

/** 清理单条 item，保留原始 rubric 供核对。 */
export function polishItem(item) {
  const cleaned = cleanRubric(item.rubric ?? [])
  const kindsStale = Array.isArray(item.rubricKinds) && item.rubricKinds.length !== cleaned.rubric.length
  // 即使 rubric 已经干净（例如上一轮 polish 过），只要 kinds 长度失配也要修
  if (!cleaned.changed && !kindsStale) return item
  return {
    ...item,
    rubricOriginal: item.rubricOriginal ?? item.rubric,
    rubric: cleaned.rubric,
    rubricKinds: alignRubricKinds(item.rubricKinds, cleaned.keptIndices, cleaned.rubric.length),
    rubricMeta: cleaned.meta,
  }
}

/** 批量清理。 */
export function polishItems(items) {
  return items.map(polishItem)
}

/** 清理报告。 */
export function polishReport(items) {
  const changed = items.filter(item => item.rubricOriginal)
  const removed = changed.reduce((sum, item) => {
    const meta = item.rubricMeta ?? {}
    return sum + (meta.acceptance?.length ?? 0) + (meta.execution?.length ?? 0) + (meta.verification?.length ?? 0)
  }, 0)
  const lines = [
    '# Rubric 清理报告',
    '',
    `- 条目：${items.length}`,
    `- 被清理：${changed.length}`,
    `- 移除的元数据分句：${removed}`,
    '',
    '## 清理明细',
    '',
  ]
  for (const item of changed) {
    const meta = item.rubricMeta ?? {}
    lines.push(`- ${item.id}：移除 接受信号 ${meta.acceptance?.length ?? 0} / 执行声明 ${meta.execution?.length ?? 0} / 验证命令 ${meta.verification?.length ?? 0}`)
  }
  return lines.join('\n') + '\n'
}
