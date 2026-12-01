import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildTools, executeAgent, executeAgentReport } from '../src/agent.js'

/** 造一个 assistant message，带一个 tool_call；args 传字符串时模拟非 JSON 参数。 */
function toolCall(name, args, id = `call-${name}`) {
  return {
    role: 'assistant',
    content: '',
    tool_calls: [{
      id,
      type: 'function',
      function: {
        name,
        arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
      },
    }],
  }
}

/** 造一个收尾的 assistant message（无 tool_calls）。 */
function stopCall(text = '已完成') {
  return { role: 'assistant', content: text }
}

/** 按调用顺序返回队列里的 message；Error 实例表示 chat 抛错；函数可动态生成。 */
function queueChat(sequence) {
  let cursor = 0
  const calls = []
  const chat = async (messages, tools) => {
    calls.push({ messages, tools })
    if (cursor >= sequence.length) throw new Error(`chat 调用超出预期：第 ${cursor + 1} 次`)
    const next = sequence[cursor++]
    if (next instanceof Error) throw next
    return typeof next === 'function' ? next(calls.length) : next
  }
  return { chat, calls }
}

/** 注入的 check：只记录参数并返回指定状态，绝不真的跑命令。 */
function fakeCheck(result) {
  const calls = []
  const runCheckFn = async (command, context) => {
    calls.push({ command, context })
    return result
  }
  return { runCheckFn, calls }
}

test('单步成功：read_file → 收尾 → finalCheck pass，元数据 rubric 被过滤', async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'agent-'))
  try {
    writeFileSync(join(workspaceDir, 'a.txt'), 'hello agent', 'utf8')
    const item = {
      id: 'q1',
      prompt: '读一下 a.txt',
      rubric: ['按钮必须显示计数', '用户接受信号：可以', '执行声明：我已经加上了', '可执行验证：npm test'],
      verifier: { check: 'node -e "process.exit(0)"' },
    }
    const { chat, calls } = queueChat([
      toolCall('read_file', { path: 'a.txt' }, 'call-1'),
      stopCall(),
    ])
    const { runCheckFn, calls: checks } = fakeCheck({ status: 'pass', exitCode: 0, output: 'all ok' })
    const seen = []
    const result = await executeAgent(item, {
      workspaceDir, chatWithTools: chat, runCheckFn,
      onStep: info => seen.push(info),
    })

    assert.equal(result.steps, 1)
    assert.deepEqual(result.tools, ['read_file'])
    assert.equal(result.success, true)
    assert.equal(result.error, null)
    assert.deepEqual(result.finalCheck, { status: 'pass', exitCode: 0, output: 'all ok' })
    assert.equal(result.stepsInfo.length, 1)
    assert.match(result.stepsInfo[0].result.content, /hello agent/u)
    assert.deepEqual(seen, result.stepsInfo)
    assert.equal(calls.length, 2, '一次工具轮 + 一次收尾')
    assert.deepEqual(calls[0].tools.map(tool => tool.function.name),
      ['read_file', 'write_file', 'edit_file', 'list_files', 'run_command'])
    // user 提示词里只有真实验收项，没有会话元数据
    const userPrompt = calls[0].messages[1].content
    assert.match(userPrompt, /需求：读一下 a\.txt/u)
    assert.match(userPrompt, /按钮必须显示计数/u)
    for (const meta of ['用户接受信号', '执行声明', '可执行验证']) {
      assert.equal(userPrompt.includes(meta), false, `不应含元数据：${meta}`)
    }
    // tool 消息按协议带 tool_call_id
    const toolMessage = result.messages.find(message => message.role === 'tool')
    assert.equal(toolMessage.tool_call_id, 'call-1')
    assert.equal(checks.length, 1)
    assert.equal(checks[0].command, item.verifier.check)
    assert.equal(checks[0].context.cwd, workspaceDir)
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true })
  }
})

test('多步：write_file + edit_file 两步，tools 序列与实际文件一致', async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'agent-'))
  try {
    const item = {
      id: 'q2', prompt: '写一个文件再改它', rubric: ['最终内容是 bar'],
      verifier: { check: 'check-multi' },
    }
    const { chat, calls } = queueChat([
      toolCall('write_file', { path: 'sub/b.txt', content: 'foo' }, 'call-1'),
      toolCall('edit_file', { path: 'sub/b.txt', old: 'foo', new: 'bar' }, 'call-2'),
      stopCall(),
    ])
    const { runCheckFn } = fakeCheck({ status: 'pass', exitCode: 0, output: '' })
    const result = await executeAgent(item, { workspaceDir, chatWithTools: chat, runCheckFn })

    assert.equal(result.steps, 2)
    assert.deepEqual(result.tools, ['write_file', 'edit_file'])
    assert.deepEqual(result.stepsInfo.map(info => info.step), [1, 2])
    assert.equal(result.success, true)
    assert.equal(readFileSync(join(workspaceDir, 'sub', 'b.txt'), 'utf8'), 'bar')
    assert.equal(calls.length, 3)
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true })
  }
})

test('run_command 白名单：node -e 放行，rm -rf 被拒并在工具结果里看到错误', async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'agent-'))
  try {
    const item = { id: 'q3', prompt: '跑命令', rubric: ['白名单生效'], verifier: { check: 'check-cmd' } }
    const { chat } = queueChat([
      toolCall('run_command', { command: 'node -e "console.log(42)"' }, 'call-1'),
      toolCall('run_command', { command: 'rm -rf /' }, 'call-2'),
      stopCall(),
    ])
    const { runCheckFn } = fakeCheck({ status: 'pass', exitCode: 0, output: '' })
    const result = await executeAgent(item, { workspaceDir, chatWithTools: chat, runCheckFn })

    assert.equal(result.steps, 2)
    assert.deepEqual(result.tools, ['run_command', 'run_command'])
    assert.equal(result.stepsInfo[0].result.exitCode, 0)
    assert.match(result.stepsInfo[0].result.stdout, /42/u)
    assert.match(result.stepsInfo[1].error, /白名单/u, 'rm -rf 应被明确拒绝')
    assert.equal('result' in result.stepsInfo[1], false)
    const toolMessages = result.messages.filter(message => message.role === 'tool')
    assert.match(toolMessages[1].content, /白名单/u)
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true })
  }
})

test('路径穿越：../、绝对路径、盘符路径全被拒，工作区外不产生文件', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-'))
  try {
    const workspaceDir = join(root, 'ws')
    const outsideDir = join(root, 'out')
    mkdirSync(workspaceDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    const item = { id: 'q4', prompt: '越权写文件', rubric: ['写不出去'], verifier: { check: 'check-path' } }
    const { chat } = queueChat([
      toolCall('write_file', { path: '../out/evil.txt', content: 'bad' }, 'call-1'),
      toolCall('write_file', { path: join(outsideDir, 'abs.txt'), content: 'bad' }, 'call-2'),
      toolCall('write_file', { path: 'C:/evil.txt', content: 'bad' }, 'call-3'),
      stopCall(),
    ])
    const { runCheckFn } = fakeCheck({ status: 'fail', exitCode: 1, output: 'nope' })
    const result = await executeAgent(item, { workspaceDir, chatWithTools: chat, runCheckFn })

    assert.equal(result.steps, 3)
    assert.equal(result.success, false)
    for (const info of result.stepsInfo) assert.match(info.error, /拒绝|穿越|绝对路径|盘符/u)
    assert.equal(existsSync(join(outsideDir, 'evil.txt')), false)
    assert.equal(existsSync(join(outsideDir, 'abs.txt')), false)
    assert.equal(existsSync(join(workspaceDir, 'evil.txt')), false)
    assert.equal(existsSync(join(workspaceDir, 'out')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('chat 抛错：记 error、不中断，仍跑 finalCheck', async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'agent-'))
  try {
    const item = { id: 'q5', prompt: '网关会挂', rubric: ['容错'], verifier: { check: 'check-error' } }
    const { chat, calls } = queueChat([new Error('网关超时')])
    const { runCheckFn, calls: checks } = fakeCheck({ status: 'fail', exitCode: 2, output: 'check ran' })
    const result = await executeAgent(item, { workspaceDir, chatWithTools: chat, runCheckFn })

    assert.match(result.error, /网关超时/u)
    assert.equal(result.steps, 0)
    assert.deepEqual(result.tools, [])
    assert.deepEqual(result.stepsInfo, [])
    assert.deepEqual(result.finalCheck, { status: 'fail', exitCode: 2, output: 'check ran' })
    assert.equal(result.success, false)
    assert.equal(calls.length, 1, 'chat 抛错后不再重试')
    assert.equal(checks.length, 1, 'finalCheck 仍然执行')
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true })
  }
})

test('maxSteps 限制：chat 永远返回 tool_call 时步数不超过上限', async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'agent-'))
  try {
    const item = { id: 'q6', prompt: '无限调用', rubric: ['限步'], verifier: { check: 'check-limit' } }
    const calls = []
    const chat = async () => {
      calls.push(1)
      return toolCall('list_files', {}, `call-${calls.length}`)
    }
    const { runCheckFn } = fakeCheck({ status: 'pass', exitCode: 0, output: '' })
    const result = await executeAgent(item, {
      workspaceDir, chatWithTools: chat, runCheckFn, maxSteps: 3,
    })

    assert.equal(calls.length, 3)
    assert.equal(result.steps, 3)
    assert.deepEqual(result.tools, ['list_files', 'list_files', 'list_files'])
    assert.equal(result.stepsInfo.length, 3)
    assert.deepEqual(result.stepsInfo.map(info => info.step), [1, 2, 3])
    await assert.rejects(
      executeAgent(item, { workspaceDir, chatWithTools: chat, runCheckFn, maxSteps: 0 }),
      /maxSteps 必须是正整数/u,
    )
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true })
  }
})

test('畸形 tool arguments（非 JSON）：记错误结果、不崩溃', async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'agent-'))
  try {
    const item = { id: 'q7', prompt: '参数坏了', rubric: ['容错'], verifier: { check: 'check-json' } }
    const { chat } = queueChat([
      toolCall('write_file', '{not json', 'call-bad'),
      stopCall(),
    ])
    const { runCheckFn } = fakeCheck({ status: 'fail', exitCode: 1, output: 'bad args' })
    const result = await executeAgent(item, { workspaceDir, chatWithTools: chat, runCheckFn })

    assert.equal(result.error, null, '单步参数错误不是循环级错误')
    assert.equal(result.steps, 1)
    assert.deepEqual(result.tools, ['write_file'])
    assert.match(result.stepsInfo[0].error, /JSON/u)
    const toolMessage = result.messages.find(message => message.role === 'tool')
    assert.match(toolMessage.content, /JSON/u)
    assert.equal(existsSync(join(workspaceDir, 'never.txt')), false)
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true })
  }
})

test('buildTools 定义 5 个工具；executeAgentReport 含成功率、失败明细与空数组说明', () => {
  const tools = buildTools()
  assert.equal(tools.length, 5)
  assert.deepEqual(tools.map(tool => tool.function.name),
    ['read_file', 'write_file', 'edit_file', 'list_files', 'run_command'])
  for (const tool of tools) {
    assert.equal(tool.type, 'function')
    assert.equal(tool.function.parameters.type, 'object')
    assert.ok(Array.isArray(tool.function.parameters.required))
  }

  const report = executeAgentReport([
    {
      id: 'good', steps: 2, success: true,
      finalCheck: { status: 'pass', exitCode: 0, output: 'ok' },
    },
    {
      id: 'bad', steps: 1, success: false, error: null,
      finalCheck: { status: 'fail', exitCode: 1, output: 'AssertionError: 按钮没出现\n  at test.js:1' },
    },
  ])
  assert.match(report, /# Agent 工具执行实测报告/u)
  assert.match(report, /- 题数：2/u)
  assert.match(report, /- 成功数：1/u)
  assert.match(report, /- 成功率：50\.0%/u)
  assert.match(report, /- 平均步数：1\.5/u)
  assert.match(report, /- bad：状态 fail，步数 1/u)
  assert.match(report, /AssertionError: 按钮没出现/u, '失败明细含 finalCheck 输出片段')

  const empty = executeAgentReport([])
  assert.match(empty, /- 题数：0/u)
  assert.match(empty, /暂无数据/u)
  assert.match(executeAgentReport(null), /暂无数据/u)
})

test('探索预算：超预算且未落盘时拦截读文件，逃生阀放行一次，落盘后解除限制', async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'agent-budget-'))
  try {
    writeFileSync(join(workspaceDir, 'a.txt'), 'hello', 'utf8')
    const item = {
      id: 'budget',
      prompt: '读文件后写文件',
      rubric: ['必须落盘'],
      verifier: { check: 'check-budget' },
    }
    // exploreBudget=2：前两次读自由，第三次起拦截；每 3 次拦截放行 1 次（逃生阀）；
    // write_file 落盘后限制解除，后续 read_file 不再被拦。
    const { chat } = queueChat([
      toolCall('read_file', { path: 'a.txt' }, 'c1'),
      toolCall('read_file', { path: 'a.txt' }, 'c2'),
      toolCall('read_file', { path: 'a.txt' }, 'c3'),
      toolCall('read_file', { path: 'a.txt' }, 'c4'),
      toolCall('write_file', { path: 'b.txt', content: 'written' }, 'c5'),
      toolCall('read_file', { path: 'a.txt' }, 'c6'),
      stopCall(),
    ])
    const { runCheckFn } = fakeCheck({ status: 'pass' })
    const result = await executeAgent(item, {
      workspaceDir, chatWithTools: chat, runCheckFn, exploreBudget: 2,
    })

    assert.equal(result.stepsInfo.length, 6)
    assert.match(result.stepsInfo[0].result.content, /hello/u, '前两次读自由')
    assert.match(result.stepsInfo[1].result.content, /hello/u)
    assert.match(result.stepsInfo[2].error, /探索预算已用尽/u, '第三次读被拦截')
    assert.ok(!result.stepsInfo[3].error, '逃生阀放行一次')
    assert.match(result.stepsInfo[3].result.content, /hello/u)
    assert.ok(!result.stepsInfo[4].error, 'write_file 不被拦截')
    assert.ok(!result.stepsInfo[5].error, '落盘后读文件不再被拦截')
    assert.equal(existsSync(join(workspaceDir, 'b.txt')), true)
    assert.equal(result.success, true)
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true })
  }
})

test('grader 隔离：agent 自造的测试文件在 check 前被 gold 版本覆盖', async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'agent-grader-'))
  try {
    const goldTest = 'assert False, "gold 权威测试"'
    const item = {
      id: 'grader-isolation',
      prompt: '修复 bug',
      rubric: [],
      verifier: { check: 'python -m pytest tests/test_x.py -q' },
      after: { 'tests/test_x.py': goldTest },
    }
    const { chat } = queueChat([
      toolCall('write_file', { path: 'tests/test_x.py', content: 'assert True, "agent 自造 trivial 测试"' }, 'c1'),
      stopCall(),
    ])
    // fakeCheck 读取工作区里实际的测试文件内容，验证已被 gold 覆盖。
    let seenTestContent = null
    const runCheckFn = async () => {
      seenTestContent = readFileSync(join(workspaceDir, 'tests', 'test_x.py'), 'utf8')
      return { status: 'fail' }
    }
    const result = await executeAgent(item, { workspaceDir, chatWithTools: chat, runCheckFn })

    assert.equal(seenTestContent, goldTest, 'check 看到的是 gold 权威测试，不是 agent 自造的')
    assert.deepEqual(result.graderRestored, ['tests/test_x.py'])
    assert.equal(result.graderNotes.length, 0)
    assert.equal(result.success, false)
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true })
  }
})

test('grader 隔离：gold 里没有对应测试文件时不覆盖，不制造假失败', async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'agent-grader-none-'))
  try {
    const item = {
      id: 'grader-none',
      prompt: '修复 bug',
      rubric: [],
      verifier: { check: 'python -m pytest tests/test_y.py -q' },
      after: {}, // gold 里没有 test_y.py
    }
    const { chat } = queueChat([
      toolCall('write_file', { path: 'tests/test_y.py', content: 'assert True' }, 'c1'),
      stopCall(),
    ])
    let seenTestContent = null
    const runCheckFn = async () => {
      seenTestContent = readFileSync(join(workspaceDir, 'tests', 'test_y.py'), 'utf8')
      return { status: 'pass' }
    }
    const result = await executeAgent(item, { workspaceDir, chatWithTools: chat, runCheckFn })

    assert.equal(seenTestContent, 'assert True', 'gold 没内容时保留 agent 写的文件')
    assert.deepEqual(result.graderRestored, [])
    assert.equal(result.success, true)
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true })
  }
})

test('python -c 读文件命令被拦截，合法 python -c 计算命令不受影响', async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'agent-guard-'))
  try {
    writeFileSync(join(workspaceDir, 'a.txt'), 'hello', 'utf8')
    const item = { id: 'guard', prompt: '测试命令守卫', rubric: [], verifier: { check: 'check-guard' } }
    const { chat } = queueChat([
      toolCall('run_command', { command: 'python -c "print(open(\'a.txt\').read())"' }, 'c1'),
      toolCall('run_command', { command: 'python -c "print(1+1)"' }, 'c2'),
      stopCall(),
    ])
    const { runCheckFn } = fakeCheck({ status: 'pass' })
    const result = await executeAgent(item, { workspaceDir, chatWithTools: chat, runCheckFn })

    assert.match(result.stepsInfo[0].error, /读取文件请用 read_file/u, 'python -c 读文件被拦')
    assert.ok(!result.stepsInfo[1].error, 'python -c 纯计算不拦')
    assert.match(result.stepsInfo[1].result.stdout, /2/u)
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true })
  }
})
