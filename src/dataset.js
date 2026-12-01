/**
 * 数据集发布前的两件事：
 * 1. 去污染——把同源会话、近似需求、重叠改动文件聚成簇，切分时不拆散；
 * 2. 脱敏——把绝对路径、账号、密钥等替换成占位符。
 */

import { similarity, normalizePrompt } from './curate.js'
import { normalizeCheck } from './checkcmd.js'
import { effectiveExpectedTool } from './trajectory.js'

/** 改动文件路径的 Jaccard 相似度。 */
export function pathSimilarity(a, b) {
  const sa = new Set(a ?? [])
  const sb = new Set(b ?? [])
  if (!sa.size || !sb.size) return 0
  let shared = 0
  for (const path of sa) if (sb.has(path)) shared++
  return shared / (sa.size + sb.size - shared)
}

/**
 * 用并查集把可能泄漏的 item 聚在一起。
 * 判据：prompt 近似、或同仓库且改动文件高度重叠。
 */
export function clusterItems(items, { promptThreshold = 0.8, pathThreshold = 0.5 } = {}) {
  // NaN 会让所有相似度比较恒为 false，去污染静默失效、同源条目可能跨 train/holdout。
  for (const [name, value] of [['promptThreshold', promptThreshold], ['pathThreshold', pathThreshold]]) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
      throw new Error(`${name} 必须是 0–1 的数字，收到：${value}`)
    }
  }
  const parent = items.map((_, index) => index)
  const find = (i) => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]]
      i = parent[i]
    }
    return i
  }
  const union = (a, b) => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb)
  }
  const prompts = items.map(item => normalizePrompt(item.prompt))
  const paths = items.map(item => [...new Set([
    ...(item.gold?.permanentPaths ?? []),
    ...(item.gold?.touchedPaths ?? []),
  ])].filter(path => !path.includes('.tmp_')))
  const cwds = items.map(item => item.source?.cwd ?? '')
  // 同源会话必须整簇：同一会话的不同轮次共享前文上下文，若被切到 train/holdout
  // 两边就是泄漏（holdout 的 prompt 里含 train 轮次的对话）。模块注释承诺「同源会话」
  // 聚簇，但此前只按 prompt/文件路径判重，漏了这条最强的信号。
  // 脱敏会保留 sessionFile 里的会话 id（如 <HOME>/.dsh/sessions/session-abc.jsonl.zstd），
  // 因此脱敏前后用完整字符串都能正确聚合同源条目。
  const sessions = items.map(item => {
    const value = item.source?.sessionFile
    return typeof value === 'string' && value.trim() ? value.trim() : ''
  })
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      if (sessions[i] && sessions[i] === sessions[j]) { union(i, j); continue }
      if (prompts[i] && similarity(prompts[i], prompts[j]) >= promptThreshold) union(i, j)
      else if (cwds[i] && cwds[i] === cwds[j] && pathSimilarity(paths[i], paths[j]) >= pathThreshold) union(i, j)
    }
  }
  const groups = new Map()
  items.forEach((item, index) => {
    const root = find(index)
    if (!groups.has(root)) groups.set(root, [])
    groups.get(root).push(item.id)
  })
  return [...groups.values()]
}

/**
 * 按簇切分，保证同源 item 不跨 train/holdout。
 * @returns {{split: object, train: object[], holdout: object[], clusters: object[]}}
 */
export function splitItems(items, { holdoutRatio = 0.2, seed = 42 } = {}) {
  // CLI 有 numberFlag 保护，直接调 API 没有：NaN 会让 cursor 变 NaN、
  // sorted[NaN] 为 undefined 并在取 cluster.ids 时抛难懂的错误；
  // 非数字 holdoutRatio 则让 target=NaN、静默产出空 holdout。
  if (typeof holdoutRatio !== 'number' || !Number.isFinite(holdoutRatio) || holdoutRatio < 0 || holdoutRatio > 1) {
    throw new Error(`holdoutRatio 必须是 0–1 的数字，收到：${holdoutRatio}`)
  }
  if (typeof seed !== 'number' || !Number.isFinite(seed) || !Number.isInteger(seed)) {
    throw new Error(`seed 必须是整数，收到：${seed}`)
  }
  const clusters = clusterItems(items)
  // 稳定排序：簇内 id 拼起来作键，避免随机波动
  const sorted = clusters
    .map(ids => ({ ids, key: [...ids].sort().join('|') }))
    .sort((a, b) => a.key.localeCompare(b.key))
  // ratio=0 表示「不要留出集」，不能用 Math.max(1,...) 硬塞一条进去；
  // 正数时仍保证至少一条，避免小数据集在 20% 比例下算出 0 条。
  const target = holdoutRatio > 0 ? Math.max(1, Math.round(items.length * holdoutRatio)) : 0
  const holdoutIds = new Set()
  const warnings = []
  let assigned = 0
  // 用 seed 做一个简单的确定性交错，避免总是拿字典序末尾的簇
  // 负 seed 的取模结果仍是负数，sorted[负数] 为 undefined 会在取 cluster.ids 时抛错。
  let cursor = ((seed % Math.max(1, sorted.length)) + sorted.length) % Math.max(1, sorted.length)
  let picked = false
  for (let n = 0; n < sorted.length && assigned < target; n++) {
    const cluster = sorted[(cursor + n) % sorted.length]
    if (assigned + cluster.ids.length > target) continue
    for (const id of cluster.ids) holdoutIds.add(id)
    assigned += cluster.ids.length
    picked = true
  }
  // 所有簇都比目标大时，旧写法会把 cursor 指向的第一个整簇塞进 holdout，
  // 20% 的目标可能变成 40% 甚至更多。改挑最小的簇，把超调压到最低。
  if (!picked && target > 0 && sorted.length) {
    const smallest = sorted.reduce((a, b) => a.ids.length <= b.ids.length ? a : b)
    for (const id of smallest.ids) holdoutIds.add(id)
    assigned = smallest.ids.length
  }
  // 整簇分配可能把全部条目塞进 holdout，train 为空的切分毫无意义。
  // 若多个簇，把最小的 holdout 簇还回 train；若只有一个簇，说明数据高度同源、
  // 无法在不泄漏的前提下切分，此时全部留作 train 并给出告警。
  if (assigned >= items.length && items.length > 0) {
    const holdoutClusters = sorted.filter(cluster => cluster.ids.every(id => holdoutIds.has(id)))
    if (holdoutClusters.length > 1) {
      const smallest = holdoutClusters.reduce((a, b) => a.ids.length <= b.ids.length ? a : b)
      for (const id of smallest.ids) holdoutIds.delete(id)
      warnings.push(`为避免 train 为空，已将最小的簇（${smallest.ids.length} 条）从 holdout 移回 train`)
    } else if (holdoutClusters.length === 1) {
      for (const id of holdoutClusters[0].ids) holdoutIds.delete(id)
      warnings.push('所有条目同属一个簇，无法在不泄漏的前提下切分；全部保留在 train，holdout 为空')
    }
  }
  const train = items.filter(item => !holdoutIds.has(item.id))
  const holdout = items.filter(item => holdoutIds.has(item.id))
  return {
    split: {
      schemaVersion: 1,
      seed,
      holdoutRatio,
      // 整簇分配会偏离目标比例；把实际值也记下来，避免 manifest/卡片只显示
      // 请求值 0.2 而实际留出 0.36，读数据的人被误导。
      actualHoldoutRatio: items.length ? Number((holdout.length / items.length).toFixed(4)) : 0,
      train: train.map(item => item.id),
      holdout: holdout.map(item => item.id),
      clusters: sorted.map(cluster => ({ ids: cluster.ids, split: cluster.ids.some(id => holdoutIds.has(id)) ? 'holdout' : 'train' })),
    },
    train,
    holdout,
    clusters: sorted,
    warnings,
  }
}

/** 脱敏规则：按顺序替换，占位符本身不会被再次匹配。 */
export const REDACTIONS = [
  // oc_sk_ 前缀（opencode Go）里的 sk 前面是 _，\b 匹配不到，所以单独放行前缀。
  { name: 'apiKey', re: /\b(?:oc_sk_|sk-|ghp_|gho_|github_pat_)[-_A-Za-z0-9]{16,}/gu, placeholder: '<API_KEY>' },
  // 过宽的邮箱正则会把 npm 输出里的 website@1.0.0 和框架装饰器 @app.post 当邮箱，
  // 替换后把参考代码/工具输出改成 <EMAIL>(...)，反而破坏题目。要求域名首段非数字、
  // 且第二段不是常见 HTTP 方法/路由名；真实邮箱 a.b@example.com 仍正常命中。
  { name: 'email', re: /\b[\w.+-]+@(?!\d)(?![\w-]+\.(?:get|post|put|delete|patch|route|request|handler)\b)[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}\b/gu, placeholder: '<EMAIL>' },
  // Windows 路径两种分隔符都要处理：DSH 会话里 cwd 常是 D:/work 这样的正斜杠形式，
  // 只匹配反斜杠会让 C:/Users/<用户名>/... 原样泄进「已脱敏」的成品。
  // [\\/]+ 同时接受两种分隔符、也接受嵌套 JSON 字符串里被双写的分隔符；
  // [^\\/] 确保用户名/目录名片段不会跨分隔符吞掉后续路径。
  { name: 'home', re: /(?:[A-Za-z]:[\\/]+Users[\\/]+[^\\/:*?"<>|\r\n]+|~\/(?:Users\/)?[^/\s]+|\/home\/[^/\s]+)/gu, placeholder: '<HOME>' },
  { name: 'temp', re: /(?:[A-Za-z]:[\\/]+(?:caches[\\/]+temp|Users[\\/]+[^\\/]+[\\/]+AppData[\\/]+Local[\\/]+Temp)[\\/]+[^"'\s,;)]*|\/tmp\/[^\s"',;)]+)/giu, placeholder: '<TEMP>' },
  { name: 'projectRoot', re: /(?:[A-Za-z]:[\\/]+Projects[\\/]+[^\\/:*?"<>|\r\n]+|\/Projects\/[^/\s]+)/gu, placeholder: '<PROJECT_ROOT>' },
  // 上面三条只认 Users / Projects / caches\temp 这几个固定目录名。真实会话里还有
  // D:/AI数据分析/...、C:\kpl-v3-staging 这类任意目录的盘符路径，以及早前脱敏
  // 只吃掉一半留下的 C:\Users 残片。这里兜底；\b 防止把 http:// 的 p:/ 误判成盘符。
  // 放在具体规则之后，让 <HOME>/<PROJECT_ROOT>/<TEMP> 这些更精确的占位符优先。
  // 只替换目录部分、保留最后一段文件名：sessionFile 里的会话 id 是去污染聚簇的
  // 唯一线索，连文件名一起吃掉会让不同会话在脱敏后聚成一簇、泄漏 train/holdout。
  // 末段只要求至少两个非分隔符字符，不要求后面紧跟分隔符或串尾：JSON 文本里
  // 路径后面可能是转义引号、逗号或中文标点，锚定边界反而漏掉嵌入其中的路径。
  { name: 'localPath', re: /\b[A-Za-z]:[\\/]+(?:[^\\/\s"'<>|,;)]+[\\/]+)*(?=[^\\/\s"'<>|,;)]{2,})/gu, placeholder: '<LOCAL_PATH>' },
  // 127.* 是回环地址、0.0.0.0 是通配绑定地址，都不是隐私信息；参考代码里大量
  // http://127.0.0.1:端口 被打成 <IP> 后不可读、也丢了「本地服务」这一语义。
  // 排除后再脱敏真实 IP。注意版本号（AppVersion4=1.0.0.0 等）仍可能被误命中，
  // 这类出现在工具输出预览里、不进验收标准，影响有限。
  { name: 'ip', re: /\b(?!(?:127|0)\.)(?:\d{1,3}\.){3}\d{1,3}\b/gu, placeholder: '<IP>' },
  { name: 'phone', re: /(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/gu, placeholder: '<PHONE>' },
]

/** 对字符串脱敏，返回 {text, counts}。 */
export function redact(text) {
  if (typeof text !== 'string') return { text, counts: {} }
  let result = text
  const counts = {}
  for (const rule of REDACTIONS) {
    let n = 0
    result = result.replace(rule.re, () => {
      n++
      return rule.placeholder
    })
    if (n) counts[rule.name] = n
  }
  return { text: result, counts }
}

/**
 * 递归脱敏任意嵌套结构。trajectory 的 assistantPreview、工具参数与输出里
 * 大量出现本地绝对路径和邮箱：只脱顶层字段会让分享出去的 JSONL 仍然泄露。
 */
function redactDeep(value, counts, depth = 0) {
  if (depth > 12) return value
  if (typeof value === 'string') {
    const result = redact(value)
    for (const [key, n] of Object.entries(result.counts)) counts[key] = (counts[key] ?? 0) + n
    return result.text
  }
  if (Array.isArray(value)) return value.map(entry => redactDeep(entry, counts, depth + 1))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, entry] of Object.entries(value)) out[key] = redactDeep(entry, counts, depth + 1)
    return out
  }
  return value
}

/**
 * 从原始 item 里收集真实用户名（家目录路径里的那一段），供第二轮清除裸用户名。
 * 只收 3 字符以上、纯字母数字/._- 的片段，避免把「C:/Users/a/...」这类单字符
 * 目录名当成用户名去全局替换、误伤正文。
 */
function collectHomeUsers(value, users, depth = 0) {
  if (depth > 12) return
  if (typeof value === 'string') {
    const re = /(?:[A-Za-z]:[\\/]+Users[\\/]+([^\\/:*?"<>|\r\n]+)|(?:~\/)?\/home\/([^/\s]+))/giu
    for (const match of value.matchAll(re)) {
      const user = match[1] ?? match[2]
      if (user && /^[A-Za-z0-9._-]{3,}$/u.test(user)) users.add(user)
    }
    // pytest 的临时目录名 pytest-of-<用户> 也暴露用户名；有些 item 没有家目录路径，
    // 只能靠这个模式收集用户名，才能清掉同一 item 里残留的裸用户名。
    for (const match of value.matchAll(/\bpytest-of-([A-Za-z0-9._-]{3,})/giu)) users.add(match[1])
    return
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectHomeUsers(entry, users, depth + 1)
    return
  }
  if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) collectHomeUsers(entry, users, depth + 1)
  }
}

/** 用收集到的用户名做第二轮递归替换（只认完整单词，避免误伤子串）。 */
function scrubUsers(value, patterns, counts, depth = 0) {
  if (depth > 12 || patterns.length === 0) return value
  if (typeof value === 'string') {
    let text = value
    for (const { re } of patterns) {
      text = text.replace(re, () => {
        counts.username = (counts.username ?? 0) + 1
        return '<USER>'
      })
    }
    return text
  }
  if (Array.isArray(value)) return value.map(entry => scrubUsers(entry, patterns, counts, depth + 1))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, entry] of Object.entries(value)) out[key] = scrubUsers(entry, patterns, counts, depth + 1)
    return out
  }
  return value
}

/** 对 item 里所有文本字段脱敏；返回新 item 与计数。 */
export function sanitizeItem(item, { keepWorkspacePaths = false } = {}) {
  const counts = {}
  const users = new Set()
  collectHomeUsers(item, users)
  const patterns = [...users].map(user => ({
    name: user,
    // 边界只排除字母数字和点，不排除连字符：pytest-of-<用户> 里用户名前面就是 '-'，
    // 若把 '-' 也当词内字符，这类最常见的残留形式反而匹配不到。
    re: new RegExp(`(?<![A-Za-z0-9.])${user.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?![A-Za-z0-9.])`, 'gu'),
  }))
  const next = structuredClone(item)
  // 兜底：递归扫描整个 item。早先只脱顶层字段 + 几个特例，漏掉了
  // validation.check.output（pytest 输出里的绝对路径）、judge.perRule[].evidence、
  // rubricMeta 里的短语等，签发数据集时仍会泄露。统一深扫，覆盖未来新增字段。
  for (const [key, value] of Object.entries(next)) {
    // bundle 要靠真实 workspace 路径定位工作区，导出 YAML 时保留原样。
    if (key === 'workspace' && keepWorkspacePaths) continue
    let cleaned = redactDeep(value, counts)
    // 第二轮：清掉第一轮路径替换后残留的裸用户名（pytest-of-me、正则源码里的用户名 等）。
    cleaned = scrubUsers(cleaned, patterns, counts)
    next[key] = cleaned
  }
  // workspace 里的路径同样是真实本地路径，分享时会泄露。
  // 用显式占位符：既丢掉真实路径，也不会让 export 写出指向不存在目录的假相对路径。
  if (next.workspace && !keepWorkspacePaths) {
    for (const field of ['snapshotFile', 'workspaceDir', 'sourceWorkspaceDir']) {
      if (typeof next.workspace[field] === 'string') {
        next.workspace[field] = `<${field}>`
        counts[field] = (counts[field] ?? 0) + 1
      }
    }
  }
  next.sanitized = true
  return { item: next, counts }
}

/** 数据集卡。 */
export function datasetCard(items, { split = null, name = 'session2bench dataset', sanitized = false, yamlSanitized = false } = {}) {
  const tiers = {}
  const statuses = {}
  for (const item of items) {
    if (item.quality?.tier) tiers[item.quality.tier] = (tiers[item.quality.tier] ?? 0) + 1
    if (item.verifier?.status) statuses[item.verifier.status] = (statuses[item.verifier.status] ?? 0) + 1
  }
  const trainCount = split?.train?.length ?? items.length
  const holdoutCount = split?.holdout?.length ?? 0
  const lines = [
    `# ${name}`,
    '',
    '## 数据来源与构建方式',
    '',
    '数据来自开发者在 DSH 中的真实会话：每条需求是一轮对话，验收标准从对话中的需求、纠正和接受信号抽取，工作区状态由会话里的文件操作重放得到。',
    '',
    '构建链路：会话解析 → 需求抽取 → rubric 精修 → 工作区快照 → 质量筛选 → 人工复核 → gold 状态验证 → 切分。',
    '',
    '## 规模',
    '',
    `- 总条目：${items.length}`,
    `- 训练集：${trainCount}`,
    `- 留出集：${holdoutCount}`,
    ...(split && typeof split.actualHoldoutRatio === 'number' ? [`- 实际留出比例：${(split.actualHoldoutRatio * 100).toFixed(1)}%（目标 ${((split.holdoutRatio ?? 0) * 100).toFixed(0)}%，整簇分配会偏离）`] : []),
    `- 等级分布：${JSON.stringify(tiers)}`,
    `- 完成状态分布：${JSON.stringify(statuses)}`,
    `- 可脚本化评分：${items.filter(item => Boolean(normalizeCheck(item.verifier?.check).command || effectiveExpectedTool(item))).length}`,
    `- 仅 LLM judge：${items.filter(item => !normalizeCheck(item.verifier?.check).command && !effectiveExpectedTool(item)).length}`,
    '',
    '## 去污染',
    '',
    split
      ? `- 按同一会话文件、prompt 相似度（≥0.8）、同仓库改动文件重叠度（≥0.5）三条判据聚类（任一命中即同源，同会话优先），共 ${split.clusters?.length ?? 0} 簇；同源条目不跨 train/holdout。`
      : '- 未做切分。',
    '',
    '## 隐私',
    '',
    ...(sanitized
      ? ['- items 已执行脱敏：绝对路径、邮箱、电话、IP、疑似密钥替换为占位符。']
      : ['- items **未脱敏**：若发布 JSONL，必须先运行 `sanitize` 命令。']),
    ...(yamlSanitized
      ? ['- 本目录的 benchmark YAML 已在导出时做文本脱敏（工作区路径保留用于 bundle 定位），可直接分发。']
      : []),
    '',
    '## 如何使用',
    '',
    '本目录本身就是一份可分发的数据集：`benchmark.yaml` 描述全部 case，`workspaces/<id>/` 是每个 case 的独立工作区。',
    '',
    '用任何支持该 benchmark YAML 格式的评测器加载 `benchmark.yaml` 即可开始跑分；工作区路径按 YAML 所在目录解析，整个目录拷走后仍然可用。',
    '',
    '每条 case 的 prompt 已附【验收标准】，judge 可逐条核对；带 `expected.tool` / `expected.check` 的条目还可脚本化判定。trials / 并发等参数按所用评测器的文档设置。',
    '',
    '## 已知偏差',
    '',
    '- 需求来自同一批项目的真实开发对话，技术栈和写作风格有集中性。',
    '- rubric 由 LLM 参与改写，可能把助手的执行声明当成用户要求；已保留 `rubricRules` 原稿供核对。',
    '- 部分条目没有可复用的 check 或写工具，只能由 LLM judge 按最终回答打分——见 `manifest.json` 的 `grading.judgeOnly`。',
    '- `check` 命令与平台绑定，跨平台使用前需改写。',
    '',
    '## 许可',
    '',
    '待填写。',
  ]
  return lines.join('\n') + '\n'
}
