#!/usr/bin/env node
/** session2bench 命令行入口。 */

import { readFile, writeFile, mkdir, cp, rm, statfs, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { lstatSync, existsSync } from 'node:fs'
import { bundleWorkspace, workspaceSize, estimateUniqueBytes, resetDir } from './bundle.js'
import { basename, dirname, join, resolve } from 'node:path'
import { readSession, findSessionFiles } from './session.js'
import { buildTurns } from './turns.js'
import { buildItems } from './items.js'
import { isRequirement, isAcceptance } from './rubric.js'
import { itemsToBenchmarkYaml, itemToBenchmarkYaml } from './yaml.js'
import { loadApiKey, createOpencodeGoChat, withRetry, DEFAULT_MODEL } from './llm.js'
import { refineItems } from './refine.js'
import { collectEdits, makeSnapshot, buildGoldAfterSnapshot, readSnapshot, materializeSnapshot } from './snapshot.js'
import { curateItems } from './curate.js'
import { reviewText, parseReview, applyReview } from './review.js'
import { validateItems, validationReport } from './validate.js'
import { splitItems, sanitizeItem, datasetCard } from './dataset.js'
import { analyzeItems, traceReport, effectiveExpectedTool } from './trajectory.js'
import { startReviewServer } from './web.js'
import { polishItems, polishReport } from './polish.js'
import { analyzeChecks, checkReport, normalizeCheck } from './checkcmd.js'
import { doctor, doctorReport, caseSegment } from './doctor.js'
import { auditItems, auditReport, applyAudit } from './audit.js'
import { verifyDataset } from './verify.js'
import { auditGraders, gradeAuditReport } from './gradeaudit.js'
import { summarizeReliability, reliabilityReport } from './reliability.js'
import { buildDecisionPoints, decisionPointsJsonl, decisionPointsReport } from './decisionpoints.js'
import { evaluateGate, gateReport } from './gate.js'
import { runTrials, trialsJsonl, trialsReport } from './trial.js'
import { analyzeRubric, filterDistinguishable, distinguishReport } from './distinguish.js'
import { scoreHealth, healthReport } from './health.js'
import { growSession, growSummary, growReport } from './grow.js'
import { loopReport } from './loop.js'
import { executeAgent, executeAgentReport } from './agent.js'
import { strengthenItems, strengthenReport } from './strengthen.js'
import { copyWorkspace } from './goldworkspace.js'

export function parseArgs(argv) {
  const positionals = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      // 支持 --key=value：既方便脚本调用，也避免值以 - 开头时被误当成下一个 flag
      const eq = arg.indexOf('=')
      if (eq > 2) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1)
      } else {
        const key = arg.slice(2)
        const next = argv[i + 1]
        // 负数值（--seed -7）以 '-' 开头但不是 flag；只按 '--' 判断会把 -7 误当
        // 独立的 positional，seed 拿到 true，随后 numberFlag 报「需要一个数值」。
        const isNegativeNumber = typeof next === 'string' && /^-\d/u.test(next)
        if (next !== undefined && (!next.startsWith('--') || isNegativeNumber)) {
          flags[key] = next
          i++
        } else {
          flags[key] = true
        }
      }
    } else {
      positionals.push(arg)
    }
  }
  return { command: positionals[0], positionals: positionals.slice(1), flags }
}

const short = (text, n = 120) => {
  const clean = String(text ?? '').replace(/\s+/gu, ' ').trim()
  return clean.length > n ? clean.slice(0, n) + '…' : clean
}

/** 写 JSONL：自动建父目录，让 --out dataset/curated.jsonl 这类路径直接可用。 */
async function writeItemsFile(out, items) {
  await mkdir(dirname(out), { recursive: true })
  const text = items.map(item => JSON.stringify(item)).join('\n') + '\n'
  await writeFile(out, text, 'utf8')
}

async function loadSessions(target) {
  if (typeof target !== 'string' || target.trim() === '') {
    throw new Error('缺少会话路径：build/stats/snapshot 等命令需要显式传入会话文件或目录')
  }
  const files = await findSessionFiles(target)
  if (files.length === 0) throw new Error(`没有找到会话文件：${target}`)
  const sessions = []
  const failures = []
  for (const file of files) {
    try {
      sessions.push(await readSession(file))
    } catch (error) {
      failures.push(`${file}: ${error.message}`)
      console.error(`跳过 ${file}: ${error.message}`)
    }
  }
  // 找到文件但一个都读不出来（损坏/权限/格式不对）时，不能把空列表交出去，
  // 否则 build 会写出空 items、stats 会显示 0 条，看起来像「没有需求」。
  if (sessions.length === 0 && failures.length) {
    throw new Error(`找到 ${files.length} 个会话文件但全部读取失败：${failures[0]}`)
  }
  return sessions
}

async function cmdInspect(positionals, flags) {
  const session = await readSession(positionals[0])
  const turns = buildTurns(session)
  console.log(`会话: ${session.header.id}`)
  console.log(`工作目录: ${session.header.cwd ?? '(未知)'}`)
  console.log(`事件: ${session.events.length}，轮次: ${turns.length}，警告: ${session.warnings.length}`)
  const limit = numberFlag(flags, 'max-turns', 40, { min: 1, integer: true })
  for (const turn of turns.slice(0, limit)) {
    const texts = turn.userMessages.map(m => m.text)
    const requirement = texts.find(t => isRequirement(t))
    const acceptance = texts.find(t => isAcceptance(t))
    const calls = turn.steps.flatMap(s => s.toolCalls)
    console.log('')
    console.log(`# turn ${turn.index}  seq ${turn.seqStart}-${turn.seqEnd}  steps=${turn.steps.length} tools=${calls.length}`)
    for (const text of texts) console.log(`  user: ${short(text, 180)}`)
    console.log(`  类型: ${requirement ? '需求' : acceptance ? '接受' : '其他'}`)
    const files = calls
      .filter(c => /^(write|edit|apply_patch|patch)$/iu.test(c.name))
      // 与 items.js 的 extractGold 用同一组字段名，否则 inspect 里看不到
      // filePath / target 形式的写调用，误以为这一轮没有文件改动。
      .map(c => c.arguments?.file_path ?? c.arguments?.path ?? c.arguments?.filePath ?? c.arguments?.target)
      .filter(Boolean)
    if (files.length) console.log(`  改动: ${[...new Set(files)].slice(0, 8).map(f => short(f, 70)).join(', ')}`)
  }
}

async function cmdStats(positionals) {
  const sessions = await loadSessions(positionals[0])
  let turns = 0
  let itemCount = 0
  const statuses = { accepted: 0, corrected: 0, implicit: 0, unresolved: 0 }
  for (const session of sessions) {
    const built = buildItems(session)
    const sessionTurns = buildTurns(session)
    turns += sessionTurns.length
    itemCount += built.length
    for (const item of built) {
      const status = item.verifier?.status
      if (status in statuses) statuses[status]++
    }
    console.log(`${basename(dirname(session.path))}/${basename(session.path)}  轮=${sessionTurns.length} 需求=${built.length} 已接受=${built.filter(i => i.verifier.accepted).length}`)
  }
  // 需求数必须按实际 item 计数：按状态累加会漏掉状态缺失或未来新增的状态，
  // 让汇总数字和逐会话输出对不上。状态分布仍单独展示，便于看可入集比例。
  console.log('')
  console.log(`会话文件 ${sessions.length} 个，轮次 ${turns}，需求/item ${itemCount}`)
  console.log(`状态分布：accepted ${statuses.accepted} / corrected ${statuses.corrected} / implicit ${statuses.implicit} / unresolved ${statuses.unresolved}`)
  const classified = Object.values(statuses).reduce((sum, n) => sum + n, 0)
  if (classified !== itemCount) console.warn(`注意：${itemCount - classified} 条 item 的状态不在已知四类中，未计入状态分布`)
}

async function writeItems(items, out) {
  await writeItemsFile(out, items)
  const reviewPath = out.replace(/\.jsonl$/iu, '') + '.review.md'
  await writeFile(reviewPath, reviewText(items), 'utf8')
  return reviewPath
}

async function cmdBuild(positionals, flags) {
  const out = flags.out ?? 'items.jsonl'
  const sessions = await loadSessions(positionals[0])
  const items = []
  const failures = []
  for (const session of sessions) {
    try {
      items.push(...buildItems(session, {
        requireAcceptance: flags['require-acceptance'] === true || flags['require-acceptance'] === 'true',
      }))
    } catch (error) {
      failures.push(`${session.path}: ${error.message}`)
      console.error(`处理 ${session.path} 失败: ${error.message}`)
    }
  }
  // 全部会话都失败时写出空 items 会一路「成功」到 export，最终产出 0 条 benchmark。
  // 单条坏会话仍按原样跳过并在汇总里报数，不阻塞其余会话。
  if (items.length === 0 && failures.length) {
    throw new Error(`${failures.length} 个会话全部解析失败，拒绝写出空 items：${failures[0]}`)
  }
  const reviewPath = await writeItems(items, out)

  console.log(`写入 ${items.length} 条 item -> ${out}`)
  if (failures.length) console.warn(`${failures.length}/${sessions.length} 个会话解析失败，已跳过`)
  console.log(`人工复核清单 -> ${reviewPath}`)
  const accepted = items.filter(i => i.verifier.accepted).length
  console.log(`其中 ${accepted} 条带有明确接受信号`)
}

/** 解析数值 flag；NaN 会让 slice(0,NaN) 变成 0 条、比较变成永远 false，宁可早报错。 */
function numberFlag(flags, key, fallback, { min = -Infinity, max = Infinity, integer = false } = {}) {
  const raw = flags[key]
  if (raw === undefined) return fallback
  // parseArgs 把不带值的 --limit 设成 true；Number(true)=1 会静默变成「只处理 1 条」。
  if (typeof raw === 'boolean' || (typeof raw === 'string' && !raw.trim())) {
    throw new Error(`--${key} 需要一个数值，收到：${raw}`)
  }
  const value = Number(raw)
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new Error(`--${key} 必须是${integer ? '整数' : '数字'}，范围 ${min}–${max}，收到：${raw}`)
  }
  return value
}

async function cmdRefine(positionals, flags) {
  const out = flags.out ?? 'refined.jsonl'
  const items = await readItemsFile(positionals[0])
  const limit = numberFlag(flags, 'limit', 0, { min: 1, integer: true })
  const limited = limit ? items.slice(0, limit) : items
  const apiKey = await loadApiKey()
  if (!apiKey) throw new Error('找不到 OpenCode Go 密钥：设置 OPENCODE_GO_API_KEY 或确保 ~/.dsh/.credentials.yaml 有该 ref')
  const model = flags.model ?? DEFAULT_MODEL
  const rawChat = createOpencodeGoChat({ apiKey, model })
  const chat = (system, prompt) => withRetry(() => rawChat(system, prompt))
  console.log(`使用 opencode-go-live / ${model} 精修 ${limited.length} 条 rubric…`)

  // chat 已经带 withRetry；外面再包一层会让持续失败的请求重试 3×3=9 次。
  const refined = await refineItems(limited, chat, {
    model,
    concurrency: numberFlag(flags, 'concurrency', 3, { min: 1, integer: true }),
    onProgress: (done, total) => {
      if (done % 10 === 0 || done === total) console.log(`  进度 ${done}/${total}`)
    },
  })
  const merged = [...refined, ...items.slice(limited.length)]
  const reviewPath = await writeItems(merged, out)
  const failed = refined.filter(item => (item.warnings ?? []).some(w => w.startsWith('LLM 精修失败'))).length
  console.log(`写入 ${merged.length} 条 -> ${out}`)
  console.log(`精修失败 ${failed} 条（已保留规则结果）；复核清单 -> ${reviewPath}`)
}

async function cmdStrengthen(positionals, flags) {
  const out = flags.out ?? 'strengthened.jsonl'
  const items = await readItemsFile(positionals[0])
  const limit = numberFlag(flags, 'limit', 0, { min: 1, integer: true })
  const limited = limit ? items.slice(0, limit) : items
  const apiKey = await loadApiKey()
  if (!apiKey) throw new Error('找不到 OpenCode Go 密钥：设置 OPENCODE_GO_API_KEY 或确保 ~/.dsh/.credentials.yaml 有该 ref')
  const model = flags.model ?? DEFAULT_MODEL
  const rawChat = createOpencodeGoChat({ apiKey, model })
  const chat = (system, prompt) => withRetry(() => rawChat(system, prompt))
  console.log(`使用 opencode-go-live / ${model} 强化 ${limited.length} 条 rubric（只引用会话真实锚点）…`)

  const strengthened = await strengthenItems(limited, chat, {
    model,
    concurrency: numberFlag(flags, 'concurrency', 3, { min: 1, integer: true }),
    onProgress: (done, total) => {
      if (done % 10 === 0 || done === total) console.log(`  进度 ${done}/${total}`)
    },
  })
  const merged = [...strengthened, ...items.slice(limited.length)]
  const reviewPath = await writeItems(merged, out)
  const reportPath = flags.report ?? join(dirname(out), 'strengthen-report.md')
  await mkdir(dirname(reportPath), { recursive: true })
  await writeFile(reportPath, strengthenReport(strengthened), 'utf8')
  const changed = strengthened.reduce((sum, item) => sum + (item.rubricStrength ?? []).filter(entry => entry.changed).length, 0)
  const failed = strengthened.filter(item => (item.warnings ?? []).some(w => w.startsWith('rubric 强化失败'))).length
  console.log(`写入 ${merged.length} 条 -> ${out}`)
  console.log(`改写 ${changed} 条 rubric，失败 ${failed} 条；报告 -> ${reportPath}；复核清单 -> ${reviewPath}`)
}

/**
 * 把物化工作区拷进导出目录，并改写 item 的 workspaceDir 为相对路径。
 * 评测器按 benchmark.yaml 所在目录解析相对 workspace，因此成品可整体拷走。
 */
/**
 * 与 doctor 及导出格式共用的 id 归一化安全文件名。
 * 工作区目录名和单条 YAML 文件名都用它，保证：归一化后不同的 id 不会撞名覆盖，
 * 归一化后相同的 id 则被 doctor 的 segment-collision 拦下（不会走到导出）。
 */
function safeCaseName(id) {
  const seg = caseSegment(id).toLowerCase()
  // caseSegment 允许 `.`/`..`，直接当目录/文件名会路径穿越；稳定地换成安全字面量
  return seg === '.' || seg === '..' ? `case${seg.replace(/\./gu, '_')}` : seg
}

async function bundleWorkspaces(items, outDir, { dedup = true } = {}) {
  const sources = items
    .map(item => ({ item, source: item.workspace?.workspaceDir }))
    .filter(({ source }) => typeof source === 'string' && source && !source.startsWith('<'))
  const targetRoot = join(outDir, 'workspaces')
  const blobRoot = join(outDir, '_blobs')

  // 预检：dedup 模式按内容哈希精确算唯一字节数，不再用经验系数误报空间不足
  const paths = sources.map(entry => entry.source)
  let needed = 0
  try {
    needed = dedup ? await estimateUniqueBytes(paths) : 0
  } catch {
    needed = 0
  }
  if (!dedup) {
    for (const source of paths) {
      try { needed += await workspaceSize(source) } catch { /* 忽略单个坏工作区 */ }
    }
  }
  try {
    const { bavail, bsize } = await statfs(outDir)
    if (needed > bavail * bsize * 0.9) {
      throw new Error(`磁盘空间不足：预计需要约 ${(needed / 1048576).toFixed(0)} MB，可用 ${(bavail * bsize / 1048576).toFixed(0)} MB。请清理后重试，或只用 --out 导出不含工作区的 YAML`)
    }
  } catch (error) {
    if (/磁盘空间不足/u.test(error.message)) throw error
  }

  await resetDir(targetRoot)
  if (dedup) await resetDir(blobRoot)
  let bundled = 0
  const rewritten = []
  let totalFiles = 0
  let dedupedFiles = 0
  let skippedLinks = 0
  for (const { item, source } of sources) {
    const safe = safeCaseName(item.id)
    try {
      const target = join(targetRoot, safe)
      if (dedup) {
        const stats = await bundleWorkspace(source, target, blobRoot)
        totalFiles += stats.files
        dedupedFiles += stats.deduped
        skippedLinks += stats.skippedLinks
      } else {
        // 与 dedup 路径的 listFiles 同策略：软链可能指向工作区外，跟着复制既泄密
        // 又把成品绑死在原始绝对路径上。filter 收到的是源路径，根目录是目录不会被滤掉。
        await cp(source, target, {
          recursive: true,
          force: true,
          filter: entry => !lstatSync(entry).isSymbolicLink(),
        })
      }
      rewritten.push({
        ...item,
        // 用正斜杠：YAML 成品跨平台可搬，评测器按 baseDir 解析相对路径
        workspace: { ...item.workspace, sourceWorkspaceDir: source, workspaceDir: `workspaces/${safe}` },
      })
      bundled++
    } catch (error) {
      console.error(`  ${item.id} 工作区打包失败: ${error.message}`)
      // 打包失败的工作区没有可用的相对路径；若不抹掉真实绝对路径，
      // 下游 sanitizeItem({ keepWorkspacePaths: true }) 会原样保留它并泄进 YAML。
      const scrubbed = { ...item }
      if (scrubbed.workspace && typeof scrubbed.workspace === 'object') {
        scrubbed.workspace = { ...scrubbed.workspace }
        for (const field of ['workspaceDir', 'sourceWorkspaceDir', 'snapshotFile']) {
          if (typeof scrubbed.workspace[field] === 'string') scrubbed.workspace[field] = `<${field}>`
        }
      }
      rewritten.push(scrubbed)
    }
  }
  // 没有可用工作区路径的 item（已脱敏）原样保留
  for (const item of items) {
    if (!rewritten.some(r => r === item || r.id === item.id)) rewritten.push(item)
  }
  if (dedup) console.log(`内容寻址去重：${dedupedFiles}/${totalFiles} 个文件走硬链接`)
  if (skippedLinks) console.warn(`注意：${skippedLinks} 个软链接未打包（避免跟随到工作区之外）；若其中含评测所需文件，请改为真实文件`)
  return { items: rewritten, bundled }
}

/** 统计 bundle 的实际体积，manifest 里如实记录逻辑大小与去重后大小。 */
async function bundleMeta(items, outDir, { dedup = true } = {}) {
  const dirBytes = async dir => {
    let total = 0
    try {
      for (const entry of await (await import('node:fs/promises')).readdir(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        total += entry.isDirectory() ? await dirBytes(full) : (await (await import('node:fs/promises')).stat(full)).size
      }
    } catch {
      // 目录不存在按 0 处理
    }
    return total
  }
  const [workspaces, blobs] = await Promise.all([
    dirBytes(join(outDir, 'workspaces')),
    dirBytes(join(outDir, '_blobs')),
  ])
  return {
    dedup,
    workspaceDirs: items.filter(i => i.workspace?.workspaceDir?.startsWith('workspaces/')).length,
    logicalBytes: workspaces,
    // dedup 时 _blobs 才是实际落盘内容；--no-dedup 时工作区即完整副本，没有 _blobs。
    storedBytes: dedup ? blobs : workspaces,
  }
}

/**
 * 真正能算出 taskSuccess 的只有 check（评测器的 gradeTrial 里 taskSuccess
 * 仅来自 expected.check；expected.tool 只贡献 toolSelectionAccuracy）。
 * 用与 YAML 导出一致的规范化命令判断，避免把只剩展示尾段的 check 算成有效。
 */
function hasSuccessCheck(item) {
  return Boolean(normalizeCheck(item.verifier?.check).command)
}

/** 是否有可推导的写工具（只贡献 toolSelectionAccuracy，不等于 taskSuccess）。 */
function hasExpectedTool(item) {
  return Boolean(effectiveExpectedTool(item))
}

/** 是否有评测器可脚本化判定的信号（check 或写工具）。 */
function hasScriptedGrading(item) {
  return hasSuccessCheck(item) || hasExpectedTool(item)
}

/** 机器可读的数据集清单；export 与 split 都写一份，成品目录才自洽。 */
function buildManifest(items, { name = 'session-benchmark', bundle = null, judgeModel = null, judgePromptVersion = null } = {}) {
  return {
    schemaVersion: 1,
    generator: 'session2bench',
    generatedAt: new Date().toISOString(),
    name,
    // 可复现性：judge 的模型与提示词版本。未显式提供时不写字段（gate 记 WARN，不造假）。
    ...(judgeModel ? { judgeModel } : {}),
    ...(judgePromptVersion ? { judgePromptVersion } : {}),
    cases: items.length,
    withWorkspace: items.filter(i => i.workspace?.workspaceDir && !i.workspace.workspaceDir.startsWith('<')).length,
    withTool: items.filter(hasExpectedTool).length,
    withCheck: items.filter(hasSuccessCheck).length,
    grading: {
      // 兼容旧消费者：scripted = 至少有任意脚本化信号。
      scripted: items.filter(hasScriptedGrading).length,
      judgeOnly: items.filter(i => !hasScriptedGrading(i)).length,
      // 精确拆分：只有 withCheck 才能算出客观 taskSuccess；toolOnly 仅有工具选择准确率。
      withTaskSuccessCheck: items.filter(hasSuccessCheck).length,
      toolOnly: items.filter(i => !hasSuccessCheck(i) && hasExpectedTool(i)).length,
    },
    tiers: items.reduce((acc, i) => {
      const tier = i.quality?.tier ?? 'unknown'
      acc[tier] = (acc[tier] ?? 0) + 1
      return acc
    }, {}),
    bundle,
  }
}

/** 重复 id 会让评测结果按同一个 caseId 聚合，bundle 目录也会互相覆盖。 */
function assertUniqueCaseIds(items, { bundle = false } = {}) {
  const seen = new Set()
  const duplicates = new Set()
  for (const item of items) {
    // 导出目录里的 YAML/工作区目录名走 safeCaseName（caseSegment 再转小写），
    // 两个只差大小写的 id 会撞成同一个目录/文件，必须用同一个归一化函数查重。
    const key = bundle ? safeCaseName(item.id) : String(item.id)
    if (seen.has(key)) duplicates.add(key)
    seen.add(key)
  }
  if (duplicates.size) {
    throw new Error(`导出的条目 id 重复：${[...duplicates].slice(0, 5).join('、')}；请先在 items 里去重`)
  }
}

async function cmdExport(positionals, flags) {
  const items = await readItemsFile(positionals[0])
  const outDir = flags.out ?? 'benchmark'
  await mkdir(outDir, { recursive: true })
  const selected = flags['gradeable-only'] ? items.filter(hasScriptedGrading) : items
  if (flags['gradeable-only']) console.log(`只导出可脚本化评分的条目：${selected.length}/${items.length}`)
  // 空 items 或全被筛掉时会写出「cases: 后面没有内容」的 YAML，评测器能加载但跑 0 条，
  // 是个安静的坏结果。宁可明确失败，让调用者检查输入/筛选条件。
  if (selected.length === 0) throw new Error('没有可导出的条目：检查输入文件，或放宽 --gradeable-only 的筛选条件')
  assertUniqueCaseIds(selected, { bundle: !!flags.bundle })
  if (flags.bundle) {
    // sanitize 会把 workspaceDir 换成 <workspaceDir>；此时 bundleWorkspaces 会静默
    // 跳过所有来源，产出一个没有 workspaces/ 的「空壳」数据集。宁可明确失败。
    // 必须在 bundleWorkspaces 之前拦：它会 resetDir(workspaces/_blobs)，先跑会清空
    // 上一次的成品再报错。仅在「所有条目都没有真实路径」时拦截，单个真实路径
    // 打包失败仍按原样出报告并继续。
    const hasRealSource = selected.some(item => {
      const dir = item.workspace?.workspaceDir
      return typeof dir === 'string' && dir && !dir.startsWith('<')
    })
    if (!hasRealSource) {
      throw new Error('--bundle 找不到可打包的工作区：items 的 workspace.workspaceDir 为空或已被 sanitize 占位。请先对未脱敏的 items 执行 export --bundle，再运行 sanitize')
    }
  }
  const exporting = flags.bundle
    ? (await bundleWorkspaces(selected, outDir, { dedup: !flags['no-dedup'] })).items
    : selected
  if (flags.bundle) {
    const bundled = exporting.filter(i => i.workspace?.sourceWorkspaceDir).length
    console.log(`打包 ${bundled} 个工作区 -> ${join(outDir, 'workspaces')}`)
  }
  // 让导出目录本身就是一份可分享的数据集成品：卡 + 机器可读 manifest
  const bundleInfo = flags.bundle ? (await bundleMeta(exporting, outDir, { dedup: !flags['no-dedup'] })) : null
  await writeFile(join(outDir, 'DATASET_CARD.md'), datasetCard(exporting, {
    name: flags.name ?? 'session-benchmark',
    sanitized: exporting.every(item => item.sanitized),
    yamlSanitized: true,
  }), 'utf8')
  await writeFile(join(outDir, 'manifest.json'), JSON.stringify(
    buildManifest(exporting, { name: flags.name ?? 'session-benchmark', bundle: bundleInfo, judgeModel: flags['judge-model'], judgePromptVersion: flags['judge-prompt-version'] }), null, 2,
  ) + '\n', 'utf8')
  // YAML 是要分发的成品：即使源 items 还没跑 sanitize，也要先脱敏文本。
  // keepWorkspacePaths 保留工作区路径，bundle 才能把 YAML 指向 workspaces/<id>。
  const yamlItems = exporting.map(item => sanitizeItem(item, { keepWorkspacePaths: true }).item)
  await writeFile(join(outDir, 'benchmark.yaml'), itemsToBenchmarkYaml(yamlItems, { name: flags.name ?? 'session-benchmark' }), 'utf8')
  let count = 1 // benchmark.yaml
  for (const item of yamlItems) {
    await writeFile(join(outDir, `${safeCaseName(item.id)}.yaml`), itemToBenchmarkYaml(item, { name: `bench-${item.id}` }), 'utf8')
    count++
  }
  console.log(`导出 ${count} 份 YAML -> ${outDir}`)
}

async function cmdSnapshot(positionals, flags) {
  const outDir = flags.out ?? 'snapshots'
  await mkdir(outDir, { recursive: true })
  const items = await readItemsFile(positionals[0])
  if (items.length === 0) throw new Error('items 文件为空')

  // --from-gold-files：直接从 gold.files 的完整 contentPreview/oldPreview 构造
  // before/after，绕开 replayFiles。用于会话 edit 时间窗没对上、快照重放为空的题。
  if (flags['from-gold-files']) {
    let ok = 0
    const updated = []
    for (const item of items) {
      try {
        const { payload, compressed, warnings } = buildGoldAfterSnapshot(item, {
          cwd: item.source?.cwd,
        })
        if (!Object.keys(payload.after).length) throw new Error('gold.files 没有完整文件内容')
        const name = `${safeCaseName(item.id)}.json.zstd`
        await writeFile(join(outDir, name), compressed)
        updated.push({
          ...item,
          after: payload.after,
          workspace: {
            baseCommit: payload.baseCommit,
            baseCommitTime: payload.baseCommitTime,
            snapshotFile: join(outDir, name),
            files: Object.keys(payload.before),
            source: 'gold.files',
            skippedFiles: payload.skippedFiles,
            warnings,
          },
        })
        ok++
        if (warnings.length) console.warn(`  ${item.id}: ${warnings.length} 条警告`)
      } catch (error) {
        updated.push({ ...item, workspace: { error: error.message } })
        console.error(`  ${item.id} gold 快照失败: ${error.message}`)
      }
    }
    const itemsPath = join(outDir, 'items.snapshot.jsonl')
    await writeItemsFile(itemsPath, updated)
    console.log(`从 gold.files 生成 ${ok}/${items.length} 份快照 -> ${outDir}`)
    console.log(`带快照的 items -> ${itemsPath}`)
    return
  }

  const sessionRoot = flags.sessions ?? dirname(items[0].source.sessionFile)
  const files = await findSessionFiles(sessionRoot)
  const sessions = []
  for (const file of files) {
    try {
      const session = await readSession(file)
      if (items.some(item => item.source?.cwd === session.header?.cwd)) sessions.push(session)
    } catch {
      // 单个坏会话不影响其余
    }
  }

  const byCwd = new Map()
  for (const session of sessions) {
    const cwd = session.header?.cwd ?? ''
    if (!byCwd.has(cwd)) byCwd.set(cwd, [])
    byCwd.get(cwd).push(session)
  }
  const editsByCwd = new Map()
  for (const [cwd, group] of byCwd) editsByCwd.set(cwd, collectEdits(group))

  // 关键：优先用每条 item 自己的 sessionFile 取 edits。
  // 只按 --sessions 目录 + cwd 匹配会在「一批 item 来自多个项目」时拿不到会话，
  // 产出空快照——这正是之前 65 条高信号题全 false-negative 的根因。
  const editsBySessionFile = new Map()
  const sessionByFile = new Map()
  for (const item of items) {
    const sf = item.source?.sessionFile
    if (!sf || editsBySessionFile.has(sf)) continue
    try {
      const own = await readSession(sf)
      sessionByFile.set(sf, own)
      editsBySessionFile.set(sf, collectEdits([own]))
    } catch {
      // 单条会话坏掉时回落到 cwd 匹配
    }
  }
  if (sessions.length === 0 && editsBySessionFile.size === 0) {
    throw new Error(`没有找到与 item 工作目录匹配的会话：${sessionRoot}`)
  }

  let ok = 0
  const updated = []
  for (const item of items) {
    try {
      const cwd = item.source.cwd
      const sf = item.source?.sessionFile
      const ownSession = sf ? sessionByFile.get(sf) : null
      const ownEdits = sf ? editsBySessionFile.get(sf) : null
      const { payload, compressed, warnings } = makeSnapshot(item, {
        cwd,
        sessions: ownSession ? [ownSession] : (byCwd.get(cwd) ?? []),
        edits: ownEdits ?? (editsByCwd.get(cwd) ?? []),
        candidates: numberFlag(flags, 'candidates', 1, { min: 1, integer: true }),
        mtimeFallback: !!flags.mtime,
      })
      const name = `${safeCaseName(item.id)}.json.zstd`
      await writeFile(join(outDir, name), compressed)
      updated.push({
        ...item,
        workspace: {
          baseCommit: payload.baseCommit,
          baseCommitTime: payload.baseCommitTime,
          snapshotFile: join(outDir, name),
          files: Object.keys(payload.before),
          warnings,
        },
      })
      ok++
      if (warnings.length > 0) console.warn(`  ${item.id}: ${warnings.length} 条警告`)
    } catch (error) {
      updated.push({ ...item, workspace: { error: error.message } })
      console.error(`  ${item.id} 快照失败: ${error.message}`)
    }
  }
  const itemsPath = join(outDir, 'items.snapshot.jsonl')
  await writeItemsFile(itemsPath, updated)
  console.log(`生成 ${ok}/${items.length} 份工作区快照 -> ${outDir}`)
  console.log(`带快照的 items -> ${itemsPath}`)
}

async function cmdMaterialize(positionals, flags) {
  const outDir = flags.out ?? 'workspaces'
  await mkdir(outDir, { recursive: true })
  const items = await readItemsFile(positionals[0])
  let ok = 0
  const updated = []
  for (const item of items) {
    const snapshotFile = item.workspace?.snapshotFile
    if (!snapshotFile) {
      updated.push(item)
      continue
    }
    try {
      const payload = readSnapshot(snapshotFile)
      // 与 bundle/doctor 归一化共用规则，避免 a_b / "a b" 物化到同一目录相互覆盖
      const target = join(outDir, safeCaseName(item.id))
      materializeSnapshot(payload, target)
      // 把 payload.after 回填到 item.after：grader 隔离、gradeAudit 等下游
      // 都需要 gold 权威文件内容，不能只躺在 zstd 快照里。
      updated.push({
        ...item,
        after: item.after && Object.keys(item.after).length ? item.after : (payload.after ?? {}),
        workspace: { ...item.workspace, workspaceDir: target },
      })
      ok++
    } catch (error) {
      console.error(`  ${item.id} 物化失败: ${error.message}`)
      updated.push({ ...item, workspace: { ...item.workspace, materializeError: error.message } })
    }
  }
  const itemsPath = join(outDir, 'items.materialized.jsonl')
  await writeItemsFile(itemsPath, updated)
  console.log(`物化 ${ok}/${items.length} 个工作区 -> ${outDir}`)
  console.log(`可导出的 items -> ${itemsPath}`)
}

async function cmdCurate(positionals, flags) {
  const out = flags.out ?? 'curated.jsonl'
  const items = await readItemsFile(positionals[0])
  const { selected, rejected, report, stats } = curateItems(items, {
    minScore: numberFlag(flags, 'min-score', 65, { min: 0, max: 100 }),
    dedup: flags['no-dedup'] !== true,
    distinguish: flags.distinguish === true,
    minStrongRate: flags['min-strong'] ? numberFlag(flags, 'min-strong', 0.5, { min: 0, max: 1 }) : 0.5,
  })
  if (selected.length === 0) {
    throw new Error(`筛选结果为 0 条：降低 --min-score（当前 ${flags['min-score'] ?? 65}）或检查输入数据`)
  }
  await writeItemsFile(out, selected)
  const reportPath = flags.report ?? join(dirname(out), 'curation-report.md')
  await mkdir(dirname(reportPath), { recursive: true })
  await writeFile(reportPath, report, 'utf8')
  if (flags.benchmark) {
    if (selected.length === 0) throw new Error('--benchmark 需要至少一条入选 item；检查 --min-score 或输入数据')
    // 这里也按 safeCaseName 写单条 YAML，和 export --bundle 一样要挡住
    // 「a b」/「a-b」「CaseID」/「caseid」这类会互相覆盖的文件名碰撞。
    assertUniqueCaseIds(selected, { bundle: true })
    await mkdir(flags.benchmark, { recursive: true })
    // 先整批脱敏，再同时写单条和合并 YAML。此前合并文件误用原始 selected，
    // 与单条文件口径不一致：单条已脱敏，benchmark.yaml 却把真实路径、邮箱、
    // 密钥原样泄出去。工作区路径保留，供后续 export --bundle 定位。
    const yamlItems = selected.map(item => sanitizeItem(item, { keepWorkspacePaths: true }).item)
    for (const item of yamlItems) {
      await writeFile(join(flags.benchmark, `${safeCaseName(item.id)}.yaml`), itemToBenchmarkYaml(item), 'utf8')
    }
    await writeFile(join(flags.benchmark, 'benchmark.yaml'), itemsToBenchmarkYaml(yamlItems), 'utf8')
  }
  console.log(`筛选 ${stats.total} -> ${stats.selected} 条（A ${stats.counts.A} / B ${stats.counts.B} / C ${stats.counts.C}）`)
  console.log(`入选 items -> ${out}`)
  console.log(`质量报告 -> ${reportPath}`)
  if (flags.benchmark) console.log(`benchmark YAML -> ${flags.benchmark}`)
}

async function cmdApplyReview(positionals, flags) {
  const items = await readItemsFile(positionals[0])
  if (typeof flags.review !== 'string' || !flags.review) throw new Error('需要 --review <items.review.md>')
  const markdown = await readFile(flags.review, 'utf8')
  const reviews = parseReview(markdown)
  const { items: applied, stats } = applyReview(items, reviews, { dropRejected: !!flags['drop-rejected'] })
  const out = flags.out ?? String(positionals[0]).replace(/\.jsonl$/iu, '.reviewed.jsonl')
  await writeItemsFile(out, applied)
  console.log(`解析 ${reviews.size} 条决策：写入复核 ${stats.updated}，拒绝 ${stats.rejected}，剔除 ${stats.dropped}`)
  console.log(`回写后的 items -> ${out}`)
}

async function cmdValidate(positionals, flags) {
  const items = await readItemsFile(positionals[0])
  // items 里不存文件正文，从快照读取 after；物化目录存在时 goldFiles 会直接读磁盘
  for (const item of items) {
    if (item.workspace?.snapshotFile && !item.after) {
      try {
        const payload = readSnapshot(item.workspace.snapshotFile)
        item.after = payload.after ?? {}
      } catch {
        item.after = {}
      }
    }
  }
  let chat = null
  if (!flags['no-judge']) {
    try {
      const apiKey = await loadApiKey()
      // createOpencodeGoChat 构造时不校验 key，真正调用才抛错；不在这里拦住的话
      // 每条 item 都会得到 judge=error（质量分 -15），看起来像题目缺陷。
      if (!apiKey) throw new Error('找不到 OpenCode Go 密钥')
      const rawChat = createOpencodeGoChat({ apiKey, model: flags.model ?? DEFAULT_MODEL })
      chat = (system, prompt) => withRetry(() => rawChat(system, prompt))
    } catch (error) {
      console.error(`judge 不可用，跳过：${error.message}`)
    }
  }
  const validated = await validateItems(items, {
    chat,
    runChecks: !flags['no-check'],
    runJudge: !flags['no-judge'] && !!chat,
    checkTimeoutMs: numberFlag(flags, 'check-timeout', 120_000, { min: 1000, integer: true }),
    concurrency: numberFlag(flags, 'concurrency', 3, { min: 1, integer: true }),
  })
  for (const item of validated) delete item.after
  const out = flags.out ?? String(positionals[0]).replace(/\.jsonl$/iu, '.validated.jsonl')
  await writeItemsFile(out, validated)
  const reportPath = flags.report ?? join(dirname(out), 'validation-report.md')
  await mkdir(dirname(reportPath), { recursive: true })
  await writeFile(reportPath, validationReport(validated), 'utf8')
  const checkPass = validated.filter(item => item.validation?.check?.status === 'pass').length
  const judgePass = validated.filter(item => item.validation?.judge?.status === 'pass').length
  console.log(`验证 ${validated.length} 条：check 通过 ${checkPass}，judge 通过 ${judgePass}`)
  console.log(`结果 -> ${out}`)
  console.log(`报告 -> ${reportPath}`)
}

async function readItemsFile(path) {
  const text = (await readFile(path, 'utf8')).replace(/^\uFEFF/u, '')
  const items = []
  for (const [index, line] of text.split(/\r?\n/u).entries()) {
    if (!line.trim()) continue
    let parsed
    try {
      parsed = JSON.parse(line)
    } catch (error) {
      throw new Error(`${path}:${index + 1} 不是合法 JSON：${error.message}`)
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.id !== 'string' || !parsed.id) {
      throw new Error(`${path}:${index + 1} 缺少非空字符串 id，不能作为 item 处理`)
    }
    items.push(parsed)
  }
  // 空 JSONL 不是合法输入：下游 sanitize/curate/polish 等会安静写出空成品，
  // 一路「成功」到导出。必须在读取处一次性挡住。
  if (items.length === 0) throw new Error(`${path} 为空：没有任何 item 可处理`)
  return items
}

async function cmdSplit(positionals, flags) {
  const items = await readItemsFile(positionals[0])
  const outDir = flags.out ?? 'dataset'
  await mkdir(outDir, { recursive: true })
  const holdoutRatio = numberFlag(flags, 'holdout', 0.2, { min: 0, max: 1 })
  const seed = numberFlag(flags, 'seed', 42, { integer: true })
  const { split, train, holdout, clusters, warnings } = splitItems(items, {
    holdoutRatio,
    seed,
  })
  for (const warning of warnings ?? []) console.warn(`注意：${warning}`)
  // 卡片会引用 manifest.json 的 grading 字段，切分目录也要写一份，避免悬空引用
  const manifest = buildManifest(items, { name: flags.name ?? 'session-benchmark', judgeModel: flags['judge-model'], judgePromptVersion: flags['judge-prompt-version'] })
  manifest.split = {
    train: train.length,
    holdout: holdout.length,
    clusters: clusters.length,
    holdoutRatio,
    actualHoldoutRatio: split.actualHoldoutRatio,
    seed,
  }
  await writeFile(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  await writeFile(join(outDir, 'split.json'), JSON.stringify(split, null, 2) + '\n', 'utf8')
  await writeItemsFile(join(outDir, 'train.jsonl'), train)
  await writeItemsFile(join(outDir, 'holdout.jsonl'), holdout)
  const cardPath = join(outDir, 'DATASET_CARD.md')
  // split 通常紧跟 sanitize，按 item 实际标志判断，避免卡片误报「未脱敏」
  const sanitized = items.length > 0 && items.every(item => item.sanitized === true)
  await writeFile(cardPath, datasetCard(items, { split, sanitized }), 'utf8')
  console.log(`切分 ${items.length} 条 -> train ${train.length} / holdout ${holdout.length}，簇 ${clusters.length}`)
  console.log(`输出 -> ${outDir}`)
}

async function cmdSanitize(positionals, flags) {
  const items = await readItemsFile(positionals[0])
  const totals = {}
  const sanitized = items.map(item => {
    const result = sanitizeItem(item, { keepWorkspacePaths: !!flags['keep-workspace'] })
    for (const [key, value] of Object.entries(result.counts)) totals[key] = (totals[key] ?? 0) + value
    return result.item
  })
  const out = flags.out ?? String(positionals[0]).replace(/\.jsonl$/iu, '.sanitized.jsonl')
  await writeItemsFile(out, sanitized)
  const counts = Object.entries(totals).map(([key, value]) => `${key} ${value}`).join(', ') || '无'
  console.log(`脱敏 ${items.length} 条，替换：${counts}`)
  console.log(`输出 -> ${out}`)
}

async function cmdAudit(positionals, flags) {
  const items = await readItemsFile(positionals[0])
  let chat
  try {
    const apiKey = await loadApiKey()
    const rawChat = createOpencodeGoChat({ apiKey, model: flags.model ?? DEFAULT_MODEL })
    chat = (system, prompt) => withRetry(() => rawChat(system, prompt))
  } catch (error) {
    console.error(`无法审计：${error.message}`)
    process.exitCode = 1
    return
  }
  const audits = await auditItems(items, chat, { concurrency: numberFlag(flags, 'concurrency', 3, { min: 1, integer: true }) })
  // 注意：不能把 --out 当报告别名——audit 的 --out 是审计结果 JSON，
  // 复用会先写报告再被结果覆盖。
  const reportPath = flags.report ?? 'audit-report.md'
  await mkdir(dirname(reportPath), { recursive: true })
  await writeFile(reportPath, auditReport(audits), 'utf8')
  const unsupported = audits.reduce((sum, a) => sum + (a.verdicts ?? []).filter(v => v.verdict === 'unsupported').length, 0)
  console.log(`审计 ${audits.length} 条：unsupported ${unsupported}，失败 ${audits.filter(a => a.error).length}`)
  console.log(`报告 -> ${reportPath}`)
  if (flags.filter) {
    const filtered = items.map((item, index) => applyAudit(item, audits[index]))
    const removed = filtered.reduce((sum, f) => sum + f.removed, 0)
    const allDropped = filtered.filter(f => f.allDropped)
    if (allDropped.length) {
      console.warn(`注意：${allDropped.length} 条 rubric 全部被判 unsupported，保留原样待人工处理：${allDropped.map(f => f.item.id).join(', ')}`)
    }
    const out = flags.out ?? String(positionals[0]).replace(/\.jsonl$/iu, '.audited.jsonl')
    await writeItemsFile(out, filtered.map(f => f.item))
    console.log(`过滤 unsupported ${removed} 条 -> ${out}`)
  } else if (flags.out) {
    await mkdir(dirname(flags.out), { recursive: true })
    await writeFile(flags.out, JSON.stringify(audits, null, 2) + '\n', 'utf8')
    console.log(`审计明细 -> ${flags.out}`)
  }
}

/**
 * 把已有的 audit.json 应用到 items，无需重跑 LLM。
 * audit 明细落盘后本来只用一次就丢，--filter 又必须重新请求模型；
 * 这里按 id 对齐，允许 items 顺序变化或部分缺审计结果的场景。
 */
async function cmdApplyAudit(positionals, flags) {
  const items = await readItemsFile(positionals[0])
  const auditFile = flags.audit ?? flags['audit-file']
  if (!auditFile) throw new Error('需要 --audit <audit.json>')
  const audits = JSON.parse(await readFile(auditFile, 'utf8'))
  if (!Array.isArray(audits)) throw new Error('audit.json 必须是审计结果数组')
  const byId = new Map()
  for (const audit of audits) {
    if (audit?.id && !byId.has(audit.id)) byId.set(audit.id, audit)
  }
  const applied = items.map((item, index) => {
    // 位置回退只给「确实没有 id」的纯位置式审计文件用。若 audits[index] 带着
    // 别的 id，说明审计文件顺序和 items 不同（或只覆盖了部分 item），此时套用
    // 会把别人的判定错加到本条上、误删 rubric。
    const positional = audits[index]
    const audit = byId.get(item.id) ?? (positional && !positional.id ? positional : null)
    return applyAudit(item, audit)
  })
  const removed = applied.reduce((sum, result) => sum + result.removed, 0)
  const stale = applied.filter(result => result.stale)
  if (stale.length) {
    console.warn(`注意：${stale.length} 条审计结果与当前 rubric 不匹配（rubric 已被改动），未应用：${stale.map(r => r.item.id).join(', ')}`)
  }
  const allDropped = applied.filter(result => result.allDropped)
  if (allDropped.length) {
    console.warn(`注意：${allDropped.length} 条 rubric 全部被判 unsupported，保留原样待人工处理：${allDropped.map(r => r.item.id).join(', ')}`)
  }
  const out = flags.out ?? String(positionals[0]).replace(/\.jsonl$/iu, '.audited.jsonl')
  await writeItemsFile(out, applied.map(result => result.item))
  console.log(`按已有审计过滤 unsupported ${removed} 条 / 审计 ${byId.size} 条 -> ${out}`)
}

async function cmdCard(positionals, flags) {
  const items = await readItemsFile(positionals[0])
  let split = null
  if (flags.split) {
    split = JSON.parse(await readFile(flags.split, 'utf8'))
    // 坏 split 会让卡片写出错误的训练/留出条数；verify 现在会核对这些数字，
    // 与其等成品自检报错，不如在读文件时立刻指出。
    if (!split || typeof split !== 'object' || !Array.isArray(split.train) || !Array.isArray(split.holdout)) {
      throw new Error(`split 文件缺少 train/holdout 数组：${flags.split}`)
    }
  }
  const out = flags.out ?? 'DATASET_CARD.md'
  await mkdir(dirname(out), { recursive: true })
  // 和 split 一致：按 item 实际标志判断，不依赖调用者记得传 --sanitized
  const sanitized = items.length > 0 && items.every(item => item.sanitized === true)
  await writeFile(out, datasetCard(items, { split, sanitized, name: flags.name ?? 'session2bench dataset' }), 'utf8')
  console.log(`数据集卡 -> ${out}`)
}

async function cmdTrace(positionals, flags) {
  const items = await readItemsFile(positionals[0])
  const analyzed = analyzeItems(items)
  const out = flags.out ?? String(positionals[0]).replace(/\.jsonl$/iu, '.traced.jsonl')
  await writeItemsFile(out, analyzed)
  const reportPath = flags.report ?? join(dirname(out), 'trace-report.md')
  await mkdir(dirname(reportPath), { recursive: true })
  await writeFile(reportPath, traceReport(analyzed), 'utf8')
  const scored = analyzed.filter(item => typeof item.traceQuality?.score === 'number')
  const avg = scored.length ? Math.round(scored.reduce((sum, item) => sum + item.traceQuality.score, 0) / scored.length) : 0
  console.log(`分析 ${items.length} 条轨迹，平均 ${avg} 分`)
  console.log(`结果 -> ${out}`)
  console.log(`报告 -> ${reportPath}`)
}

async function cmdReviewWeb(positionals, flags) {
  const itemsPath = resolve(positionals[0])
  const outPath = resolve(flags.out ?? String(itemsPath).replace(/\.jsonl$/iu, '.web-reviewed.jsonl'))
  const port = numberFlag(flags, 'port', 8765, { min: 1, max: 65535, integer: true })
  const server = await startReviewServer({ itemsPath, outPath, port })
  console.log(`复核台已启动：http://127.0.0.1:${port}`)
  console.log(`数据源：${itemsPath}`)
  console.log(`回写目标：${outPath}`)
  console.log('按 Ctrl+C 停止。')
  return server
}

async function cmdPolish(positionals, flags) {
  const items = await readItemsFile(positionals[0])
  const polished = polishItems(items)
  const out = flags.out ?? String(positionals[0]).replace(/\.jsonl$/iu, '.polished.jsonl')
  await writeItemsFile(out, polished)
  const reportPath = flags.report ?? join(dirname(out), 'polish-report.md')
  await mkdir(dirname(reportPath), { recursive: true })
  await writeFile(reportPath, polishReport(polished), 'utf8')
  // polishItem 在无变化时返回同一个对象引用；用引用比较才能数出「本次真的改了多少条」。
  // 旧写法 filter(item => item.rubricOriginal) 会把之前已清理过的条目也算进来，重跑时谎报全量改动。
  const changed = polished.filter((item, index) => item !== items[index]).length
  console.log(`清理 ${items.length} 条 rubric，本次改动 ${changed} 条`)
  console.log(`结果 -> ${out}`)
  console.log(`报告 -> ${reportPath}`)
}

async function cmdChecks(positionals, flags) {
  const items = await readItemsFile(positionals[0])
  const analyses = analyzeChecks(items)
  // 与 audit 同理：--out 是 --normalize 的 items 输出，不能当报告路径。
  const reportPath = flags.report ?? 'check-report.md'
  await mkdir(dirname(reportPath), { recursive: true })
  await writeFile(reportPath, checkReport(analyses), 'utf8')
  if (flags.normalize) {
    let count = 0
    const normalized = items.map((item, index) => {
      const check = analyses[index].check
      if (!check.normalized) return item
      count++
      return {
        ...item,
        // 重跑时保留第一次的原始命令；否则 checkOriginal 会被上一次的规范化结果
        // 覆盖，scoreItem 的「已规范化」加分与 provenance 都失真。
        verifier: { ...item.verifier, checkOriginal: item.verifier?.checkOriginal ?? item.verifier?.check, check: check.command },
      }
    })
    const out = flags.out ?? String(positionals[0]).replace(/\.jsonl$/iu, '.checks.jsonl')
    await writeItemsFile(out, normalized)
    console.log(`规范化 ${count} 条 check 命令 -> ${out}`)
  }
  console.log(`可跨平台 ${analyses.filter(entry => entry.check.command && entry.check.portable).length}/${items.length}`)
  console.log(`报告 -> ${reportPath}`)
}

async function cmdVerify(positionals, flags) {
  const dir = positionals[0]
  if (!dir) throw new Error('需要传入数据集目录：verify <dataset-dir>')
  const result = await verifyDataset(dir, {
    checkWorkspace: !!flags['check-workspace'],
    bundleDir: typeof flags.bundle === 'string' ? flags.bundle : null,
  })
  const reportPath = flags.report ?? flags.out ?? join(dir, 'verify-report.md')
  await mkdir(dirname(reportPath), { recursive: true })
  await writeFile(reportPath, result.report, 'utf8')
  console.log(`成品自检：train ${result.counts.train} / holdout ${result.counts.holdout} / 同源簇 ${result.counts.clusters}`)
  console.log(`错误 ${result.errors.length}，告警 ${result.warnings.length}`)
  console.log(`报告 -> ${reportPath}`)
  if (!result.ok) process.exitCode = 1
}

async function cmdDoctor(positionals, flags) {
  const items = await readItemsFile(positionals[0])
  const result = doctor(items, { checkWorkspace: !!flags['check-workspace'] })
  // 其他命令都用 --out 指定报告位置；doctor 以前只认 --report，传 --out 会被
  // 静默忽略、报告写进当前目录。这里把 --out 作为别名，--report 仍优先。
  const reportPath = flags.report ?? flags.out ?? 'doctor-report.md'
  await mkdir(dirname(reportPath), { recursive: true })
  await writeFile(reportPath, doctorReport(result, { items }), 'utf8')
  console.log(`体检 ${items.length} 条：错误 ${result.errors.length}，警告 ${result.warnings.length}`)
  console.log(`报告 -> ${reportPath}`)
  if (!result.ok) process.exitCode = 1
}

async function cmdGradeAudit(positionals, flags) {
  const items = await readItemsFile(positionals[0])
  // 与 validate 同口径：items 不存文件正文，从快照补 after，否则判分器审计会把
  // 所有条目判成 false-negative（gold 状态拿不到应有文件）。
  for (const item of items) {
    if (item.workspace?.snapshotFile && !item.after) {
      try {
        const payload = readSnapshot(item.workspace.snapshotFile)
        item.after = payload.after ?? {}
      } catch {
        item.after = {}
      }
    }
  }
  const records = await auditGraders(items, {
    timeoutMs: numberFlag(flags, 'timeout', 30_000, { min: 1000, integer: true }),
    maxItems: flags['max-items'] === undefined
      ? undefined
      : numberFlag(flags, 'max-items', 0, { min: 1, integer: true }),
  })
  const out = flags.out ?? String(positionals[0]).replace(/\.jsonl$/iu, '.gradeaudit.json')
  await mkdir(dirname(out), { recursive: true })
  await writeFile(out, JSON.stringify(records, null, 2) + '\n', 'utf8')
  const reportPath = flags.report ?? join(dirname(out), 'gradeaudit-report.md')
  await writeFile(reportPath, gradeAuditReport(records), 'utf8')
  const reliable = records.filter(r => r.verdict === 'reliable').length
  console.log(`判分器审计 ${records.length} 条：可靠 ${reliable}，可疑 ${records.length - reliable}`)
  console.log(`结果 -> ${out}`)
  console.log(`报告 -> ${reportPath}`)
}

async function cmdReliability(positionals, flags) {
  const groups = await readItemsFile(positionals[0])
  const summary = summarizeReliability(groups)
  const reportPath = flags.out ?? flags.report ?? 'reliability-report.md'
  await mkdir(dirname(reportPath), { recursive: true })
  await writeFile(reportPath, reliabilityReport(groups), 'utf8')
  if (flags.json) {
    await mkdir(dirname(flags.json), { recursive: true })
    await writeFile(flags.json, JSON.stringify(summary, null, 2) + '\n', 'utf8')
    console.log(`结果 -> ${flags.json}`)
  }
  console.log(`可靠性统计 ${summary.total} 条：有运行记录 ${summary.withRuns}，平均 pass@1 ${summary.avgPass1 ?? 'n/a'}，pass^4 ${summary.avgPassPow4 ?? 'n/a'}`)
  console.log(`报告 -> ${reportPath}`)
}

async function cmdDecisionPoints(positionals, flags) {
  const items = await readItemsFile(positionals[0])
  const points = buildDecisionPoints(items, {
    maxPoints: numberFlag(flags, 'max-points', 8, { min: 1, integer: true }),
    maxPriorSteps: numberFlag(flags, 'max-prior', 5, { min: 0, integer: true }),
    maxAssistantChars: numberFlag(flags, 'max-chars', 300, { min: 20, integer: true }),
  })
  const out = flags.out ?? String(positionals[0]).replace(/\.jsonl$/iu, '.decision-points.jsonl')
  await writeItemsFile(out, points)
  const text = decisionPointsJsonl(points)
  if (text !== points.map(point => JSON.stringify(point)).join('\n') + '\n') {
    // 两个导出函数口径必须一致；出现分歧时以 jsonl 函数为准，避免报告与实际文件不符。
    await writeFile(out, text, 'utf8')
  }
  const reportPath = flags.report ?? join(dirname(out), 'decision-points-report.md')
  await writeFile(reportPath, decisionPointsReport(points), 'utf8')
  console.log(`决策点样本 ${points.length} 条，来自 ${items.length} 条 item`)
  console.log(`结果 -> ${out}`)
  console.log(`报告 -> ${reportPath}`)
}

/** 读一个可选的证据文件：不存在/解析失败返回 null，并在 stderr 说明，不阻断门禁。 */
async function readOptionalJson(path, label) {
  if (!path) return null
  try {
    const text = await readFile(path, 'utf8')
    if (path.endsWith('.jsonl')) {
      const rows = text.replace(/^\uFEFF/u, '').split(/\r?\n/u).filter(line => line.trim()).map(line => JSON.parse(line))
      return rows.length ? rows : null
    }
    return JSON.parse(text)
  } catch (error) {
    console.error(`跳过${label}（${path}）：${error.message}`)
    return null
  }
}

async function cmdGate(positionals, flags) {
  const items = await readItemsFile(positionals[0])
  // verify 与 doctor 命令产出的是 Markdown（错误 N，告警 N），gate 期望结构化对象。
  // 先试 JSON，失败则从报告解析计数，让「去污染与安全」维度能真正消费这些证据。
  let doctor = null
  if (flags.doctor) {
    try {
      doctor = JSON.parse(await readFile(flags.doctor, 'utf8'))
    } catch {
      try {
        const text = await readFile(flags.doctor, 'utf8')
        const errors = /错误[：:]?\s*(\d+)/u.exec(text)?.[1]
        const warnings = /告警[：:]?\s*(\d+)/u.exec(text)?.[1]
        if (errors !== undefined) {
          const n = Number(errors)
          doctor = {
            ok: n === 0,
            errors: Array.from({ length: n }, (_, i) => ({ level: 'error', code: 'doctor-error', id: `#${i + 1}` })),
            warnings: Array.from({ length: Number(warnings ?? 0) }, (_, i) => ({ level: 'warning', code: 'doctor-warning', id: `#${i + 1}` })),
          }
        }
      } catch { /* 报告不可读时保持 null，gate 记 WARN */ }
    }
  }

  let verify = null
  if (flags.verify) {
    try {
      verify = JSON.parse(await readFile(flags.verify, 'utf8'))
    } catch {
      // 不是 JSON 就当 Markdown 报告解析（见下面）
    }
    if (!verify) {
      try {
        const text = await readFile(flags.verify, 'utf8')
        const errors = /错误[：:]?\s*(\d+)/u.exec(text)?.[1]
        const warnings = /告警[：:]?\s*(\d+)/u.exec(text)?.[1]
        if (errors !== undefined) {
          const n = Number(errors)
          verify = {
            ok: n === 0,
            errors: Array.from({ length: n }, (_, i) => ({ code: 'verify-error', id: `#${i + 1}` })),
            warnings: Array.from({ length: Number(warnings ?? 0) }, (_, i) => ({ code: 'verify-warning', id: `#${i + 1}` })),
          }
        }
      } catch { /* 报告不可读时保持 null，gate 记 WARN */ }
    }
  }
  const gradeAudit = await readOptionalJson(flags.gradeaudit, '判分器审计')
  const runs = await readOptionalJson(flags.runs, '运行记录')
  // agent 执行记录可能是 .json（数组）或 .jsonl（逐行）；两种都接受，口径标注为「工具执行」。
  let agentRuns = []
  if (flags['agent-runs']) {
    try {
      agentRuns = JSON.parse(await readFile(flags['agent-runs'], 'utf8'))
    } catch {
      agentRuns = (await readFile(flags['agent-runs'], 'utf8')).split(/\r?\n/u)
        .filter(Boolean).map(line => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
    }
    if (!Array.isArray(agentRuns)) throw new Error('agent 执行记录必须是 JSON 数组或 JSONL')
  }
  const split = await readOptionalJson(flags.split, '切分信息')
  const manifest = await readOptionalJson(flags.manifest, 'manifest')

  const options = {}
  // 只把显式传入的阈值放进 options，避免 flags 里的 true 污染阈值。
  const numericOptions = ['fidelityRubricAnchorMin', 'fidelityGoldMin', 'graderReliableMin', 'checkPassMin',
    'judgeAgreeMin', 'judgeKappaMin', 'discriminationMin', 'agentSpreadMin', 'contaminationMax']
  for (const key of numericOptions) {
    if (flags[key] !== undefined) options[key] = numberFlag(flags, key, 0, { min: 0, max: 1 })
  }
  if (flags['human-kappa'] !== undefined) options.humanKappa = numberFlag(flags, 'human-kappa', 0, { min: 0, max: 1 })

  const result = evaluateGate({ items, doctor, verify, gradeAudit: gradeAudit ?? [], runs: runs ?? [], agentRuns, split, manifest, options })
  const reportPath = flags.out ?? flags.report ?? join(dirname(String(positionals[0])), 'quality-gate.md')
  await mkdir(dirname(reportPath), { recursive: true })
  await writeFile(reportPath, gateReport(result), 'utf8')
  if (flags.json) {
    await mkdir(dirname(flags.json), { recursive: true })
    await writeFile(flags.json, JSON.stringify(result, null, 2) + '\n', 'utf8')
  }
  console.log(`质量门禁：${result.verdict}（${result.score} 分）`)
  for (const dimension of result.dimensions) console.log(`  [${dimension.status}] ${dimension.name}：${dimension.detail}`)
  console.log(`报告 -> ${reportPath}`)
  if (result.verdict === 'NO-GO') process.exitCode = 1
}

async function cmdTrial(positionals, flags) {
  const items = await readItemsFile(positionals[0])
  const times = numberFlag(flags, 'times', 3, { min: 1, integer: true })
  const runs = await runTrials(items, {
    times,
    limit: flags.limit ? numberFlag(flags, 'limit', 10, { min: 1, integer: true }) : undefined,
    model: flags.model,
    timeoutMs: flags.timeout ? numberFlag(flags, 'timeout', 120_000, { min: 1000, integer: true }) : undefined,
    onProgress: ({ index, total, id, trial, pass, error }) => {
      const state = error ? `错误 ${error.slice(0, 60)}` : (pass ? 'PASS' : 'FAIL')
      console.log(`  [${index + 1}/${total}] ${id} 第 ${trial} 次：${state}`)
    },
  })
  const outPath = flags.out ?? join(dirname(String(positionals[0])), 'runs.jsonl')
  const reportPath = flags.report ?? join(dirname(outPath), 'trial-report.md')
  await mkdir(dirname(outPath), { recursive: true })
  await writeFile(outPath, trialsJsonl(runs), 'utf8')
  await writeFile(reportPath, trialsReport(runs), 'utf8')
  const measured = runs.filter(run => Number.isFinite(run.rate))
  const informative = measured.filter(run => run.rate > 0 && run.rate < 1).length
  console.log(`实测 ${runs.length} 条 × ${times} 次：有结果 ${measured.length}，有区分度 ${informative}`)
  console.log(`运行记录 -> ${outPath}`)
  console.log(`报告 -> ${reportPath}`)
}

async function cmdRunAgent(positionals, flags) {
  const items = await readItemsFile(positionals[0])
  const limit = flags.limit ? numberFlag(flags, 'limit', 3, { min: 1, integer: true }) : 3
  const times = flags.times ? numberFlag(flags, 'times', 2, { min: 1, integer: true }) : 1
  const maxSteps = flags['max-steps'] ? numberFlag(flags, 'max-steps', 8, { min: 1, integer: true }) : 8
  const workRoot = flags.workroot ?? tmpdir()
  const results = []
  let index = 0
  const targets = items.filter(item => item.verifier?.check && (item.workspace?.workspaceDir ?? item.source?.cwd)).slice(0, limit)
  if (targets.length === 0) throw new Error('没有带可执行 check 和工作区的 item，无法做真实执行实测')

  for (const item of targets) {
    index++
    // 每题复制到独立临时目录：agent 可以随意改，源工作区只读。
    // times>1 时每次都重新复制一份干净工作区，保证多次执行互不影响（否则第 2 次看到第 1 次的改动）。
    const source = item.workspace.workspaceDir ?? item.source.cwd
    const executions = []
    for (let trial = 1; trial <= times; trial++) {
      const agentDir = await mkdtemp(join(workRoot, `agent-${safeCaseName(item.id)}-t${trial}-`))
      try {
        await copyWorkspace(source, agentDir)
        const result = await executeAgent(item, {
          workspaceDir: agentDir,
          maxSteps,
          timeoutMs: flags.timeout ? numberFlag(flags, 'timeout', 120_000, { min: 1000, integer: true }) : undefined,
          exploreBudget: flags['explore-budget'] ? numberFlag(flags, 'explore-budget', 12, { min: 1, integer: true }) : undefined,
          model: flags.model,
          onStep: ({ step, tool, error }) => {
            console.log(`  [${index}/${targets.length}] ${item.id} 第${trial}次 步 ${step}: ${tool}${error ? ` 错误 ${error.slice(0, 60)}` : ''}`)
          },
        })
        executions.push(result)
        console.log(`  [${index}/${targets.length}] ${item.id} 第${trial}次：${result.success ? 'PASS' : 'FAIL'}`)
      } catch (error) {
        executions.push({ success: false, finalCheck: { status: 'error', output: error.message }, steps: 0 })
        console.log(`  [${index}/${targets.length}] ${item.id} 第${trial}次：错误 ${error.message.slice(0, 60)}`)
      } finally {
        await rm(agentDir, { recursive: true, force: true }).catch(() => {})
      }
    }
    // 聚合：runs 是归一化后的 bool 数组（gate 直接消费），executions 保留每次执行详情。
    const runs = executions.map(e => e.success === true || e.finalCheck?.status === 'pass')
    results.push({ id: item.id, runs, success: runs.every(Boolean), executions })
  }
  const outPath = flags.out ?? join(dirname(String(positionals[0])), 'agent-runs.json')
  const reportPath = flags.report ?? join(dirname(outPath), 'agent-report.md')
  await mkdir(dirname(outPath), { recursive: true })
  // 输出 JSON 数组（gate 的 --agent-runs 支持 JSON 与 JSONL 两种）。
  await writeFile(outPath, JSON.stringify(results, null, 2) + '\n', 'utf8')
  await writeFile(reportPath, executeAgentReport(results.flatMap(r => r.executions.map((e, i) => ({ ...e, id: `${r.id}#${i + 1}` })))), 'utf8')
  const successes = results.filter(r => r.success).length
  const passes = results.reduce((sum, r) => sum + r.runs.filter(Boolean).length, 0)
  console.log(`真实执行 ${results.length} 题 × ${times} 次：全对 ${successes} 题，通过 ${passes}/${results.length * times} 次`)
  console.log(`结果 -> ${outPath}`)
  console.log(`报告 -> ${reportPath}`)
}

async function cmdDistinguish(positionals, flags) {
  const items = await readItemsFile(positionals[0])
  const results = items.map(item => analyzeRubric(item))
  const reportPath = flags.report ?? join(dirname(String(positionals[0])), 'distinguish-report.md')
  await mkdir(dirname(reportPath), { recursive: true })
  await writeFile(reportPath, distinguishReport(results), 'utf8')
  if (flags.filter) {
    const minStrongRate = flags['min-strong'] ? numberFlag(flags, 'min-strong', 0.5, { min: 0, max: 1 }) : 0.5
    const { kept, removed, stats } = filterDistinguishable(items, { minStrongRate })
    const outPath = flags.out ?? join(dirname(String(positionals[0])), 'distinguished.jsonl')
    await mkdir(dirname(outPath), { recursive: true })
    await writeFile(outPath, kept.map(item => JSON.stringify(item)).join('\n') + (kept.length ? '\n' : ''), 'utf8')
    console.log(`可区分性筛查 ${stats.total} 条：保留 ${stats.kept}，剔除 ${stats.removed}`)
    console.log(`结果 -> ${outPath}`)
  }
  const good = results.filter(r => r.verdict === 'good').length
  const weak = results.filter(r => r.verdict === 'weak' || r.verdict === 'empty').length
  console.log(`rubric 可区分性：good ${good} / weak+empty ${weak} / 共 ${results.length}`)
  console.log(`报告 -> ${reportPath}`)
}

async function cmdHealth(positionals, flags) {
  const items = await readItemsFile(positionals[0])
  const results = items.map(item => scoreHealth(item))
  // 与 doctor 同口径：--out 作为 --report 的别名，避免报告默默写进当前目录。
  const reportPath = flags.report ?? flags.out ?? 'health-report.md'
  await mkdir(dirname(reportPath), { recursive: true })
  await writeFile(reportPath, healthReport(results), 'utf8')
  const ok = results.filter(r => r.verdict === 'ok').length
  const warned = results.filter(r => r.verdict === 'warn').length
  const block = results.filter(r => r.verdict === 'block').length
  console.log(`会话健康度 ${results.length} 条：健康 ${ok} / 警告 ${warned} / 阻断 ${block}`)
  console.log(`报告 -> ${reportPath}`)
  if (typeof flags.json === 'string') await writeFile(flags.json, JSON.stringify(results, null, 2) + '\n', 'utf8')
  // 有阻断项即退出码 1，方便在会话流水线里当守门员用
  if (block > 0) process.exitCode = 1
}

/**
 * 三关循环：A 会话健康度 → B 环境可跑 → C 因果可靠。
 * 工作区还没物化时会先自动补 snapshot + materialize（需要 --sessions）。
 */
async function cmdLoop(positionals, flags) {
  const itemsPath = positionals[0]
  let items = await readItemsFile(itemsPath)
  const wsDir = flags.workspaces ?? 'workspaces'
  const ready = items.filter(item => {
    const dir = item.workspace?.workspaceDir
    return typeof dir === 'string' && dir && !dir.startsWith('<') && existsSync(dir)
  }).length
  if (ready < items.length) {
    if (!flags.sessions) {
      throw new Error(`有 ${items.length - ready} 条还没有可用工作区：先跑 snapshot + materialize，或加 --sessions <会话目录> 让 loop 自动完成`)
    }
    const snapDir = flags.snapshots ?? 'snapshots'
    await cmdSnapshot([itemsPath], { sessions: flags.sessions, out: snapDir })
    await cmdMaterialize([join(snapDir, 'items.snapshot.jsonl')], { out: wsDir })
    items = await readItemsFile(join(wsDir, 'items.materialized.jsonl'))
  }

  // A 关：纯静态，秒级
  const health = items.map(item => scoreHealth(item))

  // C 关；B 关从同一份审计记录的初始态推导，不再多跑一遍
  const timeoutMs = numberFlag(flags, 'timeout', 30_000, { min: 1_000, integer: true })
  const maxItems = flags['max-items'] === undefined
    ? undefined
    : numberFlag(flags, 'max-items', 0, { min: 0, integer: true })
  const records = await auditGraders(items, { timeoutMs, maxItems })

  const reportPath = flags.report ?? flags.out ?? 'loop-report.md'
  await mkdir(dirname(reportPath), { recursive: true })
  await writeFile(reportPath, loopReport({ health, records }), 'utf8')
  if (typeof flags.json === 'string') {
    await writeFile(flags.json, JSON.stringify({ health, records }, null, 2) + '\n', 'utf8')
  }

  const healthy = health.filter(entry => entry.verdict !== 'block').length
  const reliable = records.filter(record => record.verdict === 'reliable').length
  console.log(`三关：A 健康 ${healthy}/${items.length}，C 判分器可靠 ${reliable}/${records.length}`)
  console.log(`报告 -> ${reportPath}`)
  // 有条目没过 C 关就返回 1，方便接进流水线
  if (reliable < records.length) process.exitCode = 1
}

/**
 * 第二关：会话能不能长出题。直接从会话开始，不需要预先有 items。
 * 输出「轮次 → 需求 → item → 带 check → 健康」的漏斗，并对掉队轮次归因。
 */
async function cmdGrow(positionals, flags) {
  const files = await findSessionFiles(positionals[0])
  if (files.length === 0) throw new Error(`没有找到会话文件：${positionals[0]}`)
  const limit = flags.limit === undefined
    ? files.length
    : numberFlag(flags, 'limit', 0, { min: 1, integer: true })
  const grows = []
  for (const file of files.slice(0, limit)) {
    try {
      grows.push(growSession(await readSession(file), { source: file }))
    } catch (error) {
      console.error(`跳过 ${file}: ${error.message}`)
    }
  }
  const reportPath = flags.report ?? flags.out ?? 'grow-report.md'
  await mkdir(dirname(reportPath), { recursive: true })
  await writeFile(reportPath, growReport(grows), 'utf8')
  if (typeof flags.json === 'string') {
    await writeFile(flags.json, JSON.stringify(grows.map(grow => grow.turns), null, 2) + '\n', 'utf8')
  }
  const summary = growSummary(grows)
  console.log(`会话 ${summary.sessions}：轮次 ${summary.turns} → 需求 ${summary.requirements} → item ${summary.withItem} → 带 check ${summary.withCheck} → 健康 ${summary.healthy}`)
  console.log(`报告 -> ${reportPath}`)
  // 一条题都长不出来时返回 1，方便当守门员
  if (summary.withItem === 0) process.exitCode = 1
}

async function main() {
  const { command, positionals, flags } = parseArgs(process.argv.slice(2))
  if (!command || command === 'help') {
    console.log(`用法:
  node src/cli.js inspect <会话文件> [--max-turns N]   查看会话轮次
  node src/cli.js stats <文件或目录>                   统计可产出的需求数
  node src/cli.js build <文件或目录> --out items.jsonl  生成 item 与复核清单
  node src/cli.js export items.jsonl --out benchmark/ [--bundle] [--no-dedup] [--gradeable-only]
                                                         导出 YAML；--bundle 把工作区打进导出目录并用相对路径
                                                         默认内容寻址去重（硬链接），--no-dedup 普通复制
                                                         --gradeable-only 只导出有 check/写工具、可脚本化评分的条目
  node src/cli.js refine items.jsonl --out refined.jsonl [--limit 10] [--model hy4-flash-free]
                                                        用 OpenCode Go 精修 rubric
  node src/cli.js strengthen items.jsonl --out strengthened.jsonl [--limit 10] [--concurrency 3] [--model hy4-flash-free]
                                                          用会话真实锚点强化复述型 rubric（只引用 after/check/prompt 已有值，不编造）
  node src/cli.js snapshot items.jsonl --sessions <会话目录> --out snapshots/ [--candidates 1]
                                                        把每条 item 绑定到轮次开始时的仓库快照
                                                        --from-gold-files 改用 gold.files 的完整内容直接构造 before/after（绕开失效的 replay）
                                                        默认 candidates=1 只取最近 commit（快）；加大可试多个 commit 选重放冲突最少的（较慢）
  node src/cli.js materialize snapshots/items.snapshot.jsonl --out workspaces/
                                                        把快照还原成独立工作区目录
  node src/cli.js curate items.jsonl --out curated.jsonl [--min-score 65] [--benchmark dir] [--distinguish] [--min-strong 0.5]
                                                        按质量打分、去重，产出成品测评集和报告
  node src/cli.js apply-review items.jsonl --review items.review.md [--out reviewed.jsonl] [--drop-rejected]
                                                        把人工复核决策回写到 item
  node src/cli.js validate curated.jsonl --out validated.jsonl [--no-check] [--no-judge] [--check-timeout 120000]
                                                        用 gold 状态跑 check 并逐条验证 rubric
  node src/cli.js sanitize items.jsonl --out sanitized.jsonl [--keep-workspace]
                                                         默认连 workspace 路径一起脱敏；需要继续本地处理时加 --keep-workspace
                                                        脱敏绝对路径、邮箱、电话、IP、密钥
  node src/cli.js card items.jsonl --out DATASET_CARD.md [--split dataset/split.json]
                                                         单独生成数据集卡
  node src/cli.js trace items.jsonl --out traced.jsonl
                                                         分析参考轨迹的错误率/重复调用/读写比
  node src/cli.js review-web items.jsonl [--out reviewed.jsonl] [--port 8765]
                                                         启动本地 Web 复核台（浏览器打开提示的地址）
  node src/cli.js polish items.jsonl [--out polished.jsonl]
                                                         清理 rubric 里的接受信号/执行声明/验证命令
  node src/cli.js checks items.jsonl [--normalize] [--out checks.jsonl]
                                                         检查 check 命令可移植性，--normalize 去掉展示管道、复合命令与重定向
  node src/cli.js doctor items.jsonl [--report doctor-report.md | --out doctor-report.md] [--check-workspace]
                                                         发布前体检；有 error 时退出码为 1
  node src/cli.js verify <dataset目录> [--bundle export目录] [--report verify-report.md | --out verify-report.md]
                                                         成品自检：切分一致性、去污染泄漏、脱敏与 manifest 计数；
                                                         --bundle 同时核对 benchmark.yaml 的 case 与工作区目录
  node src/cli.js split sanitized.jsonl --out dataset/ [--holdout 0.2] [--seed 42] [--judge-model hy4-flash-free] [--judge-prompt-version v1]
                                                         去污染聚类并切分 train/holdout，生成数据集卡
  node src/cli.js audit items.jsonl [--report audit.md] [--out audit.json] [--filter]
                                                         LLM 审计精修 rubric 是否忠实于用户原话；--filter 输出剔除后的 items
  node src/cli.js apply-audit items.jsonl --audit audit.json [--out audited.jsonl]
                                                         把已有审计明细应用到 items，无需重新调用 LLM
  node src/cli.js gradeaudit items.jsonl [--out gradeaudit.json] [--report gradeaudit-report.md] [--timeout 30000] [--max-items N]
                                                          审计 check 判分器：初始状态应失败、gold 状态应通过，检出假阳性/假阴性
  node src/cli.js reliability runs.jsonl [--out reliability-report.md] [--json summary.json]
                                                          统计多次运行的 pass@k / pass^k 可靠性
  node src/cli.js decision-points items.jsonl [--out decision-points.jsonl] [--max-points 8] [--max-prior 5]
                                                          从真实轨迹抽「决策点续写」样本，轻量评测无需回放环境
  node src/cli.js grow <会话文件或目录> [--limit N] [--report grow-report.md | --out grow-report.md] [--json grow.json]
                                                          第二关：会话能不能长出题。直接从会话开始，输出
                                                          轮次→需求→item→带 check→健康的漏斗，并对掉队轮次归因
                                                          一条题都长不出来时退出码为 1
  node src/cli.js health items.jsonl [--report health-report.md | --out health-report.md] [--json health.json]
                                                          会话健康度守门员（第一关）：需求可判定/改动范围/check 覆盖/
                                                          gold 完整/可执行验收/接受信号；有阻断项时退出码为 1
  node src/cli.js loop items.jsonl [--sessions <会话目录>] [--workspaces workspaces] [--snapshots snapshots]
                                  [--out loop-report.md] [--json loop.json] [--timeout 30000] [--max-items N]
                                                          三关循环：会话健康度 → 环境可跑 → 因果可靠，
                                                          并把失败原因翻译成「下次会话该怎么写」的回退建议；
                                                          工作区未物化时自动补 snapshot + materialize
                                                          有无可靠判分器之外的条目时退出码为 1
  node src/cli.js gate items.jsonl [--doctor doctor.json] [--verify verify.json] [--gradeaudit gradeaudit.json]
                                  [--runs runs.jsonl] [--agent-runs agent-runs.json] [--split split.json] [--manifest manifest.json]
                                  [--out quality-gate.md] [--json gate.json] [--human-kappa 0.8]
                                                          六维质量画像与可发布门禁（GO/NO-GO），NO-GO 时退出码为 1
  node src/cli.js trial items.jsonl [--times 3] [--out runs.jsonl] [--limit 10] [--model hy4-flash-free]
                                                          让模型对每题作答多次并用 judge 判分，产出 gate 可用的 pass rate 证据（消耗 LLM 积分）
  node src/cli.js distinguish items.jsonl [--filter] [--min-strong 0.5] [--out distinguished.jsonl] [--report d.md]
                                                          启发式筛查只要求复述的弱 rubric，可在 curate 前剔除
  node src/cli.js run-agent items.jsonl [--limit 3] [--times 1] [--max-steps 8] [--explore-budget 12] [--model ...] [--out agent-runs.json] [--report agent-report.md]
                                                          让模型在临时工作区真实调用工具改文件并跑 check（消耗 LLM 积分，源工作区只读）
                                                          --explore-budget 限制未落盘前的读/列/命令次数，超出后强制转向写文件
                                                          --times>1 每题跑多次并聚合 runs，可直接喂给 gate --agent-runs
`)
    return
  }
  switch (command) {
    case 'inspect': return cmdInspect(positionals, flags)
    case 'stats': return cmdStats(positionals)
    case 'build': return cmdBuild(positionals, flags)
    case 'export': return cmdExport(positionals, flags)
    case 'refine': return cmdRefine(positionals, flags)
    case 'strengthen': return cmdStrengthen(positionals, flags)
    case 'snapshot': return cmdSnapshot(positionals, flags)
    case 'materialize': return cmdMaterialize(positionals, flags)
    case 'curate': return cmdCurate(positionals, flags)
    case 'apply-review': return cmdApplyReview(positionals, flags)
    case 'validate': return cmdValidate(positionals, flags)
    case 'split': return cmdSplit(positionals, flags)
    case 'sanitize': return cmdSanitize(positionals, flags)
    case 'card': return cmdCard(positionals, flags)
    case 'trace': return cmdTrace(positionals, flags)
    case 'review-web': return cmdReviewWeb(positionals, flags)
    case 'polish': return cmdPolish(positionals, flags)
    case 'checks': return cmdChecks(positionals, flags)
    case 'doctor': return cmdDoctor(positionals, flags)
    case 'verify': return cmdVerify(positionals, flags)
    case 'audit': return cmdAudit(positionals, flags)
    case 'apply-audit': return cmdApplyAudit(positionals, flags)
    case 'gradeaudit': return cmdGradeAudit(positionals, flags)
    case 'reliability': return cmdReliability(positionals, flags)
    case 'decision-points': return cmdDecisionPoints(positionals, flags)
    case 'trial': return cmdTrial(positionals, flags)
    case 'run-agent': return cmdRunAgent(positionals, flags)
    case 'distinguish': return cmdDistinguish(positionals, flags)
    case 'health': return cmdHealth(positionals, flags)
    case 'grow': return cmdGrow(positionals, flags)
    case 'loop': return cmdLoop(positionals, flags)
    case 'gate': return cmdGate(positionals, flags)
    default: throw new Error(`未知命令: ${command}`)
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
