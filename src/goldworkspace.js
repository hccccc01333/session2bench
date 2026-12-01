/**
 * gold 工作区的准备与清理：validate 与 gradeaudit 共用同一套口径。
 *
 * 判分契约（全项目统一）：
 *   - check 是「任务完成后的验收命令」，因此只在 gold 态（初始工作区 + gold.after）
 *     运行才有意义；gold 态 pass 表示判分器有效。
 *   - 初始态运行只用于区分度审计（初始应 fail），由 gradeaudit 负责。
 *   - 源工作区全程只读；所有写入发生在临时副本里，结束时无条件清理。
 */

import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { lstatSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'

/**
 * gold.after 的键必须是工作区内的相对路径。
 * 拒绝：空键、NUL、绝对路径、盘符路径、UNC、任何 '..' 段、解析后逃出根目录。
 * Windows 反斜杠统一按分隔符处理。
 */
export function isSafeRelativePath(rawPath, root) {
  if (typeof rawPath !== 'string' || !rawPath || !rawPath.trim()) return false
  if (rawPath.includes('\0')) return false
  const normalized = rawPath.replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:/u.test(normalized)) return false
  if (normalized.split('/').some(segment => segment === '..')) return false
  const target = resolve(root, normalized)
  return target !== root && target.startsWith(root + sep)
}

/** 只复制普通文件/目录；符号链接一律跳过，避免把副本写到工作区外面。 */
export async function copyWorkspace(source, target) {
  await cp(source, target, {
    recursive: true,
    filter: entry => {
      try {
        return !lstatSync(entry).isSymbolicLink()
      } catch {
        return false
      }
    },
  })
}

/** 先把所有路径校验完再写，避免任何一条不安全路径造成部分写入。 */
export async function applyGold(after, root) {
  const paths = Object.keys(after ?? {})
  for (const path of paths) {
    if (!isSafeRelativePath(path, root)) {
      return { ok: false, reason: `gold.after 含不安全路径，已拒绝写入：${JSON.stringify(path)}` }
    }
  }
  for (const [path, content] of Object.entries(after ?? {})) {
    const target = resolve(root, path.replace(/\\/g, '/'))
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, String(content ?? ''), 'utf8')
  }
  return { ok: true }
}

/**
 * 在临时副本上准备初始态与 gold 态工作区。
 * @param {string} workspaceDir 源工作区（只读）
 * @param {object} after gold.after 文件状态
 * @param {{tmpRoot?: string, prefix?: string}} options
 * @param {(ctx:{initialDir:string, goldDir:string}) => Promise<any>} fn
 * @returns {Promise<any>} fn 的返回值
 */
export async function withGoldWorkspaces(workspaceDir, after, fn, options = {}) {
  let root = null
  try {
    root = await mkdtemp(join(options.tmpRoot ?? tmpdir(), options.prefix ?? 'goldws-'))
    const initialDir = join(root, 'initial')
    const goldDir = join(root, 'gold')
    await copyWorkspace(workspaceDir, initialDir)
    await copyWorkspace(workspaceDir, goldDir)
    const applied = await applyGold(after, goldDir)
    if (!applied.ok) throw new Error(applied.reason)
    return await fn({ initialDir, goldDir })
  } finally {
    if (root) await rm(root, { recursive: true, force: true }).catch(() => {})
  }
}
