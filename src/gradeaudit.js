/**
 * 判分器审计：把同一条 check 在两种工作区状态下各跑一次，
 * 看它能否真正区分「任务没做」和「任务做完了」。
 *
 * 判分契约与 validate 一致：check 在 gold 态应 pass，初始态应 fail；
 * 只有「初始 fail + gold pass」才算 reliable。
 *
 * 安全底线：源工作区全程只读。所有写入都发生在 os.tmpdir()（或 options.tmpRoot）
 * 下用 mkdtemp 建出的临时副本里，结束时无条件 rm 清理。
 */

import { existsSync } from 'node:fs'
import { withGoldWorkspaces, isSafeRelativePath } from './goldworkspace.js'

import { normalizeCheck } from './checkcmd.js'
import { runCheck } from './validate.js'

const VERDICTS = ['reliable', 'false-positive', 'false-negative', 'error', 'skipped']

/** 未执行 check 时的占位结果，保证每条记录都有同构的 initial / gold。 */
function emptyResult() {
  return { status: 'skipped', exitCode: null, output: '' }
}

/** 把注入的 check 结果收敛成记录里的 {status, exitCode, output?}。 */
function normalizeResult(result, phase) {
  if (!result || typeof result !== 'object') {
    return { status: 'error', exitCode: null, output: '', reason: `${phase}的 check 返回了无效结果` }
  }
  const entry = {
    status: ['pass', 'fail', 'error', 'skipped'].includes(result.status) ? result.status : 'error',
    exitCode: result.exitCode ?? null,
    output: typeof result.output === 'string' ? result.output : String(result.output ?? ''),
  }
  if (result.reason) entry.reason = String(result.reason)
  return entry
}

/** 两次执行结果 → 判分器结论。error 优先，其次 skipped，再看 pass/fail 组合。 */
function decide(id, check, initial, gold) {
  const base = { id, check: String(check), initial, gold }
  if (initial.status === 'error' || gold.status === 'error') {
    const side = initial.status === 'error' ? '初始工作区' : 'gold 工作区'
    const detail = (initial.status === 'error' ? initial : gold).reason || '未知错误'
    return { ...base, verdict: 'error', reason: `${side} check 执行出错：${detail}` }
  }
  if (initial.status === 'skipped' || gold.status === 'skipped') {
    return { ...base, verdict: 'skipped', reason: 'check 未能在临时副本中执行' }
  }
  if (initial.status === 'pass') {
    return { ...base, verdict: 'false-positive', reason: '初始工作区 check 已通过，无法区分任务是否完成' }
  }
  if (gold.status === 'pass') {
    return { ...base, verdict: 'reliable', reason: '' }
  }
  return { ...base, verdict: 'false-negative', reason: 'gold 工作区下 check 仍失败，测试可能错误或 gold 不完整' }
}

/** 审计单条 item；任何异常都转成 error 记录，不向上抛。 */
async function auditOne(item, { timeoutMs, tmpRoot, runCheckFn }) {
  const id = item?.id ?? '<无 id>'
  const check = item?.verifier?.check
  const workspaceDir = item?.workspace?.workspaceDir ?? item?.source?.cwd
  // 项目里的快照字段是 item.after；兼容规范里描述的 item.gold.after。
  const after = item?.gold?.after ?? item?.after

  const skip = reason => ({
    id, check: check == null ? '' : String(check), verdict: 'skipped',
    initial: emptyResult(), gold: emptyResult(), reason,
  })

  if (!check || !String(check).trim()) return skip('没有 check 命令')
  if (!normalizeCheck(check).command) return skip('没有可执行的 check 命令')
  if (!workspaceDir || !existsSync(workspaceDir)) return skip('没有工作区或工作区不存在')
  if (!after || typeof after !== 'object' || Array.isArray(after) || Object.keys(after).length === 0) {
    return skip('没有 gold.after 文件状态')
  }
  // 先于临时副本校验路径：不安全路径必须判 skipped、且不执行 check。
  // withGoldWorkspaces 里的 applyGold 也会校验，但那里抛错会被下面的 catch 记成 error。
  const unsafe = Object.keys(after).find(path => !isSafeRelativePath(path, workspaceDir))
  if (unsafe) return skip(`gold.after 含不安全路径，已拒绝审计：${JSON.stringify(unsafe)}`)

  try {
    return await withGoldWorkspaces(workspaceDir, after, async ({ initialDir, goldDir }) => {
      const initial = normalizeResult(await runCheckFn(check, { cwd: initialDir, timeoutMs }), '初始工作区')
      const gold = normalizeResult(await runCheckFn(check, { cwd: goldDir, timeoutMs }), 'gold 工作区')
      return decide(id, check, initial, gold)
    }, { tmpRoot, prefix: 'gradeaudit-' })
  } catch (error) {
    return {
      id, check: String(check), verdict: 'error',
      initial: emptyResult(), gold: emptyResult(),
      reason: `审计异常：${error?.message ?? String(error)}`,
    }
  }
}

/**
 * 批量审计判分器。
 * @param {Array} items
 * @param {{timeoutMs?: number, tmpRoot?: string, runCheckFn?: Function, maxItems?: number}} options
 * @returns {Promise<Array<{id, check, verdict, initial, gold, reason}>>} 与输入同序的记录
 */
export async function auditGraders(items, options = {}) {
  const list = Array.isArray(items) ? items : []
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 30_000
  const runCheckFn = typeof options.runCheckFn === 'function'
    ? options.runCheckFn
    : (command, opts) => runCheck(command, opts)
  const limit = Number.isInteger(options.maxItems) && options.maxItems >= 0 ? options.maxItems : list.length
  const records = []
  // 串行执行：临时目录数量恒定，结果顺序也与输入一致。
  for (const item of list.slice(0, limit)) {
    records.push(await auditOne(item, { timeoutMs, tmpRoot: options.tmpRoot, runCheckFn }))
  }
  return records
}

/** 审计报告：总数、各 verdict 计数、非 reliable 明细与可靠率。 */
export function gradeAuditReport(records) {
  const list = Array.isArray(records) ? records : []
  if (list.length === 0) {
    return '# 判分器审计报告\n\n没有审计记录，无法评估判分器可靠性。\n'
  }
  const counts = Object.fromEntries(VERDICTS.map(verdict => [verdict, 0]))
  for (const record of list) {
    const verdict = record?.verdict
    if (Object.hasOwn(counts, verdict)) counts[verdict]++
  }
  const decidable = counts.reliable + counts['false-positive'] + counts['false-negative']
  const lines = [
    '# 判分器审计报告',
    '',
    `- 总数：${list.length}`,
    ...VERDICTS.map(verdict => `- ${verdict}：${counts[verdict]}`),
    '',
    '## 需要处理的条目',
    '',
  ]
  const problems = list.filter(record => record?.verdict && record.verdict !== 'reliable')
  if (problems.length === 0) lines.push('- 无')
  for (const record of problems) {
    lines.push(`- ${record.id ?? '<无 id>'}（${record.verdict}）：${record.check ?? ''}`)
    lines.push(`  - 原因：${record.reason || '无'}`)
  }
  lines.push('')
  lines.push(decidable > 0
    ? `判分器可靠率 = ${counts.reliable} / ${decidable} = ${(counts.reliable / decidable * 100).toFixed(1)}%（可判定条目不含 skipped 与 error）`
    : '判分器可靠率 = 0 / 0（没有可判定条目）')
  return lines.join('\n') + '\n'
}
