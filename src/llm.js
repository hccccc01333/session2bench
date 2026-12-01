/**
 * OpenCode Go 网关的 OpenAI 兼容 chat seam。
 *
 * 不硬编码密钥：优先读环境变量，其次读 ~/.dsh/.credentials.yaml 的 refs。
 * 网关强制要求 x-opencode-session，缺失会返回 400 MissingSessionID。
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const OPENCODE_GO_BASE_URL = 'https://opencode.ai/inference/go/openai/v1'
export const DEFAULT_MODEL = 'hy4-flash-free'
export const DEFAULT_SESSION = 'dsh-harness'

/** 从 DSH 凭据文件里读一个 ref；找不到返回 null。 */
export async function readCredentialRef(name, credentialsPath = join(homedir(), '.dsh', '.credentials.yaml')) {
  let text
  try {
    text = await readFile(credentialsPath, 'utf8')
  } catch {
    return null
  }
  // refs 下的缩进不一定是 2 空格（4 空格 / tab 都合法 YAML）；
  // 用 [ \t]+ 而不是 \s+，避免 \s 跨行误吞换行符把顶层同名 key 也匹配进来。
  const pattern = new RegExp(`^[ \\t]+${name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}:[ \\t]*(.+?)[ \\t]*$`, 'mu')
  const match = pattern.exec(text)
  if (!match) return null
  return match[1].replace(/^["']|["']$/gu, '').trim()
}

/** 读取 API key：环境变量优先，其次 DSH 凭据文件。 */
export async function loadApiKey(envName = 'OPENCODE_GO_API_KEY') {
  // 环境变量常被 shell 配置或 .env 加载器带进尾随空白；原样当 key 用会得到
  // 难以定位的 401。trim 后再判空，空串则继续回退到凭据文件。
  const fromEnv = typeof process.env[envName] === 'string' ? process.env[envName].trim() : ''
  if (fromEnv) return fromEnv
  return readCredentialRef(envName)
}

/** 把模型回复里的 JSON 对象抠出来，兼容 ```json 围栏。 */
export function parseJsonObject(text) {
  const cleaned = String(text ?? '').trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(cleaned)
  const candidate = fenced?.[1] ?? cleaned
  const isValid = (value) => value && typeof value === 'object' && !Array.isArray(value) ? value : null
  try {
    const parsed = isValid(JSON.parse(candidate))
    if (parsed) return parsed
  } catch {
    // 落到下面的扫描：模型常在 JSON 前后加「好的，结果如下」之类的话
  }
  // 找第一个平衡的 JSON 对象（按字符串/转义状态扫描花括号），兼容前后白话和围栏。
  for (let start = 0; start < candidate.length; start++) {
    if (candidate[start] !== '{') continue
    let depth = 0
    let inString = false
    let escaped = false
    for (let i = start; i < candidate.length; i++) {
      const ch = candidate[i]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') inString = true
      else if (ch === '{') depth++
      else if (ch === '}') {
        depth--
        if (depth === 0) {
          try {
            const parsed = isValid(JSON.parse(candidate.slice(start, i + 1)))
            if (parsed) return parsed
          } catch {
            // 这个 { 不是有效对象起点，继续找下一个
          }
          break
        }
      }
    }
  }
  return null
}

/**
 * 创建 chat seam：(system, prompt) => 原始文本。
 * @param {object} options
 * @param {string} [options.model]
 * @param {string} [options.sessionId]
 * @param {string} [options.baseUrl]
 * @param {string} [options.apiKey]
 * @param {number} [options.timeoutMs]
 */
export function createOpencodeGoChat(options = {}) {
  const {
    model = DEFAULT_MODEL,
    sessionId = DEFAULT_SESSION,
    baseUrl = OPENCODE_GO_BASE_URL,
    apiKey,
    timeoutMs = 120_000,
  } = options
  // AbortSignal.timeout(NaN) 会立刻中止请求；显式传进来的非法值要在发起请求前拦下。
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) throw new Error(`timeoutMs 必须是正数，收到：${timeoutMs}`)
  return async function chat(system, prompt) {
    // 显式传入的 key 也做 trim：空白 key 会被当成有效值发出去，得到难定位的 401。
    const key = typeof apiKey === 'string' ? apiKey.trim() : apiKey
    if (!key) throw new Error('缺少 OpenCode Go API key（环境变量 OPENCODE_GO_API_KEY 或 ~/.dsh/.credentials.yaml）')
    const response = await fetch(`${baseUrl.replace(/\/$/u, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
        'x-opencode-session': sessionId,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: prompt },
        ],
        temperature: 0,
        stream: false,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const raw = await response.text()
    if (!response.ok) throw new Error(`OpenCode Go HTTP ${response.status}: ${raw.slice(0, 500)}`)
    const payload = JSON.parse(raw)
    const content = payload?.choices?.[0]?.message?.content
    if (typeof content !== 'string') throw new Error('OpenCode Go 返回内容不是文本')
    return content
  }
}

/** 带次数限制的重试；只重试网络/限流/5xx。 */
export async function withRetry(fn, { attempts = 3, delayMs = 800 } = {}) {
  // 非法次数会让循环一次都不执行、最后抛出 undefined；延迟为负会让定时器立即触发。
  if (!Number.isInteger(attempts) || attempts < 1) throw new Error(`attempts 必须是正整数，收到：${attempts}`)
  if (!Number.isFinite(delayMs) || delayMs < 0) throw new Error(`delayMs 必须是非负数字，收到：${delayMs}`)
  let last
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn()
    } catch (error) {
      last = error
      if (i === attempts - 1) break
      // 覆盖常见瞬时网络错误。原来只认小写 timeout/ECONN/fetch failed，
      // 结果 socket hang up、EAI_AGAIN（DNS 临时失败）、EHOSTUNREACH、
      // TimeoutError: signal timed out 这些都一次失败就放弃，网络抖动时任务直接挂掉。
      // 保留 i 标志容忍大小写；仍不重试鉴权/解析类等永久性错误。
      const retryable = /HTTP (429|5\d\d)|timed?[ -]?out|fetch failed|ECONN|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ENETRESET|EPIPE|socket hang up/iu.test(error.message ?? '')
      if (!retryable) break
      await new Promise(resolve => setTimeout(resolve, delayMs * (i + 1)))
    }
  }
  throw last
}
