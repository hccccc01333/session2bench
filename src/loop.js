/**
 * 三关循环：A 会话健康度 → B 环境可跑 → C 因果可靠。
 *
 * 循环的关键不是把三关串起来，而是 C 关失败时能把原因翻译成一条
 * 「下次会话该怎么写」的规则。这样每跑一轮，守门员本身会变准。
 *
 * A 关（health.js）只能看见静态信号；B/C 关必须真的把工作区物化出来跑，
 * 所以它们能抓到 A 看不见的两类失败：依赖没入库、测试真的跑不过。
 */

import { HEALTH_RULES } from './health.js'

/** 失败原因的识别与回退建议。rule 指向 A 关已有的规则，或标记为 A 尚未覆盖。 */
export const FAILURE_KINDS = {
  'missing-test-file': {
    rule: 'check-scoped',
    title: '测试文件不存在',
    advice: '这轮只跑本轮创建/修改的测试文件，别把跨轮次的整套回归写进 check',
  },
  'missing-module': {
    rule: 'deps-tracked',
    title: '导入的模块不存在',
    advice: '测试 import 的模块没有创建或没有入库，先把依赖纳入版本控制再写测试',
  },
  'collection-error': {
    rule: 'deps-tracked',
    title: 'collection 阶段失败',
    advice: '测试的 import 链断了：检查 conftest、sys.path 与缺失依赖',
  },
  'no-test-run': {
    rule: 'check-scoped',
    title: '没有测试被执行',
    advice: 'check 指向的文件不存在或没收集到用例，等于拿一条空判据做验收',
  },
  'tests-failed': {
    rule: 'gold-complete',
    title: '测试真实失败',
    advice: 'gold 不完整或测试写错：整份文件写全，不要用多次局部 edit 拼接',
  },
  unknown: {
    rule: 'unknown',
    title: '未知失败',
    advice: '需要看原始输出定位，暂无法自动归类',
  },
}

/** 这些原因说明「环境本身没跑起来」，属于 B 关；其余属于 C 关的判据问题。 */
const ENVIRONMENT_KINDS = new Set(['missing-test-file', 'missing-module', 'collection-error'])

/**
 * 从 check 输出里判断失败类型。
 * 顺序有意义：先认「文件不存在」，再认「模块不存在」，最后才认「测试失败」。
 */
export function classifyFailure(output) {
  const text = String(output ?? '')
  if (/no such file or directory|file or directory not found/iu.test(text)) return 'missing-test-file'
  if (/ModuleNotFoundError|No module named|cannot find module/iu.test(text)) return 'missing-module'
  if (/errors? during collection|Interrupted: \d+ errors?/iu.test(text)) return 'collection-error'
  if (/no tests ran/iu.test(text)) return 'no-test-run'
  if (/\d+ (?:failed|error)/iu.test(text) || /FAILED /u.test(text)) return 'tests-failed'
  return 'unknown'
}

/** A 关已经能覆盖的规则集合；不在其中的说明守门员还看不见，需要补规则。 */
const A_COVERED = new Set(HEALTH_RULES.map(rule => rule.key))

/**
 * B 关：环境能不能跑起来。
 * 初始态失败是应该的，但必须是「测试失败」而不是「根本没跑起来」。
 */
export function gateB(record) {
  const verdict = record?.verdict
  if (verdict === 'skipped') return { status: 'skip', reason: record?.reason ?? '未审计' }
  const kind = classifyFailure(record?.initial?.output ?? '')
  if (verdict === 'error') {
    return { status: 'fail', kind, ...FAILURE_KINDS[kind] }
  }
  if (ENVIRONMENT_KINDS.has(kind)) {
    return { status: 'fail', kind, ...FAILURE_KINDS[kind] }
  }
  return { status: 'pass', kind, reason: '初始态正常失败，环境可用' }
}

/** C 关：初始红 + gold 绿，判分器才可信。 */
export function gateC(record) {
  const verdict = record?.verdict
  if (verdict === 'reliable') return { status: 'pass', reason: '初始红 + gold 绿' }
  if (verdict === 'false-positive') return { status: 'fail', kind: 'unknown', reason: '初始态就通过，区分不出做没做' }
  if (verdict === 'false-negative') {
    const kind = classifyFailure(record?.gold?.output ?? record?.initial?.output ?? '')
    return { status: 'fail', kind, ...(FAILURE_KINDS[kind] ?? FAILURE_KINDS.unknown) }
  }
  if (verdict === 'skipped') return { status: 'skip', reason: record?.reason ?? '未审计' }
  return { status: 'warn', reason: record?.reason ?? '审计出错' }
}

function label(status) {
  if (status === 'pass') return '通过'
  if (status === 'fail') return '失败'
  if (status === 'warn') return '警告'
  return '跳过'
}

/**
 * 汇总三关报告。
 * @param {{health: object[], records: object[]}} input
 */
export function loopReport(input = {}) {
  const health = Array.isArray(input.health) ? input.health : []
  const records = Array.isArray(input.records) ? input.records : []
  if (health.length === 0 && records.length === 0) {
    return '# 三关循环报告\n\n没有可评估的条目。\n'
  }

  const byId = new Map(records.map(record => [record?.id, record]))
  const rows = health.map(result => {
    const record = byId.get(result.id) ?? null
    return {
      id: result.id,
      health: result,
      record,
      b: record ? gateB(record) : { status: 'skip', reason: '没有审计记录' },
      c: record ? gateC(record) : { status: 'skip', reason: '没有审计记录' },
    }
  })

  const aPass = rows.filter(row => row.health.verdict !== 'block').length
  const bPass = rows.filter(row => row.b.status === 'pass').length
  const cPass = rows.filter(row => row.c.status === 'pass').length
  const lines = []

  lines.push('# 三关循环报告')
  lines.push('')
  lines.push('| 关 | 含义 | 通过 | 成本 |')
  lines.push('|---|---|---:|---|')
  lines.push(`| A 会话健康度 | 需求可判定 / 改动范围 / check 覆盖 / gold 完整 | ${aPass}/${rows.length} | 0 元、秒级 |`)
  lines.push(`| B 环境可跑 | 物化后的工作区能真的执行测试 | ${bPass}/${rows.length} | 0 元、分钟级 |`)
  lines.push(`| C 因果可靠 | 初始态失败且 gold 态通过 | ${cPass}/${rows.length} | 0 元、分钟级 |`)
  lines.push('')

  // 回退建议：把 C/B 的失败翻译回会话侧规则，按「命中的题数」排序。
  // 同一题在 B、C 两关可能报同一个原因，必须去重，否则次数会翻倍、例子会重复。
  const adviceMap = new Map()
  for (const row of rows) {
    const seen = new Set()
    for (const gate of ['b', 'c']) {
      const result = row[gate]
      if (result.status !== 'fail') continue
      const key = result.rule ?? 'unknown'
      if (seen.has(key)) continue
      seen.add(key)
      const entry = adviceMap.get(key) ?? {
        rule: key,
        title: result.title ?? '未知',
        advice: result.advice ?? FAILURE_KINDS.unknown.advice,
        covered: A_COVERED.has(key),
        count: 0,
        examples: [],
      }
      entry.count += 1
      if (entry.examples.length < 3) entry.examples.push(row.id)
      adviceMap.set(key, entry)
    }
  }

  lines.push('## 回退建议（下次会话怎么改）')
  lines.push('')
  if (adviceMap.size === 0) {
    lines.push('- 无失败条目，无需回退。')
  } else {
    const sorted = [...adviceMap.values()].sort((a, b) => b.count - a.count)
    lines.push('| 规则 | 次数 | A 关是否已覆盖 | 建议 | 例子 |')
    lines.push('|---|---:|---|---|---|')
    for (const entry of sorted) {
      lines.push(`| ${entry.title} | ${entry.count} | ${entry.covered ? '是' : '**否，待补**'} | ${entry.advice} | ${entry.examples.join('、')} |`)
    }
    const gaps = sorted.filter(entry => !entry.covered)
    if (gaps.length > 0) {
      lines.push('')
      lines.push(`> 有 ${gaps.length} 类失败 A 关现在看不见（${gaps.map(g => g.title).join('、')}）。`)
      lines.push('> 这正是循环要补的下一版规则：把它们加进 health.js，下次在会话阶段就能拦住。')
    }
  }
  lines.push('')

  lines.push('## 逐条明细')
  lines.push('')
  lines.push('| 题 | A 分 | A 结论 | B 环境 | C 判分器 | 失败原因 |')
  lines.push('|---|---:|---|---|---|---|')
  for (const row of rows) {
    const cause = row.c.status === 'fail' ? (row.c.title ?? '') : row.b.status === 'fail' ? (row.b.title ?? '') : ''
    lines.push(`| ${row.id} | ${row.health.score} | ${label(row.health.verdict === 'block' ? 'fail' : row.health.verdict === 'warn' ? 'warn' : 'pass')} | ${label(row.b.status)} | ${label(row.c.status)} | ${cause || '—'} |`)
  }
  lines.push('')
  return lines.join('\n')
}
