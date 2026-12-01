/**
 * 工具调用 agent 执行器。
 *
 * 与 trial.js 的「文本作答 + judge」不同：这里让模型在真实工作区里调用工具
 * 改文件，循环结束后跑 verifier.check 判分，测的是「能否真的把文件改对」。
 *
 * 安全底线：所有写操作只发生在调用方提供的 workspaceDir（已复制的临时副本）
 * 内；路径穿越、绝对路径、盘符路径一律拒绝；run_command 只放行白名单前缀。
 * 绝不在这里复制或清理工作区——源目录的生命周期归调用方管。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'

import { cleanRubric } from './polish.js'
import { runCheck } from './validate.js'
import { DEFAULT_MODEL, DEFAULT_SESSION, OPENCODE_GO_BASE_URL, loadApiKey } from './llm.js'

/** 单次 read_file 最多返回的字符数，防止把大文件整塞进对话。 */
const READ_LIMIT = 8000
/** list_files 最多返回的文件数。 */
const LIST_LIMIT = 200
/** run_command 的超时与回显上限。 */
const COMMAND_TIMEOUT_MS = 30_000
const COMMAND_TAIL = 4000
/** 只放行这些前缀；其余命令（含 rm -rf）直接拒绝。 */
const COMMAND_PREFIXES = ['python ', 'python3 ', 'pytest ', 'node ', 'npm test', 'pip ']
/** list_files 跳过的目录。 */
const SKIP_DIRS = new Set(['node_modules', '.git'])

const AGENT_SYSTEM = [
  '你是一个软件工程 agent。用户会给出需求和验收标准，你必须用工具在工作区里完成实际的文件改动，而不是只给文字答复或描述计划。',
  '可用工具：read_file（读文件）、write_file（写文件）、edit_file（替换文件内容）、list_files（列文件）、run_command（在白名单内执行命令）。',
  '先用 list_files / read_file 了解现状，再用 write_file / edit_file 落盘；修改后用 run_command 跑必要的检查。',
  '路径一律用工作区内的相对路径，禁止绝对路径和 ..。完成所有改动后停止调用工具，直接给出简短结论。',
  '重要：读文件必须用 read_file，不要用 run_command 跑 python -c / cat / type 去读文件——那会浪费步数且容易失败。',
  '重要：run_command 只能执行单行命令，命令里不能有换行符（不支持 heredoc / 反引号多行）；用 python 不要用 python3（本机只有 python）。',
  '重要：尽快落盘——了解现状后立刻用 write_file / edit_file 做改动，不要反复探索；验收标准里点名要创建的文件一定要创建。',
  '重要：你的工具调用次数有限。用 list_files 掌握结构、read_file 精读关键文件即可，前 10 步内必须开始写文件；不要在探索上耗尽预算。',
].join('\n')

/** OpenAI function calling 格式的 5 个工具定义。 */
export function buildTools() {
  return [
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: '读取工作区内的 UTF-8 文本文件，返回内容（最多 8000 字）。路径必须是工作区内的相对路径。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '相对路径，例如 src/main.js' },
          },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'write_file',
        description: '把内容写入工作区内的文件，自动创建父目录；路径必须在工作区内。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '相对路径' },
            content: { type: 'string', description: '要写入的完整文本内容' },
          },
          required: ['path', 'content'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'edit_file',
        description: '读取文件，把首次出现的 old 替换为 new 后写回；old 不存在会返回明确错误。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '相对路径' },
            old: { type: 'string', description: '要替换的原文本' },
            new: { type: 'string', description: '替换后的文本' },
          },
          required: ['path', 'old', 'new'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'list_files',
        description: '列出工作区内的文件相对路径（跳过 node_modules 与 .git，最多 200 个）。',
        parameters: {
          type: 'object',
          properties: {
            dir: { type: 'string', description: '要列举的子目录，缺省为工作区根目录' },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'run_command',
        description: '在工作区执行白名单命令（python / python3 / pytest / node / npm test / pip 前缀），超时 30 秒。',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: '以白名单前缀开头的命令' },
          },
          required: ['command'],
        },
      },
    },
  ]
}

/**
 * 把模型给的相对路径限制在 root 内。
 * 拒绝：空串、NUL、绝对路径、盘符路径、UNC、任何 '..' 段、解析后逃出根目录。
 * Windows 反斜杠统一按分隔符处理。allowRoot 只给 list_files 用（dir 缺省是 '.'）。
 */
function resolveWithin(root, rawPath, { allowRoot = false } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return { error: '路径必须是非空字符串' }
  if (rawPath.includes('\0')) return { error: '路径含 NUL，已拒绝' }
  const normalized = rawPath.replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:/u.test(normalized)) {
    return { error: `拒绝绝对路径或盘符路径：${JSON.stringify(rawPath)}` }
  }
  const parts = normalized.split('/')
  if (parts.some(part => part === '..')) return { error: `拒绝路径穿越（..）：${JSON.stringify(rawPath)}` }
  const absolute = resolve(root, normalized)
  if (absolute === root) {
    return allowRoot ? { absolute, relative: '' } : { error: `路径指向工作区根目录，不是文件：${JSON.stringify(rawPath)}` }
  }
  if (!absolute.startsWith(root + sep)) return { error: `路径逃出工作区，已拒绝：${JSON.stringify(rawPath)}` }
  return { absolute, relative: parts.filter(part => part && part !== '.').join('/') }
}

/** 确认目标不是符号链接：符号链接可能指向工作区外，写入会破坏隔离。 */
function rejectSymlink(absolute) {
  try {
    if (existsSync(absolute) && lstatSync(absolute).isSymbolicLink()) return '拒绝写入符号链接（可能指向工作区外）'
  } catch (error) {
    return `检查路径失败：${error.message}`
  }
  return null
}

/** read_file：读 UTF-8 文本，超过 8000 字截断并标记。 */
function toolReadFile(root, args) {
  const loc = resolveWithin(root, args?.path)
  if (loc.error) return { error: loc.error }
  try {
    const content = readFileSync(loc.absolute, 'utf8')
    return { ok: true, path: loc.relative, content: content.slice(0, READ_LIMIT), truncated: content.length > READ_LIMIT }
  } catch (error) {
    return { error: `读取失败：${error.message}` }
  }
}

/** write_file：建父目录后整文件写入。 */
function toolWriteFile(root, args) {
  const loc = resolveWithin(root, args?.path)
  if (loc.error) return { error: loc.error }
  if (typeof args?.content !== 'string') return { error: 'content 必须是字符串' }
  const linkProblem = rejectSymlink(loc.absolute)
  if (linkProblem) return { error: linkProblem }
  try {
    mkdirSync(dirname(loc.absolute), { recursive: true })
    writeFileSync(loc.absolute, args.content, 'utf8')
    return { ok: true, path: loc.relative, bytes: Buffer.byteLength(args.content, 'utf8') }
  } catch (error) {
    return { error: `写入失败：${error.message}` }
  }
}

/** edit_file：只替换首次出现；old 不存在要明确报错，不静默写回。 */
function toolEditFile(root, args) {
  const loc = resolveWithin(root, args?.path)
  if (loc.error) return { error: loc.error }
  if (typeof args?.old !== 'string' || args.old === '') return { error: 'old 必须是非空字符串' }
  if (typeof args?.new !== 'string') return { error: 'new 必须是字符串' }
  const linkProblem = rejectSymlink(loc.absolute)
  if (linkProblem) return { error: linkProblem }
  let content
  try {
    content = readFileSync(loc.absolute, 'utf8')
  } catch (error) {
    return { error: `读取失败：${error.message}` }
  }
  const index = content.indexOf(args.old)
  if (index < 0) return { error: `未找到要替换的内容（old）：${args.old.slice(0, 80)}` }
  const updated = content.slice(0, index) + args.new + content.slice(index + args.old.length)
  try {
    writeFileSync(loc.absolute, updated, 'utf8')
    return { ok: true, path: loc.relative, replaced: true }
  } catch (error) {
    return { error: `写回失败：${error.message}` }
  }
}

/** list_files：递归列相对路径，跳过 node_modules/.git 和符号链接。 */
function toolListFiles(root, args) {
  // 空字符串也当根目录：模型常传 {"dir":""}，不该因此浪费一步报「路径必须是非空字符串」。
  const loc = resolveWithin(root, args?.dir || '.', { allowRoot: true })
  if (loc.error) return { error: loc.error }
  if (!existsSync(loc.absolute)) return { error: `目录不存在：${loc.relative || '.'}` }
  const files = []
  let walkError = null
  let truncated = false
  const walk = (dir, prefix) => {
    if (files.length >= LIST_LIMIT) {
      truncated = true
      return
    }
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      walkError = `列举目录失败：${error.message}`
      return
    }
    for (const entry of entries) {
      if (files.length >= LIST_LIMIT) {
        truncated = true
        break
      }
      const child = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        walk(join(dir, entry.name), child)
      } else if (entry.isFile()) {
        files.push(child)
      }
    }
  }
  walk(loc.absolute, loc.relative)
  if (walkError) return { error: walkError }
  return { ok: true, dir: loc.relative || '.', files, truncated }
}

/**
 * run_command：只放行白名单前缀。
 * 这里按前缀放行（不解析 shell 语法），但换行/NUL 是常见的绕过手法，先挡掉；
 * 真正的 shell 拆分交给 spawnSync(shell: true)，这样 python -c "..." 里的引号和分号不会被拆坏。
 */
function toolRunCommand(root, args) {
  const raw = args?.command
  if (typeof raw !== 'string' || !raw.trim()) return { error: 'command 必须是非空字符串' }
  if (/[\r\n\0]/u.test(raw)) return { error: '命令含换行或 NUL，已拒绝' }
  const command = raw.trim().replace(/\s+/gu, ' ')
  if (!COMMAND_PREFIXES.some(prefix => command.startsWith(prefix))) {
    return { error: `命令不在白名单内，已拒绝：${command.slice(0, 80)}（允许前缀：python / python3 / pytest / node / npm test / pip）` }
  }
  // 拦截「用 python -c 读文件」的探索式命令：模型偏爱它（能带行号/grep），
  // 会耗尽步数却始终不落盘。读文件请统一用 read_file；这里只挡 `-c` 且
  // 明确含读文件原语的命令，不影响 pytest / 运行脚本等合法验证。
  if (/\b(?:python|python3)\s+-c\b/iu.test(command) && /\b(?:open\s*\(|read_text\s*\(|readlines\s*\(|\.read\s*\()/iu.test(command)) {
    return { error: '读取文件请用 read_file 工具（可带路径精读），不要用 python -c 读文件——这会浪费工具调用预算。' }
  }
  let result
  try {
    result = spawnSync(command, {
      cwd: root,
      shell: true,
      encoding: 'utf8',
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, PYTHONUTF8: '1' },
    })
  } catch (error) {
    return { error: `命令启动失败：${error.message}` }
  }
  const stdout = String(result.stdout ?? '').slice(-COMMAND_TAIL)
  const stderr = String(result.stderr ?? '').slice(-COMMAND_TAIL)
  if (result.error) {
    const reason = result.error.code === 'ETIMEDOUT' ? '命令执行超时（30 秒）' : result.error.message
    return { error: reason, stdout, stderr }
  }
  if (result.status === null) return { error: '命令被终止或超时', stdout, stderr }
  return {
    ok: result.status === 0,
    exitCode: result.status,
    stdout,
    stderr,
    ...(result.status === 0 ? {} : { error: `命令退出码 ${result.status}` }),
  }
}

/** 工具名 → 实现；未知工具在 dispatcher 里统一返回错误结果。 */
const TOOL_HANDLERS = {
  read_file: toolReadFile,
  write_file: toolWriteFile,
  edit_file: toolEditFile,
  list_files: toolListFiles,
  run_command: toolRunCommand,
}

/** 单个工具调用：参数畸形/工具不存在都返回 {error}，绝不向上抛。 */
function dispatchTool(name, args, root) {
  const handler = TOOL_HANDLERS[name]
  if (typeof handler !== 'function') return { error: `未知工具：${JSON.stringify(name)}` }
  try {
    return handler(root, args ?? {})
  } catch (error) {
    // 兜底：任何意料外的工具内部异常也变成结构化结果，不打断主循环。
    return { error: `工具 ${name} 执行异常：${error?.message ?? error}` }
  }
}

/** 把注入的 chat 返回值规整成 assistant message；兼容 choices / message 包装。 */
function normalizeMessage(raw) {
  let message = raw
  if (message && typeof message === 'object' && !Array.isArray(message) && !message.tool_calls && message.message) {
    message = message.message
  }
  if (message?.choices?.[0]?.message) message = message.choices[0].message
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return { role: 'assistant', content: String(message ?? '') }
  }
  return {
    ...message,
    role: 'assistant',
    content: typeof message.content === 'string' ? message.content : String(message.content ?? ''),
  }
}

/** 提取 tool_calls；非数组或缺 function 的条目忽略。 */
function extractToolCalls(message) {
  const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : []
  return calls.filter(call => call && typeof call === 'object' && call.function && typeof call.function === 'object')
}

/** 解析 function.arguments：可能是 JSON 字符串，也可能已经是对象（注入的测试 seam）。 */
function parseArgs(raw) {
  let args = raw
  if (typeof args === 'string') {
    if (!args.trim()) return {}
    args = JSON.parse(args)
  }
  if (args === null || args === undefined) return {}
  if (typeof args !== 'object' || Array.isArray(args)) throw new Error('工具参数必须是 JSON 对象')
  return args
}

function buildUserPrompt(item) {
  // 用全项目统一的 cleanRubric：过滤「用户接受信号 / 执行声明 / 可执行验证」等元数据。
  const rules = cleanRubric(item?.rubric ?? []).rubric
  const check = typeof item?.verifier?.check === 'string' ? item.verifier.check.trim() : ''
  // 关键：cleanRubric 会把「可执行验证」当元数据过滤掉，但那往往是唯一告诉 agent
  // check 跑哪条命令、要创建哪个测试文件的信息。过滤后 agent 只看到「修某个 bug」，
  // 永远不会创建 check 点名的测试文件 —— 导致 no tests ran 全 FAIL。
  // 所以把 check 明确作为验收指令重新加回来。
  const checkLine = check
    ? `\n\n验收命令（你必须让它在工作区里成功执行，若它引用某个测试文件你必须创建该文件）：\n${check}`
    : ''
  return `需求：${item?.prompt ?? ''}\n验收标准：\n${rules.join('\n')}${checkLine}`
}

function errorMessage(error) {
  return error?.message ? String(error.message) : String(error)
}

/**
 * 从 check 命令里提取它引用的测试文件路径，作为「可信 grader」。
 * 只认 pytest 风格的 test_*.py / tests/ 路径，避免把 -c 参数、shell 片段误判成路径。
 */
function extractGraderPaths(check) {
  if (typeof check !== 'string') return []
  const paths = new Set()
  for (const match of check.matchAll(/(?:\btests?\/|\b)test_[A-Za-z0-9_./\\-]+\.(?:py|js|ts|mjs)\b/giu)) {
    paths.add(match[0])
  }
  return [...paths]
}

/**
 * grader 隔离：跑 check 前把 check 引用的测试文件用 gold.after（会话作者的权威
 * 版本）覆盖回工作区，防止 agent 自造一个 trivial 测试来糊弄 check（reward hacking）。
 * 只覆盖能从 gold.after 拿到内容的测试文件——拿不到就跳过（不制造假失败）。
 * @returns {{restored: string[], notes: string[]}}
 */
function restoreGraderFiles(root, check, goldAfter, notes = []) {
  const restored = []
  for (const path of extractGraderPaths(check)) {
    const content = goldAfter?.[path]
    if (typeof content !== 'string') continue
    const loc = resolveWithin(root, path)
    if (loc.error) {
      notes.push(`grader 路径非法 ${path}: ${loc.error}`)
      continue
    }
    try {
      mkdirSync(dirname(loc.absolute), { recursive: true })
      writeFileSync(loc.absolute, content, 'utf8')
      restored.push(path)
    } catch (error) {
      notes.push(`grader 覆盖失败 ${path}: ${errorMessage(error)}`)
    }
  }
  return { restored, notes }
}

/** 创建内部 chat：OpenCode Go 的 OpenAI 标准 function calling 接口。 */
async function createBuiltinChat({ apiKey, model, baseUrl, sessionId, timeoutMs, maxTokens = 16000 }) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : (await loadApiKey())
  if (!key) throw new Error('缺少 OpenCode Go API key（环境变量 OPENCODE_GO_API_KEY 或 ~/.dsh/.credentials.yaml）')
  return async (messages, tools) => {
    const response = await fetch(`${baseUrl.replace(/\/$/u, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
        'x-opencode-session': sessionId,
      },
      // 默认 16000：write_file 一次要写入整个文件，4000 token 连一个 18KB 测试文件
      // 都装不下，模型会一直「想写写不出」而退化成反复读文件。
      body: JSON.stringify({ model, messages, tools, tool_choice: 'auto', max_tokens: maxTokens }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const raw = await response.text()
    if (!response.ok) throw new Error(`OpenCode Go HTTP ${response.status}: ${raw.slice(0, 500)}`)
    let payload
    try {
      payload = JSON.parse(raw)
    } catch (error) {
      throw new Error(`OpenCode Go 返回不是合法 JSON：${error.message}`)
    }
    const message = payload?.choices?.[0]?.message
    if (!message) throw new Error('OpenCode Go 返回缺少 choices[0].message')
    return message
  }
}

/** 把 runCheckFn 的返回值规整成 finalCheck 的三字段口径。 */
function normalizeFinalCheck(value) {
  const result = value && typeof value === 'object' ? value : {}
  const status = ['pass', 'fail', 'error', 'skipped'].includes(result.status) ? result.status : 'error'
  return {
    status,
    exitCode: result.exitCode ?? null,
    output: String(result.output ?? '').slice(-8000),
  }
}

/**
 * 执行一个 item 的工具调用循环。
 * @param {object} item
 * @param {object} options
 * @returns {Promise<{steps:number, tools:string[], finalCheck:object, success:boolean, error:string|null, stepsInfo:object[], messages:object[]}>}
 */
export async function executeAgent(item, options = {}) {
  const maxSteps = options.maxSteps ?? 8
  if (!Number.isInteger(maxSteps) || maxSteps < 1) throw new Error(`maxSteps 必须是正整数，收到：${maxSteps}`)
  const timeoutMs = options.timeoutMs ?? 120_000
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) throw new Error(`timeoutMs 必须是正数，收到：${timeoutMs}`)
  const workspaceDir = options.workspaceDir ?? item?.workspace?.workspaceDir
  if (typeof workspaceDir !== 'string' || !workspaceDir.trim()) {
    throw new Error('缺少 workspaceDir：必须提供已复制的临时工作区，agent 不会写源目录')
  }
  const root = resolve(workspaceDir)

  // 测试必须注入 chatWithTools；不注入时才真的连网关。
  const chat = typeof options.chatWithTools === 'function'
    ? options.chatWithTools
    : await createBuiltinChat({
      apiKey: options.apiKey,
      model: options.model ?? DEFAULT_MODEL,
      baseUrl: options.baseUrl ?? OPENCODE_GO_BASE_URL,
      sessionId: options.sessionId ?? DEFAULT_SESSION,
      timeoutMs,
      maxTokens: options.maxTokens ?? 16000,
    })
  const checkFn = typeof options.runCheckFn === 'function' ? options.runCheckFn : runCheck
  const onStep = typeof options.onStep === 'function' ? options.onStep : null

  const tools = buildTools()
  const messages = [
    { role: 'system', content: AGENT_SYSTEM },
    { role: 'user', content: buildUserPrompt(item) },
  ]
  const stepsInfo = []
  const toolsUsed = []
  let steps = 0
  let loopError = null

  // 探索预算：防止模型陷入「反复读文件、始终不落盘」的循环。
  // 读/列/命令类调用累计超过预算且还没成功写过文件时，拦截探索调用，
  // 逼它转向 write_file/edit_file。落盘后解除限制；每 2 次拦截放行 1 次
  // 作为逃生阀，避免任务确实需要先读很多时被彻底卡死。
  const exploreBudget = options.exploreBudget ?? 12
  const EXPLORE_TOOLS = new Set(['list_files', 'read_file', 'run_command'])
  let explorationSteps = 0
  let blockedExplorations = 0
  let hasWritten = false

  for (let step = 1; step <= maxSteps; step++) {
    let rawMessage
    try {
      rawMessage = await chat(messages, tools)
    } catch (error) {
      loopError = errorMessage(error)
      break
    }
    const message = normalizeMessage(rawMessage)
    messages.push(message)
    const calls = extractToolCalls(message)
    // finish_reason=stop 或没有 tool_calls：模型收尾，结束循环。
    if (!calls.length) break

    let reachedLimit = false
    for (const [index, call] of calls.entries()) {
      if (steps >= maxSteps) {
        reachedLimit = true
        break
      }
      const name = typeof call.function.name === 'string' ? call.function.name : ''
      const callId = call.id ?? `call-${step}-${index}`
      let args = null
      let result
      try {
        args = parseArgs(call.function.arguments)
      } catch (error) {
        result = { error: `工具参数不是合法 JSON：${errorMessage(error)}` }
      }
      if (!result) {
        // 探索预算守卫：未落盘且探索已超预算时，拦下探索类调用。
        if (!hasWritten && EXPLORE_TOOLS.has(name) && explorationSteps >= exploreBudget) {
          blockedExplorations++
          // 逃生阀：每 2 次拦截放行 1 次，任务确实需要多读时不会彻底卡死。
          if (blockedExplorations % 2 !== 0) {
            result = {
              error: `探索预算已用尽（${explorationSteps} 次读/列/命令），但你还没有写入任何文件。请立即用 write_file 或 edit_file 落盘实现改动；只有确实必须再读一次时才会放行。`,
            }
          }
        }
        if (!result) result = dispatchTool(name, args, root)
      }
      // 统计探索步数；写文件成功即视为落盘，解除探索限制。
      if (EXPLORE_TOOLS.has(name) && !result?.error) explorationSteps++
      if ((name === 'write_file' || name === 'edit_file') && !result?.error) hasWritten = true

      steps++
      toolsUsed.push(name)
      const info = { step, tool: name, args }
      if (typeof result?.error === 'string') info.error = result.error
      else info.result = result
      stepsInfo.push(info)
      if (onStep) {
        try {
          onStep(info)
        } catch {
          // 观测回调自身故障不应带崩执行循环。
        }
      }
      messages.push({ role: 'tool', tool_call_id: callId, content: JSON.stringify(result) })
    }
    if (reachedLimit) break
  }

  // grader 隔离：check 引用的测试文件用会话作者的 gold 版本覆盖回来，
  // 避免 agent 自造 trivial 测试让 check 虚通过。gold.after 在 materialized
  // item 上通常是 item.after，也兼容 item.gold.after。
  const goldAfter = item?.gold?.after ?? item?.after ?? {}
  const graderNotes = []
  const { restored: graderRestored } = restoreGraderFiles(
    root, item?.verifier?.check, goldAfter, graderNotes,
  )

  let finalCheck
  try {
    finalCheck = normalizeFinalCheck(await checkFn(item?.verifier?.check, { cwd: workspaceDir, timeoutMs }))
  } catch (error) {
    finalCheck = { status: 'error', exitCode: null, output: errorMessage(error).slice(-8000) }
  }

  return {
    steps,
    tools: toolsUsed,
    finalCheck,
    success: finalCheck.status === 'pass',
    error: loopError,
    stepsInfo,
    messages,
    graderRestored,
    graderNotes,
  }
}

/** 百分比格式化：null / 非法值显示占位符。 */
function pct(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '-'
  return `${(value * 100).toFixed(1)}%`
}

/** 单行化输出片段：换行会破坏 Markdown 列表的可读性。 */
function snippet(value, limit = 200) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, limit)
}

/** agent 执行结果汇总报告：总览 + 失败明细（含 check 输出片段）。 */
export function executeAgentReport(results) {
  const list = Array.isArray(results) ? results : []
  const successCount = list.filter(result => result?.success === true || result?.finalCheck?.status === 'pass').length
  const rate = list.length ? successCount / list.length : null
  const totalSteps = list.reduce((sum, result) => sum + (Number.isFinite(result?.steps) ? result.steps : 0), 0)
  const avgSteps = list.length ? totalSteps / list.length : null
  const lines = [
    '# Agent 工具执行实测报告',
    '',
    `- 题数：${list.length}`,
    `- 成功数：${successCount}`,
    `- 成功率：${pct(rate)}`,
    `- 平均步数：${avgSteps === null ? '-' : avgSteps.toFixed(1)}`,
    '',
    '## 失败明细',
    '',
  ]
  if (!list.length) {
    lines.push('暂无数据：没有可执行的 agent 结果。', '')
  } else {
    const failures = list.filter(result => result?.success !== true && result?.finalCheck?.status !== 'pass')
    if (!failures.length) {
      lines.push('无失败条目。', '')
    } else {
      for (const result of failures) {
        const output = snippet(result?.finalCheck?.output ?? result?.error)
        lines.push(`- ${result?.id ?? '(无 id)'}：状态 ${result?.finalCheck?.status ?? '(无)'}，步数 ${result?.steps ?? 0}`)
        if (result?.error) lines.push(`  - 循环错误：${snippet(result.error, 160)}`)
        lines.push(`  - finalCheck 输出片段：${output || '(空)'}`)
      }
      lines.push('')
    }
  }
  return lines.join('\n')
}
