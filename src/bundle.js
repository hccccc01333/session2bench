/**
 * 自包含工作区打包。
 *
 * 多个 item 往往来自同一仓库的相邻轮次，文件大量重复（真实数据 1870 MB 里
 * 只有 99 MB 是唯一内容）。这里把每个文件按内容哈希存一份到 _blobs/，
 * 工作区目录里用硬链接指过去：磁盘上只占唯一内容的空间，但每个工作区看起来
 * 仍是完整独立的目录树，评测器的 fs.cp 会正常解引用复制。
 *
 * 硬链接跨平台失败时（例如跨盘符）按文件回退成普通复制，保证不丢内容。
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { link, mkdir, readdir, stat, copyFile, rm } from 'node:fs/promises'
import { join, dirname, parse, resolve } from 'node:path'
import { homedir } from 'node:os'
import { pipeline } from 'node:stream/promises'

const SKIP_DIRS = new Set(['.git'])

/** 本次进程内的哈希缓存，预检和打包共用，避免重复读盘。 */
const hashCache = new Map()

/** 流式算文件哈希，避免大文件一次性读入内存。 */
async function hashFile(file) {
  const info = await stat(file)
  const key = `${file}|${info.size}|${info.mtimeMs}`
  const cached = hashCache.get(key)
  if (cached) return cached
  const hash = createHash('sha256')
  await pipeline(createReadStream(file), hash)
  const value = hash.digest('hex')
  if (hashCache.size > 200000) hashCache.clear()
  hashCache.set(key, value)
  return value
}

/**
 * 精确估算打包所需空间：按内容哈希去重后的唯一字节数。
 * 用来替代「按总大小乘经验系数」的粗糙预检。
 */
export async function estimateUniqueBytes(roots) {
  const seen = new Set()
  let unique = 0
  for (const root of roots) {
    for (const rel of (await listFiles(root)).files) {
      const file = join(root, rel)
      const info = await stat(file)
      const hash = await hashFile(file)
      if (!seen.has(hash)) {
        seen.add(hash)
        unique += info.size
      }
    }
  }
  return unique
}

/** 递归收集工作区下所有文件，返回相对路径。 */
async function listFiles(root) {
  const out = []
  let skippedLinks = 0
  const walk = async (dir, prefix) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        await walk(join(dir, entry.name), join(prefix, entry.name))
      } else if (entry.isFile()) {
        out.push(join(prefix, entry.name))
      } else if (entry.isSymbolicLink()) {
        // 不跟随软链：它可能指向工作区外的文件，复制过来既泄密又会放大体积。
        // 但必须计数并报出来，否则导出会静默丢文件、judge 看不到真实状态。
        skippedLinks++
      }
    }
  }
  await walk(root, '')
  return { files: out, skippedLinks }
}

/**
 * 把源工作区按内容寻址写进 targetRoot。
 * @returns {{files:number, deduped:number, copies:number, bytes:number}}
 */
export async function bundleWorkspace(source, target, blobRoot) {
  const stats = { files: 0, deduped: 0, copies: 0, bytes: 0, skippedLinks: 0 }
  const list = await listFiles(source)
  stats.skippedLinks = list.skippedLinks
  for (const rel of list.files) {
    const src = join(source, rel)
    const dst = join(target, rel)
    const info = await stat(src)
    stats.files++
    stats.bytes += info.size
    await mkdir(dirname(dst), { recursive: true })

    const hash = await hashFile(src)
    const blob = join(blobRoot, hash.slice(0, 2), hash)
    try {
      await stat(blob)
    } catch {
      await mkdir(dirname(blob), { recursive: true })
      // 必须复制而非硬链接源文件：硬链接会让导出目录里的文件与用户原始仓库
      // 共享 inode，任何对成品工作区的写入都会直接改坏源项目。去重发生在
      // blob 层（相同内容只存一份），这里对唯一内容复制一次的开销可接受。
      await copyFile(src, blob)
    }
    try {
      await link(blob, dst)
      stats.deduped++
    } catch {
      await copyFile(blob, dst)
      stats.copies++
    }
  }
  return stats
}

/** 估算单个工作区的可去重字节数（跳过 .git）。 */
export async function workspaceSize(root) {
  let bytes = 0
  for (const rel of (await listFiles(root)).files) {
    bytes += (await stat(join(root, rel))).size
  }
  return bytes
}

/** 清空并重建目标目录。 */
export async function resetDir(dir) {
  // --out 直接来自命令行。若不拦住 '.'、家目录或盘符根目录，一次误输入就会
  // 把用户目录整个 rm -rf 掉；这里只拒绝明确的危险目标，正常子目录照常重建。
  const target = resolve(dir)
  const root = resolve(parse(target).root)
  if (target === root || target === resolve('.') || target === resolve(homedir())) {
    throw new Error(`拒绝清空危险目录：${target}`)
  }
  await rm(target, { recursive: true, force: true })
  await mkdir(target, { recursive: true })
}
