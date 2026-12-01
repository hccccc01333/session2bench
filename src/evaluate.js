/**
 * 对「读文件 → 若干次 replace → 写回」这类脚本做静态求值。
 *
 * 不执行会话里的任意代码：只识别 read_text/ReadAllText 加 replace/Replace 的
 * 有限模式，把最终的替换序列交给快照重放器应用。
 */

/** Python/JS 风格字符串字面量里的转义。 */
function unescape(text) {
  const map = { n: '\n', r: '\r', t: '\t', 0: '\0' }
  return String(text ?? '').replace(/\\([\\'"`nrt0])/gu, (whole, c) => map[c] ?? c)
}

function literal(value, env) {
  const raw = String(value ?? '').trim()
  const quoted = /^(["'])([\s\S]*)\1$/u.exec(raw)
  if (quoted) return unescape(quoted[2])
  const name = raw.replace(/^\$/u, '')
  return env.literals.has(name) ? env.literals.get(name) : null
}

function makeEnv() {
  return { literals: new Map(), paths: new Map(), chains: new Map() }
}

/** 收集字面量变量（含 PowerShell here-string 和 Python Path 别名）。 */
function collectAssignments(command, env) {
  const here = /\$?([A-Za-z_]\w*)\s*=\s*@(['"])\r?\n([\s\S]*?)\r?\n\2@/gu
  for (const m of command.matchAll(here)) env.literals.set(m[1], m[3])

  const simple = /\$?([A-Za-z_]\w*)\s*=\s*(["'])([\s\S]*?)\2/gu
  for (const m of command.matchAll(simple)) {
    if (!env.literals.has(m[1])) env.literals.set(m[1], unescape(m[3]))
  }

  const pyPath = /\b([A-Za-z_]\w*)\s*=\s*(?:pathlib\.)?Path\(\s*(["'])(.*?)\2\s*\)/gu
  for (const m of command.matchAll(pyPath)) env.paths.set(m[1], unescape(m[3]))
}

/** 收集「变量 = 读文件」关系。 */
function collectReads(command, env, out) {
  const csRead = /\$([A-Za-z_]\w*)\s*=\s*\[System\.IO\.File\]::ReadAllText\(\s*(.*?)\s*\)/giu
  for (const m of command.matchAll(csRead)) {
    const path = literal(m[2], env)
    if (path) env.chains.set(m[1], { path, transforms: [] })
  }
  // 带引号的路径允许包含空格（如 "C:\Program Files\a.txt"）；
  // 旧写法 (["']?)([^\s"']+)\2 遇到引号内的空格就匹配失败，整条读-替换-写链路丢失。
  const psRead = /\$([A-Za-z_]\w*)\s*=\s*Get-Content\s+(?:-Raw\s+)?(?:"([^"]+)"|'([^']+)'|(\S+))/giu
  for (const m of command.matchAll(psRead)) {
    const path = m[2] ?? m[3] ?? m[4]
    if (path) env.chains.set(m[1], { path, transforms: [] })
  }

  const pyReadVar = /\b([A-Za-z_]\w*)\s*=\s*\w+\.read_text\(/gu
  for (const m of command.matchAll(pyReadVar)) {
    const alias = /\b([A-Za-z_]\w*)\.read_text\(/u.exec(m[0])?.[1]
    const path = env.paths.get(alias)
    if (path) env.chains.set(m[1], { path, transforms: [] })
  }
  const pyReadInline = /(?:pathlib\.)?Path\(\s*(["'])(.*?)\1\s*\)\s*\.\s*read_text\(/gu
  let synthetic = 0
  for (const m of command.matchAll(pyReadInline)) {
    const name = `__inline${synthetic++}`
    env.paths.set(name, unescape(m[2]))
    env.chains.set(name, { path: unescape(m[2]), transforms: [] })
  }
  void out
}

/** 把 `x.replace(a,b).replace(c,d)` 形式解析成替换步骤。 */
/** 找到 `.replace(` 后第一个参数（支持括号内嵌套）。 */
function callArgs(text, openIndex) {
  let depth = 0
  let comma = -1
  let quote = null
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      // 字符串字面量里的逗号/括号不是参数分隔符：`replace("a,b", "c")`
      if (ch === '\\') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (depth === 0) {
        const body = text.slice(openIndex + 1, i)
        const relComma = comma - openIndex - 1
        const parts = comma < 0 ? [body] : [body.slice(0, relComma), body.slice(relComma + 1)]
        return parts
      }
    } else if (ch === ',' && depth === 1 && comma < 0) comma = i
  }
  return null
}

function parseReplaceChain(expression, env, baseVar) {
  const steps = []
  const re = /\.replace\s*\(/giu
  for (const m of expression.matchAll(re)) {
    const parts = callArgs(expression, m.index + m[0].length - 1)
    if (!parts || parts.length < 2) return null
    const oldValue = literal(parts[0], env)
    const newValue = literal(parts[1], env)
    if (oldValue === null || newValue === null) return null
    if (oldValue === '') continue // split('') 会逐字符插入，不能当替换用
    steps.push({ old: oldValue, new: newValue })
  }
  if (steps.length === 0) return null
  // 仅支持以已知变量为根的链，避免把无关表达式误判成写文件
  const root = String(expression).split('.')[0].replace(/^\$/u, '').trim()
  if (root !== baseVar.replace(/^\$/u, '')) return null
  return steps
}

/** 收集「变量 = 变量.replace(...)」。 */
function collectReplaces(command, env) {
  const cs = /\$?([A-Za-z_]\w*)\s*=\s*(\$?\1(?:\s*\.\s*(?:Replace|replace)\([^;]*\))+)/giu
  for (const m of command.matchAll(cs)) {
    const chain = env.chains.get(m[1])
    if (!chain) continue
    const steps = parseReplaceChain(m[2], env, m[1])
    if (steps) chain.transforms.push(...steps)
  }
  // PowerShell 的 .Replace(...) 大小写形式
  const csUpper = /\$?([A-Za-z_]\w*)\s*=\s*(\$?\1(?:\s*\.\s*Replace\([^;]*\))+)/gu
  for (const m of command.matchAll(csUpper)) {
    const chain = env.chains.get(m[1])
    if (!chain || chain.transforms.length) continue
    const steps = parseReplaceChain(m[2], env, m[1])
    if (steps) chain.transforms.push(...steps)
  }
}

/**
 * 解析命令里的「读 → 替换 → 写」链路。
 * @returns {{path: string, op: 'transform', transforms: {old:string,new:string}[], from: string}[]}
 */
export function parseTransforms(command) {
  if (typeof command !== 'string' || command === '') return []
  const env = makeEnv()
  collectAssignments(command, env)
  collectReads(command, env, null)
  collectReplaces(command, env)

  const results = []
  const seen = new Set()
  const emit = (path, varName, expression) => {
    const chain = env.chains.get(varName)
    if (!chain || chain.transforms.length === 0) return
    const key = `${path}:${JSON.stringify(chain.transforms)}`
    if (seen.has(key)) return
    seen.add(key)
    results.push({ path, op: 'transform', transforms: [...chain.transforms], from: chain.path })
  }

  // [System.IO.File]::WriteAllText(path, $varOrChain)
  const csWrite = /\[System\.IO\.File\]::WriteAllText\(\s*(.*?)\s*,\s*(.*?)\s*\)/giu
  for (const m of command.matchAll(csWrite)) {
    const path = literal(m[1], env)
    const expr = m[2].trim()
    const varName = expr.replace(/^\$/u, '').split('.')[0]
    if (path && env.chains.has(varName)) emit(path, varName, expr)
  }

  // <var> | Set-Content <path>
  // 同 psRead：Set-Content 的目标路径若是带空格的引号路径，也要正确解析
  const pipeWrite = /\$([A-Za-z_]\w*)\s*\|\s*Set-Content\s+(?:-Path\s+)?(?:"([^"]+)"|'([^']+)'|(\S+))/giu
  for (const m of command.matchAll(pipeWrite)) {
    const path = m[2] ?? m[3] ?? m[4]
    if (path) emit(path, m[1], m[1])
  }

  // Python: <alias>.write_text(<var>) / .write_bytes(<var>.encode(...))
  const pyWrite = /\.write_(?:text|bytes)\s*\(/giu
  for (const m of command.matchAll(pyWrite)) {
    const parts = callArgs(command, m.index + m[0].length - 1)
    const expr = (parts?.[0] ?? '').trim()
    const alias = /([A-Za-z_]\w*)\s*$/u.exec(command.slice(0, m.index))?.[1]
    const path = alias ? env.paths.get(alias) : null
    const varName = expr.replace(/^\$/u, '').split('.')[0]
    if (path && env.chains.get(varName)?.transforms.length) emit(path, varName, expr)
    else if (path) {
      // 内联链：p.write_bytes(text.replace(...).encode(...))
      const steps = parseReplaceChain(expr, env, varName)
      if (steps?.length) {
        const key = `${path}:${JSON.stringify(steps)}`
        if (!seen.has(key)) {
          seen.add(key)
          results.push({ path, op: 'transform', transforms: steps, from: '' })
        }
      }
    }
  }

  return results
}
