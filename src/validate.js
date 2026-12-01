/**
 * 用「标准答案」验证 item 本身是否合格：
 * 1. 在 gold 工作区（初始工作区 + gold.after 的临时副本）执行 check；
 *    check 是「任务完成后的验收命令」，只有在标准答案状态下通过才算有效判分器。
 *    初始态的运行结果记在 checkInitial，仅供区分度审计，不参与题目合格判定。
 * 2. 让 judge 对着轮次结束时的文件状态逐条检查 rubric。
 *
 * 这一步不需要新的 agent 产出，检验的是 benchmark 题目本身是否自洽。
 * 判分口径与 gradeaudit / goldworkspace / export 完全一致：gold 态应 pass。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseJsonObject } from './llm.js'
import { normalizeCheck } from './checkcmd.js'
import { cleanRubric } from './polish.js'
import { withGoldWorkspaces } from './goldworkspace.js'

const JUDGE_SYSTEM = [
  '你是测评集的严格校验器。',
  '给定用户需求和一组验收标准，以及一份「标准答案结束状态」的文件内容，逐条判断是否满足。',
  '不要推断未给出的内容；证据不足就判 false。',
  '只输出 JSON：{"pass": boolean, "perRule": [{"rule": string, "pass": boolean, "evidence": string}]}',
].join('\n')

let shellConfig = null
/** 选一个实际可用的 shell：DSH 自己的 pwsh 不一定在子进程 PATH 里。 */
function pickShell() {
  if (shellConfig) return shellConfig
  if (process.platform !== 'win32') {
    shellConfig = { shell: 'sh', args: ['-c'] }
    return shellConfig
  }
  for (const candidate of [
    { shell: 'pwsh', args: ['-NoProfile', '-Command'] },
    { shell: 'powershell.exe', args: ['-NoProfile', '-Command'] },
    { shell: 'cmd.exe', args: ['/d', '/s', '/c'] },
  ]) {
    const probe = spawnSync(candidate.shell, [...candidate.args, 'exit 0'], { timeout: 5000 })
    if (!probe.error) {
      shellConfig = candidate
      return shellConfig
    }
  }
  shellConfig = { shell: 'cmd.exe', args: ['/d', '/s', '/c'] }
  return shellConfig
}

/** 执行 check 命令；返回结构化结果，不抛异常。 */
export function runCheck(command, { cwd, timeoutMs = 120_000 } = {}) {
  // spawnSync 对 NaN/负数 timeout 会抛 RangeError，直接打断整批 validate。
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error(`timeoutMs 必须是正数，收到：${timeoutMs}`)
  const normalized = normalizeCheck(command)
  const runnable = normalized.command
  if (!runnable || !cwd || !existsSync(cwd)) {
    return { status: 'skipped', reason: !runnable ? '没有 check 命令' : '工作区不存在', exitCode: null, output: '', durationMs: 0 }
  }
  const { shell, args: shellArgs } = pickShell()
  const args = [...shellArgs, runnable]
  const started = Date.now()
  try {
    const result = spawnSync(shell, args, {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, PYTHONUTF8: '1' },
    })
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim().slice(-4000)
    if (result.error) {
      const reason = result.error.code === 'ETIMEDOUT' ? 'check 执行超时' : result.error.message
      return { status: 'error', reason, exitCode: null, output, durationMs: Date.now() - started, command: runnable }
    }
    // spawnSync 超时或被信号终止时 status 为 null。把它记成 fail 会让一条挂住的
    // 测试被当作「标准答案没通过」扣质量分；这是执行环境故障，应记 error。
    if (result.status === null) {
      const reason = result.signal ? `进程被 ${result.signal} 终止` : 'check 执行超时'
      return { status: 'error', reason, exitCode: null, output, durationMs: Date.now() - started, command: runnable }
    }
    return {
      status: result.status === 0 ? 'pass' : 'fail',
      exitCode: result.status,
      output,
      durationMs: Date.now() - started,
      command: runnable,
      normalized: normalized.normalized,
    }
  } catch (error) {
    return { status: 'error', reason: error.message, exitCode: null, output: '', durationMs: Date.now() - started }
  }
}

/** 取 gold 结束状态的文件内容，控制总大小。 */
export function goldFiles(item, { maxFiles = 6, maxChars = 3000 } = {}) {
  // NaN 会让 slice(0, NaN) 变成 0，judge 拿不到任何 gold 文件却以为题目没快照。
  if (!Number.isInteger(maxFiles) || maxFiles < 1) throw new Error(`maxFiles 必须是正整数，收到：${maxFiles}`)
  if (!Number.isFinite(maxChars) || maxChars < 1) throw new Error(`maxChars 必须是正数，收到：${maxChars}`)
  const dir = item.workspace?.workspaceDir
  const after = item.after
  const allPaths = Object.keys(after ?? {}).filter(path => path && !path.includes('..'))
  // 先放 gold 改动过的文件：judge 的 token 预算有限，快照里成百上千个未改动文件
  // 不该把真正被验收的文件挤出前 6 位。
  const touched = new Set(item.gold?.permanentPaths ?? item.gold?.touchedPaths ?? [])
  const paths = [...allPaths].sort((a, b) => Number(touched.has(b)) - Number(touched.has(a)))
  const blocks = []
  let used = 0
  for (const path of paths.slice(0, maxFiles)) {
    let content = after[path] ?? ''
    if (dir) {
      try {
        content = readFileSync(join(dir, path), 'utf8')
      } catch {
        // 物化目录里缺文件时退回快照内容
      }
    }
    const truncated = content.slice(0, maxChars)
    if (used + truncated.length > 18_000) break
    blocks.push(`--- ${path} ---\n${truncated}`)
    used += truncated.length
  }
  return blocks.join('\n\n')
}

/** 构造 judge 的用户提示词。 */
export function buildJudgePrompt(item, files) {
  // 必须和导出给 agent 的 YAML 用同一份 rubric：buildPrompt 会 cleanRubric，
  // 若这里拿原始 rubric，judge 会拿「用户已接受…」这类元数据当验收项误判 fail。
  const rubric = cleanRubric(item.rubric ?? []).rubric
  return [
    `用户需求：${item.prompt ?? ''}`,
    '',
    '验收标准：',
    ...rubric.map((rule, index) => `${index + 1}. ${rule}`),
    '',
    '标准答案结束时的文件状态：',
    files || '（没有快照文件，只能按文本判断）',
    '',
    '逐条判断并输出 JSON。',
  ].join('\n')
}

/** 用 judge 检查 rubric 是否可被标准答案满足。 */
export async function judgeItem(item, { chat, files }) {
  if (typeof chat !== 'function') return { status: 'skipped', reason: '没有配置 judge' }
  // 没有 gold 文件状态时，judge 只能靠文本猜，判 fail 不代表题目不好——
  // 这是数据局限。标记为 inconclusive，避免 curate 把它当成质量缺陷扣 15 分。
  if (!files || !String(files).trim()) {
    return { status: 'inconclusive', reason: '没有 gold 文件状态，无法按文件判定', pass: false, perRule: [] }
  }
  try {
    const raw = await chat(JUDGE_SYSTEM, buildJudgePrompt(item, files ?? goldFiles(item)))
    const parsed = parseJsonObject(raw)
    // 与 buildJudgePrompt 用同一份清理后的 rubric，否则 perRule 索引和提示词条目错位。
    const rubric = cleanRubric(item.rubric ?? []).rubric
    const perRule = Array.isArray(parsed?.perRule)
      ? rubric.map((rule, index) => ({
        rule,
        pass: parsed.perRule[index]?.pass === true,
        evidence: String(parsed.perRule[index]?.evidence ?? '').slice(0, 300),
      }))
      : []
    const pass = perRule.length ? perRule.every(entry => entry.pass) : parsed?.pass === true
    return { status: pass ? 'pass' : 'fail', pass, perRule }
  } catch (error) {
    return { status: 'error', reason: error.message, pass: false, perRule: [] }
  }
}

/**
 * 在 gold 工作区跑 check：判分器有效性的唯一口径。
 * 有工作区且有 gold.after 时复制成临时副本再应用 gold，源目录全程只读；
 * 缺工作区或缺 after 时退回直接在原工作区跑（老数据兼容），但标记降级原因。
 */
async function checkAtGold(item, { timeoutMs, tmpRoot }) {
  const command = item.verifier?.check
  const workspaceDir = item.workspace?.workspaceDir ?? item.source?.cwd
  const after = item.gold?.after ?? item.after
  const canPrepare = workspaceDir && existsSync(workspaceDir)
    && after && typeof after === 'object' && !Array.isArray(after) && Object.keys(after).length > 0

  if (!canPrepare) {
    const result = runCheck(command, { cwd: workspaceDir, timeoutMs })
    return {
      check: result,
      checkInitial: { status: 'skipped', reason: '没有完整的 gold 工作区，无法做区分度对照' },
      basis: 'direct',
    }
  }

  try {
    return await withGoldWorkspaces(workspaceDir, after, async ({ initialDir, goldDir }) => {
      const check = runCheck(command, { cwd: goldDir, timeoutMs })
      // 初始态只做一次轻量对照：它「应该失败」，用于区分度判断；不参与合格判定。
      const checkInitial = runCheck(command, { cwd: initialDir, timeoutMs })
      return { check, checkInitial, basis: 'gold-copy' }
    }, { tmpRoot, prefix: 'valgold-' })
  } catch (error) {
    // 临时副本准备失败（例如路径穿越被拒）不能静默当作 check 通过。
    return {
      check: { status: 'error', reason: `gold 工作区准备失败：${error.message}`, exitCode: null, output: '' },
      checkInitial: { status: 'skipped', reason: 'gold 工作区准备失败' },
      basis: 'error',
    }
  }
}

/** 批量验证；check 与 judge 可分别关闭。 */
export async function validateItems(items, {
  chat,
  runChecks = true,
  runJudge = true,
  checkTimeoutMs = 120_000,
  concurrency = 3,
  tmpRoot,
} = {}) {
  // NaN 会让 Array.from({length: NaN}) 变成 0 个 worker，结果静默返回空数组。
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error(`concurrency 必须是正整数，收到：${concurrency}`)
  const results = []
  let index = 0
  const worker = async () => {
    while (index < items.length) {
      const item = items[index++]
      let checkResult = { check: { status: 'skipped', reason: '已关闭' }, checkInitial: { status: 'skipped', reason: '已关闭' }, basis: null }
      if (runChecks) checkResult = await checkAtGold(item, { timeoutMs: checkTimeoutMs, tmpRoot })
      const judge = runJudge
        ? await judgeItem(item, { chat, files: goldFiles(item) })
        : { status: 'skipped', reason: '已关闭' }
      results.push({
        ...item,
        validation: {
          at: new Date().toISOString(),
          check: checkResult.check,
          checkInitial: checkResult.checkInitial,
          checkBasis: checkResult.basis,
          judge,
        },
      })
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length || 1)) }, worker))
  const order = new Map(items.map((item, i) => [item.id, i]))
  results.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
  return results
}

/**
 * 把 check 折算成可比的布尔判定：只有 pass/fail 可比，其余状态不进分母。
 * 返回 true / false 表示可比的真/假，null 表示不可比。
 */
function checkTruth(item) {
  const status = item?.validation?.check?.status
  if (status === 'pass') return true
  if (status === 'fail') return false
  return null
}

/**
 * 把 judge 折算成可比的布尔判定。
 * inconclusive/error/skipped 一律不可比，即便同时带着 pass 字段；
 * 只有 status 缺失的旧数据才退回 pass 字段判断。
 */
function judgeTruth(item) {
  const judge = item?.validation?.judge
  if (!judge || typeof judge !== 'object') return null
  if (judge.status === 'pass') return true
  if (judge.status === 'fail') return false
  if (judge.status === 'inconclusive' || judge.status === 'error' || judge.status === 'skipped') return null
  if (judge.pass === true) return true
  if (judge.pass === false) return false
  return null
}

/** 人工层：采纳/拒绝可比，其余（含待定、无复核）不可比。 */
function humanTruth(item) {
  const decision = item?.review?.decision
  if (decision === '采纳') return true
  if (decision === '拒绝') return false
  return null
}

/**
 * LLM judge 与确定性 check / 人工复核的一致性校准统计。
 * 人工复核反映的是「选题是否采纳」，不是「题目是否正确」，humanRate 只作参考。
 * byLayer 按是否有可判定 check 分组：有 check 层用 check 作参照，
 * 仅 judge 层没有客观判据，只能用人工复核作参照。
 */
export function judgeAgreement(items) {
  const list = Array.isArray(items) ? items : []
  const result = {
    total: list.length,
    checkComparable: 0,
    checkAgree: 0,
    checkRate: null,
    humanComparable: 0,
    humanAgree: 0,
    humanRate: null,
    byLayer: {
      withCheck: { comparable: 0, agree: 0 },
      judgeOnly: { comparable: 0, agree: 0 },
    },
  }
  for (const item of list) {
    const check = checkTruth(item)
    const judge = judgeTruth(item)
    const human = humanTruth(item)
    if (check !== null && judge !== null) {
      result.checkComparable++
      if (check === judge) {
        result.checkAgree++
        result.byLayer.withCheck.agree++
      }
      result.byLayer.withCheck.comparable++
    }
    if (human !== null && judge !== null) {
      result.humanComparable++
      if (human === judge) result.humanAgree++
      // 没有可判定 check 的条目只能借人工复核做参照
      if (check === null) {
        result.byLayer.judgeOnly.comparable++
        if (human === judge) result.byLayer.judgeOnly.agree++
      }
    }
  }
  result.checkRate = result.checkComparable ? result.checkAgree / result.checkComparable : null
  result.humanRate = result.humanComparable ? result.humanAgree / result.humanComparable : null
  return result
}

/** 验证结果汇总报告。 */
export function validationReport(items) {
  const count = (predicate) => items.filter(predicate).length
  const lines = [
    '# 测评集验证报告',
    '',
    `- 条目：${items.length}`,
    `- check 通过：${count(item => item.validation?.check?.status === 'pass')}`,
    `- check 失败：${count(item => item.validation?.check?.status === 'fail')}`,
    `- check 错误：${count(item => item.validation?.check?.status === 'error')}`,
    `- check 跳过：${count(item => item.validation?.check?.status === 'skipped')}`,
    `- judge 通过：${count(item => item.validation?.judge?.status === 'pass')}`,
    `- judge 失败：${count(item => item.validation?.judge?.status === 'fail')}`,
    `- judge 证据不足：${count(item => item.validation?.judge?.status === 'inconclusive')}`,
    `- judge 错误：${count(item => item.validation?.judge?.status === 'error')}`,
    `- judge 跳过：${count(item => item.validation?.judge?.status === 'skipped')}`,
    '',
    '## 失败明细',
    '',
  ]
  for (const item of items) {
    const { check, judge } = item.validation ?? {}
    const problems = []
    if (check?.status === 'fail' || check?.status === 'error') problems.push(`check ${check.status}: ${(check.output || check.reason || '').slice(0, 160)}`)
    if (judge?.status === 'fail' || judge?.status === 'error') {
      const bad = (judge.perRule ?? []).filter(entry => !entry.pass).map(entry => entry.rule)
      problems.push(`judge ${judge.status}: ${bad.slice(0, 2).join('；') || judge.reason || ''}`)
    }
    if (problems.length) lines.push(`- ${item.id}：${problems.join(' | ')}`)
  }
  // 只追加新段落，不改动上面已有行的文字和顺序：已有测试靠 assert.match 校验它们。
  const agreement = judgeAgreement(items)
  const rateText = (agree, comparable) => comparable
    ? `${agree}/${comparable}（${(agree / comparable * 100).toFixed(1)}%）`
    : '无可比样本'
  lines.push(
    '',
    '## Judge 一致性校准',
    '',
    `- 与确定性 check 的一致率：${rateText(agreement.checkAgree, agreement.checkComparable)}`,
    `- 与人工复核的一致率（人工采纳≠题目正确，仅供参考）：${rateText(agreement.humanAgree, agreement.humanComparable)}`,
    '- 分层结果（一致数/可比数）：',
    `  - 有 check 层：${rateText(agreement.byLayer.withCheck.agree, agreement.byLayer.withCheck.comparable)}`,
    `  - 仅 judge 层：${rateText(agreement.byLayer.judgeOnly.agree, agreement.byLayer.judgeOnly.comparable)}`,
    '- 提醒：LLM judge 与确定性判据不一致时，应优先信任确定性判据并抽查 judge 失败原因',
  )

  // 判分口径与区分度：全项目统一为「gold 态应 pass，初始态应 fail」。
  const withBasis = items.filter(item => item.validation?.checkBasis)
  const goldCopies = withBasis.filter(item => item.validation.checkBasis === 'gold-copy')
  const discriminating = goldCopies.filter(item =>
    item.validation.check?.status === 'pass' && item.validation.checkInitial?.status === 'fail')
  lines.push(
    '',
    '## 判分口径与区分度',
    '',
    '- 口径：check 在 gold 工作区（初始文件 + gold.after 的临时副本）运行，pass 表示标准答案能通过验收；初始态结果见 checkInitial，仅用于区分度，不参与合格判定。',
    `- gold 副本验证：${goldCopies.length}/${withBasis.length} 条有完整判分依据`,
    `- 判分器可区分（初始 fail + gold pass）：${discriminating.length}/${goldCopies.length} 条`,
    '- 初始就 pass 的条目无法区分任务是否完成，应视为无效题；gold 仍 fail 的条目测试可能错误或 gold 不完整。',
  )
  return lines.join('\n') + '\n'
}
