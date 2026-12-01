/**
 * 会话健康度守门员（第一关）。
 *
 * 判据全部来自实测失败，而不是经验拍脑袋：
 *  - 2131 条 item 里只有 77 条「check 引用的测试文件出现在本轮改动里」（3.6%）
 *  - 这 77 条里 87% 是 6 个文件以上的大改动，flash 级模型结构上做不了
 *  - 5 条小改动任务做因果审计，只有 1 条可靠；4 条假阴的原因分别是
 *    「check 跨轮次」「模块未入库」「gold 不完整」「依赖缺失」
 *
 * 所以健康度检查的是：这条需求长不长得出一棵「判分器可靠 + 目标模型够得着」的题。
 * 它在会话阶段就能跑，不花任何 API。
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { analyzeRubric } from './distinguish.js'

/** 测试文件路径（与 agent.js 的判分器路径提取口径保持一致）。 */
const TEST_FILE = /(?:^|\/)test[_a-z0-9]*\.(?:py|js|mjs|cjs|ts|tsx)$/iu

/** 从 check 命令里抓出被引用的测试文件路径。 */
export function graderPaths(check) {
  if (!check) return []
  const found = []
  for (const token of String(check).split(/\s+/u)) {
    const clean = token.replace(/^['"`&]+|['"`;,]+$/gu, '')
    if (!/[\\/]/u.test(clean)) continue
    if (!/\.(?:py|js|mjs|cjs|ts|tsx|rs|go|java)$/iu.test(clean)) continue
    if (!/test|spec/iu.test(clean)) continue
    found.push(clean.replace(/\\/gu, '/').replace(/^\.\//u, ''))
  }
  return [...new Set(found)]
}

/** 规则表。why 会原样进报告，让使用者知道这条为什么重要。 */
export const HEALTH_RULES = [
  {
    key: 'requirement-specific',
    name: '需求可判定',
    why: '77% 的需求是「优化一下」式模糊需求，抽出的 rubric 无法判定',
    fix: '把需求写成「对象 + 期望值」，例如「10 分钟经济显示为数字，不要空白」',
  },
  {
    key: 'small-diff',
    name: '改动范围小',
    why: '87% 的高信号题改动 6 个以上文件，flash 级模型结构上做不了',
    fix: '把需求拆成单文件或双文件的小步，一次只让模型改一处',
  },
  {
    key: 'check-scoped',
    name: 'check 覆盖本轮',
    why: '会话里跑的 pytest 常是整套回归，范围大于本轮改动，是假阴性的首要来源',
    fix: '这轮只跑本轮新增/修改的测试文件，别把整套回归当验收',
  },
  {
    key: 'gold-complete',
    name: 'gold 完整',
    why: 'contentPreview 是编辑片段而不是全文时，gold 态永远跑不过 check',
    fix: '确保整份文件被 write 写全，而不是若干次局部 edit 拼接',
  },
  {
    key: 'has-verifier',
    name: '有可执行验收',
    why: '既无 check 又无可判定 rubric 时，只能靠 LLM judge 主观猜',
    fix: '给一条能跑的命令，或一条带具体数值的验收标准',
  },
  {
    key: 'deps-tracked',
    name: '依赖可解析',
    why: '实测踩过：测试 import 的模块存在于开发者工作区但没进 git，快照物化后必然 ModuleNotFoundError',
    fix: '本轮测试 import 的模块要么在本轮改动里，要么先 commit 进版本库，别依赖未入库的本地文件',
  },
  {
    key: 'accepted',
    name: '有接受信号',
    why: '没有「可以 / 继续」这类信号，无法确认这轮真的被认可为完成',
    fix: '完成时明确回一句「可以」，让接受状态可被机器识别',
  },
]

const RULE_MAP = new Map(HEALTH_RULES.map(rule => [rule.key, rule]))

function pass(key, detail) {
  return { key, name: RULE_MAP.get(key).name, status: 'pass', detail }
}

function warn(key, detail) {
  return { key, name: RULE_MAP.get(key).name, status: 'warn', detail }
}

function fail(key, detail) {
  return { key, name: RULE_MAP.get(key).name, status: 'fail', detail }
}

function skip(key, detail) {
  return { key, name: RULE_MAP.get(key).name, status: 'skip', detail }
}

/**
 * 标准库与常见第三方库不算「依赖」，不需要在项目里解析。
 * 静态检查无法区分「标准库 / 已安装第三方 / 真缺失」，所以这份名单宁可长一些，
 * 漏判只会少一次提醒，误判会把好题拦掉（实测踩过：`__future__` 和 `ast` 曾误杀一条可靠题）。
 */
const KNOWN_MODULES = new Set([
  '__future__', 'abc', 'argparse', 'array', 'ast', 'asyncio', 'atexit', 'base64', 'binascii',
  'bisect', 'bz2', 'cmath', 'codecs', 'collections', 'concurrent', 'contextlib', 'copy',
  'csv', 'ctypes', 'dataclasses', 'datetime', 'decimal', 'difflib', 'dis', 'doctest', 'email',
  'enum', 'faulthandler', 'fractions', 'functools', 'gc', 'getpass', 'glob', 'gzip', 'hashlib',
  'heapq', 'hmac', 'html', 'http', 'importlib', 'inspect', 'io', 'itertools', 'json', 'locale',
  'logging', 'lzma', 'marshal', 'math', 'mmap', 'multiprocessing', 'numbers', 'operator', 'os',
  'pathlib', 'pickle', 'platform', 'pprint', 'profile', 'pstats', 'queue', 'random', 're',
  'reprlib', 'sched', 'secrets', 'select', 'selectors', 'shutil', 'signal', 'socket', 'sqlite3',
  'ssl', 'statistics', 'string', 'struct', 'subprocess', 'sys', 'sysconfig', 'tarfile',
  'tempfile', 'textwrap', 'threading', 'time', 'timeit', 'traceback', 'tracemalloc', 'types',
  'typing', 'unicodedata', 'unittest', 'urllib', 'uuid', 'venv', 'warnings', 'wave', 'weakref',
  'xml', 'zipfile', 'zlib',
  // 常见第三方 / 评测框架
  'pytest', 'numpy', 'pandas', 'requests', 'fastapi', 'pydantic', 'django', 'flask',
  'sqlalchemy', 'aiohttp', 'httpx', 'yaml', 'dotenv', 'click', 'typer', 'rich',
])

/** 从 Python 源码里抠出 import 的顶层模块名。只用于提示，不做完整语法分析。 */
export function extractImports(text) {
  const found = new Set()
  const pattern = /^[ \t]*(?:from[ \t]+([A-Za-z_][\w.]*)[ \t]+import|import[ \t]+([A-Za-z_][\w.]*))/gmu
  for (const match of String(text ?? '').matchAll(pattern)) {
    const name = (match[1] ?? match[2] ?? '').split('.')[0]
    if (name) found.add(name)
  }
  return [...found]
}

/** 模块是否能在本轮改动或物化工作区里解析到。 */
function resolvesModule(name, goldPaths, workspaceDir) {
  const candidates = [`${name}.py`, `${name}/__init__.py`]
  if (goldPaths.some(path => candidates.some(candidate => path === candidate || path.endsWith(`/${candidate}`)))) {
    return 'gold'
  }
  if (workspaceDir) {
    for (const candidate of candidates) {
      if (existsSync(join(workspaceDir, candidate))) return 'workspace'
    }
  }
  return null
}

/**
 * 给一条 item 打健康度。
 * @returns {{id, score, verdict, checks, blockers, fixes}}
 */
export function scoreHealth(item) {
  const source = item && typeof item === 'object' ? item : {}
  const files = Array.isArray(source.gold?.files) ? source.gold.files : []
  const check = source.verifier?.check ?? null
  const rubric = Array.isArray(source.rubric) ? source.rubric : []
  const checks = []

  // 1. 需求可判定：直接复用 distinguish 的 strongRate 口径
  const analysis = analyzeRubric(source)
  if (analysis.substantive === 0) {
    checks.push(fail('requirement-specific', '没有可判定的 rubric 条目'))
  } else if ((analysis.strongRate ?? 0) >= 0.5) {
    checks.push(pass('requirement-specific', `strongRate ${(analysis.strongRate * 100).toFixed(0)}%`))
  } else if ((analysis.strongRate ?? 0) >= 0.3) {
    checks.push(warn('requirement-specific', `strongRate ${((analysis.strongRate ?? 0) * 100).toFixed(0)}%，偏弱`))
  } else {
    checks.push(fail('requirement-specific', `strongRate ${((analysis.strongRate ?? 0) * 100).toFixed(0)}%，几乎全是复述`))
  }

  // 2. 改动范围：直接决定目标模型够不够得着
  if (files.length <= 2) {
    checks.push(pass('small-diff', `${files.length} 个文件`))
  } else if (files.length <= 4) {
    checks.push(warn('small-diff', `${files.length} 个文件，偏大`))
  } else {
    checks.push(fail('small-diff', `${files.length} 个文件，flash 级模型难以完成`))
  }

  // 3. check 覆盖本轮：假阴性的首要来源
  const checked = graderPaths(check)
  const diffTests = files.map(f => String(f.path ?? '').replace(/\\/gu, '/')).filter(p => TEST_FILE.test(p))
  if (!check) {
    checks.push(skip('check-scoped', '没有 check 命令'))
  } else if (checked.length === 0) {
    checks.push(skip('check-scoped', 'check 不引用测试文件'))
  } else {
    const covered = checked.filter(p => diffTests.includes(p))
    if (covered.length === checked.length) {
      checks.push(pass('check-scoped', `${covered.length}/${checked.length} 个测试文件属于本轮改动`))
    } else if (checked.length >= 3 && files.length <= 2) {
      checks.push(fail('check-scoped', `check 跑 ${checked.length} 个测试文件，本轮只改 ${files.length} 个文件`))
    } else {
      checks.push(warn('check-scoped', `check 引用 ${checked.length} 个测试文件，其中 ${covered.length} 个属于本轮`))
    }
  }

  // 4. gold 完整：contentPreview 是否等于 contentLength
  const sized = files.filter(f => Number.isFinite(f.contentLength) && typeof f.contentPreview === 'string')
  if (sized.length === 0) {
    checks.push(skip('gold-complete', 'gold 没有可核对的文件长度'))
  } else {
    const complete = sized.filter(f => f.contentPreview.length === f.contentLength)
    const ratio = complete.length / sized.length
    if (ratio === 1) {
      checks.push(pass('gold-complete', `${complete.length}/${sized.length} 个文件是全文`))
    } else if (ratio >= 0.8) {
      checks.push(warn('gold-complete', `${complete.length}/${sized.length} 个文件是全文，其余可能是片段`))
    } else {
      checks.push(fail('gold-complete', `${complete.length}/${sized.length} 个文件是全文，gold 不完整会假阴`))
    }
  }

  // 5. 有可执行验收
  if (check) {
    checks.push(pass('has-verifier', '有可执行 check'))
  } else if (rubric.length > 0) {
    checks.push(warn('has-verifier', '只有 rubric，没有可执行 check'))
  } else {
    checks.push(fail('has-verifier', '既没有 check 也没有 rubric'))
  }

  // 6. 依赖可解析 —— 循环从 C 关长出来的规则：
  // 测试 import 的模块若只在开发者工作区、没进 git，快照物化后必然 ModuleNotFoundError。
  const testGoldFiles = files.filter(file => TEST_FILE.test(String(file.path ?? '')) && typeof file.contentPreview === 'string')
  const workspaceDir = typeof source.workspace?.workspaceDir === 'string' && !source.workspace.workspaceDir.startsWith('<')
    ? source.workspace.workspaceDir
    : null
  if (testGoldFiles.length === 0) {
    checks.push(skip('deps-tracked', '本轮没有新增/修改测试文件'))
  } else {
    const goldPaths = files.map(file => String(file.path ?? '').replace(/\\/gu, '/'))
    const missing = []
    for (const file of testGoldFiles) {
      for (const name of extractImports(file.contentPreview)) {
        if (KNOWN_MODULES.has(name)) continue
        if (resolvesModule(name, goldPaths, workspaceDir)) continue
        if (!missing.includes(name)) missing.push(name)
      }
    }
    if (missing.length === 0) {
      checks.push(pass('deps-tracked', '测试引用的模块都能解析'))
    } else if (!workspaceDir) {
      checks.push(skip('deps-tracked', `没有物化工作区，无法核对 ${missing.slice(0, 3).join('、')}`))
    } else {
      // 降级为 warn：静态检查分不清「标准库 / 已装第三方 / 真缺失」，
      // 判 fail 会把好题一并拦掉（实测：`__future__`、`ast` 曾误杀一条可靠题）。
      checks.push(warn('deps-tracked', `工作区和改动里都找不到：${missing.slice(0, 3).join('、')}`))
    }
  }

  // 7. 接受信号
  const status = source.verifier?.status ?? null
  if (source.verifier?.accepted) {
    checks.push(pass('accepted', '有明确接受信号'))
  } else if (status === 'implicit') {
    checks.push(warn('accepted', '本轮正常结束但没有明确表态'))
  } else if (status === 'corrected') {
    checks.push(warn('accepted', '后续被用户纠正，当时并未完成'))
  } else {
    checks.push(warn('accepted', `状态 ${status ?? 'unknown'}`))
  }

  const failed = checks.filter(c => c.status === 'fail')
  const warned = checks.filter(c => c.status === 'warn')
  const score = Math.max(0, 100 - 25 * failed.length - 8 * warned.length)
  const verdict = failed.length > 0 ? 'block' : warned.length > 0 ? 'warn' : 'ok'

  // 判分器大概率跑不通的两条硬信号，单独给一个预测
  const predictFail = checks.some(c => (c.key === 'check-scoped' || c.key === 'gold-complete') && c.status === 'fail')

  return {
    id: source.id ?? '(no id)',
    score,
    verdict,
    predictedGrader: predictFail ? 'unlikely' : 'likely',
    checks,
    blockers: failed.map(c => c.key),
    fixes: failed.map(c => RULE_MAP.get(c.key).fix),
  }
}

function verdictLabel(value) {
  if (value === 'ok') return '健康'
  if (value === 'warn') return '警告'
  return '阻断'
}

/** 汇总报告：先给「哪条规则拖后腿」，再给逐条明细。 */
export function healthReport(results) {
  const rows = Array.isArray(results) ? results : []
  if (rows.length === 0) return '# 会话健康度报告\n\n没有条目。\n'

  const lines = []
  const ok = rows.filter(r => r.verdict === 'ok').length
  const warnCount = rows.filter(r => r.verdict === 'warn').length
  const block = rows.filter(r => r.verdict === 'block').length
  const avg = rows.reduce((sum, r) => sum + r.score, 0) / rows.length

  lines.push('# 会话健康度报告（第一关）')
  lines.push('')
  lines.push(`- 条目：${rows.length}`)
  lines.push(`- 平均分：${avg.toFixed(1)} / 100`)
  lines.push(`- 健康 ${ok} / 警告 ${warnCount} / 阻断 ${block}`)
  lines.push(`- 预计能通过判分器审计：${rows.filter(r => r.predictedGrader === 'likely').length} / ${rows.length}`)
  lines.push('')

  // 规则违例排行 —— 这就是「该改哪个习惯」的答案
  lines.push('## 规则违例排行')
  lines.push('')
  lines.push('| 规则 | 阻断 | 警告 | 该怎么改 |')
  lines.push('|---|---:|---:|---|')
  const stats = HEALTH_RULES.map(rule => {
    const fails = rows.filter(r => r.checks.some(c => c.key === rule.key && c.status === 'fail')).length
    const warns = rows.filter(r => r.checks.some(c => c.key === rule.key && c.status === 'warn')).length
    return { rule, fails, warns }
  }).sort((a, b) => b.fails - a.fails || b.warns - a.warns)
  for (const { rule, fails, warns } of stats) {
    lines.push(`| ${rule.name} | ${fails} | ${warns} | ${rule.fix} |`)
  }
  lines.push('')

  // 每条规则的「为什么」只解释一次
  lines.push('## 规则依据')
  lines.push('')
  for (const rule of HEALTH_RULES) lines.push(`- **${rule.name}**：${rule.why}`)
  lines.push('')

  lines.push('## 逐条明细')
  lines.push('')
  lines.push('| 题 | 分数 | 结论 | 触发规则 |')
  lines.push('|---|---:|---|---|')
  for (const row of rows) {
    const bad = row.checks
      .filter(c => c.status === 'fail' || c.status === 'warn')
      .map(c => `${c.status === 'fail' ? '✘' : '!'}${c.name}`)
      .join('、')
    lines.push(`| ${row.id} | ${row.score} | ${verdictLabel(row.verdict)} | ${bad || '—'} |`)
  }
  lines.push('')
  return lines.join('\n')
}
