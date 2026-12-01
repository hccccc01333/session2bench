/**
 * pass@k / pass^k 可靠性统计。
 *
 * 把同一道题的多次运行归一化成布尔序列，再用组合公式直接算概率，
 * 不枚举 k 次抽样，也不构造巨大的阶乘。
 */

/** 判定单条运行记录：成功 true / 失败 false / 无法识别 null（跳过不计入 n）。 */
function runOutcome(run) {
  if (typeof run === 'boolean') return run
  if (run === null || typeof run !== 'object') return null
  // success 字段优先；status 只要是字符串就算有效记录，'pass' 以外视为失败
  if (typeof run.success === 'boolean') return run.success
  if (typeof run.status === 'string') return run.status === 'pass'
  return null
}

/** 归一化运行序列：非数组当作空数组，非法项跳过。 */
function outcomes(runs) {
  if (!Array.isArray(runs)) return []
  const list = []
  for (const run of runs) {
    const value = runOutcome(run)
    if (value !== null) list.push(value)
  }
  return list
}

/** k 必须为正整数且不超过有效运行次数，否则结果无意义。 */
function validK(n, k) {
  return Number.isInteger(k) && k > 0 && k <= n
}

/**
 * 组合数之比 C(a,k)/C(n,k) = ∏(a-i)/(n-i)。
 * 逐项相乘时每个因子都落在 [0,1]，既不会溢出，也不需要阶乘或对数；
 * a<k 时组合数为 0，直接返回 0，避免出现负因子。
 */
function comboRatio(a, n, k) {
  if (a < k || k > n) return 0
  let ratio = 1
  for (let i = 0; i < k; i++) ratio *= (a - i) / (n - i)
  return ratio
}

/** 在已归一化的序列上计算 pass@k：1 - C(n-f,k)/C(n,k)。 */
function passAtKFrom(list, k) {
  const n = list.length
  if (!validK(n, k)) return null
  let failures = 0
  for (const value of list) if (!value) failures++
  return 1 - comboRatio(failures, n, k)
}

/** 在已归一化的序列上计算 pass^k：C(f,k)/C(n,k)。 */
function passPowKFrom(list, k) {
  const n = list.length
  if (!validK(n, k)) return null
  let successes = 0
  for (const value of list) if (value) successes++
  return comboRatio(successes, n, k)
}

/** k 次运行中至少一次成功的概率；k<=0 或 k>n 返回 null。 */
export function passAtK(runs, k) {
  return passAtKFrom(outcomes(runs), k)
}

/** k 次运行全部成功的概率；k<=0 或 k>n 返回 null。 */
export function passPowK(runs, k) {
  return passPowKFrom(outcomes(runs), k)
}

/** 单组运行序列的统计摘要，含 pass@1/2/4/8。 */
export function summarizeRuns(runs) {
  const list = outcomes(runs)
  const n = list.length
  let successes = 0
  for (const value of list) if (value) successes++
  return {
    n,
    successes,
    failures: n - successes,
    rate: n === 0 ? null : successes / n,
    pass1: passAtKFrom(list, 1),
    pass2: passAtKFrom(list, 2),
    pass4: passAtKFrom(list, 4),
    pass8: passAtKFrom(list, 8),
  }
}

/** 忽略 null 求平均；没有有效值返回 null。 */
function average(values) {
  if (values.length === 0) return null
  let total = 0
  for (const value of values) total += value
  return total / values.length
}

/** 多组题目的可靠性汇总，平均值忽略 null，行保持输入顺序。 */
export function summarizeReliability(groups) {
  const list = Array.isArray(groups) ? groups : []
  const rows = []
  const pass1Values = []
  const pass4Values = []
  const passPow4Values = []
  let withRuns = 0

  for (const group of list) {
    const runs = group?.runs
    const summary = summarizeRuns(runs)
    const row = {
      id: group?.id,
      n: summary.n,
      successes: summary.successes,
      rate: summary.rate,
      pass1: summary.pass1,
      pass2: summary.pass2,
      pass4: summary.pass4,
      pass8: summary.pass8,
      passPow1: passPowKFrom(outcomes(runs), 1),
      passPow2: passPowKFrom(outcomes(runs), 2),
      passPow4: passPowKFrom(outcomes(runs), 4),
    }
    rows.push(row)
    if (row.n > 0) withRuns++
    if (row.pass1 !== null) pass1Values.push(row.pass1)
    if (row.pass4 !== null) pass4Values.push(row.pass4)
    if (row.passPow4 !== null) passPow4Values.push(row.passPow4)
  }

  return {
    total: list.length,
    withRuns,
    avgPass1: average(pass1Values),
    avgPass4: average(pass4Values),
    avgPassPow4: average(passPow4Values),
    rows,
  }
}

/** 百分比格式化：null 显示占位符，否则保留 1 位小数。 */
function pct(value) {
  if (value === null || value === undefined) return '-'
  return `${(value * 100).toFixed(1)}%`
}

/** 可靠性 Markdown 报告：总览 + 每行题目的 pass@1 / pass@4 / pass^4。 */
export function reliabilityReport(groups) {
  const summary = summarizeReliability(groups)
  const lines = [
    '# 可靠性报告',
    '',
    `- 总数：${summary.total}`,
    `- 有运行记录：${summary.withRuns}`,
    `- 平均 pass@1：${pct(summary.avgPass1)}`,
    `- 平均 pass@4：${pct(summary.avgPass4)}`,
    `- 平均 pass^4：${pct(summary.avgPassPow4)}`,
    '',
  ]
  if (summary.total === 0) {
    lines.push('暂无数据：没有可统计的题目分组。', '')
    return lines.join('\n')
  }
  lines.push('| ID | n | 成功数 | pass@1 | pass@4 | pass^4 |')
  lines.push('| --- | --- | --- | --- | --- | --- |')
  for (const row of summary.rows) {
    lines.push(`| ${row.id ?? ''} | ${row.n} | ${row.successes} | ${pct(row.pass1)} | ${pct(row.pass4)} | ${pct(row.passPow4)} |`)
  }
  lines.push('')
  return lines.join('\n')
}
