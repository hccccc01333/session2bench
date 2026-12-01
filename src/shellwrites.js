import { parseTransforms } from './evaluate.js'

/**
 * 从 pwsh 命令文本里识别「写文件」动作。
 *
 * 能精确还原内容的直接给 content；内容由变量或表达式算出来的给 note，
 * 让快照把这些路径标成「需人工复核」，而不是假装还原成功。
 */

/** PowerShell 里 `$name = "literal"` 的简单变量赋值。 */
function resolveVariables(command) {
  const vars = new Map()
  const re = /\$([A-Za-z_]\w*)\s*=\s*(["'])(.*?)\2/gu
  for (const match of command.matchAll(re)) vars.set(match[1], match[3])
  return (value) => String(value ?? '').replace(/\$([A-Za-z_]\w*)/gu, (whole, name) => vars.get(name) ?? whole)
}

/** 去掉命令行里包裹路径的引号。 */
function unquote(value) {
  const text = String(value ?? '').trim()
  if (text.length >= 2 && ((text[0] === '"' && text.at(-1) === '"') || (text[0] === "'" && text.at(-1) === "'"))) {
    return text.slice(1, -1)
  }
  return text
}

/** 反斜杠路径里的引号/尾随标点清理。 */
function cleanPath(value) {
  return unquote(value).replace(/[),;]+$/u, '')
}

/**
 * @param {string} command pwsh 命令原文
 * @returns {{path: string, op: string, content?: string, from?: string, note?: string}[]}
 */
export function parseShellWrites(command) {
  if (typeof command !== 'string' || command === '') return []
  const resolve = resolveVariables(command)
  const transforms = parseTransforms(command)
  const transformedPaths = new Set(transforms.map(entry => entry.path))
  const out = []
  const seen = new Set()
  const add = (entry) => {
    if (entry.note && transformedPaths.has(entry.path)) return
    const key = `${entry.op}:${entry.path}:${entry.content ?? entry.from ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    out.push(entry)
  }

  // 路径 token：带引号时允许空格，裸 token 按空白截断。
  // 用命名常量避免每处正则各写一套、再次出现空格路径被截断的漏洞。
  const PATH = String.raw`(?:"[^"]*"|'[^']*'|\S+)`

  // @'...'@ | Out-File <path>   /   @"..."@ | Out-File <path>
  const hereOut = new RegExp(`@(['"])\\r?\\n([\\s\\S]*?)\\r?\\n\\1@\\s*\\|\\s*Out-File(?:\\s+-Encoding\\s+\\S+)?\\s+(${PATH})`, 'giu')
  for (const match of command.matchAll(hereOut)) {
    const path = cleanPath(match[3])
    if (path) add({ path, op: 'write', content: match[2] })
  }

  // 普通 Out-File / Tee-Object：内容来自管道，通常无法静态还原（@'...'@ 形式已在上面处理）。
  // 不标出来的话，快照会把这些被改写过的文件当成「未改动」，judge 看不到真实状态。
  const outFile = /\b(?:Out-File|Tee-Object)\b([^\n]*)/giu
  for (const match of command.matchAll(outFile)) {
    const tail = match[1]
    const named = /(?:-FilePath|-Path)\s+(?:"([^"]+)"|'([^']+)'|(\S+))/iu.exec(tail)
    const positional = /(?:^|\s)(?:"([^"]+)"|'([^']+)'|(\S+))/iu.exec(
      tail.replace(/-(?:FilePath|Path|Encoding|Force|Append|NoClobber)\s+(?:"[^"]*"|'[^']*'|\S+)/giu, ' '),
    )
    // 和其他分支一样解析简单变量赋值：否则 `Out-File $outFile` 会把字面量
    // "$outFile" 当路径记进快照，真实被改写的文件反而漏掉。
    const path = resolve(cleanPath(named?.[1] ?? named?.[2] ?? named?.[3] ?? positional?.[1] ?? positional?.[2] ?? positional?.[3] ?? ''))
    // @'...'@ | Out-File 的内容已在上面精确还原，别再加一条「无法还原」警告
    const recovered = out.some(entry => entry.path === path && typeof entry.content === 'string')
    if (path && !recovered && !path.startsWith('-') && !path.startsWith('$')) {
      add({ path, op: 'write', note: '内容由管道流入 Out-File/Tee-Object，无法静态还原' })
    }
  }

  // Set-Content / Add-Content：-Path X -Value Y（两种参数顺序）
  // 分号在 PowerShell 里是语句分隔符，但引号内的分号是内容的一部分。
  // 旧写法 [^\n;]* 遇到 -Value "a;b" 会在引号内的分号处截断，把内容解析成 "a。
  // 注意引号分支必须排在 [^;\n] 前面：正则交替从左到右尝试，
  // 若 [^;\n] 在前，它会先吃掉开引号，随后在引号内的分号处截断。
  const contentCmd = /\b(Set-Content|Add-Content)\b((?:"[^"]*"|'[^']*'|[^;\n])*)/giu
  for (const match of command.matchAll(contentCmd)) {
    const tail = match[2]
    // 带引号的路径/值允许包含空格（Windows 的 "C:\Program Files\..." 很常见）；
    // 未加引号时才按空白截断。分三组分别匹配双引号 / 单引号 / 裸 token。
    const pathMatch = /(?:-LiteralPath|-Path)\s+(?:"([^"]+)"|'([^']+)'|(\S+))/iu.exec(tail)
    const valueMatch = /-Value\s+(?:"([^"]*)"|'([^']*)'|(\$\w+|\S+))/iu.exec(tail)
    const path = resolve(cleanPath(pathMatch?.[1] ?? pathMatch?.[2] ?? pathMatch?.[3]))
    if (!path || path.startsWith('$') || path.startsWith('[')) continue
    const op = match[1].toLowerCase().startsWith('add') ? 'append' : 'write'
    const quoted = valueMatch?.[1] ?? valueMatch?.[2]
    const bare = valueMatch?.[3]
    if (quoted !== undefined) {
      add({ path, op, content: quoted })
    } else if (bare !== undefined) {
      const resolved = resolve(bare)
      if (resolved.startsWith('$') === false && !/^\[/u.test(resolved)) add({ path, op, content: resolved })
      else add({ path, op, note: `内容由表达式 ${bare} 算出，无法静态还原` })
    } else {
      add({ path, op, note: '未解析到 -Value，无法静态还原' })
    }
  }

  // [System.IO.File]::WriteAllText('path', 'literal'|变量)
  const writeAll = /\[System\.IO\.File\]::WriteAllText\(\s*(["'])(.*?)\1\s*,\s*(["'])(.*?)\3/giu
  for (const match of command.matchAll(writeAll)) {
    add({ path: cleanPath(match[2]), op: 'write', content: resolve(match[4]) })
  }

  // Path('x').write_text('literal') / write_bytes(b'literal')
  const pyWrite = /(?:Path|pathlib\.Path)\(\s*(["'])(.*?)\1\s*\)\s*\.\s*write_(?:text|bytes)\(\s*(?:b)?(["'])([\s\S]*?)\3/giu
  for (const match of command.matchAll(pyWrite)) {
    add({ path: cleanPath(match[2]), op: 'write', content: match[4] })
  }
  const pyWriteComputed = /(?:Path|pathlib\.Path)\(\s*(["'])(.*?)\1\s*\)\s*\.\s*write_(?:text|bytes)\(/giu
  for (const match of command.matchAll(pyWriteComputed)) {
    const path = cleanPath(match[2])
    if (!out.some(entry => entry.path === path && entry.op === 'write')) {
      add({ path, op: 'write', note: 'Python 写入内容由表达式算出，无法静态还原' })
    }
  }

  // Copy-Item / Move-Item <src> <dst>
  const copyMove = new RegExp(`\\b(Copy-Item|Move-Item)\\s+(?:(?:-LiteralPath|-Path)\\s+)?(${PATH})\\s+(?:(?:-Destination|-Path)\\s+)?(${PATH})`, 'giu')
  for (const match of command.matchAll(copyMove)) {
    const from = cleanPath(match[2])
    const path = cleanPath(match[3])
    if (!from || !path || from.startsWith('-')) continue
    add({ path, op: match[1].toLowerCase().startsWith('move') ? 'move' : 'copy', from })
  }

  // Remove-Item <path>（含逗号分隔列表；引号内逗号不拆）
  const remove = new RegExp(`\\bRemove-Item\\s+(?:-LiteralPath\\s+|-Force\\s+|-Recurse\\s+)*(${PATH}(?:\\s*,\\s*${PATH})*)`, 'giu')
  for (const match of command.matchAll(remove)) {
    // 逐个 token 解析，避免把带引号路径里的逗号当分隔符
    const tokens = match[1].match(/"[^"]*"|'[^']*'|[^,\s]+/gu) ?? []
    for (const raw of tokens) {
      const path = cleanPath(raw)
      if (path && !path.startsWith('-')) add({ path, op: 'delete' })
    }
  }

  for (const entry of transforms) add(entry)
  return out
}
