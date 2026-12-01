/**
 * 把 DSH 事件流切成「轮」。一轮 = 一次真人输入 + 模型在该轮内的所有步骤。
 *
 * 关键点：会话里大量 `user/message` 是运行时注入（runtime context、skill 目录、
 * 工具结果、模型切换通知），只有 `source.kind === 'user'` 才是真人需求。
 */

/**
 * 去掉 UI 状态前缀。DSH 有时把「思考了 7m 6s」这类耗时提示粘到消息开头，
 * 它不是用户任务的一部分，留在 prompt 里会干扰 judge。
 */
export function stripUiArtifacts(text) {
  return String(text ?? '').replace(/^思考了[^\n]{0,24}\n{1,3}/u, '').trim()
}

/** 从消息内容块中取出纯文本。 */
export function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && typeof block === 'object' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
}

/** 解析工具参数：DSH 里它通常是 JSON 字符串。 */
export function argsOf(value) {
  if (value === undefined || value === null) return {}
  if (typeof value === 'object') return value
  if (typeof value !== 'string') return { raw: String(value) }
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' ? parsed : { raw: value }
  } catch {
    return { raw: value }
  }
}

/** 取（或创建）某一轮里的某一步。 */
function stepAt(turn, index) {
  let step = turn.steps.find(s => s.index === index)
  if (!step) {
    step = { index, assistant: '', toolCalls: [], model: null }
    turn.steps.push(step)
    turn.steps.sort((a, b) => a.index - b.index)
  }
  return step
}

/**
 * @param {{events: object[]}} session
 * @returns {object[]} turns
 */
export function buildTurns(session) {
  const turns = []
  const last = () => turns[turns.length - 1] ?? null
  const turnOf = (event) => {
    const index = event.data?.turn
    if (typeof index === 'number') return turns.find(t => t.index === index) ?? last()
    return last()
  }

  for (const event of session.events) {
    const data = event.data ?? {}
    switch (event.type) {
      case 'turn/start': {
        const index = typeof data.turn === 'number' ? data.turn : turns.length
        if (turns.some(t => t.index === index)) break
        turns.push({
          index,
          startTime: event.time,
          endTime: event.time,
          seqStart: event.seq,
          seqEnd: event.seq,
          userMessages: [],
          steps: [],
          endReason: null,
          model: null,
          hasWorkspaceChanges: false,
        })
        break
      }
      case 'user/message': {
        if (data.source?.kind !== 'user') break // 过滤运行时注入
        const turn = last()
        if (!turn) break
        const text = stripUiArtifacts(textOf(data.content))
        if (text === '') break
        turn.userMessages.push({
          text,
          seq: event.seq,
          id: data.id ?? null,
        })
        turn.seqEnd = event.seq
        break
      }
      case 'assistant/message': {
        const turn = turnOf(event)
        if (!turn) break
        const step = stepAt(turn, typeof data.step === 'number' ? data.step : 0)
        step.assistant = textOf(data.message?.content)
        step.model = data.message?.source?.model ?? null
        for (const block of data.message?.content ?? []) {
          if (block?.type === 'tool-call') {
            step.toolCalls.push({
              callId: block.id ?? null,
              name: block.name ?? 'tool',
              arguments: argsOf(block.arguments),
              result: null,
              isError: false,
              seq: event.seq,
            })
          }
        }
        turn.seqEnd = event.seq
        break
      }
      case 'tool/call': {
        const turn = turnOf(event)
        if (!turn) break
        const step = stepAt(turn, typeof data.step === 'number' ? data.step : 0)
        const existing = step.toolCalls.find(c => c.callId && c.callId === data.callId)
        if (existing) {
          existing.name = data.name ?? existing.name
          existing.arguments = argsOf(data.arguments ?? existing.arguments)
        } else {
          step.toolCalls.push({
            callId: data.callId ?? null,
            name: data.name ?? 'tool',
            arguments: argsOf(data.arguments),
            result: null,
            isError: false,
            seq: event.seq,
          })
        }
        turn.seqEnd = event.seq
        break
      }
      case 'tool/result': {
        const turn = turnOf(event)
        if (!turn) break
        const message = data.message ?? {}
        const callId = message.toolCallId ?? message.source?.callId ?? null
        for (const step of turn.steps) {
          for (const call of step.toolCalls) {
            if (callId && call.callId === callId) {
              call.result = textOf(message.content).slice(0, 4000)
              // 有些上游用 error:null / error:false 表示「没有错误」；旧判断用
              // !== undefined 会把这两种情况当成失败，虚高轨迹错误率。
              call.isError = message.isError === true || Boolean(data.error)
            }
          }
        }
        turn.seqEnd = event.seq
        break
      }
      case 'request/context': {
        const turn = last()
        if (turn && data.model) turn.model = data.model
        break
      }
      case 'workspace/changes': {
        const turn = turnOf(event)
        if (turn) turn.hasWorkspaceChanges = true
        break
      }
      case 'turn/end': {
        const turn = turnOf(event)
        if (turn) {
          turn.endReason = data.reason ?? null
          turn.seqEnd = event.seq
          turn.endTime = event.time
        }
        break
      }
      default: {
        const turn = last()
        if (turn && typeof event.seq === 'number' && event.seq > turn.seqEnd) turn.seqEnd = event.seq
      }
    }
  }
  return turns
}
