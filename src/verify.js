/**
 * 成品数据集自检：split 完之后确认 train/holdout 与 split.json / manifest.json
 * 一致、没有切分泄漏、条目都已脱敏。doctor 检查单条 item，这里检查「一整个包」。
 */

import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { clusterItems } from './dataset.js'
import { doctor } from './doctor.js'
import { normalizeCheck } from './checkcmd.js'
import { effectiveExpectedTool } from './trajectory.js'

const issue = (level, code, message) => ({ level, code, message })

async function readLines(path) {
  const text = await readFile(path, 'utf8')
  return text.replace(/^\uFEFF/u, '').split(/\r?\n/u).filter(Boolean).map((line, index) => {
    let parsed
    try {
      parsed = JSON.parse(line)
    } catch (error) {
      throw new Error(`${path}:${index + 1} 不是合法 JSON：${error.message}`)
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.id !== 'string' || !parsed.id) {
      throw new Error(`${path}:${index + 1} 缺少非空字符串 id`)
    }
    return parsed
  })
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

/**
 * 检查 export --bundle 的成品目录：YAML case 数/工作区路径与 split 后的 items 对齐。
 * @returns {Promise<{errors: object[], warnings: object[], lines: string[]}>}
 */
export async function verifyBundle(bundleDir, expectedIds) {
  const errors = []
  const warnings = []
  const lines = []
  let yaml = ''
  try {
    yaml = await readFile(join(bundleDir, 'benchmark.yaml'), 'utf8')
  } catch (error) {
    errors.push(issue('error', 'missing-benchmark-yaml', `读不到 benchmark.yaml：${error.message}`))
    return { errors, warnings, lines }
  }
  const caseIds = [...yaml.matchAll(/^  - id: "((?:[^"\\]|\\.)*)"/gmu)].map(match => {
    try { return JSON.parse(`"${match[1]}"`) } catch { return match[1] }
  })
  if (caseIds.length === 0) {
    errors.push(issue('error', 'empty-cases', 'benchmark.yaml 里没有解析到任何 case'))
  }
  const expected = new Set(expectedIds)
  const actual = new Set(caseIds)
  const missing = [...expected].filter(id => !actual.has(id))
  const extra = [...actual].filter(id => !expected.has(id))
  if (missing.length) errors.push(issue('error', 'bundle-missing-case', `bundle 缺少 ${missing.length} 个 case：${missing.slice(0, 5).join(', ')}`))
  if (extra.length) errors.push(issue('error', 'bundle-extra-case', `bundle 多出 ${extra.length} 个 case：${extra.slice(0, 5).join(', ')}`))

  const workspaces = [...yaml.matchAll(/^    workspace: "([^"]+)"/gmu)].map(match => match[1])
  let missingDirs = 0
  for (const rel of workspaces) {
    // YAML 是被检验的输入，不能信任其中的路径：绝对路径或 ../ 逃逸必须直接报错，
    // 否则一次自检会去读 bundle 目录之外的文件系统。
    if (rel.includes('..') || isAbsolute(rel) || /^[A-Za-z]:/u.test(rel)) {
      errors.push(issue('error', 'bundle-unsafe-workspace', `workspace 路径非法：${rel}`))
      continue
    }
    try {
      const info = await stat(join(bundleDir, rel))
      if (!info.isDirectory()) missingDirs++
    } catch {
      missingDirs++
    }
  }
  if (missingDirs) errors.push(issue('error', 'bundle-missing-workspace', `${missingDirs}/${workspaces.length} 个工作区目录不存在`))
  lines.push(`- bundle case：${caseIds.length}`)
  lines.push(`- bundle 工作区引用：${workspaces.length}`)
  return { errors, warnings, lines }
}

/**
 * @returns {Promise<{ok: boolean, errors: object[], warnings: object[], report: string, counts: object}>}
 */
export async function verifyDataset(dir, { checkWorkspace = false, bundleDir = null } = {}) {
  const errors = []
  const warnings = []
  let manifest = null
  let split = null
  let train = []
  let holdout = []
  try {
    manifest = await readJson(join(dir, 'manifest.json'))
  } catch (error) {
    errors.push(issue('error', 'missing-manifest', `读不到 manifest.json：${error.message}`))
  }
  try {
    split = await readJson(join(dir, 'split.json'))
  } catch (error) {
    errors.push(issue('error', 'missing-split-json', `读不到 split.json：${error.message}`))
  }
  try {
    train = await readLines(join(dir, 'train.jsonl'))
  } catch (error) {
    errors.push(issue('error', 'missing-train', `读不到 train.jsonl：${error.message}`))
  }
  try {
    holdout = await readLines(join(dir, 'holdout.jsonl'))
  } catch (error) {
    errors.push(issue('error', 'missing-holdout', `读不到 holdout.jsonl：${error.message}`))
  }

  const all = [...train, ...holdout]
  const ids = all.map(item => item.id)
  const unique = new Set(ids)
  if (unique.size !== ids.length) {
    errors.push(issue('error', 'duplicate-id', `train + holdout 合计 ${ids.length} 条，但只有 ${unique.size} 个唯一 id`))
  }
  const trainIds = new Set(train.map(item => item.id))
  const holdoutIds = new Set(holdout.map(item => item.id))
  const overlap = [...trainIds].filter(id => holdoutIds.has(id))
  if (overlap.length) {
    errors.push(issue('error', 'split-overlap', `${overlap.length} 个 id 同时出现在 train 和 holdout：${overlap.slice(0, 5).join(', ')}`))
  }

  if (split) {
    for (const [field, actual] of [['train', train], ['holdout', holdout]]) {
      const declared = split[field]
      if (!Array.isArray(declared)) {
        errors.push(issue('error', 'invalid-split-json', `split.json 的 ${field} 不是数组`))
        continue
      }
      const declaredSet = new Set(declared)
      const expected = new Set(actual.map(item => item.id))
      const missing = [...expected].filter(id => !declaredSet.has(id))
      const extra = [...declaredSet].filter(id => !expected.has(id))
      if (missing.length || extra.length) {
        errors.push(issue('error', 'split-mismatch', `${field} 与 split.json 不一致：缺 ${missing.length} 条，多 ${extra.length} 条`))
      }
    }
  }
  if (manifest?.split) {
    if (manifest.split.train !== train.length) {
      errors.push(issue('error', 'manifest-count', `manifest.split.train=${manifest.split.train}，实际 ${train.length}`))
    }
    if (manifest.split.holdout !== holdout.length) {
      errors.push(issue('error', 'manifest-count', `manifest.split.holdout=${manifest.split.holdout}，实际 ${holdout.length}`))
    }
  }

  // 去污染是 split 的核心承诺，成品里必须重新验证一次同源簇没有跨切分。
  const clusters = clusterItems(all)
  const leaked = clusters.filter(cluster => {
    const inTrain = cluster.some(id => trainIds.has(id))
    const inHoldout = cluster.some(id => holdoutIds.has(id))
    return inTrain && inHoldout
  })
  if (leaked.length) {
    errors.push(issue('error', 'contamination', `${leaked.length} 个同源簇跨 train/holdout，存在切分泄漏`))
  }

  const unsanitized = all.filter(item => item.sanitized !== true)
  if (unsanitized.length) {
    warnings.push(issue('warning', 'unsanitized', `${unsanitized.length}/${all.length} 条未标记 sanitized，发布前请运行 sanitize`))
  }
  // 与 doctor / curate / datasetCard 同口径：只剩展示管道或重定向的 check
  // 不能算「可脚本化评分」，raw 字段非空却实际不可执行。
  if (!all.some(item => normalizeCheck(item.verifier?.check).command || effectiveExpectedTool(item))) {
    warnings.push(issue('warning', 'no-grading', '整份数据集没有可脚本化评分的条目，只能靠 LLM judge'))
  }

  const health = doctor(all, { checkWorkspace })
  for (const error of health.errors) errors.push(issue('error', `item-${error.code}`, error.message))
  // item 级 warning 太多了会淹没成品检查，只保留计数
  if (health.warnings.length) {
    warnings.push(issue('warning', 'item-warnings', `${health.warnings.length} 条 item 级告警，详见 doctor 报告`))
  }

  try {
    const card = await readFile(join(dir, 'DATASET_CARD.md'), 'utf8')
    // 卡片里的规模数字写死后容易在重新切分时忘记重生成；发布出去会误导使用者。
    for (const [label, actual] of [['总条目', all.length], ['训练集', train.length], ['留出集', holdout.length]]) {
      const match = new RegExp(`^[-*]\\s*${label}[：:]\\s*(\\d+)`, 'mu').exec(card)
      if (!match) {
        warnings.push(issue('warning', 'card-missing-count', `DATASET_CARD.md 缺少「${label}」计数`))
      } else if (Number(match[1]) !== actual) {
        errors.push(issue('error', 'card-count-mismatch', `DATASET_CARD.md 的${label}=${match[1]}，实际 ${actual}`))
      }
    }
  } catch {
    warnings.push(issue('warning', 'missing-card', '缺少 DATASET_CARD.md'))
  }

  let bundleLines = []
  if (bundleDir) {
    const bundle = await verifyBundle(bundleDir, ids)
    errors.push(...bundle.errors)
    warnings.push(...bundle.warnings)
    bundleLines = bundle.lines
  }

  const lines = [
    '# 成品数据集自检报告',
    '',
    `- 目录：${dir}`,
    ...(bundleDir ? [`- bundle：${bundleDir}`] : []),
    ...bundleLines,
    `- 训练集：${train.length}`,
    `- 留出集：${holdout.length}`,
    `- 同源簇：${clusters.length}`,
    `- 错误：${errors.length}`,
    `- 告警：${warnings.length}`,
    '',
    '## 错误',
    '',
    ...(errors.length ? errors.map(i => `- [${i.code}] ${i.message}`) : ['（无）']),
    '',
    '## 告警',
    '',
    ...(warnings.length ? warnings.map(i => `- [${i.code}] ${i.message}`) : ['（无）']),
    '',
  ]
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    report: lines.join('\n'),
    counts: { train: train.length, holdout: holdout.length, clusters: clusters.length },
  }
}
