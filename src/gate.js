/**
 * 质量门禁（release gate）与质量画像。
 *
 * 只汇总已有证据：doctor / verify / gradeAudit / judgeAgreement / runs / split / manifest，
 * 不重跑 LLM、不重跑 check，也不修改任何输入对象。
 * 六维按固定顺序给出 PASS / WARN / FAIL：FAIL 阻断发布（NO-GO），WARN 只提示不阻断。
 * 分母为 0（没有可评估样本）时指标记为 null，按「缺失」处理为 WARN，不能算成 0 触发 FAIL。
 */

import { judgeAgreement } from './validate.js'
import { summarizeRuns } from './reliability.js'

/** 六维的 key / name / 顺序固定，CLI 与报告都依赖它。 */
const DIMENSIONS = [
  { key: 'fidelity', name: '转化保真度' },
  { key: 'grader', name: '判分器可靠性' },
  { key: 'discrimination', name: '区分度' },
  { key: 'judge', name: '裁判可靠性' },
  { key: 'contamination', name: '去污染与安全' },
  { key: 'reproducibility', name: '可复现性' },
]

const DEFAULTS = {
  fidelityRubricAnchorMin: 0.8,
  fidelityGoldMin: 0.7,
  graderReliableMin: 0.8,
  checkPassMin: 0.8,
  judgeAgreeMin: 0.8,
  // options 可覆盖：给出人工 kappa 时低于此值也算 FAIL；默认只提示可比样本的一致率。
  judgeKappaMin: 0.6,
  discriminationMin: 0.6,
  // 工具执行口径专用：agent 确定性，同题多次结果一样，改用跨题难度分布。
  // 区分裕度 = min(通过比例, 1-通过比例)，全过/全不过为 0；低于此值判区分度不足。
  agentSpreadMin: 0.2,
  // 样本太少的 pass rate 不足以判定区分度；低于此数只提示样本不足。
  discriminationMinItems: 3,
  // 默认不允许任何 error / 泄漏；调高后可容忍一定数量。
  contaminationMax: 0,
}

/** 只接受有限数字作为阈值，NaN / 字符串等非法值退回默认。 */
function threshold(options, key) {
  const value = options?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : DEFAULTS[key]
}

/** 比例格式化：null 显示「缺失」，否则保留一位小数。 */
function pct(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '缺失'
  return `${(value * 100).toFixed(1)}%`
}

/** 分母为 0 时返回 null（缺失）而不是 0，避免空数据集被误判 FAIL。 */
function ratio(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : null
}

/** 总体标准差；空样本返回 null。 */
function stddev(values) {
  if (!values.length) return null
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length
  return Math.sqrt(variance)
}

/** item 上是否带 rubric 忠实度审计证据（applyAudit 写 rubricAudit）。 */
function hasAuditEvidence(item) {
  if (!item || typeof item !== 'object') return false
  return Boolean(item.rubricAudit || item.audit || item.rubricFidelity || item.auditResult
    || (Array.isArray(item.audits) && item.audits.length > 0))
}

/**
 * 把外部证据（runs / gradeAudit）与受评 item 按 id 对齐。
 * 门禁同时收到 items 与这些记录，但此前从不核对——拿 A 批题的 run 去评 B 批题
 * 会静默算出一个看似可信的区分度。这里显式拆出匹配/串批/未覆盖三部分。
 * items 为空时无法核对，全部按匹配处理（向后兼容独立使用）。
 */
function alignById(items, records) {
  const list = Array.isArray(items) ? items : []
  const recs = Array.isArray(records) ? records : []
  if (!list.length) return { matched: recs, orphans: [], uncovered: [], crossCheck: false }
  const ids = new Set(list.map(item => item?.id).filter(Boolean))
  const matched = []
  const orphans = []
  const seen = new Set()
  for (const record of recs) {
    const id = record?.id
    if (id && ids.has(id)) {
      matched.push(record)
      seen.add(id)
    } else orphans.push(record)
  }
  const uncovered = list.filter(item => item?.id && !seen.has(item.id))
  return { matched, orphans, uncovered, crossCheck: true }
}

function make(key, status, metrics, detail) {
  const meta = DIMENSIONS.find(d => d.key === key)
  return { key, name: meta.name, status, metrics, detail }
}

/**
 * 把 run-agent 的执行记录归一化成 alignById 期望的分组结构。
 * run-agent 输出可能是扁平数组（[{id, success, finalCheck}]，每题一次），
 * 也可能是多次执行的分组（[{id, runs:[...]}]）；两者都折算成 {id, runs:[bool]}。
 * 注意：只认 success / finalCheck.status，不碰 trial 的文本作答 pass——口径必须纯粹。
 */
function normalizeAgentRuns(agentRuns) {
  const list = Array.isArray(agentRuns) ? agentRuns : []
  const byId = new Map()
  for (const record of list) {
    const id = record?.id
    if (!id) continue
    let values
    if (Array.isArray(record.runs)) {
      values = record.runs
    } else {
      const ok = typeof record.success === 'boolean'
        ? record.success
        : (record.finalCheck?.status === 'pass' ? true
          : (record.finalCheck?.status ? false : null))
      values = ok === null ? [] : [ok]
    }
    const bools = values.map(v => {
      if (typeof v === 'boolean') return v
      if (v && typeof v === 'object') {
        if (typeof v.success === 'boolean') return v.success
        if (v.finalCheck?.status) return v.finalCheck.status === 'pass'
        if (v.status) return v.status === 'pass'
      }
      return null
    }).filter(v => v !== null)
    if (!bools.length) continue
    if (!byId.has(id)) byId.set(id, [])
    byId.get(id).push(...bools)
  }
  return [...byId.entries()].map(([id, runs]) => ({ id, runs }))
}

/** 1. 转化保真度：rubric 原稿锚点 + gold 快照覆盖，审计证据缺失只提示。 */
function evalFidelity(items, t) {
  const list = Array.isArray(items) ? items : []
  const anchored = list.filter(item =>
    (Array.isArray(item?.rubricRules) && item.rubricRules.length > 0) || Boolean(item?.rubricMeta)
  ).length
  const withGold = list.filter(item => {
    const after = item?.after
    const hasAfter = Boolean(after && typeof after === 'object' && !Array.isArray(after) && Object.keys(after).length > 0)
    const paths = item?.gold?.permanentPaths
    const hasPaths = Array.isArray(paths) && paths.length > 0
    return hasAfter || hasPaths
  }).length
  const audited = list.filter(hasAuditEvidence).length
  const metrics = {
    rubricAnchorRate: ratio(anchored, list.length),
    goldCoverage: ratio(withGold, list.length),
    auditCoverage: ratio(audited, list.length),
  }

  const bad = []
  if (metrics.rubricAnchorRate !== null && metrics.rubricAnchorRate < t.fidelityRubricAnchorMin) {
    bad.push(`rubric 锚点率 ${pct(metrics.rubricAnchorRate)} < ${pct(t.fidelityRubricAnchorMin)}`)
  }
  if (metrics.goldCoverage !== null && metrics.goldCoverage < t.fidelityGoldMin) {
    bad.push(`gold 覆盖率 ${pct(metrics.goldCoverage)} < ${pct(t.fidelityGoldMin)}`)
  }
  if (bad.length) return make('fidelity', 'FAIL', metrics, `转化保真度不达标：${bad.join('；')}`)

  if (metrics.rubricAnchorRate === null || metrics.goldCoverage === null) {
    return make('fidelity', 'WARN', metrics, '未实测：没有 item，rubric 锚点率与 gold 覆盖率无法计算')
  }
  if (!metrics.auditCoverage) {
    return make('fidelity', 'WARN', metrics, '缺报告：没有 rubric 忠实度审计证据，无法核对 unsupported 率')
  }
  const near = []
  if (metrics.rubricAnchorRate < t.fidelityRubricAnchorMin + 0.05) near.push('rubric 锚点率')
  if (metrics.goldCoverage < t.fidelityGoldMin + 0.05) near.push('gold 覆盖率')
  if (near.length) {
    return make('fidelity', 'WARN', metrics, `${near.join('、')}接近阈值（+0.05 内），建议补齐规则原稿与 gold 快照`)
  }
  return make('fidelity', 'PASS', metrics,
    `rubric 锚点率 ${pct(metrics.rubricAnchorRate)}、gold 覆盖率 ${pct(metrics.goldCoverage)} 均达标`)
}

/** 2. 判分器可靠性：gold 态 check 通过率（有 validation 才算分母）+ 审计可靠率。 */
function evalGrader(items, gradeAudit, t) {
  const list = Array.isArray(items) ? items : []
  const validated = list.filter(item => item?.validation?.check && typeof item.validation.check === 'object')
  const passed = validated.filter(item => item.validation.check.status === 'pass').length
  const aligned = alignById(items, gradeAudit)
  const records = aligned.matched
  const orphanAudit = aligned.orphans.length
  const decidable = records.filter(record => ['reliable', 'false-positive', 'false-negative'].includes(record?.verdict))
  const reliable = decidable.filter(record => record?.verdict === 'reliable').length
  const metrics = {
    checkPassRate: ratio(passed, validated.length),
    reliableRate: ratio(reliable, decidable.length),
    checkSamples: validated.length,
    auditDecidable: decidable.length,
    orphanAudit,
  }

  const bad = []
  if (orphanAudit > 0) {
    bad.push(`判分器审计串批：${orphanAudit} 条记录不属于本批 item`)
  }
  if (metrics.checkPassRate !== null && metrics.checkPassRate < t.checkPassMin) {
    bad.push(`gold 态 check 通过率 ${pct(metrics.checkPassRate)} < ${pct(t.checkPassMin)}`)
  }
  if (metrics.reliableRate !== null && metrics.reliableRate < t.graderReliableMin) {
    bad.push(`判分器可靠率 ${pct(metrics.reliableRate)} < ${pct(t.graderReliableMin)}`)
  }
  if (bad.length) return make('grader', 'FAIL', metrics, `判分器不可靠：${bad.join('；')}`)
  if (metrics.checkPassRate === null && metrics.reliableRate === null) {
    return make('grader', 'WARN', metrics, '未实测：没有 validate / gradeAudit 证据，判分器可靠性无法评估')
  }
  return make('grader', 'PASS', metrics,
    `gold 态 check 通过率 ${pct(metrics.checkPassRate)}，判分器可靠率 ${pct(metrics.reliableRate)}`)
}

/** 3. 区分度：每题 pass rate 的离散程度与落在 (0,1) 的题比例。 */
function evalDiscrimination(items, runs, t, basis = '文本作答') {
  const aligned = alignById(items, runs)
  const groups = aligned.matched
  const rates = []
  for (const group of groups) {
    // 复用 reliability 的归一化：bool / {success} / {status} 都按同一口径折算。
    const rate = summarizeRuns(group?.runs).rate
    if (rate !== null) rates.push(rate)
  }
  const informative = rates.filter(rate => rate > 0 && rate < 1).length
  // 工具执行是确定性的：同一题跑 N 次几乎必然全相同或全不同，
  // 「每题 rate 落在 (0,1)」这条文本口径判据对 agent 永远为 0，必须换成跨题难度分布。
  const passedItems = rates.filter(rate => rate > 0).length
  const passProportion = ratio(passedItems, rates.length)
  // 区分裕度：全过/全不过时为 0（题集太简单或太难，区分不了），越接近 0.5 越能拉开差距。
  const spreadMargin = passProportion === null ? null : Math.min(passProportion, 1 - passProportion)
  const isAgent = basis === '工具执行'
  const metrics = {
    basis,
    passRateSpread: stddev(rates),
    passRateRange: rates.length ? Math.max(...rates) - Math.min(...rates) : null,
    informativeRate: ratio(informative, rates.length),
    passProportion,
    spreadMargin,
    measuredItems: rates.length,
    orphanRuns: aligned.orphans.length,
    uncoveredItems: aligned.uncovered.length,
  }
  const prefix = `[${basis}]`
  const runCount = Array.isArray(runs) ? runs.length : 0
  // 证据串批：给了 runs 却没有一条属于本批 item，算出来的区分度毫无意义。
  if (aligned.crossCheck && runCount > 0 && groups.length === 0) {
    return make('discrimination', 'FAIL', metrics,
      `${prefix} 证据串批：${runCount} 条 run 没有一条属于本批 ${Array.isArray(items) ? items.length : 0} 条 item，区分度结论不可信`)
  }
  if (!rates.length) {
    return make('discrimination', 'WARN', metrics, `${prefix} 未实测：没有运行记录，区分度无法评估`)
  }
  // 样本太少时不能下「区分度不足」的结论：那是「没测够」，不是「测出来差」。
  if (aligned.crossCheck && rates.length < t.discriminationMinItems) {
    return make('discrimination', 'WARN', metrics,
      `${prefix} 样本不足：本批只有 ${rates.length} 条 item 有 run（需 ≥${t.discriminationMinItems}），区分度结论不可靠`)
  }
  if (isAgent) {
    // 工具执行：看题集难度分布，而不是同题的重复波动。
    // 浮点容差：0.8 的补数会算成 0.19999999999999996，边界值不应误判。
    if (metrics.spreadMargin !== null && metrics.spreadMargin < t.agentSpreadMin - 1e-9) {
      return make('discrimination', 'FAIL', metrics,
        `${prefix} 区分度不足：题集通过比例 ${pct(metrics.passProportion)} 过于极端（全过或全不过），区分裕度 ${Number(metrics.spreadMargin).toFixed(3)} < ${t.agentSpreadMin}`)
    }
  } else if (metrics.informativeRate !== null && metrics.informativeRate < t.discriminationMin) {
    return make('discrimination', 'FAIL', metrics,
      `${prefix} 区分度不足：informativeRate ${pct(metrics.informativeRate)} < ${pct(t.discriminationMin)}（pass rate 全为 0 或 1）`)
  }
  const partial = []
  if (aligned.orphans.length) partial.push(`${aligned.orphans.length} 条 run 属于别的题，已忽略`)
  if (aligned.uncovered.length) partial.push(`${aligned.uncovered.length} 条 item 没有 run`)
  if (partial.length) {
    return make('discrimination', 'WARN', metrics,
      `${prefix} 证据不齐：${partial.join('；')}；区分度仅基于本批 ${rates.length} 条 item`)
  }
  if (isAgent) {
    return make('discrimination', 'PASS', metrics,
      `${prefix} 题集通过比例 ${pct(metrics.passProportion)}，区分裕度 ${Number(metrics.spreadMargin).toFixed(3)}，pass rate 标准差 ${Number(metrics.passRateSpread).toFixed(3)}`)
  }
  return make('discrimination', 'PASS', metrics,
    `${prefix} informativeRate ${pct(metrics.informativeRate)}，pass rate 标准差 ${Number(metrics.passRateSpread).toFixed(3)}`)
}

/** 4. 裁判可靠性：judge 与确定性 check 的一致率 + 可选人工 kappa。 */
function evalJudge(items, options, t) {
  const agreement = judgeAgreement(items)
  const checkAgreement = agreement.checkRate
  const rawKappa = options?.humanKappa
  const humanKappa = typeof rawKappa === 'number' && Number.isFinite(rawKappa) ? rawKappa : null
  const metrics = { checkAgreement, humanKappa }

  const bad = []
  if (checkAgreement !== null && checkAgreement < t.judgeAgreeMin) {
    bad.push(`judge/check 一致率 ${pct(checkAgreement)} < ${pct(t.judgeAgreeMin)}`)
  }
  if (humanKappa !== null && humanKappa < t.judgeKappaMin) {
    bad.push(`humanKappa ${pct(humanKappa)} < ${pct(t.judgeKappaMin)}`)
  }
  if (bad.length) return make('judge', 'FAIL', metrics, `裁判不可靠：${bad.join('；')}`)
  if (checkAgreement === null) {
    return make('judge', 'WARN', metrics, '未实测：没有 check 与 judge 可比样本，裁判一致率无法计算')
  }
  if (humanKappa === null) {
    return make('judge', 'WARN', metrics, '未做人工标注，humanKappa 缺失；一致率仅供参考')
  }
  return make('judge', 'PASS', metrics,
    `judge/check 一致率 ${pct(checkAgreement)}，humanKappa ${pct(humanKappa)}`)
}

/** split 里的同源簇泄漏：优先用 split.leaks，否则粗查簇是否同时命中 train 与 holdout。 */
function sameSourceCount(split) {
  if (!split || typeof split !== 'object') return null
  if (Array.isArray(split.leaks)) return split.leaks.length
  if (typeof split.leaks === 'number') return split.leaks
  const clusters = Array.isArray(split.clusters) ? split.clusters : null
  const train = Array.isArray(split.train) ? split.train : null
  const holdout = Array.isArray(split.holdout) ? split.holdout : null
  if (!clusters || !train || !holdout) return null
  const idOf = value => (typeof value === 'string' ? value : value?.id)
  const trainIds = new Set(train.map(idOf))
  const holdoutIds = new Set(holdout.map(idOf))
  let count = 0
  for (const cluster of clusters) {
    const ids = Array.isArray(cluster) ? cluster : (Array.isArray(cluster?.ids) ? cluster.ids : null)
    if (!ids) continue
    if (ids.some(id => trainIds.has(id)) && ids.some(id => holdoutIds.has(id))) count++
  }
  return count
}

/** 5. 去污染与安全：doctor / verify 的 error、泄漏码与同源簇跨切分。 */
function evalContamination(doctor, verify, split, t) {
  const docErrors = doctor && Array.isArray(doctor.errors) ? doctor.errors.length : null
  const verErrorsList = verify && Array.isArray(verify.errors) ? verify.errors : null
  const verifyErrors = verErrorsList ? verErrorsList.length : null
  const leak = verErrorsList
    ? verErrorsList.filter(error => /leak|overlap|泄漏|污染/iu.test(String(error?.code ?? ''))).length
    : null
  const sameSourceClusters = sameSourceCount(split)
  const metrics = { doctorErrors: docErrors, verifyErrors, leak, sameSourceClusters }

  const bad = []
  if (docErrors !== null && docErrors > t.contaminationMax) bad.push(`doctor error ${docErrors}`)
  if (verifyErrors !== null && verifyErrors > t.contaminationMax) bad.push(`verify error ${verifyErrors}`)
  if (leak !== null && leak > t.contaminationMax) bad.push(`泄漏相关 error ${leak}`)
  if (sameSourceClusters !== null && sameSourceClusters > t.contaminationMax) {
    bad.push(`同源簇跨切分 ${sameSourceClusters}`)
  }
  if (bad.length) return make('contamination', 'FAIL', metrics, `存在污染或切分泄漏：${bad.join('；')}`)
  if (docErrors === null || verifyErrors === null) {
    return make('contamination', 'WARN', metrics, '缺报告：doctor 或 verify 未运行，无法确认没有污染与切分泄漏')
  }
  return make('contamination', 'PASS', metrics, 'doctor / verify 无 error，未发现切分泄漏')
}

/** 6. 可复现性：schema、judge 版本与条目数三件事都写进 manifest。 */
function evalReproducibility(manifest, items, t) {
  const m = manifest && typeof manifest === 'object' ? manifest : null
  const declared = m ? (m.itemCount ?? m.cases) : null
  const checks = m ? {
    hasSchema: Boolean(m.schemaVersion !== undefined && m.schemaVersion !== null && m.schemaVersion !== ''),
    hasJudgeVersion: Boolean(m.judgePromptVersion || m.judgeModel),
    countConsistent: declared !== undefined && declared !== null && declared === (Array.isArray(items) ? items.length : 0),
  } : { hasSchema: false, hasJudgeVersion: false, countConsistent: false }
  const missing = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name)
  const metrics = { ...checks, itemCount: declared ?? null, itemCountActual: Array.isArray(items) ? items.length : 0 }
  if (!m) {
    return make('reproducibility', 'WARN', metrics, '缺报告：manifest 缺失，无法核对 schema / judge 版本与条目数')
  }
  if (missing.length >= 2) {
    return make('reproducibility', 'FAIL', metrics, `可复现信息缺失 ${missing.length}/3 项：${missing.join('、')}`)
  }
  if (missing.length === 1) {
    return make('reproducibility', 'WARN', metrics, `可复现信息缺 1 项：${missing[0]}，建议补齐后重新导出`)
  }
  return make('reproducibility', 'PASS', metrics, 'manifest 的 schema、judge 版本与条目数齐全且一致')
}

/**
 * 汇总所有已有证据，给出 GO / NO-GO、六维画像、阻断项、告警与质量分。
 * 阈值可通过 options 覆盖；分母为 0 的指标一律按「缺失」处理。
 */
export function evaluateGate({
  items = [],
  doctor = null,
  verify = null,
  gradeAudit = [],
  runs = [],
  agentRuns = [],
  split = null,
  manifest = null,
  options = {},
} = {}) {
  const t = Object.fromEntries(Object.keys(DEFAULTS).map(key => [key, threshold(options, key)]))
  // agentRuns 是「工具执行」口径的真实 success，比文本作答更可信，优先采用；
  // 两者都给时，文本 runs 仅作对照不进判定，避免把两种口径混算成一个 pass rate。
  const agentNormalized = normalizeAgentRuns(agentRuns)
  const useAgent = agentNormalized.length > 0
  const evidenceRuns = useAgent ? agentNormalized : runs
  const basis = useAgent ? '工具执行' : '文本作答'
  const dimensions = [
    evalFidelity(items, t),
    evalGrader(items, gradeAudit, t),
    evalDiscrimination(items, evidenceRuns, t, basis),
    evalJudge(items, options, t),
    evalContamination(doctor, verify, split, t),
    evalReproducibility(manifest, items, t),
  ]

  // 带上 key 便于 CLI/报告里一眼看出是哪一维阻断。
  const blockers = dimensions.filter(d => d.status === 'FAIL').map(d => `[${d.key}] ${d.detail}`)
  const warnings = dimensions.filter(d => d.status === 'WARN').map(d => `[${d.key}] ${d.detail}`)

  // WARN 计 60 分，但「未实测 / 缺报告 / 未做」属于没有证据，不进平均分。
  const scored = []
  for (const dimension of dimensions) {
    if (dimension.status === 'PASS') scored.push(100)
    else if (dimension.status === 'FAIL') scored.push(0)
    else if (!['未实测', '缺报告', '未做'].some(word => dimension.detail.includes(word))) scored.push(60)
  }
  const score = scored.length ? Math.round(scored.reduce((sum, value) => sum + value, 0) / scored.length) : 0

  return { verdict: blockers.length ? 'NO-GO' : 'GO', dimensions, blockers, warnings, score }
}

/** 每个 WARN / FAIL 维度给一条可执行的下一步。 */
const SUGGESTIONS = {
  fidelity: '补齐 rubricRules/rubricMeta 原稿与 gold 快照，并运行 audit 核对 unsupported 率',
  grader: '运行 validate 与 gradeaudit，修复 gold 态 check 失败或替换不可靠的判分器',
  discrimination: '文本口径给每题多跑几次 trial；工具执行口径用 run-agent --times 测跨题难度分布，避免题集全过或全不过',
  judge: '补人工标注并计算 humanKappa；与 check 不一致时优先信任确定性判据并抽查失败原因',
  contamination: '修复 doctor / verify 报出的 error，重做 split 保证同源簇不跨 train/holdout',
  reproducibility: '在 manifest 写全 schemaVersion、judgePromptVersion/judgeModel 与 itemCount 后重新导出',
}

/** 表格单元格：null 显示破折号，布尔转中文，避免 | 破坏 Markdown 表格。 */
function cell(value) {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'boolean') return value ? '是' : '否'
  return String(value).replace(/\|/gu, '\\|')
}

/** Markdown 质量画像：总评、六维表格、阻断项与逐维改进建议。 */
export function gateReport(result) {
  const r = result && typeof result === 'object' ? result : {}
  const dimensions = Array.isArray(r.dimensions) ? r.dimensions : []
  const lines = [
    '# 质量画像（release gate）',
    '',
    `- 总评：${r.verdict === 'GO' ? 'GO（可发布）' : 'NO-GO（不可发布）'}`,
    `- 质量分：${Number.isFinite(r.score) ? r.score : 0} / 100`,
    '',
    '## 六维画像',
    '',
    '| 维度 | 状态 | 关键指标 | 说明 |',
    '| --- | --- | --- | --- |',
  ]
  for (const dimension of dimensions) {
    const metrics = dimension?.metrics && typeof dimension.metrics === 'object' ? dimension.metrics : {}
    const brief = Object.entries(metrics).map(([key, value]) => `${key}=${cell(value)}`).join('，') || '—'
    const detail = String(dimension?.detail ?? '').replace(/\|/gu, '\\|')
    lines.push(`| ${dimension?.name ?? dimension?.key ?? ''} | ${dimension?.status ?? '—'} | ${brief} | ${detail} |`)
  }

  lines.push('', '## 阻断项', '')
  const blockers = Array.isArray(r.blockers) ? r.blockers : []
  lines.push(...(blockers.length ? blockers.map(line => `- ${line}`) : ['（无）']))

  lines.push('', '## 改进建议', '')
  const needs = dimensions.filter(d => d?.status === 'WARN' || d?.status === 'FAIL')
  if (!needs.length) lines.push('- 无，可发布。')
  for (const dimension of needs) {
    const action = SUGGESTIONS[dimension.key] ?? '按报告补齐缺失证据后重跑门禁'
    lines.push(`- ${dimension.name ?? dimension.key}（${dimension.status}）：下一步——${action}`)
  }

  lines.push('', '质量画像只汇总已有证据；未实测的维度不会自动 PASS。')
  return lines.join('\n')
}
