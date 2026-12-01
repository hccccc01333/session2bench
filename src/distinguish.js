/**
 * rubric 可区分性筛查。
 *
 * 试点发现：很多题的 rubric 只是「复述用户说过什么」，模型照着说一遍就能满分，
 * 于是 judge 打分没有区分度。本模块用纯启发式（零 LLM、零网络、确定性）找出这类弱条目。
 *
 * 分类优先级：meta > strong > weak > neutral。
 * neutral 计入 substantive，但不计入 weak/strong。
 * 所有函数对畸形输入防御处理，且不修改传入的 item。
 */

/** 归一化：小写、去空白与标点/符号，仅用于 prompt 复述检测。 */
function normalize(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, '')
}

/** 元数据痕迹：提取过程产生的标签，不是用户真正的验收标准。 */
const META_PATTERN = /用户接受信号|执行声明|可执行验证|用户已接受|继续构建|助手声明|实现说明|验证命令|测试命令|完成状态/u

/** 具体数值 + 单位：≤ 22.5、10分钟、15%、1px、3,386 组。 */
const NUM_UNIT = /\d+(?:[.,]\d+)*\s*(?:%|％|px|像素|秒|分钟|小时|天|周|个|次|组|行|列|条|项|元|金币|米|ms|kb|mb|gb|分|人|层|页|步|级|档)/iu
/** 具体数值 + 比较/范围：≤ 22.5、>= 3 次、P0/P1 为 0、0-4 分钟。 */
const NUM_COMPARE = /(?:≤|≥|<=|>=|<|>|=|＝)\s*\d+(?:[.,]\d+)*/u
const NUM_BE = /为\s*\d+(?:[.,]\d+)*/u
const NUM_RANGE = /\d+(?:[.,]\d+)*\s*(?:-|~|～|—|至|到)\s*\d+(?:[.,]\d+)*/u

/** 明确的文件路径或代码标识符。 */
const FILE_PATH = /(?:\.(?:py|js|ts|tsx|jsx|json|md|mjs|cjs|css|html|ya?ml)\b|\b(?:api|src|test|tests|docs)\/|\/api\/)/iu
const CODE_ID = /(?:\bAPI\b|\bpath\b|\bid\b|\bJSON\b|\bURL\b|\bHTTP\b|\bnpm\b|\bpytest\b|函数|接口|字段|端点)/iu

/** 明确的 output 格式/结构要求。 */
const FORMAT = /(?:JSON|表格|散点图|柱状图|折线图|列表|左\s*\/\s*右|上\s*\/\s*下|上中下|左右|上下|一塔|二塔|高地)/iu

/** 可验证的动作结果；只有搭配具体对象才算 strong。 */
const ACTION = /(?:改成|替换为|补上去|补上|暴露出来|去掉|删除|换成|移除|加上)/u
/** 引号、拉丁词或上面的具体特征，视为「具体对象」的信号。 */
const QUOTE = /[「『“"”』」']/u
const LATIN_WORD = /[a-z]{2,}/iu

/** 只有泛化动词，没有具体验收对象。 */
const VAGUE_ACTION = /(?:接着做|继续|处理一下|优化|看看|改改|补充|补上去|搞)/u
/** 纯口语/情绪表达。 */
const SPOKEN = /(?:懂吗|懂了|为什么|求你了|好不好|啊|呃|丑|好看)/u

/** 是否有「具体数值 + 单位/比较/范围」。 */
function hasNumberConstraint(text) {
  return NUM_UNIT.test(text) || NUM_COMPARE.test(text) || NUM_BE.test(text) || NUM_RANGE.test(text)
}

/** 动作是否搭配了具体对象：数值、路径、标识符、结构或引号/专有名词。 */
function hasConcreteObject(text) {
  return hasNumberConstraint(text)
    || FILE_PATH.test(text)
    || CODE_ID.test(text)
    || FORMAT.test(text)
    || QUOTE.test(text)
    || LATIN_WORD.test(text)
}

/** 命中 strong 时返回原因，否则返回 null。 */
function strongReason(text) {
  if (hasNumberConstraint(text)) return '含具体数值与单位/比较/范围'
  if (FILE_PATH.test(text)) return '含明确文件路径'
  if (CODE_ID.test(text)) return '含代码标识符'
  if (FORMAT.test(text)) return '含明确输出格式/结构要求'
  if (ACTION.test(text) && hasConcreteObject(text)) return '含可验证动作结果与具体对象'
  return null
}

/**
 * 前 12 字与 prompt 的高度重合度：在 prompt 上滑窗取最佳逐字匹配率。
 * 只在 >= 0.9 时才认为是同一段话，配合「无 strong 特征」限制，避免误杀精简版 rubric。
 */
function headOverlap(head, promptNorm) {
  let best = 0
  for (let i = 0; i + head.length <= promptNorm.length; i++) {
    let same = 0
    for (let j = 0; j < head.length; j++) if (promptNorm[i + j] === head[j]) same++
    if (same > best) best = same
  }
  return best / head.length >= 0.9
}

/** 是否几乎逐字复述 prompt。 */
function isRestatement(text, norm, promptNorm) {
  if (norm.length < 8) return false
  if (promptNorm.includes(norm)) return true
  return norm.length >= 12 && headOverlap(norm.slice(0, 12), promptNorm)
}

/** 命中 weak 时返回原因，否则返回 null。调用前已排除 strong。 */
function weakReason(text, norm, promptNorm) {
  if (isRestatement(text, norm, promptNorm)) return '是 prompt 的直接复述，照念即可得分'
  if (VAGUE_ACTION.test(text) && !hasConcreteObject(text)) return '只有泛化动词，没有具体验收对象'
  if (SPOKEN.test(text)) return '纯口语/情绪表达，不构成验收标准'
  if (norm.length < 12) return '条目过短（少于 12 字）且无具体约束'
  return null
}

/** 百分比格式化，供 filter 的 reason 与报告复用。 */
function pct(value) {
  if (value === null || value === undefined) return '-'
  return `${(value * 100).toFixed(1)}%`
}

/**
 * 分析单道题的 rubric 可区分性。
 * 输入 item: { id?, prompt, rubric: string[], rubricRules?, rubricMeta? }。
 * 返回的 weakItems.index 是 0 基数组下标，可直接用于 item.rubric[index]。
 */
export function analyzeRubric(item) {
  const source = item && typeof item === 'object' ? item : {}
  const rubric = Array.isArray(source.rubric) ? source.rubric : []
  const promptNorm = normalize(source.prompt)

  let meta = 0
  let strong = 0
  let weak = 0
  const weakItems = []

  for (let index = 0; index < rubric.length; index++) {
    const raw = rubric[index]
    const text = typeof raw === 'string' ? raw : String(raw ?? '')
    // 优先级 1：提取痕迹不是验收标准
    if (META_PATTERN.test(text)) {
      meta++
      continue
    }
    // 优先级 2：具体约束；strong 优先于 weak
    if (strongReason(text)) {
      strong++
      continue
    }
    // 优先级 3：复述型/泛化型
    const norm = normalize(text)
    const reason = weakReason(text, norm, promptNorm)
    if (reason) {
      weak++
      weakItems.push({ index, rule: text, reason })
    }
    // 其余为 neutral：计入 substantive，但不计入 weak/strong
  }

  const total = rubric.length
  const substantive = total - meta
  const weakRate = substantive === 0 ? null : weak / substantive
  const strongRate = substantive === 0 ? null : strong / substantive

  let verdict = 'mixed'
  if (substantive === 0) verdict = 'empty'
  else if (weakRate >= 0.6) verdict = 'weak'
  else if (strongRate >= 0.6) verdict = 'good'

  return {
    id: source.id,
    total,
    substantive,
    weak,
    strong,
    meta,
    weakRate,
    strongRate,
    weakItems,
    verdict,
  }
}

/** 便捷布尔：只有 good 才算「有区分度」。 */
export function distinguishes(item) {
  return analyzeRubric(item).verdict === 'good'
}

/**
 * 按 strongRate 过滤。kept 保持输入顺序，每条 removed 给出明确原因。
 * options: { minStrongRate = 0.5, dropEmpty = true }。
 * verdict 为 empty 时完全由 dropEmpty 决定：false 表示保留空 rubric item。
 */
export function filterDistinguishable(items, options = {}) {
  const list = Array.isArray(items) ? items : []
  const opts = options && typeof options === 'object' ? options : {}
  const minStrongRate = Number.isFinite(opts.minStrongRate) ? opts.minStrongRate : 0.5
  const dropEmpty = opts.dropEmpty !== false
  const kept = []
  const removed = []

  for (const item of list) {
    const analysis = analyzeRubric(item)
    if (analysis.verdict === 'empty') {
      if (dropEmpty) removed.push({ item, reason: '没有真实验收条目' })
      else kept.push(item)
      continue
    }
    // substantive > 0 时 strongRate 不会是 null；保险起见按 0 处理
    const rate = analysis.strongRate === null ? 0 : analysis.strongRate
    if (rate < minStrongRate) {
      removed.push({ item, reason: `strongRate ${pct(rate)} 低于阈值 ${pct(minStrongRate)}` })
    } else {
      kept.push(item)
    }
  }

  return {
    kept,
    removed,
    stats: { total: list.length, kept: kept.length, removed: removed.length },
  }
}

/** Markdown 表格单元格：转义竖线并把换行压成空格。 */
function cell(value) {
  return String(value ?? '').replace(/\|/gu, '\\|').replace(/\r?\n/gu, ' ')
}

/** 弱条目判定规则说明，作为报告的固定段落。 */
const RULE_LINES = [
  '按优先级 meta > strong > weak > neutral 分类，neutral 计入 substantive 但不计入 weak/strong：',
  '1. meta：含「用户接受信号 / 执行声明 / 可执行验证 / 用户已接受 / 继续构建」等提取过程痕迹，不是验收标准；',
  '2. strong：具体数值 + 单位/比较/范围（≤ 22.5、>= 3 次、10分钟、15%、P0/P1 为 0、1px、3,386 组），或文件路径/代码标识符（.py/.js/.json/api/、API/函数/接口/字段/path/id），或输出格式结构（JSON/表格/散点图/列表/左-右/上-下），或可验证动作结果（改成/替换为/补上/暴露出来/去掉 + 具体对象）；',
  '3. weak：prompt 的直接复述（归一化后是子串或前 12 字高度重合）、只有泛化动词无具体对象（接着做/继续/处理一下/优化/看看/改改/补充/补上去/搞）、纯口语情绪（懂吗/为什么/求你了/啊/呃/丑/好看）、或长度少于 12 字且无 strong 特征；',
  '4. neutral：以上都不满足的描述性条目。',
  '',
  '注意：strong 优先于 weak；只有几乎逐字重复且无任何 strong 特征时才判复述型 weak，避免误杀 prompt 的精简版 rubric。',
]

/** results: analyzeRubric() 的结果数组，生成 Markdown 报告。 */
export function distinguishReport(results) {
  const list = Array.isArray(results) ? results : []
  const counts = { good: 0, mixed: 0, weak: 0, empty: 0 }
  for (const result of list) {
    const verdict = result && typeof result === 'object' ? result.verdict : null
    if (verdict !== null && verdict in counts) counts[verdict]++
  }

  const lines = [
    '# rubric 可区分性报告',
    '',
    `- 总数：${list.length}`,
    `- good：${counts.good}`,
    `- mixed：${counts.mixed}`,
    `- weak：${counts.weak}`,
    `- empty：${counts.empty}`,
    '',
  ]

  if (list.length === 0) {
    lines.push('暂无数据：没有可统计的 rubric 分析结果。', '')
  } else {
    const rows = []
    for (const result of list) {
      const weakItems = result && Array.isArray(result.weakItems) ? result.weakItems : []
      for (const weak of weakItems) {
        if (!weak || typeof weak !== 'object') continue
        rows.push({
          id: cell(result.id ?? ''),
          index: Number.isInteger(weak.index) ? weak.index + 1 : '',
          rule: cell(weak.rule),
          reason: cell(weak.reason),
          weakRate: Number.isFinite(result.weakRate) ? result.weakRate : 0,
        })
      }
    }
    rows.sort((a, b) => b.weakRate - a.weakRate)
    lines.push('## 弱条目 TOP10', '')
    if (rows.length === 0) {
      lines.push('没有发现弱条目。', '')
    } else {
      lines.push('| ID | 条目 # | 条目 | 原因 |')
      lines.push('| --- | --- | --- | --- |')
      for (const row of rows.slice(0, 10)) {
        lines.push(`| ${row.id} | #${row.index} | ${row.rule} | ${row.reason} |`)
      }
      lines.push('')
    }
  }

  lines.push('## 弱条目判定规则', '')
  lines.push(...RULE_LINES)
  lines.push('')
  return lines.join('\n')
}
