/**
 * 规范化从会话里抓到的 check 命令。
 *
 * 会话里常见：python -m pytest tests -q 2>&1 | Select-Object -Last 30
 * 末尾的 Select-Object 只截断显示，却让 PowerShell 管道退出码恒为 0，
 * 于是 grading 会把「pytest 失败」误判成成功；平台相关的 cmdlet 也让 YAML 无法在 Linux 跑。
 * 这里只剥离展示用的尾段和 2>&1 重定向，保留真正的测试命令。
 */

/** 按顶层分隔符切分，跳过引号内的分隔符，避免破坏 `python -c "...;..."`。 */
function splitTopLevel(command, separators) {
  const parts = []
  let current = ''
  let quote = null
  const text = String(command ?? '')
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      current += ch
      if (ch === '\\' && quote === '"' && i + 1 < text.length) current += text[++i]
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
      continue
    }
    const matched = separators.find(sep => text.startsWith(sep, i))
    if (matched) {
      parts.push(current.trim())
      current = ''
      i += matched.length - 1
      continue
    }
    current += ch
  }
  parts.push(current.trim())
  return parts.filter(Boolean)
}

/** 按 | 切分，跳过引号内的管道符。 */
export function splitPipes(command) {
  return splitTopLevel(command, ['|'])
}

/** 按 ; / && / || / 换行切分复合命令。 */
export function splitCompound(command) {
  return splitTopLevel(command, ['&&', '||', ';', '\n'])
}

/**
 * 只对引号外的片段做替换，引号内的比较符 / 管道符原样保留。
 * `python -c "print(1 > 0)"` 里的 `> 0` 不是重定向，早先的正则会把它吃掉，
 * 把命令改成语法错误的 `python -c "print(1"`。
 */
function transformOutsideQuotes(command, transform) {
  const text = String(command ?? '')
  let out = ''
  let chunk = ''
  let quote = null
  const flush = () => {
    if (chunk) out += transform(chunk)
    chunk = ''
  }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      // 引号内的内容直接写进 out，绝不能留到 flush 再过 transform
      out += ch
      if (ch === '\\' && quote === '"' && i + 1 < text.length) out += text[++i]
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      flush()
      quote = ch
      out += ch
      continue
    }
    chunk += ch
  }
  flush()
  return out
}

/**
 * 只影响展示、不影响测试结果的尾段命令。
 * Tee-Object 也要剥离：它把输出写到日志但管道退出码来自它自己，
 * 会把前面 pytest 的失败掩盖成成功。
 */
const DISPLAY_ONLY = /^(?:Select-Object|Select-String|Where-Object|Sort-Object|Group-Object|Format-Table|Format-List|Format-Wide|Out-String|Out-Host|Out-Null|Write-Host|ConvertTo-Json|ConvertTo-Csv|Tee-Object|tee|tail|head|more|less)\b/iu

/** 复合命令里「真正跑测试/构建」的那一段；和 rubric.js 的抽取口径一致。 */
const TESTISH = /(pytest|npm\s+(?:test|run)|pnpm\s+(?:test|run)|vitest|python\s+-m\s+(?:pytest|unittest)|go\s+test|cargo\s+test|make\s+test|dotnet\s+test|mvn\s+test|gradle\s+test)/iu
const INVOKED = /^\s*(?:&\s*)?(?:(?:npx|time|timeout|nice)\s+)?(?:(?:['"]?)[^\s'"]*[\\/][^\s'"]*python(?:3)?(?:\.exe)?(?=['"]?(?:\s|$))|python(?:\s+-m)?|python3|py|pytest|npm|pnpm|yarn|go|cargo|make|dotnet|mvn|gradle|bash|sh)\b/iu

/** 平台相关的命令特征。 */
// 盘符路径要同时认 C:\ 和 C:/：DSH 会话里的 cwd 常用正斜杠，
// 漏判会让 python C:/work/tests/test_a.py 被报成「可跨平台」，导进 YAML 后在
// Linux 容器里必然找不到文件、把 pytest 失败误算成 check 本身不可用。
// \b 防止把 http:// / https:// 里的 p:/s: 误认成盘符（那会让 URL 被判成 Windows 专有）
const WINDOWS_ONLY = /\b(?:Get-|Set-|New-|Remove-|Copy-|Move-|Test-Path|Out-File|Add-Content|Select-Object|Where-Object|Format-|Write-|pwsh|powershell(?:\.exe)?)\b|\b[A-Za-z]:[\\/]/iu
const POSIX_ONLY = /\b(?:grep|sed|awk|cat|chmod|chown|sudo)\b|(?:\/usr\/|\/bin\/)/iu

/**
 * 剥掉 shell 包装层，产出可直接 argv 化的命令。
 * 评测器用 `check.split(/\s+/)` 当 argv、不经过 shell，所以 &
 * 调用符、引号、if 包裹都必须在这里消掉，否则 spawn 会失败。
 */
function unwrap(command) {
  let value = command.trim()
  const wrapper = /^(?:pwsh|powershell(?:\.exe)?|sh|bash)\s+(?:-NoProfile\s+)?(?:-Command|-c)\s+(.+)$/iu.exec(value)
  if (wrapper) value = wrapper[1].trim()
  // cmd /c "..." 或 cmd /d /s /c "..."：评测器按 argv 执行，外壳不能留，
  // 引号内的真命令要提到最外层并去掉包裹引号。
  const cmdWrapper = /^cmd(?:\.exe)?\s+(?:\/[ds]\s+)*\/c\s+"([^"]+)"$/iu.exec(value)
  if (cmdWrapper) value = cmdWrapper[1].trim()

  // if ($LASTEXITCODE -eq 0) { npm run build ... } → 取大括号里的真命令
  const conditional = /^if\s*\([^)]*\)\s*\{\s*([\s\S]+?)\s*\}\s*$/iu.exec(value)
  if (conditional) value = conditional[1].trim()
  // 大括号没配对（被管道切断）时，去掉尾部的 { / } 保住中间命令
  value = value.replace(/^\{\s*/u, '').replace(/\s*\}\s*$/u, '').trim()

  // PowerShell 调用符 & 与可执行文件的引号
  value = value.replace(/^&\s+/u, '')
  value = value.replace(/^'([^']+)'\s*/u, '$1 ').replace(/^"([^"]+)"\s*/u, '$1 ').trim()

  // 虚拟环境里的 python 路径 → 可移植的 python。
  // 旧正则只认「相对路径 + .venv 目录名」，漏掉了 ./venv/bin/python、
  // 绝对路径 D:\work\.venv\Scripts\python.exe、/home/u/venv/bin/python3 等写法：
  // 这些既不可移植，还会把真实本地路径泄进导出的 check。统一归一成 python。
  value = value.replace(/^(?:[^\s'"]*[\\/])?(?:\.?venv|env)[^\\\/\s]*[\\/](?:Scripts|bin)[\\/]python(?:3)?(?:\.exe)?(?=\s|$)/iu, 'python')

  if (wrapper && (value.startsWith('"') && value.endsWith('"') || value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1).trim()
  }
  return value
}

/**
 * 规范化 check 命令。
 * @returns {{command: string, original: string, normalized: boolean, portable: boolean, notes: string[]}}
 */
export function normalizeCheck(check) {
  const original = String(check ?? '').trim()
  const notes = []
  if (!original) return { command: '', original, normalized: false, portable: false, notes: ['没有 check 命令'] }

  let command = unwrap(original)
  if (command !== original) notes.push('剥离 shell 包装层')

  // 评测器用 splitWords 把 check 当 argv 执行，不经过 shell。`Write-Host done;
  // pytest ...`、`cd D:/proj && pytest ...` 这类复合命令会被拆成一堆参数而执行失败。
  // 取真正跑测试的那一段；没有明显测试段时取最后一段。
  const segments = splitCompound(command)
  if (segments.length > 1) {
    const chosen = [...segments].reverse().find(segment => TESTISH.test(segment) && INVOKED.test(segment))
      ?? segments[segments.length - 1]
    if (chosen !== command) notes.push('移除复合命令的非测试段')
    command = chosen.trim()
  }

  const parts = splitPipes(command)
  let kept = [...parts]
  while (kept.length > 1 && DISPLAY_ONLY.test(kept[kept.length - 1])) {
    notes.push(`移除展示尾段 ${kept.pop().split(/\s+/u)[0]}`)
  }
  // 前导展示段同样会破坏 argv 执行：「Write-Host start | pytest -q」若留下
  // Write-Host，评测器会把它当被测命令，退出码与测试毫无关系。
  while (kept.length > 1 && DISPLAY_ONLY.test(kept[0])) {
    notes.push(`移除展示前段 ${kept.shift().split(/\s+/u)[0]}`)
  }
  command = kept.join(' | ').trim()

  // 2>&1 可能出现在管道中间（pytest … 2>&1 | Tee-Object …），不能只处理末尾。
  // 两条规则都只在引号外生效：引号内可能是 python -c 的 `1 > 0` 比较。
  const beforeStderr = command
  command = transformOutsideQuotes(command, chunk => chunk.replace(/(?:^|\s+)2>&1(?=\s|$)/gu, '')).trim()
  if (command !== beforeStderr) notes.push('移除 2>&1 重定向')
  // 同样因为没有 shell，`> result.txt` 会把重定向符当 pytest 的路径参数。
  // 2>&1 已在上一步清掉，这里只处理普通的输出重定向。
  const beforeRedirect = command
  command = transformOutsideQuotes(command, chunk => chunk.replace(/(?:^|\s+)(?:>>?|2>)\s*[^\s"'|;&]+/gu, '')).trim()
  if (command !== beforeRedirect) notes.push('移除输出重定向')

  let portable = true
  if (WINDOWS_ONLY.test(command)) {
    portable = false
    notes.push('仍含 Windows 专有命令')
  } else if (POSIX_ONLY.test(command)) {
    portable = false
    notes.push('仍含 POSIX 专有命令')
  }

  return {
    command,
    original,
    normalized: command !== original,
    portable,
    notes,
  }
}

/** 批量分析。 */
export function analyzeChecks(items) {
  return items.map(item => ({ item, check: normalizeCheck(item.verifier?.check) }))
}

/** check 命令报告。 */
export function checkReport(analyses) {
  const normalized = analyses.filter(entry => entry.check.normalized).length
  const portable = analyses.filter(entry => entry.check.command && entry.check.portable).length
  const missing = analyses.filter(entry => !entry.check.command).length
  const lines = [
    '# Check 命令报告',
    '',
    `- 条目：${analyses.length}`,
    `- 已规范化：${normalized}`,
    `- 可跨平台：${portable}`,
    `- 缺少 check：${missing}`,
    '',
    '## 需要关注的命令',
    '',
  ]
  for (const { item, check } of analyses) {
    // 没有 check 且没被规范化的条目本来就是 judge-only，不该占满「需要关注」列表、
    // 把真正需要改的平台专有命令淹没。但被规范化成空命令的要保留（那说明原命令全是展示段）。
    if (!check.command && !check.normalized) continue
    if (!check.normalized && check.portable) continue
    lines.push(`- ${item.id}：${check.notes.join('；') || '无'}`)
    lines.push(`  - 原：${check.original}`)
    lines.push(`  - 新：${check.command}`)
  }
  return lines.join('\n') + '\n'
}
