/**
 * DSH 会话读取器。
 *
 * DSH 把会话写成 `session.v4.jsonl.zstd`：文件由若干独立的 zstd 帧拼接而成，
 * 每帧解压后是一段 JSONL。帧内每行要么是会话头（type=session），要么是带
 * seq 的事件行。本模块把这一切归一成 { header, events }。
 */

import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** 找到一个 buffer 里所有 zstd 帧的起始偏移。 */
function findFrameStarts(buffer) {
  const starts = []
  for (let i = 0; i + 4 <= buffer.length; i++) {
    if (
      buffer[i] === ZSTD_MAGIC[0] &&
      buffer[i + 1] === ZSTD_MAGIC[1] &&
      buffer[i + 2] === ZSTD_MAGIC[2] &&
      buffer[i + 3] === ZSTD_MAGIC[3]
    ) {
      starts.push(i)
    }
  }
  return starts
}

/**
 * 逐帧解压拼接式 zstd 文件；单帧损坏不会毁掉整个会话。
 *
 * 注意：zstd 魔数 28 b5 2f fd 有可能偶然出现在压缩数据内部。旧实现把每个
 * 魔数都当帧边界，一次误判就会把一个完整帧切成两段、两段都解压失败，整帧
 * 内容无声丢失。这里改为贪心尝试：把下一个候选边界当帧尾，只有真的能解压
 * 成功才认它是边界；失败的候选是压缩数据里的巧合字节，跳过继续往后找。
 * （已验证：截断帧必定解压失败，完整帧后面带多余数据仍能成功解压。）
 */
export function decompressFrames(buffer) {
  const starts = findFrameStarts(buffer)
  // 统一返回 {text, warnings}：旧代码在无魔数时返回裸字符串，调用方得做类型分支，
  // 而且一份叫 .zstd 却没魔数的文件会被静默当成 JSONL 读成空会话。
  if (starts.length === 0) {
    return { text: buffer.toString('utf8'), warnings: ['没有 zstd 魔数，按纯文本读取'] }
  }
  const parts = []
  const warnings = []
  let i = 0
  while (i < starts.length) {
    const from = starts[i]
    let decoded = null
    let next = i + 1
    for (let j = i + 1; j <= starts.length; j++) {
      const to = j < starts.length ? starts[j] : buffer.length
      try {
        const text = zstdDecompressSync(buffer.subarray(from, to)).toString('utf8')
        // Node 24.19 对「截断帧」不抛错，而是静默返回空 buffer；24.21 才抛
        // unexpected end of file。若把空结果当成功，压缩数据里的一次偶然魔数
        // 就会截断整个会话帧。会话帧一定含 JSON 行，空结果一律视为候选失败。
        if (text.length === 0) continue
        decoded = text
        next = j
        break
      } catch {
        // 这个魔数不是真正的帧尾，继续试下一个
      }
    }
    if (decoded === null) {
      warnings.push(`frame at ${from} 解压失败`)
      i++
      continue
    }
    parts.push(decoded)
    i = next
  }
  return { text: parts.join(''), warnings }
}

/** 把一行 JSON 归一成事件数组，兼容常见的打包行结构。 */
function expandRecord(record) {
  if (typeof record !== 'object' || record === null) return []
  if (typeof record.seq === 'number' && typeof record.type === 'string') return [record]
  // 打包行里的事件必须和单行事件遵循同一口径：没有数字 seq 会让后面的
  // events.sort((a,b) => a.seq - b.seq) 拿到 NaN，顺序随机、turn 的 seq 边界也失效。
  const valid = e => e && typeof e === 'object' && typeof e.type === 'string' && typeof e.seq === 'number'
  if (Array.isArray(record.events)) return record.events.filter(valid)
  if (Array.isArray(record.records)) return record.records.filter(valid)
  return []
}

/**
 * 读取一个会话文件（.zstd 或纯 .jsonl）。
 * @returns {{header: object, events: object[], warnings: string[], path: string}}
 */
export async function readSession(path) {
  const buffer = await readFile(path)
  const decompressed = /\.zstd$/iu.test(path)
    ? decompressFrames(buffer)
    : { text: buffer.toString('utf8'), warnings: [] }
  const { text } = decompressed
  const warnings = decompressed.warnings

  let header = null
  const events = []
  for (const line of text.split(/\r?\n/u)) {
    if (line.trim() === '') continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      warnings.push('跳过一行非法 JSON')
      continue
    }
    if (record?.type === 'session' && header === null) {
      header = record
      continue
    }
    for (const event of expandRecord(record)) events.push(event)
  }
  events.sort((a, b) => a.seq - b.seq)
  // 没有 session 头、也没有任何事件，说明这不是 DSH 会话（损坏文件、误传路径、
  // 或解压失败后的乱码）。过去会伪装成「id=unknown 的空会话」，让 build/stats
  // 显示 0 条而不报错——那是静默的数据丢失，必须尽早失败。
  if (header === null && events.length === 0) {
    throw new Error(`${path} 不含会话头或事件，不是有效的 DSH 会话文件`)
  }
  return {
    header: header ?? { type: 'session', id: 'unknown', createdAt: 0 },
    events,
    warnings,
    path,
  }
}

/** 递归找出目录下所有 DSH 会话文件。 */
export async function findSessionFiles(root) {
  const found = []
  async function walk(dir) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (/(?:session(?:\.v\d+)?\.jsonl(?:\.zstd)?|\.jsonl\.zstd)$/iu.test(entry.name)) found.push(full)
    }
  }
  const info = await stat(root).catch(() => null)
  if (info?.isFile()) return [root]
  await walk(root)
  return found.sort()
}
