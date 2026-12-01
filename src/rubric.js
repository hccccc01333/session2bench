/**
 * 从对话里抽取验收标准。
 *
 * 核心假设：用户的「需求句」定义了要做什么，后续的「不对 / 应该是 / 还要…」
 * 定义了边界条件，最后那句「可以」是接受信号。这三类文本拼起来就是 rubric。
 * 这里只用规则做基线，保证离线、可解释、零依赖；LLM 精修可以作为后续插件。
 */

/** 明确的接受信号（短回复）。 */
const ACCEPT_SHORT = /^(可以|好了?|行|ok|搞定|成了|不错|满意|完美|通过|收到|继续|接着|yes|good)[。！!~，,\s.]*$/iu
/** 较长的接受信号；中文口语里「可以，不过…」「继续改吧」也算默许。 */
const ACCEPT_LONG = /(可以了|这样就(可以|行|好了)|没问题了|很满意|做得不错|完全符合|就这样吧|^可以[，,]|^继续(改|做|优化|构建|吧))/u
/**
 * 简短的「可以 X 了 / 好了 X 了」是完成确认，不是新需求。
 * 例：「可以启动服务了」——它其实在说上一步做完了，不是要 agent 去启动服务。
 * 限制长度，避免把「可以更新了好几个，更新版本2.0.1，打包…」这类真正的需求误吞。
 */
const ACCEPT_TERSE = /^(?:可以|好了?|行|ok|搞定|成了|继续|接着|yes|good)[^。！!？?]{0,10}[了啦]$/iu
/** 修正/约束信号。 */
const CORRECTION = /(不对|不行|错了|应该是|不应该|不要|别再|还是|改成|换成|去掉|删除|需要|必须|没有|有问题|希望|想要|再加|加个|重新|不太|不够|为什么|感觉|建议)/u
/** 需求动作信号。 */
const REQUIRE = /(优化|修复|修改|改动|增加|添加|新增|删除|去掉|实现|支持|调整|设计|重构|配置|部署|启动|改成|换成|替换|做到|写成|帮我|请你|麻烦|需要|bug|问题|性能|加个|做一个|整理|迁移|清理|统一|检查|看看|测试|验证)/iu
/**  assistant 的结果声明。 */
const CLAIM = /(已完成|已修改|已修复|已新增|实现了|修复了|新增了|现在|目前|已经)/u
/** 测试命令。 */
const TEST_COMMAND = /(pytest|npm\s+(?:test|run)|pnpm\s+(?:test|run)|vitest|python\s+-m\s+(?:pytest|unittest)|go\s+test|cargo\s+test|make\s+test|dotnet\s+test|mvn\s+test|gradle\s+test)/iu

/** 去掉句首语气词和空白，便于判短回复。 */
function normalize(text) {
  return text.trim().replace(/^[嗯嗯额呃啊好的，,\s]+/u, '').trim()
}

/** 这句话是不是一个动作需求。 */
export function isRequirement(text) {
  const clean = normalize(text)
  if (clean.length < 8) return false
  if (ACCEPT_SHORT.test(clean) || ACCEPT_TERSE.test(clean)) return false
  const hits = (clean.match(new RegExp(REQUIRE.source, 'giu')) ?? []).length
  return hits > 0 || clean.length >= 24
}

/** 这句话是不是接受信号。 */
export function isAcceptance(text) {
  const clean = normalize(text)
  return ACCEPT_SHORT.test(clean) || ACCEPT_TERSE.test(clean) || (clean.length <= 60 && ACCEPT_LONG.test(clean))
}

/** 这句话是不是修正/补充约束。 */
export function isCorrection(text) {
  return CORRECTION.test(normalize(text))
}

/** 把一段话切成句子。 */
function sentences(text) {
  return String(text)
    .split(/(?:[。！!？?\n]|(?<=[；;]))+/u)
    .map(s => s.trim())
    .filter(s => s.length > 0)
}

/** 抽取测试命令；复合 shell 命令只保留真正跑测试的那一段。 */
export function findCheckCommand(calls) {
  let found = null
  // 真正的测试命令要在段首被调用（允许 & / time / npx 等前缀），
  // 不能只是被 echo/Write-Host 提到——「echo pytest done」不是测试。
  // 还要认出 venv/相对路径下的 python.exe（如 & '.venv\Scripts\python.exe' -m pytest），
  // normalizeCheck 能处理这种写法，但这里旧正则要求段首就是裸 python，导致这类真实
  // 会话命令被整条漏掉、check 退化成 judge-only。引号包裹与尾随引号都用前瞻处理，
  // 保证 \b 仍能落在 exe/python 的最后一个字母上。
  const INVOKED = /^(?:&\s*)?(?:(?:npx|time|timeout|nice)\s+)?(?:(?:['"]?)[^\s'"]*[\\/][^\s'"]*python(?:3)?(?:\.exe)?(?=['"]?(?:\s|$))|python(?:\s+-m)?|python3|py|pytest|npm|pnpm|yarn|go|cargo|make|dotnet|mvn|gradle|bash|sh)\b/iu
  for (const call of calls) {
    if (!/^(pwsh|bash|shell|exec|terminal|run)$/iu.test(call.name ?? '')) continue
    const command = call.arguments?.command ?? call.arguments?.cmd
    if (typeof command !== 'string' || call.isError) continue
    const segments = command
      .split(/(?:;|&&|\r?\n)+/u)
      .map(segment => segment.trim())
      .filter(segment => TEST_COMMAND.test(segment) && INVOKED.test(segment))
    if (segments.length > 0) found = segments[segments.length - 1].slice(0, 500)
  }
  return found
}

/**
 * 生成一条 item 的验收标准。
 * @param {object} input
 * @param {string} input.requirement 本轮真人需求
 * @param {string[]} input.feedback 后续真人回复（修正、接受）
 * @param {string} input.assistantFinal 本轮最后一条助手文本
 * @param {object[]} input.calls 本轮工具调用
 * @param {string|null} input.check 可用的验证命令
 */
export function buildRubric(input) {
  const bullets = []
  const push = (value) => {
    const text = String(value).trim().replace(/\s+/gu, ' ')
    if (text.length === 0 || text.length > 220) return
    if (!bullets.includes(text)) bullets.push(text)
  }
  const stripFiller = (text) => text.replace(/^(嗯|额|呃|然后|就是|那个|就是说|另外|其次|还有|这个|就我)[，,、\s]*/u, '').trim()

  let requirementCount = 0
  for (const sentence of sentences(input.requirement)) {
    const clean = stripFiller(sentence)
    if (clean.length < 6) continue
    const actionable = REQUIRE.test(clean)
    // 没有动作词的句子只在前 4 句里保留，避免把整段聊天记录当 rubric。
    if (!actionable && requirementCount >= 4) continue
    if (actionable || clean.length >= 12) {
      push(clean)
      requirementCount++
      if (requirementCount >= 6) break
    }
  }

  let correctionCount = 0
  for (const message of input.feedback) {
    for (const sentence of sentences(message)) {
      // 必须按句子判断：「不对，按钮要蓝色。可以了」既含修正又含接受，
      // 过去整条被 isAcceptance 跳过，用户当场补充的约束就丢了。
      if (isAcceptance(sentence)) continue
      if (isCorrection(sentence)) {
        push(`反馈修正：${sentence}`)
        correctionCount++
      }
    }
  }

  let claimCount = 0
  for (const line of String(input.assistantFinal ?? '').split(/\r?\n/u)) {
    const clean = line.trim().replace(/^[-*>#|\d.\s]+/u, '').trim()
    if (clean.length < 10 || clean.length > 200) continue
    if (!CLAIM.test(clean.slice(0, 14))) continue
    push(`执行声明：${clean}`)
    claimCount++
    if (claimCount >= 3) break
  }

  const acceptance = input.feedback
    .flatMap(message => sentences(message))
    .find(sentence => isAcceptance(sentence))
  if (acceptance !== undefined) push(`用户接受信号：「${normalize(acceptance)}」`)
  if (input.check) push(`可执行验证：\`${input.check}\``)

  return {
    bullets: bullets.slice(0, 12),
    strongCount: correctionCount + (input.check ? 1 : 0),
  }
}
