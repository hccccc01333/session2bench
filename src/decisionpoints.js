/**
 * 决策点级样本生成：把真实轨迹里有工具调用的步骤切成「续写下一轮动作」的样本。
 *
 * 与整条 item「做完需求再评分」不同，这里每个决策点都是独立题目：
 * 给模型前置轨迹快照 + 本轮需求，让它续写下一步动作，用行为 rubric 判定。
 * 不需要回放环境、不需要参考答案文本比对；currentAction 是真实轨迹里抽出的
 * 「标准答案」，供统计/对照用，不要求模型逐字复述。
 */

const DEFAULTS = {
  maxPoints: 8,
  maxPriorSteps: 5,
  maxAssistantChars: 300,
}

/** 把选项归一成非负整数：NaN/负数/小数都不能让 slice 出现意外行为。 */
function integerOption(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(0, Math.floor(value))
}

/** 取步骤的助手文本；preview 字段优先，兼容旧字段，非字符串统一转成字符串。 */
function assistantOf(step) {
  const value = step?.assistantPreview ?? step?.assistant ?? ''
  return typeof value === 'string' ? value : String(value)
}

/** 只把数组里的对象条目当工具调用，null/字符串等畸形条目直接丢掉。 */
function toolsOf(step) {
  if (!step || typeof step !== 'object' || Array.isArray(step) || !Array.isArray(step.tools)) return []
  return step.tools.filter(tool => tool && typeof tool === 'object' && !Array.isArray(tool))
}

/** 精简一条前置步骤：位置、截断后的助手文本、工具名数组。 */
function priorStepOf(step, index, maxAssistantChars) {
  return {
    index,
    assistant: assistantOf(step).slice(0, maxAssistantChars),
    tools: toolsOf(step)
      .map(tool => tool.name)
      .filter(name => typeof name === 'string' && name.length > 0),
  }
}

/** 报告/JSONL 里读取工具数组时同样要防畸形输入。 */
function actionTools(point) {
  const tools = point?.currentAction?.tools
  return Array.isArray(tools) ? tools : []
}

/**
 * 对每条 item 提取决策点样本。
 * @param {unknown} items item 数组，非数组直接返回空
 * @param {object} [options] maxPoints / maxPriorSteps / maxAssistantChars
 * @returns {object[]} 保持 items 顺序、每个 item 内按 stepIndex 升序
 */
export function buildDecisionPoints(items, options = {}) {
  if (!Array.isArray(items)) return []
  const maxPoints = integerOption(options?.maxPoints, DEFAULTS.maxPoints)
  const maxPriorSteps = integerOption(options?.maxPriorSteps, DEFAULTS.maxPriorSteps)
  const maxAssistantChars = integerOption(options?.maxAssistantChars, DEFAULTS.maxAssistantChars)
  const points = []

  for (const item of items) {
    // item 非对象（null、字符串、数组）一律跳过，不产出垃圾样本。
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const trajectory = item.trajectory
    if (!trajectory || typeof trajectory !== 'object' || !Array.isArray(trajectory.steps)) continue
    const steps = trajectory.steps

    // 有工具调用的步骤才是决策点；tools 非数组的步骤不算，也不让整条 item 崩掉。
    const candidates = []
    for (let index = 0; index < steps.length; index++) {
      if (toolsOf(steps[index]).length > 0) candidates.push(index)
    }
    if (!candidates.length || maxPoints === 0) continue

    // 靠后的决策点上下文更完整：超限时丢前面的，保留最近 maxPoints 个。
    for (const stepIndex of candidates.slice(-maxPoints)) {
      const step = steps[stepIndex]
      const earlier = []
      for (let index = 0; index < stepIndex; index++) {
        const prior = steps[index]
        if (prior && typeof prior === 'object' && !Array.isArray(prior)) earlier.push(index)
      }
      const priorSteps = (maxPriorSteps > 0 ? earlier.slice(-maxPriorSteps) : [])
        .map(index => priorStepOf(steps[index], index, maxAssistantChars))

      points.push({
        id: `${item.id}@${stepIndex + 1}`,
        itemId: item.id,
        stepIndex,
        prompt: item.prompt ?? '',
        priorSteps,
        currentAction: {
          assistant: assistantOf(step),
          tools: toolsOf(step).map(tool => ({
            name: tool.name ?? null,
            // 真实 item 里工具参数叫 argumentsPreview；这里兼容 arguments / args 两种字段。
            arguments: tool.arguments ?? tool.args ?? null,
          })),
        },
        rubric: Array.isArray(item.rubric) ? item.rubric : [],
        workspace: item.workspace?.workspaceDir ?? item.source?.cwd ?? null,
        source: 'decision-point',
      })
    }
  }

  return points
}

/** 生成 Markdown 报告：总数、item 数、平均前置步骤数、工具名 TOP5、样本预览。 */
export function decisionPointsReport(points) {
  const list = Array.isArray(points) ? points : []
  if (!list.length) {
    return '# 决策点样本报告\n\n当前没有决策点样本：需要至少一条带工具调用步骤的轨迹。\n'
  }

  const itemIds = new Set(list.map(point => point?.itemId).filter(id => id != null))
  const totalPrior = list.reduce((sum, point) => sum + (Array.isArray(point?.priorSteps) ? point.priorSteps.length : 0), 0)
  const average = totalPrior / list.length

  const toolCounts = new Map()
  for (const point of list) {
    for (const tool of actionTools(point)) {
      const name = typeof tool?.name === 'string' && tool.name ? tool.name : null
      if (!name) continue
      toolCounts.set(name, (toolCounts.get(name) ?? 0) + 1)
    }
  }
  const top = [...toolCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)

  const lines = [
    '# 决策点样本报告',
    '',
    `- 样本总数：${list.length}`,
    `- 涉及 item 数：${itemIds.size}`,
    `- 平均前置步骤数：${average.toFixed(2)}`,
    '',
    '## 工具名 TOP5',
    '',
    ...(top.length ? top.map(([name, count], index) => `${index + 1}. ${name}：${count}`) : ['- 无工具名统计']),
    '',
    '## 样本预览',
    '',
  ]
  for (const point of list.slice(0, 5)) {
    const raw = String(point?.prompt ?? '').replace(/\s+/gu, ' ')
    const prompt = raw.slice(0, 60)
    const names = actionTools(point)
      .map(tool => tool?.name)
      .filter(name => typeof name === 'string' && name.length > 0)
    const priorCount = Array.isArray(point?.priorSteps) ? point.priorSteps.length : 0
    lines.push(`- \`${point?.id ?? ''}\`｜前置 ${priorCount} 步｜${prompt}${raw.length > 60 ? '…' : ''}｜工具：${names.join('、') || '无'}`)
  }
  return lines.join('\n') + '\n'
}

/** 生成可直接写文件的 JSONL：每行一个 JSON，空数组返回空字符串。 */
export function decisionPointsJsonl(points) {
  if (!Array.isArray(points) || !points.length) return ''
  return points.map(point => JSON.stringify(point)).join('\n')
}
