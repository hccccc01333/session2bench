/**
 * 用 LLM 把规则抽取的 rubric 精修成可判定的验收条目。
 *
 * chat 是注入的 seam：(system, prompt) => text，方便测试替换，也方便换模型。
 */

import { parseJsonObject } from './llm.js'

export const REFINE_SYSTEM = `你是 benchmark 验收标准精修器。输入是从真实 DSH 会话抽取的需求、后续反馈和规则候选。
把口语化需求改写成第三方可判定的验收条目。

硬性要求：
1. 每条标准必须能判断「满足 / 未满足」，避免「优化一下」「做得更好」这类空话。
2. 只有用户需求和用户反馈能生成验收条目。助手的执行声明（例如「我已经加上了」「现在改成…」）只用于理解上下文，绝不据此新增验收条目。
3. 不要编造原文没有的具体数值、文件名、命令；原文没给数值就描述可观察的行为。
4. 原文明确提到的数值、文件名、命令必须保留。
5. 最多 8 条，按重要性排序，每条 8-200 字。
6. 只输出严格 JSON，不要解释、不要 Markdown 围栏：
{"criteria":[{"text":"...","kind":"requirement|constraint|acceptance"}],"check":"仅在输入明确给出检查命令时原样照抄该命令，否则为 null","notes":"一句话说明"}
   注意：check 必须由会话中出现过的命令原样照抄，不得改写、补全或编造；精修器只负责 rubric 文字。

kind 的含义：requirement=必须做到的事，constraint=边界/不要破坏的东西，acceptance=用户明确确认的信号。`

/** 构造精修请求。 */
export function buildRefinePrompt(item) {
  const feedback = [
    item.verifier?.acceptanceMessage ? `接受信号：${item.verifier.acceptanceMessage}` : '',
    item.verifier?.status ? `完成状态：${item.verifier.status}` : '',
  ].filter(Boolean).join('\n')
  const finalText = item.trajectory?.steps?.at(-1)?.assistantPreview ?? ''
  // 旧数据/人工编辑可能把这些字段写成字符串；?.length 对字符串为真，
  // 随后的 .join 会抛错并让整批 refine 中断。统一按数组守卫。
  const context = Array.isArray(item.context) ? item.context : []
  const rubric = Array.isArray(item.rubric) ? item.rubric : []
  const paths = Array.isArray(item.gold?.permanentPaths) ? item.gold.permanentPaths : []
  return [
    `【用户原始需求】\n${item.prompt}`,
    context.length ? `【前置需求】\n${context.join('\n')}` : '',
    `【对话证据】\n${feedback || '（无明确接受信号）'}`,
    `【规则抽取的候选标准】\n${rubric.join('\n') || '（无）'}`,
    item.verifier?.check ? `【会话中实际跑过的检查命令】\n${item.verifier.check}` : '',
    paths.length ? `【实际改动的文件】\n${paths.join('\n')}` : '',
    finalText ? `【助手最后的执行声明（仅供参考，禁止作为验收依据）】\n${finalText}` : '',
  ].filter(Boolean).join('\n\n')
}

/** 解析并校验精修结果；不合法返回 null。 */
export function parseRefineResult(text) {
  const value = parseJsonObject(text)
  if (!value || !Array.isArray(value.criteria)) return null
  const criteria = value.criteria
    .map(entry => {
      if (typeof entry === 'string') return { text: entry.trim(), kind: 'requirement' }
      if (!entry || typeof entry.text !== 'string') return null
      const kind = ['requirement', 'constraint', 'acceptance'].includes(entry.kind) ? entry.kind : 'requirement'
      return { text: entry.text.trim(), kind }
    })
    .filter(entry => entry && entry.text.length >= 8 && entry.text.length <= 200)
    .slice(0, 8)
  if (criteria.length === 0) return null
  const check = typeof value.check === 'string' && value.check.trim() !== '' ? value.check.trim().slice(0, 500) : null
  const notes = typeof value.notes === 'string' ? value.notes.trim().slice(0, 300) : ''
  return { criteria, check, notes }
}

/** 精修一条 item；失败时保留原 item 并写入 warning。 */
export async function refineItem(item, chat, options = {}) {
  const model = options.model ?? 'hy4-flash-free'
  try {
    const reply = await chat(REFINE_SYSTEM, buildRefinePrompt(item))
    const result = parseRefineResult(reply)
    if (!result) throw new Error('模型输出无法解析为验收条目')
    const refined = structuredClone(item)
    // 首次精修时 rubric 还是规则抽取稿；重跑精修时 rubric 已是上一轮 LLM 稿，
    // 若此时覆盖 rubricRules 就会丢掉真正的规则原稿，破坏 audit/doctor 的依据。
    if (!Array.isArray(item.rubricRules) || item.rubricRules.length === 0) {
      refined.rubricRules = item.rubric ?? []
    }
    refined.rubric = result.criteria.map(c => c.text)
    refined.rubricKinds = result.criteria.map(c => c.kind)
    // check 的权威来源是会话里真实跑过的命令（findCheckCommand 从工具调用抽取），
    // 不是 LLM。LLM 精修的职责只是 rubric 文字；它返回的 check 即使看起来合理，
    // 也可能是凭空编造的——一旦采纳，就会虚增「可脚本化评分」，并让评测器
    // 执行一个项目里根本不存在的命令。因此只保留源 item 已有的 check。
    // 先清掉上一轮精修留下的临时告警，再按本次结果重建；否则重跑会让同一条
    // 警告反复累积（「LLM 精修失败」「会话中不存在的 check」各存一份旧副本）。
    const transient = w => w.startsWith('LLM 精修失败') || w.startsWith('LLM 精修给出了会话中不存在的 check 命令')
    refined.warnings = (refined.warnings ?? []).filter(w => !transient(w))
    if (result.check && !refined.verifier?.check) {
      refined.warnings = [
        ...refined.warnings,
        'LLM 精修给出了会话中不存在的 check 命令，已忽略以免执行虚构命令',
      ]
    }
    refined.verifier = {
      ...(refined.verifier ?? {}),
      refined: { by: 'opencode-go-live', model, at: new Date().toISOString(), notes: result.notes },
    }
    return refined
  } catch (error) {
    const retained = (item.warnings ?? []).filter(w => !w.startsWith('LLM 精修失败'))
    return {
      ...item,
      warnings: [...retained, `LLM 精修失败，保留规则抽取结果：${error.message}`],
    }
  }
}

/** 并发受限地精修一批 item，保持原顺序。 */
export async function refineItems(items, chat, options = {}) {
  // NaN 会让 Math.min(NaN, n) 得 NaN，Array.from({length:NaN}) 建出空数组，
  // 全部 item 得不到精修却安静地写出原样结果。
  const rawConcurrency = Number(options.concurrency ?? 3)
  const concurrency = Number.isFinite(rawConcurrency) ? Math.max(1, Math.floor(rawConcurrency)) : 3
  const result = new Array(items.length)
  let cursor = 0
  async function worker() {
    while (true) {
      const index = cursor++
      if (index >= items.length) return
      result[index] = await refineItem(items[index], chat, options)
      if (options.onProgress) options.onProgress(index + 1, items.length)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker))
  return result
}
