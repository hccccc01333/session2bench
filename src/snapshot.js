/**
 * 把每条 item 绑定到「这一轮开始时的仓库文件状态」。
 *
 * 做法：取轮次开始前最近的 git commit 作为底，再把会话里记录到的 write/edit
 * 调用按时间重放到这一轮开始（before）和结束（after）。全程只读 git，不修改
 * 用户仓库；快照只保存本轮实际改动过的文件，压缩成 JSON。
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { argsOf } from './turns.js'
import { parseShellWrites } from './shellwrites.js'

const EDIT_TOOL = /^(write|write_file|edit|edit_file|apply_patch|patch)$/iu
const WRITE_TOOL = /^(write|write_file|apply_patch)$/iu
const MAX_FILE_BYTES = 1_000_000
const TEMP_FILE = /(^|\/)\.tmp_|~$|\.log$/iu

/** 去重后的警告收集器。 */
function warn(warnings, message) {
  if (!warnings.includes(message)) warnings.push(message)
}

/** 只读地运行 git，返回 stdout；失败返回 null。 */
export function git(cwd, args, maxBuffer = 20 * 1024 * 1024) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer })
  if (result.error || result.status !== 0) return null
  return result.stdout
}

/** 找 beforeMs 之前最近的 commit，返回 { commit, time }。 */
export function findBaseCommit(cwd, beforeMs) {
  return findBaseCommits(cwd, beforeMs, 1)[0] ?? null
}

/** 找 beforeMs 之前最近的若干个 commit，按时间从近到远。 */
export function findBaseCommits(cwd, beforeMs, limit = 1) {
  if (!Number.isFinite(beforeMs) || beforeMs < 0) throw new Error(`beforeMs 必须是非负时间戳，收到：${beforeMs}`)
  if (!Number.isInteger(limit) || limit < 1) throw new Error(`limit 必须是正整数，收到：${limit}`)
  const time = Math.floor(beforeMs / 1000)
  const lines = (git(cwd, ['log', `--before=${time}`, `-${limit}`, '--format=%H %ct']) ?? '')
    .trim()
    .split(/\r?\n/u)
    .filter(Boolean)
  return lines.map(line => {
    const [commit, epoch] = line.trim().split(/\s+/u)
    return { commit, time: Number(epoch) || 0 }
  })
}

// 校准要对同一批 (commit, path) 反复取值，缓存掉 git show 的进程开销
const fileCache = new Map()
const FILE_CACHE_MAX = 2000

/** 读取某个 commit 里的文件内容；文件不存在返回 null。 */
export function readAtCommit(cwd, commit, path) {
  const key = `${cwd}\u0000${commit}\u0000${path}`
  if (fileCache.has(key)) return fileCache.get(key)
  const content = git(cwd, ['show', `${commit}:${path}`])
  if (fileCache.size >= FILE_CACHE_MAX) fileCache.delete(fileCache.keys().next().value)
  fileCache.set(key, content)
  return content
}

/** 把会话里的文件改动摊平成按时间排序的列表。 */
export function collectEdits(sessions) {
  const edits = []
  for (const session of sessions) {
    const cwd = session.header?.cwd ?? ''
    if (cwd === '') continue
    for (const event of session.events) {
      if (event.type !== 'tool/call' || !EDIT_TOOL.test(event.data?.name ?? '')) continue
      const args = argsOf(event.data.arguments)
      const raw = args.file_path ?? args.path ?? args.filePath ?? args.target
      if (typeof raw !== 'string' || raw === '') continue
      const absolute = isAbsolute(raw) ? raw : join(cwd, raw)
      const path = relative(cwd, absolute).split(sep).join('/')
      if (path === '' || path === '..' || path.startsWith('../') || isAbsolute(path)) continue
      const op = WRITE_TOOL.test(event.data.name) ? 'write' : 'edit'
      edits.push({
        time: event.time ?? 0,
        seq: event.seq,
        sessionId: session.header?.id ?? '',
        turn: event.data.turn ?? null,
        path,
        op,
        content: op === 'write' ? (args.content ?? args.new_content ?? args.text ?? '') : null,
        oldString: op === 'edit' ? (args.old_string ?? null) : null,
        newString: op === 'edit' ? (args.new_string ?? '') : null,
      })
    }
  }
  // 从 pwsh 命令里补出脚本/管道写入，减少快照的人工补丁
  for (const session of sessions) {
    const cwd = session.header?.cwd ?? ''
    if (cwd === '') continue
    for (const event of session.events) {
      if (event.type !== 'tool/call' || !/^(pwsh|bash|shell|exec|terminal)$/iu.test(event.data?.name ?? '')) continue
      const args = argsOf(event.data.arguments)
      const command = args.command ?? args.cmd
      if (typeof command !== 'string') continue
      for (const write of parseShellWrites(command)) {
        if (write.path.startsWith('$') || write.path.startsWith('[')) continue
        const absolute = isAbsolute(write.path) ? write.path : join(cwd, write.path)
        const path = relative(cwd, absolute).split(sep).join('/')
        if (path === '' || path === '..' || path.startsWith('../') || isAbsolute(path)) continue
        edits.push({
          time: event.time ?? 0,
          seq: event.seq,
          sessionId: session.header?.id ?? '',
          turn: event.data.turn ?? null,
          path,
          op: write.op,
          content: write.content ?? null,
          oldString: null,
          newString: null,
          from: write.from && !write.from.startsWith('$') && !write.from.startsWith('[')
            ? relative(cwd, isAbsolute(write.from) ? write.from : join(cwd, write.from)).split(sep).join('/')
            : null,
          note: write.note ?? null,
          transforms: write.transforms ?? null,
          source: 'shell',
        })
      }
    }
  }

  edits.sort((a, b) => a.time - b.time || a.seq - b.seq)
  return edits
}

/** CRLF/LF 混用时仍尝试匹配，返回是否用了容错。 */
function replaceTolerant(current, oldString, newString) {
  if (current.includes(oldString)) return { text: current.replace(oldString, newString), tolerant: false }
  const crlf = oldString.replace(/\r?\n/gu, '\r\n')
  const crlfNew = newString.replace(/\r?\n/gu, '\r\n')
  if (current.includes(crlf)) return { text: current.replace(crlf, crlfNew), tolerant: true }
  const lf = oldString.replace(/\r\n/gu, '\n')
  const lfNew = newString.replace(/\r\n/gu, '\n')
  if (current.includes(lf)) return { text: current.replace(lf, lfNew), tolerant: true }
  return null
}

/** 把指定文件重放到 cutoffMs 时刻。 */
export function replayFiles({ cwd, base, paths, edits, cutoffMs, warnings, initial = {} }) {
  const state = new Map()
  const relevant = new Set(paths)
  for (const edit of edits) if (edit.from) relevant.add(edit.from)
  for (const path of relevant) {
    const seeded = Object.hasOwn(initial, path)
    const content = seeded ? initial[path] : (base ? readAtCommit(cwd, base.commit, path) : null)
    state.set(path, content ?? '')
    if (!seeded && paths.includes(path) && content === null) {
      warn(warnings, `基线 commit 中不存在 ${path}（可能为本轮新建），按空文件重放`)
    }
  }
  for (const edit of edits) {
    if (!state.has(edit.path)) continue
    // commit 之前的改动假定已包含在基线里；实测重新应用会污染后续重放
    if (base && edit.time <= base.time * 1000) continue
    if (edit.time >= cutoffMs) continue
    const tracked = paths.includes(edit.path)

    if (edit.note) {
      if (paths.includes(edit.path)) warn(warnings, `${edit.path}：${edit.note}（写入发生在 ${new Date(edit.time).toISOString()}）`)
      continue
    }
    if (edit.op === 'transform') {
      let text = state.get(edit.path) ?? ''
      for (const step of edit.transforms ?? []) text = text.split(step.old).join(step.new)
      state.set(edit.path, text)
      continue
    }
    if (edit.op === 'write' || edit.op === 'append') {
      const content = typeof edit.content === 'string' ? edit.content : ''
      if (edit.op === 'write') state.set(edit.path, content)
      else state.set(edit.path, (state.get(edit.path) ?? '') + content)
      continue
    }
    if (edit.op === 'copy' || edit.op === 'move') {
      state.set(edit.path, state.get(edit.from) ?? '')
      if (edit.op === 'move') state.set(edit.from, '')
      continue
    }
    if (edit.op === 'delete') {
      state.set(edit.path, '')
      continue
    }
    const current = state.get(edit.path) ?? ''
    if (typeof edit.oldString !== 'string' || edit.oldString === '') {
      if (tracked) warn(warnings, `${edit.path} 的 edit 调用缺少 old_string，跳过`)
      continue
    }
    const result = replaceTolerant(current, edit.oldString, edit.newString ?? '')
    if (!result) {
      if (tracked) warn(warnings, `${edit.path} 的某次 edit 找不到 old_string，可能漏掉了会话外的改动`)
      continue
    }
    if (result.tolerant && tracked) warn(warnings, `${edit.path} 的 edit 靠换行符容错才匹配上，建议核对换行符`)
    state.set(edit.path, result.text)
  }
  return new Map(paths.map(path => [path, state.get(path) ?? '']))
}

/**
 * mtime 兜底：轮次结束后没再被改动的文件，用当前内容修正 after，
 * 并倒序反推本轮的 edit 得到 before。只作用于本轮有重放警告的文件。
 */
export function reconcileWithCurrentFiles(payload, { cwd, edits, toleranceMs = 120_000 }) {
  const start = payload.startTime ?? 0
  const end = payload.endTime ?? 0
  const resolved = []
  for (const path of Object.keys(payload.before)) {
    const hasIssue = payload.warnings.some(message => message.includes(path) && !message.startsWith('[已校准]'))
    if (!hasIssue) continue
    let stat
    try {
      stat = statSync(join(cwd, path))
    } catch {
      continue
    }
    if (stat.mtimeMs > end + toleranceMs) continue
    const current = readFileSync(join(cwd, path), 'utf8')
    if (current === payload.after[path]) continue

    const turnEdits = edits
      .filter(edit => edit.path === path && edit.op === 'edit'
        && edit.time >= start && edit.time <= end
        && typeof edit.oldString === 'string' && edit.oldString
        && typeof edit.newString === 'string')
      .sort((a, b) => b.time - a.time)
    let before = current
    let reversed = true
    for (const edit of turnEdits) {
      if (!before.includes(edit.newString)) {
        reversed = false
        break
      }
      before = before.replace(edit.newString, edit.oldString)
    }
    payload.after[path] = current
    if (reversed) payload.before[path] = before
    payload.warnings = payload.warnings.filter(message => !message.includes(path))
    resolved.push(`[已校准] ${path}：用当前文件（mtime ${new Date(stat.mtimeMs).toISOString()}）修正 after${reversed ? '，并倒序反推 before' : '；before 仍为重放结果'}`)
  }
  payload.warnings.push(...resolved)
  return payload
}

/**
 * 为一条 item 生成快照。
 * @returns {{payload: object, compressed: Buffer, warnings: string[]}}
 */
export function makeSnapshot(item, { cwd, sessions, edits, candidates = 1, mtimeFallback = false }) {
  // NaN 会让 Math.max(1, candidates) 变 NaN，git log -NaN 静默失败、基线退化成空文件。
  if (!Number.isInteger(candidates) || candidates < 1) throw new Error(`candidates 必须是正整数，收到：${candidates}`)
  const warnings = []
  const startTime = item.source?.startTime ?? 0
  // gold 只收集 edit/write 工具的路径。纯 shell 的 Move-Item / Copy-Item / Set-Content
  // 也会改文件，但这些文件可能从没被编辑工具碰过，gold 里没有 → 快照空、验收看不到结果。
  // 按会话/轮次/时间窗过滤出本 item 的 shell 写入，把源和目标都补进快照。
  // 不能全量加 edits：它们按 cwd 汇总了所有会话所有轮次，会把无关文件拖进来。
  const shellPaths = edits
    .filter(edit => edit.source === 'shell'
      && (!item.source?.sessionId || !edit.sessionId || edit.sessionId === item.source.sessionId)
      && (item.source?.turn === undefined || item.source?.turn === null || edit.turn === item.source.turn)
      && edit.time >= startTime
      && edit.time <= (item.source?.endTime ?? Number.POSITIVE_INFINITY))
    .flatMap(edit => [edit.path, edit.from].filter(Boolean))
  const paths = [...new Set([
    ...(item.gold?.permanentPaths ?? []),
    ...(item.gold?.touchedPaths ?? []),
    ...shellPaths,
  ])].filter(Boolean)

  if (paths.length === 0) {
    warn(warnings, '本轮没有文件改动，快照为空')
  }
  for (const path of paths) {
    if (path.includes('..')) warn(warnings, `路径可疑，已从快照排除：${path}`)
  }
  const safePaths = paths.filter(path => !path.includes('..') && !TEMP_FILE.test(path))
  // 只保留与本 item 相关文件的编辑；全量编辑在 141 个会话里有上万条
  const relevantEdits = edits.filter(edit =>
    safePaths.includes(edit.path) || (edit.from && safePaths.includes(edit.from)))

  // 基线校准：最近的 commit 未必包含轮次前 session 里的全部改动。
  // 试多个候选 commit，选「到轮次开始时重放不匹配数」最少的那个。
  const commits = findBaseCommits(cwd, startTime, Math.max(1, candidates))
  let base = commits[0] ?? null
  let baseScore = Infinity
  for (const candidate of commits) {
    const probe = []
    replayFiles({ cwd, base: candidate, paths: safePaths, edits: relevantEdits, cutoffMs: startTime, warnings: probe })
    const score = probe.filter(message => /找不到 old_string|缺少 old_string/u.test(message)).length
    if (score < baseScore) {
      baseScore = score
      base = candidate
    }
    if (score === 0) break
  }
  if (!base) warnings.push('没有找到轮次开始前的 commit，基线按空文件处理')
  if (commits.length > 1 && base !== commits[0]) {
    warn(warnings, `基线校准选用 ${base.commit.slice(0, 7)}（比最近的 ${commits[0].commit.slice(0, 7)} 少 ${baseScore} 处重放冲突）`)
  }

  const before = replayFiles({ cwd, base, paths: safePaths, edits: relevantEdits, cutoffMs: startTime, warnings })
  const after = replayFiles({ cwd, base, paths: safePaths, edits: relevantEdits, cutoffMs: (item.source?.endTime ?? item.source?.startTime ?? 0) + 1, warnings })

  const beforeFiles = {}
  const afterFiles = {}
  for (const path of safePaths) {
    const b = before.get(path) ?? ''
    const a = after.get(path) ?? ''
    if (Buffer.byteLength(b, 'utf8') > MAX_FILE_BYTES || Buffer.byteLength(a, 'utf8') > MAX_FILE_BYTES) {
      warn(warnings, `${path} 超过 ${MAX_FILE_BYTES} 字节，快照中省略（建议人工补）`)
      continue
    }
    beforeFiles[path] = b
    afterFiles[path] = a
  }

  const payload = {
    schemaVersion: 1,
    itemId: item.id,
    cwd,
    baseCommit: base?.commit ?? null,
    baseCommitTime: base?.time ?? null,
    baseScore: Number.isFinite(baseScore) ? baseScore : null,
    baseCandidates: commits.length,
    startTime: item.source?.startTime ?? null,
    endTime: item.source?.endTime ?? null,
    before: beforeFiles,
    after: afterFiles,
    changedPaths: safePaths.filter(path => (beforeFiles[path] ?? '') !== (afterFiles[path] ?? '')),
    warnings,
  }
  if (mtimeFallback) reconcileWithCurrentFiles(payload, { cwd, edits: relevantEdits })
  return {
    payload,
    compressed: zstdCompressSync(Buffer.from(JSON.stringify(payload), 'utf8')),
    warnings: payload.warnings,
  }
}

/**
 * 从 item.gold.files 直接构造 before/after 快照，绕开 replayFiles。
 *
 * 背景：某些会话的 gold.files 里已存有每个文件的完整 contentPreview（编辑后）
 * 与 oldPreview（编辑前），但会话的 edit 时间窗与轮次没对上，replayFiles 拿不到
 * 内容，产出空快照。此路径直接用 build 阶段提取到的文件内容，不重放。
 *
 * 只在内容完整（contentPreview.length === contentLength）时采纳，截断的跳过并告警；
 * write 操作的 oldPreview 为空（新建文件），edit 的 oldPreview 是改动前内容。
 */
export function buildGoldAfterSnapshot(item, options = {}) {
  const warnings = []
  const files = Array.isArray(item?.gold?.files) ? item.gold.files : []
  const before = {}
  const after = {}
  let skipped = 0
  // 物化要能跑 check：必须先 git clone 完整基线仓库，再用 before/after 覆盖改动文件。
  // 没有基线时工作区只有几个改动文件，pytest 缺 conftest/依赖模块会全失败（假阴）。
  const cwd = item?.source?.cwd ?? options.cwd ?? null
  let base = options.baseCommit
    ? { commit: options.baseCommit, time: options.baseCommitTime ?? 0 }
    : (cwd ? findBaseCommit(cwd, item?.source?.startTime ?? 0) : null)
  if (!base) warn(warnings, '没找到基线 commit，物化工作区将只有改动文件（check 可能因缺依赖失败）')
  for (const entry of files) {
    const path = entry?.path
    if (!path || typeof path !== 'string') continue
    if (path.includes('..') || isAbsolute(path)) {
      warn(warnings, `路径可疑，已排除：${path}`)
      continue
    }
    if (entry.temporary) continue
    if (TEMP_FILE.test(path)) continue
    const content = typeof entry.contentPreview === 'string' ? entry.contentPreview : null
    const declared = entry.contentLength
    // 完整性校验：只有 preview 长度与声明长度一致才算完整内容，否则截断不可信。
    if (content === null || (typeof declared === 'number' && content.length !== declared)) {
      skipped++
      warn(warnings, `${path} 内容不完整（preview ${content?.length ?? 0} / 声明 ${declared ?? '?'}），已跳过`)
      continue
    }
    after[path] = content
    before[path] = typeof entry.oldPreview === 'string' ? entry.oldPreview : ''
  }
  if (Object.keys(after).length === 0) warn(warnings, 'gold.files 没有可用的完整文件内容')
  const payload = {
    schemaVersion: 1,
    itemId: item?.id ?? null,
    cwd,
    baseCommit: base?.commit ?? null,
    baseCommitTime: base?.time ?? null,
    source: 'gold.files',
    before,
    after,
    changedPaths: Object.keys(after).filter(path => (before[path] ?? '') !== (after[path] ?? '')),
    skippedFiles: skipped,
    warnings,
  }
  return { payload, compressed: zstdCompressSync(Buffer.from(JSON.stringify(payload), 'utf8')), warnings }
}

/** 读取压缩快照。 */
export function readSnapshot(file) {
  const text = zstdDecompressSync(readFileSync(file)).toString('utf8')
  return JSON.parse(text)
}

/**
 * 把一个快照物化成独立工作区：先克隆基线 commit，再覆盖轮次开始时的文件。
 * 源仓库只读；--shared 克隆用硬链接，不会复制整个仓库。
 */
export function materializeSnapshot(payload, targetDir) {
  const root = resolve(targetDir)
  mkdirSync(root, { recursive: true })
  if (payload.baseCommit && payload.cwd) {
    const cloned = git(payload.cwd, ['clone', '-q', '--shared', '--no-checkout', payload.cwd, root])
    if (cloned === null) throw new Error('git clone 基线仓库失败')
    const checked = git(root, ['checkout', '-q', payload.baseCommit])
    if (checked === null) throw new Error(`git checkout ${payload.baseCommit} 失败`)
  }
  for (const [path, content] of Object.entries(payload.before ?? {})) {
    if (path.includes('..') || isAbsolute(path)) throw new Error(`快照路径非法：${path}`)
    const full = resolve(root, path)
    if (!full.startsWith(root + sep) && full !== root) throw new Error(`快照路径越界：${path}`)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
  writeFileSync(join(root, '.s2b-snapshot.json'), JSON.stringify({
    itemId: payload.itemId,
    baseCommit: payload.baseCommit,
    changedPaths: payload.changedPaths,
    warnings: payload.warnings,
  }, null, 2), 'utf8')
  return root
}
