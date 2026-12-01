import test from 'node:test'
import assert from 'node:assert/strict'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, parse, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

import { decompressFrames, readSession } from '../src/session.js'
import { buildTurns, stripUiArtifacts } from '../src/turns.js'
import { parseArgs } from '../src/cli.js'
import { buildItems } from '../src/items.js'
import { isRequirement, isAcceptance, isCorrection, findCheckCommand } from '../src/rubric.js'
import { itemsToBenchmarkYaml, buildPrompt } from '../src/yaml.js'
import { buildRefinePrompt, parseRefineResult, refineItem, refineItems, REFINE_SYSTEM } from '../src/refine.js'
import { parseJsonObject, withRetry, readCredentialRef, loadApiKey, createOpencodeGoChat } from '../src/llm.js'
import { collectEdits, makeSnapshot, readSnapshot, materializeSnapshot, replayFiles, findBaseCommits } from '../src/snapshot.js'
import { parseShellWrites } from '../src/shellwrites.js'
import { parseTransforms } from '../src/evaluate.js'
import { curateItems, scoreItem } from '../src/curate.js'
import { reviewText, parseReview, applyReview } from '../src/review.js'
import { runCheck, judgeItem, validationReport, goldFiles, validateItems } from '../src/validate.js'
import { clusterItems, splitItems, redact, sanitizeItem, datasetCard } from '../src/dataset.js'
import { analyzeItems, analyzeTrajectory, traceReport, deriveExpectedTool, effectiveExpectedTool } from '../src/trajectory.js'
import { startReviewServer, summarize, parseReviewScore } from '../src/web.js'
import { cleanRubric, polishItem } from '../src/polish.js'
import { splitPipes, normalizeCheck, checkReport } from '../src/checkcmd.js'
import { doctor, doctorReport, caseSegment, checkItem } from '../src/doctor.js'
import { buildAuditPrompt, parseAuditResult, applyAudit, auditReport, AUDIT_SYSTEM, auditItems } from '../src/audit.js'
import { bundleWorkspace, workspaceSize, resetDir } from '../src/bundle.js'
import { verifyDataset } from '../src/verify.js'

function message(text, kind = 'user') {
  return { type: 'user/message', seq: 0, time: 1, data: { content: [{ type: 'text', text }], source: { kind }, role: 'user' } }
}

function makeSession() {
  const events = []
  let seq = 0
  const push = (type, data) => events.push({ type, seq: seq++, time: seq, data })
  push('permission/preset', { preset: 'danger-full-access' })
  push('turn/start', { turn: 1 })
  push('user/message', { content: [{ type: 'text', text: '运行时注入内容' }], source: { kind: 'system' }, role: 'user' })
  push('user/message', { content: [{ type: 'text', text: '优化首页加载速度，修复缓存没有生效的 bug。' }], source: { kind: 'user' }, role: 'user' })
  push('step/start', { turn: 1, step: 1 })
  push('request/context', { provider: 'p', model: 'test-model', contextWindow: 1000 })
  push('assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: '我先定位缓存逻辑。' }] },
  })
  push('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'pwsh', arguments: JSON.stringify({ command: 'Remove-Item .tmp.py; python -m pytest tests/ -q' }) })
  push('tool/result', { turn: 1, step: 1, message: { toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }], isError: false } })
  push('tool/call', { turn: 1, step: 1, callId: 'c2', name: 'edit', arguments: JSON.stringify({ file_path: 'D:/work/app.py', old_string: 'x', new_string: 'y' }) })
  push('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '已完成缓存修复，首页现在命中缓存。' }] } })
  push('workspace/changes', { turn: 1 })
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })
  push('turn/start', { turn: 2 })
  push('user/message', { content: [{ type: 'text', text: '可以' }], source: { kind: 'user' }, role: 'user' })
  push('turn/end', { turn: 2, reason: { kind: 'completed' } })
  return {
    path: 'D:/work/session.v4.jsonl.zstd',
    warnings: [],
    header: { type: 'session', version: 4, id: 'session-abcdef123456', cwd: 'D:/work', createdAt: 1 },
    events,
  }
}

test('decompressFrames 能处理拼接的 zstd 帧', () => {
  const a = zstdCompressSync(Buffer.from('{"type":"session","id":"x"}\n'))
  const b = zstdCompressSync(Buffer.from('{"seq":0,"type":"turn/start","data":{"turn":1}}\n'))
  const result = decompressFrames(Buffer.concat([a, b]))
  assert.equal(typeof result, 'object')
  assert.match(result.text, /turn\/start/)
  assert.match(result.text, /"id":"x"/)
  assert.equal(result.warnings.length, 0)
  // 无魔数时也要返回同构对象，并给出告警，避免 .zstd 空会话被静默接受
  const plain = decompressFrames(Buffer.from('{"type":"session"}\n'))
  assert.equal(typeof plain, 'object')
  assert.match(plain.text, /session/)
  assert.ok(plain.warnings.some(w => /没有 zstd 魔数/u.test(w)))
})

test('readSession 忽略打包行里没有数字 seq 的事件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's2b-packed-'))
  try {
    const file = join(dir, 'session.jsonl')
    writeFileSync(file, [
      JSON.stringify({ type: 'session', id: 'x' }),
      JSON.stringify({ events: [
        { type: 'turn/start', data: { turn: 1 } },
        { seq: 5, type: 'turn/start', data: { turn: 2 } },
      ] }),
    ].join('\n') + '\n', 'utf8')
    const session = await readSession(file)
    assert.equal(session.events.length, 1)
    assert.equal(session.events[0].seq, 5)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('decompressFrames 不会被压缩数据里的偶然魔数切断', () => {
  // 用几乎不可压缩的随机载荷，让 zstd 使用 raw block；再把魔数明确写进载荷，
  // 于是魔数会原样出现在压缩数据里（已验证该帧自身仍能正常解压）。
  const payload = Buffer.alloc(4096)
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 2654435761) & 0xff
  for (let k = 0; k < 4; k++) payload[2000 + k] = [0x28, 0xb5, 0x2f, 0xfd][k]
  const frameA = zstdCompressSync(payload)
  const second = '{"seq":0,"type":"turn/start","data":{"turn":1}}\n'
  const frameB = zstdCompressSync(Buffer.from(second))
  const result = decompressFrames(Buffer.concat([frameA, frameB]))
  assert.equal(typeof result, 'object')
  assert.match(result.text, /turn\/start/u)
  const expectedA = zstdDecompressSync(frameA).toString('utf8')
  assert.equal(result.text, expectedA + second, '第一帧的内容必须完整保留')
  assert.equal(result.warnings.length, 0, '不该产生解压失败告警')
})

test('readSession 读取纯 JSONL 并给出事件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 's2b-'))
  const file = join(dir, 'session.jsonl')
  await writeFile(file, ['{"type":"session","id":"x","createdAt":1}', '{"seq":0,"type":"turn/start","data":{"turn":1}}', ''].join('\n'))
  const session = await readSession(file)
  assert.equal(session.header.id, 'x')
  assert.equal(session.events.length, 1)
  await rm(dir, { recursive: true, force: true })
})

test('turns 过滤运行时注入的消息', () => {
  const turns = buildTurns(makeSession())
  assert.equal(turns.length, 2)
  assert.equal(turns[0].userMessages.length, 1)
  assert.match(turns[0].userMessages[0].text, /优化首页/)
  assert.equal(turns[0].steps.flatMap(s => s.toolCalls).length, 2)
  assert.equal(turns[0].hasWorkspaceChanges, true)
  // error:null / error:false 表示没出错，不能被当成失败抬高轨迹错误率
  const session = makeSession()
  const result = session.events.find(e => e.type === 'tool/result')
  result.data.error = null
  assert.equal(buildTurns(session)[0].steps[0].toolCalls.find(c => c.callId === 'c1').isError, false)
  result.data.error = false
  assert.equal(buildTurns(session)[0].steps[0].toolCalls.find(c => c.callId === 'c1').isError, false)
  result.data.error = 'boom'
  assert.equal(buildTurns(session)[0].steps[0].toolCalls.find(c => c.callId === 'c1').isError, true)
})

test('需求/接受/修正的判定', () => {
  assert.equal(isRequirement('优化首页加载速度，修复缓存没有生效的 bug。'), true)
  assert.equal(isRequirement('可以'), false)
  assert.equal(isAcceptance('可以'), true)
  assert.equal(isAcceptance('继续'), true)
  assert.equal(isAcceptance('可以，不过现在有会话正在打包'), true)
  assert.equal(isCorrection('不对，应该是蓝色的'), true)
  // 简短的「可以 X 了」是完成确认，不是「去启动某个服务」这种需求
  assert.equal(isRequirement('可以启动服务了'), false)
  assert.equal(isAcceptance('可以启动服务了'), true)
  // 但较长的、带真实任务的句子仍是需求
  assert.equal(isRequirement('可以更新了好几个，更新版本2.0.1，打包，更新github，官网'), true)
  assert.equal(isRequirement('可以，然后警惕，谨记，0~4分钟是对线，4~10分钟是发育'), true)
})

test('复合 shell 命令只保留测试段', () => {
  const check = findCheckCommand([
    { name: 'pwsh', arguments: { command: 'Remove-Item .tmp.py; python -m pytest tests/ -q' }, isError: false },
  ])
  assert.equal(check, 'python -m pytest tests/ -q')
  // echo/Write-Host 提到 pytest 不算测试命令
  const echoed = findCheckCommand([
    { name: 'pwsh', arguments: { command: 'python -m pytest -q; echo "pytest done"' }, isError: false },
  ])
  assert.equal(echoed, 'python -m pytest -q')
  const hostEcho = findCheckCommand([
    { name: 'pwsh', arguments: { command: 'python -m pytest -q; Write-Host "running pytest now"' }, isError: false },
  ])
  assert.equal(hostEcho, 'python -m pytest -q')
  // venv/相对路径下的 python.exe 也是真实被调用的测试命令，不该漏掉
  for (const command of [
    "& '.venv-oss\\Scripts\\python.exe' -m pytest tests/test_a.py -q 2>&1 | Select-Object -Last 18",
    '.\\.venv\\Scripts\\python.exe -m pytest -q',
    './venv/bin/python -m pytest -q',
  ]) {
    assert.equal(findCheckCommand([{ name: 'pwsh', arguments: { command }, isError: false }]), command, command)
  }
})

test('buildItems 把同一轮里需求之后的用户修正/接受信号算进反馈', () => {
  const session = makeSession()
  const first = session.events.findIndex(event => event.type === 'user/message' && event.data.source?.kind === 'user')
  const original = session.events[first]
  const asText = text => ({ ...original, data: { ...original.data, content: [{ type: 'text', text }] } })
  session.events.splice(first, 1,
    asText('优化首页缓存命中逻辑'),
    { ...asText('不对，按钮要蓝色。可以了'), seq: original.seq + 0.5 },
  )
  const item = buildItems(session)[0]
  assert.equal(item.verifier.status, 'accepted')
  assert.ok(item.rubric.some(rule => /蓝色/u.test(rule)), '同轮修正要进 rubric')
})

test('超长轨迹截断保留尾部步骤，避免 expectedTool 只看半截', () => {
  const session = makeSession()
  const start = session.events.findIndex(event => event.type === 'step/start')
  const tail = Array.from({ length: 160 }, (_, index) => ({
    type: 'tool/call', seq: 100 + index, time: 100 + index,
    data: { turn: 1, step: 100 + index, callId: `tail${index}`, name: 'edit', arguments: JSON.stringify({ file_path: 'D:/work/tail.py', old_string: 'a', new_string: 'b' }) },
  }))
  session.events.splice(start, 0, ...tail)
  const item = buildItems(session)[0]
  assert.ok(item.trajectory.stepCount > 150)
  assert.equal(item.trajectory.steps.length, 150)
  assert.equal(item.trajectory.truncated, true)
  assert.ok(item.trajectory.steps.some(step => step.tools.some(tool => /tail\.py/u.test(tool.argumentsPreview))), '尾部编辑必须保留')
})

test('extractGold 保留同一文件的多次编辑，路径列表仍去重', () => {
  const session = makeSession()
  const edit = session.events.find(event => event.type === 'tool/call' && event.data.name === 'edit')
  session.events.splice(session.events.indexOf(edit) + 1, 0, {
    ...edit,
    seq: edit.seq + 0.5,
    data: { ...edit.data, callId: 'c2b', arguments: JSON.stringify({ file_path: 'D:/work/app.py', old_string: 'y', new_string: 'z' }) },
  })
  const item = buildItems(session)[0]
  assert.equal(item.gold.files.filter(f => f.path === 'app.py').length, 2)
  assert.deepEqual(item.gold.touchedPaths, ['app.py'])
  assert.deepEqual(item.gold.permanentPaths, ['app.py'])
  assert.match(item.gold.files.at(-1).contentPreview, /z/u, '最后一次编辑的内容要保留')
})

test('buildItems 产出完整 item', () => {
  const items = buildItems(makeSession())
  assert.equal(items.length, 1)
  const item = items[0]
  assert.equal(item.id, 'sabcdef12-t1')
  assert.match(item.prompt, /优化首页/)
  assert.equal(item.verifier.accepted, true)
  assert.equal(item.verifier.status, 'accepted')
  assert.equal(item.verifier.check, 'python -m pytest tests/ -q')
  assert.deepEqual(item.gold.permanentPaths, ['app.py'])
  // apply_patch 类工具把改动放在 patch/input/diff 字段，gold 预览不能为空
  const patched = makeSession()
  patched.events = patched.events.map(event => event.type === 'tool/call' && event.data.name === 'edit'
    ? { ...event, data: { ...event.data, name: 'apply_patch', arguments: JSON.stringify({ file_path: 'D:/work/app.py', patch: '-x\n+y' }) } }
    : event)
  assert.equal(buildItems(patched)[0].gold.files[0].contentPreview, '-x\n+y')
  assert.ok(item.rubric.some(r => r.includes('用户接受信号')))
  assert.ok(item.rubric.some(r => r.includes('可执行验证')))
  assert.equal(item.trajectory.toolCallCount, 2)
})

test('工作区外的绝对路径不会混进 gold 导致快照物化失败', () => {
  const session = makeSession()
  session.events.push({
    type: 'tool/call', seq: 999, time: 999,
    data: { turn: 1, step: 2, callId: 'c-out', name: 'write', arguments: JSON.stringify({ file_path: 'D:/caches/temp/capture_home_hero.py', content: 'x' }) },
  })
  // 写到 cwd 父目录本身时 relative() 恰好返回 '..'，不以 '../' 开头，旧判断会放行
  session.events.push({
    type: 'tool/call', seq: 1000, time: 1000,
    data: { turn: 1, step: 2, callId: 'c-parent', name: 'write', arguments: JSON.stringify({ file_path: 'D:/', content: 'x' }) },
  })
  const item = buildItems(session)[0]
  assert.ok(!item.gold.permanentPaths.some(p => /^(?:[A-Za-z]:|\/)/u.test(p)), '绝对路径应被排除')
  assert.ok(!item.gold.touchedPaths.some(p => p.includes('..')), '越界相对路径应被排除')
  assert.ok(!item.gold.touchedPaths.includes('..'), '恰好等于 .. 的父目录路径应被排除')
  assert.ok(item.gold.permanentPaths.includes('app.py'))
})

test('精修提示词带上原始需求与规则候选', () => {
  const item = buildItems(makeSession())[0]
  const prompt = buildRefinePrompt(item)
  assert.match(prompt, /优化首页加载速度/)
  assert.match(prompt, /规则抽取的候选标准/)
  assert.match(prompt, /pytest/)
  assert.match(prompt, /禁止作为验收依据/)
  assert.match(REFINE_SYSTEM, /助手的执行声明/)
  assert.match(REFINE_SYSTEM, /绝不据此新增验收条目/)
  assert.match(REFINE_SYSTEM, /check.*原样照抄|不得.*编造/u)
  // 字符串形式的旧字段不能让精修整批崩掉
  const malformed = buildRefinePrompt({ prompt: 'x', context: '旧文本', rubric: '旧条目', gold: { permanentPaths: 'a.py' } })
  assert.doesNotMatch(malformed, /旧文本|旧条目|a\.py/u)
})

test('严格 JSON 解析兼容围栏', () => {
  assert.deepEqual(parseJsonObject('```json\n{"a":1}\n```'), { a: 1 })
  assert.equal(parseJsonObject('不是 JSON'), null)
  // 模型常在 JSON 前后加白话，且字符串里可能有花括号/转义引号
  const wrapped = parseJsonObject('好的，结果如下：\n{"text": "含 { 花括号 和 \\" 转义引号", "n": 2}\n希望有帮助。')
  assert.equal(wrapped.text, '含 { 花括号 和 " 转义引号')
  assert.equal(wrapped.n, 2)
  assert.deepEqual(parseJsonObject('结果是 ```json\n{"verdict":"supported"}\n``` 完毕。'), { verdict: 'supported' })
})

test('精修结果校验会过滤空条目', () => {
  const result = parseRefineResult(JSON.stringify({
    criteria: [
      { text: '首页打开时缓存必须命中，不能重复计算固定内容', kind: 'requirement' },
      { text: '太短', kind: 'constraint' },
      { text: '用户最终回复「可以」确认本次修改完成', kind: 'acceptance' },
    ],
    check: 'python -m pytest -q',
    notes: 'ok',
  }))
  assert.equal(result.criteria.length, 2)
  assert.equal(result.criteria[0].kind, 'requirement')
  assert.equal(result.check, 'python -m pytest -q')
})

test('refineItem 成功时保留规则结果，失败时回退', async () => {
  const item = buildItems(makeSession())[0]
  const ok = await refineItem(item, async () => JSON.stringify({
    criteria: [{ text: '首页固定内容必须命中缓存，不得每次重新计算', kind: 'requirement' }],
    check: 'python -m pytest -q',
    notes: '来自会话',
  }))
  assert.deepEqual(ok.rubric, ['首页固定内容必须命中缓存，不得每次重新计算'])
  assert.deepEqual(ok.rubricRules, item.rubric)
  assert.equal(ok.verifier.refined.model, 'hy4-flash-free')
  // check 权威来自会话里真实跑过的命令；LLM 把 tests/ 去掉了也不能采纳
  assert.equal(ok.verifier.check, 'python -m pytest tests/ -q')

  // LLM 凭空编造会话里没有的 check，必须忽略，不能拿去脚本化评分/执行
  const noCheckItem = { ...item, verifier: { status: 'accepted' } }
  const hallucinated = await refineItem(noCheckItem, async () => JSON.stringify({
    criteria: [{ text: '首页固定内容必须命中缓存，不得每次重新计算', kind: 'requirement' }],
    check: 'npm run made-up-test-suite --flag',
  }))
  assert.equal(hallucinated.verifier.check, undefined)
  assert.ok(hallucinated.warnings.some(w => w.includes('会话中不存在')))

  const failed = await refineItem(item, async () => { throw new Error('gateway down') })
  assert.deepEqual(failed.rubric, item.rubric)
  assert.ok(failed.warnings.some(w => w.startsWith('LLM 精修失败')))

  // 重跑精修不应让临时告警重复累积：失败→成功→再失败，每类告警最多一条
  const goodChat = async () => JSON.stringify({
    criteria: [{ text: '首页固定内容必须命中缓存，不得每次重新计算', kind: 'requirement' }],
  })
  const fail = async () => { throw new Error('gateway down') }
  const cycle = await refineItem(await refineItem(await refineItem(item, fail), goodChat), fail)
  assert.equal(cycle.warnings.filter(w => w.startsWith('LLM 精修失败')).length, 1, '失败告警不应累积')
  const hallucChat = async () => JSON.stringify({
    criteria: [{ text: '首页固定内容必须命中缓存，不得每次重新计算', kind: 'requirement' }],
    check: 'npm run fake-check',
  })
  const twice = await refineItem(await refineItem(noCheckItem, hallucChat), hallucChat)
  assert.equal(twice.warnings.filter(w => w.includes('会话中不存在')).length, 1, '虚构 check 告警不应累积')

  // 重跑精修不能把真正的规则原稿冲掉
  const reRun = await refineItem(ok, async () => JSON.stringify({
    criteria: [{ text: '第二次精修的验收条目文字足够长', kind: 'requirement' }],
  }))
  assert.deepEqual(reRun.rubricRules, item.rubric, '规则原稿应保持第一次精修时的内容')
  assert.deepEqual(reRun.rubric, ['第二次精修的验收条目文字足够长'])
})

test('refineItems 保序且并发受限', async () => {
  const items = [buildItems(makeSession())[0], buildItems(makeSession())[0]]
  let active = 0
  let maxActive = 0
  const result = await refineItems(items, async () => {
    active++
    maxActive = Math.max(maxActive, active)
    await new Promise(resolve => setTimeout(resolve, 5))
    active--
    return JSON.stringify({ criteria: [{ text: '缓存命中行为必须可观察且可验证', kind: 'requirement' }] })
  }, { concurrency: 1 })
  assert.equal(result.length, 2)
  assert.equal(maxActive, 1)
  assert.equal(result[0].id, items[0].id)
  // NaN 并发不能让 worker 数组变空、把 item 原样写出
  let calls = 0
  const nanResult = await refineItems(items.slice(0, 1), async () => {
    calls++
    return JSON.stringify({ criteria: [{ text: '缓存命中行为必须可观察且可验证', kind: 'requirement' }] })
  }, { concurrency: NaN })
  assert.equal(calls, 1)
  assert.notDeepEqual(nanResult[0].rubric, items[0].rubric)
})

test('pwsh 写入解析覆盖常见模式', () => {
  const here = parseShellWrites("@'\nprint(1)\n'@ | Out-File -Encoding utf8 .tmp_probe.py")
  assert.deepEqual(here[0], { path: '.tmp_probe.py', op: 'write', content: 'print(1)' })
  // 普通 Out-File（内容来自管道）也要标出来，否则快照会把文件当未改动
  const piped = parseShellWrites('Get-Content a.txt | Out-File -FilePath result.txt')
  assert.ok(piped.some(e => e.path === 'result.txt' && e.op === 'write' && e.note))
  // Out-File 路径也走变量解析，别把 "$out" 当成真实文件名
  const pipedVar = parseShellWrites('$out = "result.txt"; Get-Content a.txt | Out-File -FilePath $out')
  assert.ok(pipedVar.some(e => e.path === 'result.txt'))

  const append = parseShellWrites('$line = "note"; Add-Content -Path .gitignore -Value $line -Encoding UTF8')
  assert.ok(append.some(e => e.path === '.gitignore' && e.op === 'append' && e.content === 'note'))

  const copy = parseShellWrites('Copy-Item v3\\public\\app.js .tmp_backup.js -Force')
  assert.ok(copy.some(e => e.path === '.tmp_backup.js' && e.op === 'copy' && e.from === 'v3\\public\\app.js'))

  const computed = parseShellWrites('python -c @"\nfrom pathlib import Path\nPath("a.py").write_text(x.replace("a","b"))\n"@')
  assert.ok(computed.some(e => e.path === 'a.py' && e.note))

  // 带引号且含空格的路径（Windows "C:\Program Files\..."）不该被整条漏掉
  const spaced = parseShellWrites('Set-Content -Path "C:\\Program Files\\app\\config.txt" -Value "hello"')
  assert.deepEqual(spaced[0], { path: 'C:\\Program Files\\app\\config.txt', op: 'write', content: 'hello' })
  const spacedSingle = parseShellWrites("Set-Content -Path 'D:\\My Project\\out.txt' -Value 'world'")
  assert.deepEqual(spacedSingle[0], { path: 'D:\\My Project\\out.txt', op: 'write', content: 'world' })
  // -Value 在 -Path 前面的顺序也要支持
  const reversed = parseShellWrites('Set-Content -Value "hello" -Path "C:\\Program Files\\app\\config.txt"')
  assert.deepEqual(reversed[0], { path: 'C:\\Program Files\\app\\config.txt', op: 'write', content: 'hello' })
  // 引号内的分号是内容，不是语句分隔符；不能把 -Value "a;b" 截成 "a
  const semicolon = parseShellWrites('Set-Content -Path a.txt -Value "a;b"; Write-Host done')
  assert.deepEqual(semicolon[0], { path: 'a.txt', op: 'write', content: 'a;b' })

  // Out-File / Copy-Item / Move-Item / Remove-Item 的带空格引号路径不能被截断
  const hereSpaced = parseShellWrites("@'\nprint(1)\n'@ | Out-File \"C:\\Program Files\\app\\probe.py\"")
  assert.ok(hereSpaced.some(e => e.path === 'C:\\Program Files\\app\\probe.py' && e.op === 'write'))
  const copySpaced = parseShellWrites('Copy-Item "C:\\Program Files\\app\\a.js" "C:\\Program Files\\app\\b.js" -Force')
  assert.ok(copySpaced.some(e => e.path === 'C:\\Program Files\\app\\b.js' && e.from === 'C:\\Program Files\\app\\a.js' && e.op === 'copy'))
  const moveSpaced = parseShellWrites("Move-Item 'D:\\My Project\\a.txt' 'D:\\My Project\\b.txt'")
  assert.ok(moveSpaced.some(e => e.path === 'D:\\My Project\\b.txt' && e.op === 'move'))
  const removeSpaced = parseShellWrites('Remove-Item "C:\\Program Files\\app\\old.txt" -Force')
  assert.ok(removeSpaced.some(e => e.path === 'C:\\Program Files\\app\\old.txt' && e.op === 'delete'))
})

test('表达式级求值能还原读-替换-写链路', () => {
  const ps = parseTransforms([
    "$path = 'a.txt'",
    "$marker = 'OLD'",
    "$eager = 'NEW'",
    '$text = [System.IO.File]::ReadAllText($path)',
    '$text = $text.Replace($marker, $eager)',
    '[System.IO.File]::WriteAllText($path, $text)',
  ].join('; '))
  assert.equal(ps.length, 1)
  assert.equal(ps[0].path, 'a.txt')
  assert.deepEqual(ps[0].transforms, [{ old: 'OLD', new: 'NEW' }])

  const py = parseTransforms([
    'from pathlib import Path',
    "p = Path('a.txt')",
    "text = p.read_text(encoding='utf-8')",
    "text = text.replace('a', 'b')",
    "p.write_text(text, encoding='utf-8')",
  ].join('\n'))
  assert.equal(py.length, 1)
  assert.deepEqual(py[0].transforms, [{ old: 'a', new: 'b' }])
  // 字符串字面量里的逗号不是参数分隔符，旧实现会整条丢掉这条替换链
  const comma = parseTransforms([
    "p = Path('a.txt')",
    "text = p.read_text()",
    "text = text.replace('a,b', 'c')",
    "p.write_text(text)",
  ].join('\n'))
  assert.deepEqual(comma[0]?.transforms, [{ old: 'a,b', new: 'c' }])

  const inline = parseTransforms([
    "p = Path('a.txt')",
    "text = p.read_text()",
    "p.write_bytes(text.replace('\\r\\n', '\\n').replace('\\n', '\\r\\n').encode('utf-8'))",
  ].join('\n'))
  assert.equal(inline.length, 1)
  assert.deepEqual(inline[0].transforms, [
    { old: '\r\n', new: '\n' },
    { old: '\n', new: '\r\n' },
  ])

  // PowerShell 带引号且含空格的路径：Get-Content/Set-Content 都要正确解析
  const spaced = parseTransforms([
    '$text = Get-Content -Raw "C:\\Program Files\\app\\a.txt"',
    '$text = $text.Replace("OLD", "NEW")',
    '$text | Set-Content "C:\\Program Files\\app\\a.txt"',
  ].join('; '))
  assert.equal(spaced.length, 1)
  assert.equal(spaced[0].path, 'C:\\Program Files\\app\\a.txt')
  assert.deepEqual(spaced[0].transforms, [{ old: 'OLD', new: 'NEW' }])
})

test('重放时能容忍 CRLF/LF 差异', () => {
  const warnings = []
  const state = replayFiles({
    cwd: '',
    base: null,
    paths: ['a.txt'],
    edits: [{
      path: 'a.txt', op: 'edit', time: 1,
      oldString: 'a\nb', newString: 'a\nB',
    }],
    cutoffMs: 10,
    warnings,
    initial: { 'a.txt': 'a\r\nb' },
  })
  assert.equal(state.get('a.txt'), 'a\r\nB')
})

test('工作区快照能从 git 基线重放出轮次前后状态', async (t) => {
  if (spawnSync('git', ['--version']).status !== 0) return t.skip('git 不可用')
  const dir = await mkdtemp(join(tmpdir(), 's2b-git-'))
  const run = (args, extra = {}) => spawnSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_DATE: '1700000000 +0000', GIT_COMMITTER_DATE: '1700000000 +0000', ...extra },
  })
  try {
    assert.equal(run(['init', '-q']).status, 0)
    run(['config', 'user.email', 'test@example.com'])
    run(['config', 'user.name', 'Test'])
    await writeFile(join(dir, 'f.txt'), 'a\nb\nc\n')
    assert.equal(run(['add', 'f.txt']).status, 0)
    assert.equal(run(['commit', '-qm', 'base']).status, 0)

    const start = 1700000100_000
    const end = 1700000200_000
    const events = []
    let seq = 0
    const call = (time, name, args) => events.push({
      type: 'tool/call', seq: seq++, time, data: { turn: 1, step: 1, name, arguments: JSON.stringify(args) },
    })
    call(start + 10, 'edit', { file_path: join(dir, 'f.txt'), old_string: 'b', new_string: 'B' })
    call(start + 20, 'edit', { file_path: join(dir, 'f.txt'), old_string: 'c', new_string: 'C' })
    call(start + 30, 'write', { file_path: join(dir, 'new.txt'), content: 'hello' })
    const session = { path: join(dir, 'session.jsonl'), warnings: [], header: { id: 'session-x', cwd: dir }, events }
    const edits = collectEdits([session])
    assert.equal(edits.length, 3)

    const item = {
      id: 'test-t1',
      source: { cwd: dir, startTime: start, endTime: end },
      gold: { touchedPaths: ['f.txt', 'new.txt'], permanentPaths: ['f.txt', 'new.txt'] },
    }
    assert.throws(() => makeSnapshot(item, { cwd: dir, sessions: [session], edits, candidates: NaN }), /candidates/u)
    assert.throws(() => findBaseCommits(dir, NaN), /beforeMs/u)
    assert.throws(() => findBaseCommits(dir, Date.now(), 0), /limit/u)
    const { payload } = makeSnapshot(item, { cwd: dir, sessions: [session], edits })
    assert.ok(payload.baseCommit)
    assert.equal(payload.before['f.txt'], 'a\nb\nc\n')
    assert.equal(payload.after['f.txt'], 'a\nB\nC\n')
    assert.equal(payload.before['new.txt'], '')
    assert.equal(payload.after['new.txt'], 'hello')
    assert.deepEqual(payload.changedPaths.sort(), ['f.txt', 'new.txt'])

    const target = await mkdtemp(join(tmpdir(), 's2b-ws-'))
    try {
      const file = join(target, 'snap.json.zstd')
      await writeFile(file, makeSnapshot(item, { cwd: dir, sessions: [session], edits }).compressed)
      materializeSnapshot(readSnapshot(file), join(target, 'workspace'))
      const restored = await readFile(join(target, 'workspace', 'f.txt'), 'utf8')
      assert.equal(restored, 'a\nb\nc\n')
      assert.equal(await readFile(join(target, 'workspace', 'new.txt'), 'utf8'), '')
    } finally {
      await rm(target, { recursive: true, force: true })
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('基线校准会跳过不完整的较近 commit', async (t) => {
  if (spawnSync('git', ['--version']).status !== 0) return t.skip('git 不可用')
  const dir = await mkdtemp(join(tmpdir(), 's2b-calib-'))
  const run = (args, epoch) => spawnSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_DATE: `${epoch} +0000`, GIT_COMMITTER_DATE: `${epoch} +0000` },
  })
  try {
    assert.equal(run(['init', '-q']).status, 0)
    run(['config', 'user.email', 'test@example.com'])
    run(['config', 'user.name', 'Test'])
    await writeFile(join(dir, 'f.txt'), 'a\nb\nc\n')
    run(['add', 'f.txt'])
    assert.equal(run(['commit', '-qm', 'A'], 1700000000).status, 0)
    const commitA = run(['rev-parse', 'HEAD']).stdout.trim()
    await writeFile(join(dir, 'f.txt'), 'a\nb\nc\nx\n')
    run(['add', 'f.txt'])
    assert.equal(run(['commit', '-qm', 'B'], 1700000200).status, 0)
    const commitB = run(['rev-parse', 'HEAD']).stdout.trim()
    assert.notEqual(commitA, commitB)

    const session = {
      path: join(dir, 's.jsonl'), warnings: [], header: { id: 's', cwd: dir },
      events: [
        { type: 'tool/call', seq: 1, time: 1700000100_000, data: { turn: 0, name: 'edit', arguments: JSON.stringify({ file_path: join(dir, 'f.txt'), old_string: 'b', new_string: 'B' }) } },
        { type: 'tool/call', seq: 2, time: 1700000250_000, data: { turn: 1, name: 'edit', arguments: JSON.stringify({ file_path: join(dir, 'f.txt'), old_string: 'a\nB\nc', new_string: 'a\nBB\nc' }) } },
        { type: 'tool/call', seq: 3, time: 1700000350_000, data: { turn: 2, name: 'edit', arguments: JSON.stringify({ file_path: join(dir, 'f.txt'), old_string: 'a\nBB\nc', new_string: 'a\nBBB\nc' }) } },
      ],
    }
    const edits = collectEdits([session])
    const item = {
      id: 'calib-t1',
      source: { cwd: dir, startTime: 1700000300_000, endTime: 1700000400_000 },
      gold: { touchedPaths: ['f.txt'], permanentPaths: ['f.txt'] },
    }
    const { payload } = makeSnapshot(item, { cwd: dir, sessions: [session], edits, candidates: 2 })
    assert.equal(payload.baseCommit, commitA)
    assert.equal(payload.baseScore, 0)
    assert.equal(payload.before['f.txt'], 'a\nBB\nc\n')
    assert.equal(payload.after['f.txt'], 'a\nBBB\nc\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('纯 shell 写入的文件也进快照，且不会把别的轮次文件拖进来', async () => {
  const dir = await mkdtemp(join(tmpdir(), 's2b-shell-snap-'))
  try {
    const session = {
      path: join(dir, 's.jsonl'), warnings: [], header: { id: 'shell-session', cwd: dir },
      events: [
        { type: 'tool/call', seq: 1, time: 1700000100_000, data: { turn: 0, name: 'pwsh', arguments: JSON.stringify({ command: 'Set-Content -Path "new.txt" -Value "hello"' }) } },
        { type: 'tool/call', seq: 2, time: 1700000200_000, data: { turn: 1, name: 'pwsh', arguments: JSON.stringify({ command: 'Set-Content -Path "other.txt" -Value "noise"' }) } },
      ],
    }
    const edits = collectEdits([session])
    const item = {
      id: 'shell-t0',
      source: { sessionId: 'shell-session', cwd: dir, turn: 0, startTime: 1700000000_000, endTime: 1700000150_000 },
      gold: { touchedPaths: [], permanentPaths: [] },
    }
    const { payload } = makeSnapshot(item, { cwd: dir, sessions: [session], edits })
    assert.equal(payload.before['new.txt'], '')
    assert.equal(payload.after['new.txt'], 'hello')
    assert.ok(!Object.hasOwn(payload.after, 'other.txt'), '别的轮次文件不该进本轮快照')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('curate 按质量打分并去掉近似重复需求', async () => {
  const good = {
    id: 'good',
    prompt: '针对每次打开固定内容都要算很久的问题优化缓存，避免重复计算导致等待。',
    rubric: ['固定内容不应每次重新计算', '打开过程不应产生等待', '保留原有结果正确'],
    verifier: { status: 'accepted', accepted: true, check: 'python -m pytest -q', refined: { model: 'hy4-flash-free' } },
    rubricRules: ['性能优化'],
    context: ['上一轮需求'],
    trajectory: { toolCallCount: 80 },
    workspace: { baseCommit: 'abc', workspaceDir: '/tmp/ws' },
    warnings: [],
  }
  const duplicate = { ...good, id: 'dup', prompt: good.prompt.replace('，', '。') }
  const weak = {
    id: 'weak',
    prompt: '改一下',
    rubric: [],
    verifier: { status: 'unresolved' },
    trajectory: { toolCallCount: 3000 },
    warnings: ['重放失败'],
  }
  const { selected, rejected, report, stats } = curateItems([good, duplicate, weak], { minScore: 65 })
  assert.deepEqual(selected.map(item => item.id), ['good'])
  assert.deepEqual(rejected.map(item => item.id).sort(), ['dup', 'weak'])
  assert.ok(selected[0].quality.score >= 80)
  assert.equal(selected[0].quality.tier, 'A')
  assert.equal(stats.selected, 1)
  assert.match(report, /质量报告/)
  assert.match(report, /高度相似/)
  // 只剩展示尾段的 check 不算「可执行」，与 manifest/doctor 口径一致
  const displayOnly = curateItems([{
    ...good, id: 'display-check', verifier: { status: 'accepted', check: '2>&1 | Tee-Object -FilePath log.txt' },
  }], { minScore: 65 })
  assert.match(displayOnly.report, /带可执行 check：0/u)
  assert.ok(!displayOnly.selected[0].quality.reasons.some(reason => /有可执行 check/u.test(reason)), '打分也不该给空壳 check 加分')
  assert.throws(() => curateItems([good], { minScore: NaN }), /minScore/u)
  assert.throws(() => curateItems([good], { minScore: '80' }), /minScore/u)
  assert.throws(() => splitItems([good], { holdoutRatio: NaN }), /holdoutRatio/u)
  assert.throws(() => splitItems([good], { seed: NaN }), /seed/u)
  // 负 seed 必须能稳定切分，不能让 sorted[负数] 抛错
  const negativeSeed = splitItems([
    { ...good, id: 'a', source: { sessionFile: 's1' } },
    { ...good, id: 'b', source: { sessionFile: 's2' } },
  ], { seed: -7, holdoutRatio: 0.5 })
  assert.equal(negativeSeed.train.length + negativeSeed.holdout.length, 2)
  // 所有簇都大于目标时挑最小簇，而不是 cursor 恰好指到的那个大簇
  const bigClusterItems = [
    { ...good, id: 'g1', prompt: '第一个互不相似的提示语', source: { sessionFile: 'S1' } },
    { ...good, id: 'g2', prompt: '第一个互不相似的提示语二', source: { sessionFile: 'S1' } },
    { ...good, id: 'g3', prompt: '第二组完全不同主题的提示语', source: { sessionFile: 'S2' } },
    { ...good, id: 'g4', prompt: '第二组完全不同主题的提示语二', source: { sessionFile: 'S2' } },
    { ...good, id: 'g5', prompt: '第二组完全不同主题的提示语三', source: { sessionFile: 'S2' } },
  ]
  const grouped = splitItems(bigClusterItems, { holdoutRatio: 0.2, seed: 0 })
  assert.equal(grouped.holdout.length, 2, '应挑 2 条的小簇而非 3 条的大簇')
  assert.equal(grouped.split.actualHoldoutRatio, 0.4)
  assert.match(datasetCard(bigClusterItems, { split: grouped.split }), /实际留出比例：40\.0%/u)
  await assert.rejects(resetDir('.'), /危险目录/u)
  await assert.rejects(resetDir(parse(resolve('.')).root), /危险目录/u)
  assert.throws(() => clusterItems([good], { promptThreshold: NaN }), /promptThreshold/u)
  assert.throws(() => clusterItems([good], { pathThreshold: 2 }), /pathThreshold/u)
  // 需求文本里的管道符必须转义，否则表格被切乱
  const piped = curateItems([{ ...good, id: 'piped', prompt: '修复 a|b 冲突并优化缓存命中' }], { minScore: 65 })
  const row = piped.report.split(/\r?\n/u).find(line => line.startsWith('| piped |'))
  assert.ok(row?.includes('a\\|b'), '管道符必须转义，否则 Markdown 表格被切乱')
})

test('curate 去重只让入选条目占坑，低分噪声不挡后面的高分好条目', () => {
  const prompt = '优化首页缓存命中避免重复请求导致的等待'
  const noisy = {
    id: 'noisy',
    prompt,
    rubric: [],
    verifier: { status: 'unresolved' },
    trajectory: { toolCallCount: 3000 },
    warnings: ['重放失败'],
  }
  const solid = {
    id: 'solid',
    prompt: prompt + '。', // 归一化后与 noisy 完全一致
    rubric: ['命中缓存', '不重复请求', '结果正确'],
    verifier: { status: 'accepted', accepted: true, check: 'python -m pytest -q' },
    rubricRules: ['性能优化'],
    context: ['前置需求'],
    trajectory: { toolCallCount: 40 },
    workspace: { baseCommit: 'abc', workspaceDir: '/tmp/ws' },
    warnings: [],
  }
  const { selected } = curateItems([noisy, solid], { minScore: 65 })
  // 旧逻辑会把低分 noisy 先塞进 seen，导致高分 solid 被判重复淘汰
  assert.deepEqual(selected.map(item => item.id), ['solid'])
})

test('curate 的 A/B/C 等级只在入选集内部分布，淘汰项不占用 C 等级', () => {
  // 造 10 条高分入选项 + 大量低分淘汰项；C 等级应出现在入选项里，
  // 否则成品卡永远显示 C=0，与文档示例 A15/B20/C21 矛盾。
  const item = (id, score) => ({
    id,
    prompt: `第 ${id} 项需求：针对缓存命中失效导致重复计算的问题优化${id}模块，避免重复等待并保留结果正确性。`,
    rubric: ['命中缓存', '不重复计算', '结果正确'],
    verifier: { status: 'accepted', accepted: true, check: 'python -m pytest -q' },
    rubricRules: ['性能优化'],
    trajectory: { toolCallCount: 40 + score },
    workspace: { baseCommit: 'abc' + id, workspaceDir: `/tmp/ws-${id}` },
    warnings: [],
  })
  const items = Array.from({ length: 10 }, (_, i) => item(`good${i}`, 100 - i))
  const { selected, stats } = curateItems(items, { minScore: 65, dedup: false })
  const tiers = selected.reduce((acc, i) => { acc[i.quality.tier] = (acc[i.quality.tier] ?? 0) + 1; return acc }, {})
  assert.ok(tiers.C >= 1, `入选集里应有 C 等级，实际 ${JSON.stringify(tiers)}`)
  assert.deepEqual(stats.counts, tiers)
  assert.ok(stats.counts.A + stats.counts.B + stats.counts.C === selected.length)
})

test('人工复核清单能回写决策与修改', () => {
  const item = {
    id: 'r1',
    prompt: '原始需求描述',
    rubric: ['原条目'],
    source: { sessionFile: 's.jsonl', turn: 1 },
    verifier: { status: 'accepted', accepted: true, acceptanceMessage: '可以' },
    gold: { permanentPaths: [] },
    warnings: [],
  }
  let markdown = reviewText([item])
  markdown = markdown
    .replace('- 人工决策：待定', '- 人工决策：采纳')
    .replace('- 人工评分：', '- 人工评分：92')
    .replace('> \n', '> 改写后的独立需求描述，长度足够。\n')
    .replace('>   - \n', '>   - 新条目一\n>   - 新条目二\n')
  const reviews = parseReview(markdown)
  assert.deepEqual(reviews.get('r1'), {
    id: 'r1',
    decision: '采纳',
    score: 92,
    prompt: '改写后的独立需求描述，长度足够。',
    rubric: ['新条目一', '新条目二'],
  })
  // 分数要支持小数与负数，和网页端 Number() 口径一致（越界由 scoreItem 统一夹取）
  const numeric = parseReview('## r2\n- 人工决策：采纳\n- 人工评分：95.5\n\n## r3\n- 人工决策：拒绝\n- 人工评分：-5\n')
  assert.equal(numeric.get('r2').score, 95.5)
  assert.equal(numeric.get('r3').score, -5)
  // 只填决策/分数也算写入复核，不能报成「更新 0」
  const decisionOnly = applyReview([{ id: 'd1', prompt: 'x', rubric: ['r'] }], new Map([['d1', { id: 'd1', decision: '采纳', score: 80 }]]))
  assert.equal(decisionOnly.stats.updated, 1)
  assert.equal(decisionOnly.items[0].review.score, 80)
  // 显式空数组表示删掉全部 rubric，必须生效并保留原稿
  const cleared = applyReview([{ id: 'd2', prompt: 'x', rubric: ['r'], rubricKinds: ['requirement'] }], new Map([['d2', { id: 'd2', decision: '待定', rubric: [] }]]))
  assert.deepEqual(cleared.items[0].rubric, [])
  assert.deepEqual(cleared.items[0].rubricOriginal, ['r'])
  assert.equal(cleared.items[0].rubricKinds, undefined)
  const { items, stats } = applyReview([item], reviews)
  assert.equal(items[0].prompt, '改写后的独立需求描述，长度足够。')
  assert.deepEqual(items[0].rubric, ['新条目一', '新条目二'])
  assert.deepEqual(items[0].rubricOriginal, item.rubric, '人工改 rubric 要保留改前版本供追溯')
  assert.equal(items[0].review.decision, '采纳')
  assert.equal(stats.updated, 1)

  const base = scoreItem(item).score
  const accepted = scoreItem(items[0]).score
  assert.ok(accepted > base)
  assert.ok(scoreItem({ ...item, review: { decision: '拒绝' } }).score < base)
  // 人工评分越界时混合结果必须仍落在 0-100，且说明文案与实际权重一致
  for (const bad of [150, 500, -50, Number.NaN]) {
    const scored = scoreItem({ ...item, review: { decision: '采纳', score: bad } })
    assert.ok(scored.score >= 0 && scored.score <= 100, `score ${bad} -> ${scored.score}`)
  }
  const weighted = scoreItem({ ...item, review: { decision: '采纳', score: 40 } })
  assert.match(weighted.reasons.join(' '), /6:4/u)

  // rubric 里凭空出现的版本号要降档，且扣在 clamp 之后（高分 item 也能降下来）
  const cleanPrompt = '把首页图表放大并优化缓存命中，避免重复计算拖慢打开速度。'
  const noDrift = scoreItem({ ...item, prompt: cleanPrompt, rubric: ['交付说明应说明缓存已命中'] })
  const withDrift = scoreItem({ ...item, prompt: cleanPrompt, rubric: ['交付说明必须标明本轮版本为 v9.9.9'] })
  assert.ok(withDrift.score <= noDrift.score - 25, '版本漂移应扣至少 25 分')
  assert.ok(withDrift.reasons.some(reason => reason.includes('版本号未见用户原话')))
})

test('judge 只评清理后的 rubric，和导出给 agent 的验收标准一致', async () => {
  const { buildJudgePrompt } = await import('../src/validate.js')
  const item = {
    id: 'noisy', prompt: '需求',
    rubric: ['用户已接受本轮更新，并说明当前正在打包；先调查两个 ZIP。', '真正的验收条件'],
  }
  const prompt = buildJudgePrompt(item, '--- a.py ---')
  assert.doesNotMatch(prompt, /用户已接受/u, '元数据不该进 judge 提示词')
  assert.match(prompt, /真正的验收条件/u)
  const result = await judgeItem(item, {
    chat: async (_sys, user) => {
      assert.doesNotMatch(user, /用户已接受/u)
      return JSON.stringify({ pass: true, perRule: [{ pass: true, evidence: 'ok' }, { pass: true, evidence: 'ok' }] })
    },
    files: '--- a.py ---',
  })
  assert.equal(result.status, 'pass')
  assert.equal(result.perRule.length, 2)
  assert.equal(result.perRule[0].rule, '先调查两个 ZIP。')
  assert.equal(result.perRule[1].rule, '真正的验收条件')
})

test('validate 能跑 check 并用 judge 验证 rubric', async () => {
  const dir = await mkdtemp(join(tmpdir(), 's2b-val-'))
  try {
    assert.equal(runCheck('exit 0', { cwd: dir }).status, 'pass')
    const failed = runCheck('exit 3', { cwd: dir })
    assert.equal(failed.status, 'fail')
    assert.equal(failed.exitCode, 3)
    assert.equal(runCheck('', { cwd: dir }).status, 'skipped')
    assert.throws(() => runCheck('exit 0', { cwd: dir, timeoutMs: NaN }), /timeoutMs/u)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }

  const item = { id: 'v1', prompt: '需求', rubric: ['条目一', '条目二'], after: { 'a.py': 'print(1)' } }
  const chat = async () => JSON.stringify({
    pass: true,
    perRule: [{ pass: true, evidence: '代码里有 print(1)' }, { pass: false, evidence: '没找到' }],
  })
  const result = await judgeItem(item, { chat, files: '--- a.py ---\nprint(1)' })
  assert.equal(result.status, 'fail')
  assert.equal(result.perRule.length, 2)
  assert.equal(result.perRule[0].pass, true)
  assert.equal(result.perRule[1].pass, false)
  assert.match(validationReport([{ ...item, validation: { check: { status: 'pass' }, judge: result } }]), /judge 失败：1/)

  // 没有 gold 文件证据时判 inconclusive，不该当成质量缺陷扣 curate 分
  let called = false
  const inconclusive = await judgeItem(item, { chat: async () => { called = true; return '{}' }, files: '' })
  assert.equal(inconclusive.status, 'inconclusive')
  assert.equal(called, false, '没证据就不该调 LLM')
  assert.equal(scoreItem({ ...item, validation: { judge: inconclusive } }).score, scoreItem(item).score)
  assert.match(validationReport([{ ...item, validation: { check: { status: 'pass' }, judge: inconclusive } }]), /judge 证据不足：1/)
  // 报告要覆盖所有状态，不能让 skipped/error 从汇总里凭空消失
  const allStatuses = validationReport([
    { ...item, id: 's1', validation: { check: { status: 'pass' }, judge: { status: 'pass' } } },
    { ...item, id: 's2', validation: { check: { status: 'skipped' }, judge: { status: 'skipped' } } },
    { ...item, id: 's3', validation: { check: { status: 'error' }, judge: { status: 'error' } } },
  ])
  assert.match(allStatuses, /check 跳过：1/u)
  assert.match(allStatuses, /check 错误：1/u)
  assert.match(allStatuses, /judge 跳过：1/u)
  assert.match(allStatuses, /judge 错误：1/u)

  const strong = scoreItem({ ...item, validation: { check: { status: 'pass' }, judge: { status: 'pass' } } }).score
  const weak = scoreItem({ ...item, validation: { check: { status: 'fail' }, judge: result } }).score
  assert.ok(strong > weak)
})

test('同一会话的不同轮次整簇切分，不跨 train/holdout 泄漏上下文', () => {
  const make = (id, sessionFile, prompt, path) => ({
    id,
    prompt,
    source: { cwd: 'D:\\Projects\\demo', sessionFile },
    gold: { permanentPaths: [path], touchedPaths: [] },
    verifier: { status: 'accepted' },
  })
  const items = [
    // 同一会话两轮，prompt、改动文件都不同——只有 sessionFile 这一条线索
    make('s1-t1', 'C:\\sessions\\session-aaa.jsonl.zstd', '优化缓存命中逻辑，避免重复计算导致等待时间过长。', 'a.py'),
    make('s1-t5', 'C:\\sessions\\session-aaa.jsonl.zstd', '为注册流程新增邮箱格式校验与友好错误提示信息。', 'b.js'),
    make('s2-t1', 'C:\\sessions\\session-bbb.jsonl.zstd', '修复导出报表时列宽错乱并优化大数据量下的内存占用。', 'c.go'),
  ]
  assert.deepEqual(clusterItems(items).sort(), [['s1-t1', 's1-t5'], ['s2-t1']].map(a => a.sort()).sort())

  // 脱敏后会话 id 仍在，仍能聚合同源条目
  const clean = items.map(i => sanitizeItem(i).item)
  assert.deepEqual(clusterItems(clean).sort(), [['s1-t1', 's1-t5'], ['s2-t1']].map(a => a.sort()).sort())

  const { split } = splitItems(items, { holdoutRatio: 0.34, seed: 3 })
  const inTrain = id => split.train.includes(id)
  assert.equal(inTrain('s1-t1'), inTrain('s1-t5'), '同源两轮不能一个在 train 一个在 holdout')
})

test('数据集切分不拆散同源簇，脱敏覆盖常见敏感信息', () => {
  const make = (id, prompt, paths, cwd = 'D:\\Projects\\demo') => ({
    id,
    prompt,
    source: { cwd },
    gold: { permanentPaths: paths, touchedPaths: paths },
    verifier: { status: 'accepted' },
    quality: { tier: 'A' },
  })
  const items = [
    make('a1', '优化缓存避免重复计算，打开固定内容不再等待', ['a.py']),
    make('a2', '优化缓存，避免重复计算，打开固定内容不再等待。', ['a.py', 'b.py']),
    make('b1', '修复登录接口在并发下偶发 500 的问题', ['c.py']),
    make('b2', '修复并发登录偶发 500 错误', ['c.py']),
    make('c1', '给导出报表增加按周筛选', ['d.py']),
  ]
  const clusters = clusterItems(items)
  assert.equal(clusters.length, 3)
  const { split, train, holdout } = splitItems(items, { holdout: 0.4, seed: 7 })
  const trainIds = new Set(train.map(item => item.id))
  const holdoutIds = new Set(holdout.map(item => item.id))
  for (const cluster of split.clusters) {
    const inTrain = cluster.ids.filter(id => trainIds.has(id)).length
    assert.ok(inTrain === 0 || inTrain === cluster.ids.length, `簇 ${cluster.ids.join(',')} 被拆散`)
  }
  assert.equal(holdoutIds.size + trainIds.size, items.length)
  assert.equal(train.length + holdout.length, items.length)
  assert.ok(holdout.length >= 1)

  // 整簇分配不能把 train 掏空：同源数据宁可全部留 train 并告警
  const similar = Array.from({ length: 4 }, (_, i) => make(`s${i}`, `优化第${i}个页面的缓存命中与加载速度表现`, ['x.py']))
  const degenerate = splitItems(similar, { holdoutRatio: 0.2 })
  assert.ok(degenerate.train.length >= 1, 'train 不能为空')
  assert.equal(degenerate.holdout.length, 0)
  assert.ok(degenerate.warnings.some(w => /同属一个簇/u.test(w)))

  // ratio=0 必须真的不切出 holdout，不能偷偷塞一条进去
  const none = splitItems(items, { holdoutRatio: 0 })
  assert.equal(none.holdout.length, 0)
  assert.equal(none.train.length, items.length)

  const redacted = redact('密钥 sk-abcdefghijklmnopqrst 邮箱 a.b@example.com 路径 D:\\Projects\\demo\\a.py 电话 13812345678 IP 192.168.1.9')
  assert.match(redacted.text, /<API_KEY>/u)
  // 项目实际用的 opencode Go 密钥是 oc_sk_ 前缀，sk 前是 _，\b 匹配不到，必须单独覆盖
  const oc = redact('KEY=oc_sk_abc123DEF456ghi789JKL012mno345PQR678stu')
  assert.match(oc.text, /<API_KEY>/u)
  assert.equal(oc.counts.apiKey, 1)
  assert.match(redacted.text, /<EMAIL>/u)
  // 过宽规则会把 npm 版本号和框架装饰器当邮箱，替换后反而破坏参考代码
  assert.equal(redact('website@1.0.0 typecheck').text, 'website@1.0.0 typecheck')
  assert.equal(redact('user@app.get("/y")').text, 'user@app.get("/y")')
  assert.match(redact('someone@get.example.com').text, /<EMAIL>/u, '真实邮箱仍要脱敏')
  assert.match(redacted.text, /<PROJECT_ROOT>/u)
  assert.match(redacted.text, /<PHONE>/u)
  assert.match(redacted.text, /<IP>/u)
  // 回环/通配地址不是隐私；参考代码里被替换成 <IP> 会丢掉「本地服务」语义
  assert.equal(redact('http://127.0.0.1:8799').text, 'http://127.0.0.1:8799')
  assert.equal(redact("host in ('0.0.0.0', '::')").text, "host in ('0.0.0.0', '::')")
  assert.match(redact('192.168.1.100').text, /<IP>/u)
  // Windows 正斜杠路径也必须脱敏，否则 DSH 会话常见的 C:/Users/<用户名>/... 会泄进成品
  for (const [raw, placeholder] of [
    ['C:/Users/tester/proj/a.py', /<HOME>/u],
    ['D:/Projects/demo/a.py', /<PROJECT_ROOT>/u],
    ['C:/caches/temp/x.py', /<TEMP>/u],
    ['C:\\Users\\tester\\proj\\a.py', /<HOME>/u],
    // 嵌套 JSON 字符串里的路径被双写转义，实际文本含两个反斜杠
    [String.raw`C:\\Users\\tester\\.dsh\\attachments\\x.png`, /<HOME>/u],
    [String.raw`D:\\Projects\\demo\\a.py`, /<PROJECT_ROOT>/u],
    [String.raw`C:\\caches\\temp\\x.py`, /<TEMP>/u],
  ]) {
    const out = redact(raw)
    assert.match(out.text, placeholder, `${raw} -> ${out.text}`)
    assert.doesNotMatch(out.text, /tester/u, `${raw} 的用户名必须被抹掉`)
  }
  // Users/Projects/temp 之外的任意盘符路径（含早前脱敏吃一半留下的残片）也要兜底
  for (const raw of [
    'D:/work/demo/data/x.jsonl',
    String.raw`C:\\kpl-v3-staging`,
    String.raw`C:\\Users`,
  ]) {
    const out = redact(raw)
    assert.doesNotMatch(out.text, /[A-Za-z]:[\\/]/u, `${raw} -> ${out.text}`)
    assert.match(out.text, /<LOCAL_PATH>/u)
  }
  assert.equal(redact('npm run test -- --url https://example.com').text, 'npm run test -- --url https://example.com', 'URL 不该被当成盘符路径')
  // 第二轮：路径替换后残留的裸用户名（pytest 临时目录、工具输出）也要清掉
  const residual = sanitizeItem({
    id: 'residual',
    prompt: '修复 bug',
    rubric: ['缓存命中'],
    trajectory: { steps: [{ tools: [{ argumentsPreview: 'C:/Users/tester/proj/a.py' }] }] },
    validation: { check: { output: 'pytest-of-tester 521 2026/11/14' } },
  })
  const residualText = JSON.stringify(residual.item)
  assert.doesNotMatch(residualText, /tester/u, `残留用户名必须被抹掉：${residualText}`)
  assert.ok(residual.counts.username >= 1)
  // pytest-of-<用户> 即使没有家目录路径也能收集到用户名
  const onlyPytest = sanitizeItem({
    id: 'only-pytest',
    prompt: '修复 bug',
    rubric: ['缓存命中'],
    validation: { check: { output: 'pytest-of-tester123 521' } },
  })
  assert.doesNotMatch(JSON.stringify(onlyPytest.item), /tester123/u)
  const { item: clean, counts } = sanitizeItem({ ...items[0], prompt: '联系 a.b@example.com 处理 D:\\Projects\\demo\\a.py' })
  assert.equal(clean.sanitized, true)
  assert.match(clean.prompt, /<EMAIL>/u)
  assert.ok(counts.email >= 1)
  const splitCard = datasetCard(items, { split })
  assert.match(splitCard, /留出集/u)
  // 去污染说明要和 clusterItems 的真实判据一致：同会话聚簇是最强信号，不能漏写
  assert.match(splitCard, /同一会话文件/u)
  assert.match(splitCard, /prompt 相似度/u)
  assert.match(splitCard, /可脚本化评分：\d+/u)
  assert.match(splitCard, /仅 LLM judge：\d+/u)
  const yamlCard = datasetCard(items, { sanitized: false, yamlSanitized: true })
  assert.match(yamlCard, /items \*\*未脱敏\*\*/u)
  assert.match(yamlCard, /YAML 已在导出时做文本脱敏/u)

  // workspace 里的本地路径也要脱敏，否则分享出去仍会泄露
  const withWs = sanitizeItem({
    ...items[0],
    workspace: { workspaceDir: 'D:\\caches\\temp\\workspaces\\a1', snapshotFile: 'D:\\caches\\temp\\snap\\a1.json.zstd' },
  })
  assert.equal(withWs.item.workspace.workspaceDir, '<workspaceDir>')
  assert.equal(withWs.item.workspace.snapshotFile, '<snapshotFile>')
  const kept = sanitizeItem(items[0], { keepWorkspacePaths: false })
  assert.ok(kept.counts.workspaceDir === undefined || kept.counts.workspaceDir === 0)
  const preserve = sanitizeItem({
    ...items[0],
    workspace: { workspaceDir: 'D:\\caches\\temp\\workspaces\\a1' },
  }, { keepWorkspacePaths: true })
  assert.equal(preserve.item.workspace.workspaceDir, 'D:\\caches\\temp\\workspaces\\a1')

  // trajectory / gold 是嵌套结构，里面的工具参数与内容预览也必须递归脱敏
  const nested = sanitizeItem({
    ...items[0],
    trajectory: { steps: [{ step: 1, tools: [{ name: 'pwsh', arguments: { command: 'cd D:\\Projects\\demo && npm run build' } }], assistantPreview: 'see a.b@example.com' }] },
    gold: { files: [{ path: 'a.py', contentPreview: 'ip 192.168.1.9' }] },
  })
  const traj = JSON.stringify(nested.item.trajectory)
  assert.doesNotMatch(traj, /D:\\Projects/u)
  assert.match(traj, /<PROJECT_ROOT>/u)
  assert.match(traj, /<EMAIL>/u)
  assert.match(JSON.stringify(nested.item.gold), /<IP>/u)

  // audit / polish 新增的文本字段也要脱敏
  const audited = sanitizeItem({
    ...items[0],
    rubricOriginal: ['把 C:\\Users\\tester\\桌面\\old.png 换掉'],
    rubricAudit: { dropped: [0], notes: '原话位于 D:\\Projects\\demo 目录' },
  })
  assert.doesNotMatch(JSON.stringify(audited.item), /Users\\tester|D:\\Projects/u)
  assert.match(audited.item.rubricAudit.notes, /<PROJECT_ROOT>/u)

  // after（gold 结束状态的文件内容）同样要脱敏
  const withAfter = sanitizeItem({
    ...items[0],
    after: { 'src/config.py': 'KEY="sk-abcdefghijklmnopqrst" PATH="D:\\Projects\\demo" MAIL=a.b@example.com' },
  })
  const afterText = JSON.stringify(withAfter.item.after)
  assert.doesNotMatch(afterText, /sk-abcdefghijklmnopqrst|D:\\Projects|example\.com/u)
  assert.match(afterText, /<API_KEY>/u)

  // validation / rubricMeta 也是文本字段：check 输出、judge 证据、清理后的元数据短语
  // 早先只脱顶层字段，这些嵌套文本会带着路径/邮箱泄露出去
  const textBearing = sanitizeItem({
    ...items[0],
    rubricMeta: { acceptance: ['用户接受信号位于 D:\\Projects\\demo 目录'], execution: [], verification: ['联系 a.b@example.com 确认'] },
    validation: {
      check: { status: 'fail', output: 'FAILED at D:\\Projects\\demo\\test.py; mail a.b@example.com' },
      judge: { status: 'pass', perRule: [{ evidence: 'see C:\\Users\\tester\\file.txt' }] },
    },
  })
  const tb = JSON.stringify(textBearing.item)
  assert.doesNotMatch(tb, /D:\\Projects|C:\\Users|example\.com/u)
  assert.match(tb, /<EMAIL>/u)
  assert.match(afterText, /<PROJECT_ROOT>/u)
  assert.match(afterText, /<EMAIL>/u)
})

test('轨迹分析识别错误率与重复调用', () => {
  const step = (tools) => ({ step: 1, tools })
  const call = (name, args, isError = false) => ({ name, argumentsPreview: JSON.stringify(args), isError })
  const clean = {
    trajectory: {
      steps: [
        step([call('read_file', { path: 'a.py' })]),
        step([call('edit', { path: 'a.py' })]),
        step([call('pwsh', { command: 'pytest' })]),
      ],
    },
  }
  const messy = {
    trajectory: {
      steps: [
        step([call('read_file', { path: 'a.py' }), call('read_file', { path: 'a.py' })]),
        step([call('edit', { path: 'a.py' }, true), call('edit', { path: 'a.py' }, true)]),
        step([]),
      ],
    },
  }
  const good = analyzeTrajectory(clean)
  const bad = analyzeTrajectory(messy)
  assert.equal(good.metrics.errors, 0)
  assert.equal(good.score, 100)
  assert.ok(bad.score < good.score)
  assert.ok(bad.metrics.duplicates >= 1)
  assert.ok(bad.metrics.errorRate > 0.1)
  assert.match(traceReport([clean, messy]), /问题轨迹/)

  assert.equal(deriveExpectedTool(clean), 'edit')
  // 顺手一次 edit + 主力二十次 write：正确答案应是 write，不能永远挑优先级最高的
  const writes = Array.from({ length: 20 }, () => step([call('write', { path: 'a.py' })]))
  assert.equal(deriveExpectedTool({ trajectory: { steps: [step([call('edit', { path: 'b.py' })]), ...writes] } }), 'write')
  // 频次相同才按优先级打破平局
  assert.equal(deriveExpectedTool({ trajectory: { steps: [step([call('write', {})]), step([call('edit', {})])] } }), 'edit')
  // DSH 真实的图片工具名要算写入，否则纯图片任务被误判「没有实际文件改动」扣分
  const imageTask = { trajectory: { steps: Array.from({ length: 10 }, () => step([call('batch_generate_images', { prompt: 'x' })])) } }
  assert.equal(analyzeTrajectory(imageTask).metrics.writes, 10)
  assert.equal(analyzeTrajectory({ trajectory: { steps: Array.from({ length: 10 }, () => step([call('edit_image', { path: 'a.png' })])) } }).metrics.writes, 10)
  // python -c "print(1 > 0.1)" 里的数值比较不是重定向写文件
  const comparison = {
    trajectory: { steps: Array.from({ length: 10 }, () => step([call('python', { command: 'python -c "print(1 > 0.1)"' })])) },
  }
  assert.equal(analyzeTrajectory(comparison).metrics.writes, 0)
  // 只有 null 表示显式抑制；空串/undefined 都要推导，且 yaml/doctor/manifest/card 共用此口径
  const toolItem = { trajectory: { steps: [step([call('edit', { path: 'a.py' })])] } }
  assert.ok(effectiveExpectedTool(toolItem))
  assert.ok(effectiveExpectedTool({ ...toolItem, expectedTool: '' }))
  assert.equal(effectiveExpectedTool({ ...toolItem, expectedTool: null }), null)
  // 审计结果里的越界/非整数 index 不能删掉任何东西或让 filter 抛错
  const guarded = applyAudit({ id: 'a', rubric: ['甲', '乙'] }, {
    verdicts: [
      { index: -1, verdict: 'unsupported' }, { index: 99, verdict: 'unsupported' },
      { index: 1.5, verdict: 'unsupported' },
    ],
  })
  assert.equal(guarded.removed, 0)
  assert.deepEqual(guarded.item.rubric, ['甲', '乙'])
  assert.equal(deriveExpectedTool({ trajectory: { steps: [step([call('read_file', { path: 'a.py' })])] } }), null)
  // 纯图片任务的写工具也要能被推导，否则工具选择评分永远为 null
  assert.equal(deriveExpectedTool({ trajectory: { steps: [step([call('edit_image', {})])] } }), 'edit_image')
  assert.equal(deriveExpectedTool({ trajectory: { steps: [step([call('batch_generate_images', {})])] } }), 'batch_generate_images')
  // 显式 expectedTool:null（人工抑制工具评分）不能被 analyzeItems 的 ?? 覆盖回去
  assert.equal(analyzeItems([{ ...clean, expectedTool: null }])[0].expectedTool, null)
  assert.equal(analyzeItems([{ ...clean, expectedTool: 'write' }])[0].expectedTool, 'write')
  assert.equal(analyzeItems([clean])[0].expectedTool, 'edit')
  const withTool = itemsToBenchmarkYaml([{ ...clean, id: 't1', prompt: '需求', rubric: ['条目'], source: { cwd: 'D:\\demo' } }])
  assert.match(withTool, /tool: "edit"/u)
  assert.match(withTool, /expected:/u)
  assert.throws(() => itemsToBenchmarkYaml([]), /没有可导出的条目/u)
  // 单条和多条导出的 name / judge.rubric 必须一致，否则条目数变化会改变语义
  const one = { ...clean, id: 'solo', prompt: '需求', rubric: ['条目'] }
  const single = itemsToBenchmarkYaml([one])
  const multi = itemsToBenchmarkYaml([one, { ...one, id: 'solo2' }])
  assert.match(single, /^name: "session-benchmark"/u)
  const judgeLine = text => text.split('\n').find(line => line.startsWith('  rubric: '))
  assert.equal(judgeLine(single), judgeLine(multi))

  // bundle 改写后的相对工作区路径要原样写进 YAML，评测器会按 benchmark.yaml 所在目录解析
  const bundled = itemsToBenchmarkYaml([{
    ...good,
    id: 'bundle-1',
    workspace: { workspaceDir: 'workspaces/bundle-1', sourceWorkspaceDir: 'D:\\temp\\original' },
  }])
  assert.match(bundled, /workspace: "workspaces[\\/]bundle-1"/u)
  assert.doesNotMatch(bundled, /original/u)
})

test('Web 复核台能读取条目并回写决策', async () => {
  const dir = await mkdtemp(join(tmpdir(), 's2b-web-'))
  const itemsPath = join(dir, 'items.jsonl')
  const outPath = join(dir, 'reviewed.jsonl')
  const item = {
    id: 'w1',
    prompt: '原始需求',
    rubric: ['原始条目'],
    rubricRules: ['规则稿'],
    verifier: { status: 'accepted' },
    gold: { permanentPaths: [] },
    warnings: [],
    trajectory: { steps: [] },
  }
  const second = { ...item, id: 'w2', prompt: '第二条需求' }
  await writeFile(itemsPath, [item, second].map(entry => JSON.stringify(entry)).join('\n') + '\n', 'utf8')
  let server
  try {
    server = await startReviewServer({ itemsPath, outPath, port: 0 })
    const port = server.address().port
    const list = await fetch(`http://127.0.0.1:${port}/api/items`).then(response => response.json())
    assert.equal(list.items.length, 2)
    assert.equal(list.items[0].id, 'w1')
    assert.equal(list.items[0].status, 'accepted')
    assert.ok(Array.isArray(list.items[0].context))
    assert.ok(Array.isArray(list.items[0].steps))

    const saved = await fetch(`http://127.0.0.1:${port}/api/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        decisions: [
          { id: 'w1', decision: '采纳', score: 91, prompt: '改写需求', rubric: ['新条目'] },
          { id: 'w2', decision: '拒绝' },
        ],
      }),
    }).then(response => response.json())
    assert.equal(saved.ok, true)
    assert.equal(saved.saved, 2)
    const onDisk = (await readFile(outPath, 'utf8')).trim().split('\n').map(JSON.parse)
    assert.equal(onDisk[0].review.decision, '采纳')
    assert.equal(onDisk[0].review.score, 91)
    assert.equal(onDisk[0].prompt, '改写需求')
    assert.deepEqual(onDisk[0].rubric, ['新条目'])
    assert.equal(onDisk[1].review.decision, '拒绝')

    const yaml = await fetch(`http://127.0.0.1:${port}/api/export/benchmark`).then(response => response.text())
    assert.match(yaml, /cases:/u)
    assert.match(yaml, /验收标准/u)
    const ndjson = await fetch(`http://127.0.0.1:${port}/api/export/jsonl`).then(response => response.text())
    assert.equal(ndjson.trim().split('\n').length, 2)
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})

test('复核台导出的 benchmark YAML 和命令行一样会脱敏文本', async () => {
  const dir = await mkdtemp(join(tmpdir(), 's2b-web-redact-'))
  const itemsPath = join(dir, 'items.jsonl')
  const outPath = join(dir, 'reviewed.jsonl')
  const item = {
    id: 'leaky',
    prompt: '修复 D:\\Projects\\demo\\a.py 里的 bug 并联系 a.b@example.com。',
    rubric: ['按 C:\\Users\\tester\\桌面\\spec.txt 的说明实现'],
    rubricRules: ['规则稿'],
    verifier: { status: 'accepted' },
    gold: { permanentPaths: [] },
    warnings: [],
    trajectory: { steps: [] },
  }
  await writeFile(itemsPath, JSON.stringify(item) + '\n', 'utf8')
  let server
  try {
    server = await startReviewServer({ itemsPath, outPath, port: 0 })
    const port = server.address().port
    const yaml = await fetch(`http://127.0.0.1:${port}/api/export/benchmark`).then(response => response.text())
    const nonWorkspace = yaml.split('\n').filter(line => !/^\s*workspace:/u.test(line)).join('\n')
    assert.doesNotMatch(nonWorkspace, /D:\\Projects|Users\\tester|example\.com/u)
    assert.match(nonWorkspace, /<PROJECT_ROOT>/u)
    assert.match(nonWorkspace, /<EMAIL>/u)
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})

test('复核台导出的 JSONL 成品同样脱敏，不能泄露本地路径与邮箱', async () => {
  const dir = await mkdtemp(join(tmpdir(), 's2b-web-jsonl-redact-'))
  const itemsPath = join(dir, 'items.jsonl')
  const outPath = join(dir, 'reviewed.jsonl')
  const item = {
    id: 'leaky-jsonl',
    prompt: '修复 D:\\Projects\\demo\\a.py 并联系 a.b@example.com',
    rubric: ['按 C:\\Users\\tester\\桌面\\spec.txt 实现'],
    rubricRules: ['规则稿'],
    verifier: { status: 'accepted' },
    gold: { permanentPaths: [] },
    warnings: [],
    trajectory: { steps: [] },
    workspace: { workspaceDir: 'D:\\caches\\temp\\workspaces\\leaky-jsonl', sourceWorkspaceDir: 'D:\\Projects\\demo' },
  }
  await writeFile(itemsPath, JSON.stringify(item) + '\n', 'utf8')
  let server
  try {
    server = await startReviewServer({ itemsPath, outPath, port: 0 })
    const port = server.address().port
    const ndjson = await fetch(`http://127.0.0.1:${port}/api/export/jsonl`).then(response => response.text())
    assert.doesNotMatch(ndjson, /D:\\Projects|Users\\tester|example\.com|caches\\temp/u)
    assert.match(ndjson, /<PROJECT_ROOT>/u)
    assert.match(ndjson, /<EMAIL>/u)
    // workspace 路径也应换成占位符，和 sanitize 命令默认口径一致
    const exported = JSON.parse(ndjson.trim())
    assert.equal(exported.workspace.workspaceDir, '<workspaceDir>')
    assert.equal(exported.sanitized, true)
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})

test('复核台回写自动创建输出目录', async () => {
  const dir = await mkdtemp(join(tmpdir(), 's2b-web-out-'))
  const itemsPath = join(dir, 'items.jsonl')
  const outPath = join(dir, 'nested', 'deeper', 'reviewed.jsonl')
  await writeFile(itemsPath, JSON.stringify({
    id: 'web-out', prompt: '优化首页缓存命中避免重复请求', rubric: ['验收项'], verifier: {}, warnings: [],
  }) + '\n', 'utf8')
  let server
  try {
    server = await startReviewServer({ itemsPath, outPath, port: 0 })
    const port = server.address().port
    const response = await fetch(`http://127.0.0.1:${port}/api/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decisions: [{ id: 'web-out', decision: '采纳' }] }),
    })
    assert.equal(response.status, 200, await response.text())
    assert.ok(existsSync(outPath))
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})

test('verifyDataset 检查成品切分一致性与去污染泄漏', async () => {
  const dir = await mkdtemp(join(tmpdir(), 's2b-verify-'))
  const item = (id, sessionFile, prompt) => ({
    id, prompt, rubric: ['验收标准'], verifier: { status: 'accepted' },
    source: { sessionFile }, sanitized: true, warnings: [], trajectory: { steps: [] },
  })
  const train = [item('a', 's1', '优化首页缓存命中逻辑避免重复请求')]
  const holdout = [item('b', 's2', '修复导出 CSV 时中文列名乱码并补测试')]
  const writeLines = (path, rows) => writeFileSync(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n', 'utf8')
  try {
    writeLines(join(dir, 'train.jsonl'), train)
    writeLines(join(dir, 'holdout.jsonl'), holdout)
    writeFileSync(join(dir, 'split.json'), JSON.stringify({
      train: ['a'], holdout: ['b'], clusters: [],
    }), 'utf8')
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ split: { train: 1, holdout: 1 } }), 'utf8')
    const good = await verifyDataset(dir)
    assert.equal(good.ok, true, good.report)
    assert.equal(good.counts.train, 1)
    assert.ok(good.warnings.some(w => w.code === 'no-grading'))
    assert.ok(good.warnings.some(w => w.code === 'missing-card'))

    // 卡片存在但计数过期时必须报错，不能让旧卡片跟着成品发出去
    writeFileSync(join(dir, 'DATASET_CARD.md'), '- 总条目：99\n- 训练集：1\n- 留出集：1\n', 'utf8')
    const staleCard = await verifyDataset(dir)
    assert.ok(staleCard.errors.some(e => e.code === 'card-count-mismatch'))
    writeFileSync(join(dir, 'DATASET_CARD.md'), '- 总条目：2\n- 训练集：1\n- 留出集：1\n', 'utf8')

    // 只剩展示管道的 check 不算可脚本化评分，与 doctor/curate 口径一致
    for (const path of ['train.jsonl', 'holdout.jsonl']) {
      const rows = [JSON.parse(readFileSync(join(dir, path), 'utf8').trim())]
      rows[0].verifier.check = '2>&1 | Select-Object -Last 3'
      writeLines(join(dir, path), rows)
    }
    const displayOnly = await verifyDataset(dir)
    assert.ok(displayOnly.warnings.some(w => w.code === 'no-grading'))

    // --bundle：case 数量与工作区目录都要对得上
    const bundleDir = join(dir, 'bundle')
    mkdirSync(join(bundleDir, 'workspaces', 'a'), { recursive: true })
    mkdirSync(join(bundleDir, 'workspaces', 'b'), { recursive: true })
    writeFileSync(join(bundleDir, 'benchmark.yaml'), [
      'name: demo',
      'cases:',
      '  - id: "a"',
      '    workspace: "workspaces/a"',
      '  - id: "b"',
      '    workspace: "workspaces/b"',
      '',
    ].join('\n'), 'utf8')
    const withBundle = await verifyDataset(dir, { bundleDir })
    assert.equal(withBundle.ok, true, withBundle.report)
    assert.match(withBundle.report, /bundle case：2/u)
    rmSync(join(bundleDir, 'workspaces', 'a'), { recursive: true, force: true })
    const brokenBundle = await verifyDataset(dir, { bundleDir })
    assert.equal(brokenBundle.ok, false)
    assert.ok(brokenBundle.errors.some(issue => issue.code === 'bundle-missing-workspace'))

    writeFileSync(join(bundleDir, 'benchmark.yaml'), [
      'name: demo',
      'cases:',
      '  - id: "a"',
      '    workspace: "../../outside"',
      '  - id: "b"',
      '    workspace: "workspaces/b"',
      '',
    ].join('\n'), 'utf8')
    const unsafe = await verifyDataset(dir, { bundleDir })
    assert.ok(unsafe.errors.some(issue => issue.code === 'bundle-unsafe-workspace'))

    // 同源会话跨切分必须报错
    writeLines(join(dir, 'holdout.jsonl'), [item('b', 's1', '修复导出 CSV 时中文列名乱码并补测试')])
    const leaked = await verifyDataset(dir)
    assert.equal(leaked.ok, false)
    assert.ok(leaked.errors.some(issue => issue.code === 'contamination'))

    // split.json 与实际 JSONL 对不上也要报错
    writeLines(join(dir, 'holdout.jsonl'), holdout)
    writeFileSync(join(dir, 'split.json'), JSON.stringify({ train: ['a'], holdout: ['other'] }), 'utf8')
    const mismatch = await verifyDataset(dir)
    assert.equal(mismatch.ok, false)
    assert.ok(mismatch.errors.some(issue => issue.code === 'split-mismatch'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('CLI 全链路：build → curate → export → sanitize → split → verify', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-e2e-'))
  try {
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const sessionFile = join(root, 'session.jsonl')
    const cwd = join(root, 'repo')
    mkdirSync(cwd, { recursive: true })
    const line = obj => JSON.stringify(obj)
    const userText = (seq, text) => ({ seq, type: 'user/message', time: seq, data: { content: [{ type: 'text', text }], source: { kind: 'user' }, role: 'user' } })
    const events = [
      { seq: -1, type: 'session', time: 0, data: {} },
      { seq: 0, type: 'turn/start', time: 0, data: { turn: 1 } },
      userText(1, '修复首页缓存失效的 bug，并确保命中率可观察。'),
      { seq: 2, type: 'tool/call', time: 2, data: { turn: 1, step: 1, callId: 'a', name: 'edit', arguments: JSON.stringify({ file_path: join(cwd, 'app.py'), old_string: 'x', new_string: 'y' }) } },
      { seq: 3, type: 'turn/end', time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
      { seq: 4, type: 'turn/start', time: 4, data: { turn: 2 } },
      userText(5, '可以'),
      { seq: 6, type: 'turn/end', time: 6, data: { turn: 2, reason: { kind: 'completed' } } },
      { seq: 7, type: 'turn/start', time: 7, data: { turn: 3 } },
      userText(8, '修复导出 CSV 时中文列名乱码，并补一条回归测试。'),
      { seq: 9, type: 'tool/call', time: 9, data: { turn: 3, step: 1, callId: 'b', name: 'edit', arguments: JSON.stringify({ file_path: join(cwd, 'export.py'), old_string: 'x', new_string: 'y' }) } },
      { seq: 10, type: 'turn/end', time: 10, data: { turn: 3, reason: { kind: 'completed' } } },
      { seq: 11, type: 'turn/start', time: 11, data: { turn: 4 } },
      userText(12, '可以'),
      { seq: 13, type: 'turn/end', time: 13, data: { turn: 4, reason: { kind: 'completed' } } },
    ]
    writeFileSync(sessionFile, [
      line({ type: 'session', id: 'session-e2e000001', cwd, createdAt: 1 }),
      ...events.map(line),
    ].join('\n') + '\n', 'utf8')

    const run = (args) => {
      const r = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' })
      assert.equal(r.status, 0, `${args[0]} 失败：${r.stderr}\n${r.stdout}`)
    }
    const items = join(root, 'items.jsonl')
    const curated = join(root, 'curated.jsonl')
    const sanitized = join(root, 'sanitized.jsonl')
    const benchmark = join(root, 'benchmark')
    const dataset = join(root, 'dataset')
    run(['build', sessionFile, '--out', items])
    run(['curate', items, '--out', curated, '--min-score', '0'])
    run(['export', curated, '--out', benchmark])
    run(['sanitize', curated, '--out', sanitized])
    run(['split', sanitized, '--out', dataset, '--holdout', '0.5'])
    run(['verify', dataset])

    assert.match(readFileSync(join(benchmark, 'benchmark.yaml'), 'utf8'), /cases:/u)
    assert.match(readFileSync(join(dataset, 'DATASET_CARD.md'), 'utf8'), /train|训练/u)
    assert.ok(readdirSync(dataset).includes('verify-report.md'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('rubric 清理移除接受信号与执行声明，YAML 不混入噪音', () => {
  const noisy = {
    id: 'p1',
    prompt: '需求',
    rubric: [
      '把列表改成卡片布局',
      '反馈修正：卡片间距再大一点',
      '用户接受信号：「可以」',
      '执行声明：我已经改好了，并加了测试',
      '可执行验证：`npm test`',
    ],
    source: { cwd: 'D:\\demo' },
    verifier: { status: 'accepted' },
  }
  const cleaned = cleanRubric(noisy.rubric)
  assert.deepEqual(cleaned.rubric, ['把列表改成卡片布局', '反馈修正：卡片间距再大一点'])
  assert.equal(cleaned.meta.acceptance.length, 1)
  assert.equal(cleaned.meta.execution.length, 1)
  assert.equal(cleaned.meta.verification.length, 1)
  const polished = polishItem(noisy)
  assert.equal(polished.rubricOriginal.length, 5)
  assert.equal(polished.rubric.length, 2)
  assert.ok(scoreItem(polished).score >= scoreItem(noisy).score)

  const yaml = itemsToBenchmarkYaml([noisy])
  assert.match(yaml, /把列表改成卡片布局/u)
  assert.doesNotMatch(yaml, /用户接受信号/u)
  assert.doesNotMatch(yaml, /执行声明/u)

  // LLM 精修后的混合行：只丢元数据分句，保住同一行里的真实需求
  const refinedNoise = cleanRubric([
    '用户接受信号为「继续」，完成状态为 accepted；交付说明必须标明本轮版本为 v1.5.31。',
    '执行 `python -m pytest tests -q` 后结果通过；刷新后已填数字仍保留。',
  ])
  assert.equal(refinedNoise.rubric.length, 2)
  assert.match(refinedNoise.rubric[0], /交付说明必须标明本轮版本为 v1.5.31/u)
  assert.doesNotMatch(refinedNoise.rubric[0], /接受信号|accepted/u)
  assert.match(refinedNoise.rubric[1], /刷新后已填数字仍保留/u)
  // 逗号挤在同一分句里的接受状态前缀也要剥掉，真实需求不能被整句丢弃
  const commaMixed = cleanRubric([
    '用户接受信号为继续，交付说明必须标明本轮版本为 v1.5.31。',
    '完成状态为 accepted，缓存命中率必须提升。',
    '用户确认后再提交表单，避免误操作。',
  ]).rubric
  assert.deepEqual(commaMixed, [
    '交付说明必须标明本轮版本为 v1.5.31。',
    '缓存命中率必须提升。',
    '用户确认后再提交表单，避免误操作。',
  ])
  // 元数据在逗号之后时，只丢那段，前面的真实需求要留下
  const trailingMeta = cleanRubric(['修复首页缓存命中失效问题，用户已确认通过。']).rubric
  assert.deepEqual(trailingMeta, ['修复首页缓存命中失效问题'])
  // 坏数据不应让 polish / doctor / 导出整批崩掉
  assert.deepEqual(cleanRubric('x').rubric, [])
  assert.doesNotMatch(refinedNoise.rubric[1], /pytest|结果通过/u)
})

test('check 命令规范化去掉展示管道并修正退出码语义', () => {
  assert.deepEqual(splitPipes('python -c "a|b" | Select-Object -Last 3'), ['python -c "a|b"', 'Select-Object -Last 3'])
  const powershell = normalizeCheck('python -m pytest tests -q 2>&1 | Select-Object -Last 30')
  assert.equal(powershell.command, 'python -m pytest tests -q')
  assert.equal(powershell.normalized, true)
  assert.equal(powershell.portable, true)
  // 前导展示段也要剥掉，否则评测器会把 Write-Host 当被测命令
  const leading = normalizeCheck('Write-Host start | python -m pytest tests -q')
  assert.equal(leading.command, 'python -m pytest tests -q')
  assert.match(checkReport([{ item: { id: 'c1', verifier: { check: powershell.original } }, check: powershell }]), /可跨平台/u)
  // judge-only 条目不该挤占「需要关注」列表，但被规范化成空命令的仍要出现
  const focused = checkReport([
    { item: { id: 'no-check' }, check: normalizeCheck('') },
    { item: { id: 'stripped' }, check: normalizeCheck('2>&1 | Select-Object -Last 3') },
  ])
  assert.doesNotMatch(focused, /no-check/u)
  assert.match(focused, /stripped/u)

  const wrapped = normalizeCheck('pwsh -NoProfile -Command "npm run build 2>&1 | Select-Object -Last 4"')
  assert.equal(wrapped.command, 'npm run build')
  // Tee-Object 写日志但会掩盖退出码，2>&1 在管道中间也要去掉
  const tee = normalizeCheck('python -m pytest tests -q --disable-warnings 2>&1 | Tee-Object -FilePath .tmp_pytest_final.log')
  assert.equal(tee.command, 'python -m pytest tests -q --disable-warnings')
  assert.equal(tee.portable, true)
  // 评测器用 split(/\s+/) 当 argv、不经 shell：& 调用符、引号、if 包裹都要消掉
  const conditional = normalizeCheck('if ($LASTEXITCODE -eq 0) { npm run build 2>&1 | Select-Object -Last 3 }')
  assert.equal(conditional.command, 'npm run build')
  const venv = normalizeCheck("& '.venv-oss\\Scripts\\python.exe' -m pytest tests/test_a.py -q 2>&1 | Select-Object -Last 18")
  assert.equal(venv.command, 'python -m pytest tests/test_a.py -q')
  assert.equal(venv.portable, true)
  assert.deepEqual(venv.command.split(/\s+/u)[0], 'python')
  // 其它常见的 venv 写法也要归一：正斜杠、绝对路径，否则 check 不可移植且泄真实路径
  for (const command of [
    './venv/bin/python -m pytest -q',
    '.venv/bin/python -m pytest -q',
    'D:\\work\\.venv\\Scripts\\python.exe -m pytest -q',
    '/home/user/venv/bin/python3 -m pytest -q',
    'env\\Scripts\\python.exe -m pytest -q',
  ]) {
    const result = normalizeCheck(command)
    assert.equal(result.command, 'python -m pytest -q', command)
    assert.equal(result.portable, true, command)
  }
  assert.equal(normalizeCheck('cmd /c "python -m pytest -q"').command, 'python -m pytest -q')
  assert.equal(normalizeCheck('cmd /d /s /c "npm run build"').command, 'npm run build')
  assert.equal(normalizeCheck('npm run typecheck').normalized, false)
  assert.equal(normalizeCheck('Get-ChildItem .').portable, false)
  // 盘符的两种斜杠形式都不能算跨平台，否则 check 报告会误报可移植
  assert.equal(normalizeCheck('python C:\\work\\tests\\test_a.py').portable, false)
  assert.equal(normalizeCheck('python C:/work/tests/test_a.py').portable, false)
  assert.equal(normalizeCheck('python D:/Projects/demo/tests/test_a.py').portable, false)
  assert.equal(normalizeCheck('npm run test -- --url https://example.com').portable, true, 'URL 不是盘符路径')
  // 评测器按 argv 执行 check，复合命令/重定向会被拆成参数而失败，必须收敛成单条
  assert.equal(normalizeCheck("Write-Host 'done'; python -m pytest tests -q").command, 'python -m pytest tests -q')
  assert.equal(normalizeCheck('cd D:/proj && python -m pytest tests -q').command, 'python -m pytest tests -q')
  assert.equal(normalizeCheck('python -m pytest tests -q > result.txt').command, 'python -m pytest tests -q')
  assert.equal(normalizeCheck('python -c "x = 1; print(x)"').command, 'python -c "x = 1; print(x)"', '引号内的分号不该被切断')
  // 引号内的 > / >> 是 Python 比较符，不能被重定向剥离吃掉
  assert.equal(normalizeCheck('python -c "print(1 > 0)"').command, 'python -c "print(1 > 0)"')
  assert.equal(normalizeCheck('python -c "print(2 >> 1)"').command, 'python -c "print(2 >> 1)"')
  assert.equal(normalizeCheck('').command, '')

  const dir = process.cwd()
  const result = runCheck('exit 3 2>&1 | Select-Object -Last 1', { cwd: dir })
  assert.equal(result.command, 'exit 3')
  assert.equal(result.status, 'fail')
  assert.equal(result.exitCode, 3)

  const yaml = itemsToBenchmarkYaml([{
    id: 'c2',
    prompt: '需求',
    rubric: ['条目'],
    verifier: { check: 'npm test 2>&1 | Select-Object -Last 4' },
    source: { cwd: 'D:\\demo' },
  }])
  assert.doesNotMatch(yaml, /Select-Object/u)
  assert.match(yaml, /check: "npm test"/u)
})

test('prompt 里的前置需求去重并限长，不淹没任务', () => {
  const long = '嗯，这个东西啊，就是那个，你看那个，对吧，'.repeat(200)
  const item = {
    prompt: '优化首页加载速度，修复缓存没有生效的 bug。',
    rubric: ['首页打开应命中缓存，不再重复计算'],
    context: [long, long, '第二轮的简短补充要求'],
  }
  const prompt = buildPrompt(item, { maxContextEntry: 60, maxContextChars: 100 })
  assert.ok(prompt.length < 400, `prompt 太长：${prompt.length}`)
  const ctx = (prompt.split('【前置需求（前几轮摘要）】')[1] ?? '').split('【验收标准】')[0]
  assert.equal(ctx.split('\n- ').length - 1, 2, '重复的 context 条目应去掉，只留两条')
  assert.match(prompt, /第二轮/u)
  assert.match(prompt, /验收标准/u)
  assert.match(prompt, /…/u, '超长 context 要截断')
  // 阅读顺序：任务 → 前置需求 → 验收标准
  assert.ok(prompt.indexOf('【前置需求') < prompt.indexOf('【验收标准】'), '前置需求应排在验收标准之前')
  assert.throws(() => buildPrompt(item, { maxContextEntry: NaN }), /maxContextEntry/u)
  assert.throws(() => buildPrompt(item, { maxContextChars: 0 }), /maxContextChars/u)
})

test('stats 遇到全部损坏的会话文件时明确失败，而不是显示 0 条', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-bad-sessions-'))
  try {
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const file = join(root, 'session.bad.jsonl.zstd')
    writeFileSync(file, 'not a zstd session', 'utf8')
    for (const command of ['stats', 'build']) {
      const args = command === 'build' ? [cli, 'build', file, '--out', join(root, 'items.jsonl')] : [cli, 'stats', file]
      const r = spawnSync(process.execPath, args, { encoding: 'utf8' })
      assert.notEqual(r.status, 0, `${command} 应该失败`)
      assert.match(r.stderr, /全部读取失败/u)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('导出的 YAML 即使源 item 未脱敏也不泄露本地路径', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-yaml-redact-'))
  try {
    const node = process.execPath
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const input = join(root, 'items.jsonl')
    const item = {
      id: 'leak-1',
      prompt: '修复首页加载缓慢的 bug，优化缓存命中逻辑。',
      rubric: ['把 C:\\Users\\tester\\桌面\\old.png 换成新图，并修复 layout.css 的布局。'],
      context: ['之前放在 C:\\Users\\tester\\Downloads\\spec.md 的文档要同步。'],
      verifier: {}, trajectory: { steps: [] },
    }
    writeFileSync(input, JSON.stringify(item) + '\n', 'utf8')
    const out = join(root, 'bench')
    const r = spawnSync(node, [cli, 'export', input, '--out', out], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    const yaml = readFileSync(join(out, 'benchmark.yaml'), 'utf8')
    assert.doesNotMatch(yaml, /Users\\tester/u)
    assert.doesNotMatch(yaml, /C:\\/u)
    assert.match(yaml, /<HOME>/u)
    // 源 item 本身不应被改动（JSON 里反斜杠是双写的）
    assert.match(readFileSync(input, 'utf8'), /Users\\\\tester/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('export --bundle 遇到已脱敏 items 时明确失败，不产出空壳数据集', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-bundle-sanitized-'))
  try {
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const input = join(root, 'items.jsonl')
    writeFileSync(input, JSON.stringify({
      id: 'x', prompt: '优化首页缓存命中避免重复请求', rubric: [], verifier: {},
      workspace: { workspaceDir: '<workspaceDir>' }, sanitized: true,
    }) + '\n', 'utf8')
    const r = spawnSync(process.execPath, [cli, 'export', input, '--bundle', '--out', join(root, 'bench')], { encoding: 'utf8' })
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /先对未脱敏的 items 执行 export --bundle/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('checks 的 --out 是 items 输出，不会被报告覆盖', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-checks-out-'))
  try {
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const input = join(root, 'items.jsonl')
    const out = join(root, 'checks.jsonl')
    writeFileSync(input, JSON.stringify({
      id: 'x', prompt: '优化首页缓存命中逻辑避免重复请求', rubric: ['验收'],
      verifier: { check: 'pytest -q | Select-Object -Last 3' }, warnings: [], trajectory: { steps: [] },
    }) + '\n', 'utf8')
    const report = join(root, 'checks-report.md')
    // checks 的 --out 只决定 items 去向，报告另走 --report（默认写到当前目录）。
    // 这里显式给 --report 并把 cwd 指到临时目录，否则测试会把 check-report.md 落到仓库根。
    const r = spawnSync(process.execPath, [cli, 'checks', input, '--normalize', '--out', out, '--report', report], { encoding: 'utf8', cwd: root })
    assert.equal(r.status, 0, r.stderr)
    const rows = readFileSync(out, 'utf8').trim().split(/\r?\n/u).map(line => JSON.parse(line))
    assert.equal(rows[0].verifier.check, 'pytest -q')
    assert.equal(readFileSync(out, 'utf8').includes('可跨平台'), false, '报告不能写进 items 输出')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('doctor 的 --out 与 --report 都能指定报告路径', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-doctor-out-'))
  try {
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const input = join(root, 'items.jsonl')
    writeFileSync(input, JSON.stringify({
      id: 'x', prompt: '优化首页缓存命中逻辑避免重复请求', rubric: ['验收'], verifier: {}, warnings: [], trajectory: { steps: [] },
    }) + '\n', 'utf8')
    const out = join(root, 'nested', 'doctor.md')
    const r = spawnSync(process.execPath, [cli, 'doctor', input, '--out', out], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    assert.ok(existsSync(out))
    assert.match(readFileSync(out, 'utf8'), /数据集体检报告/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('curate 筛选结果为 0 条时明确失败，不写空成品', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-empty-curate-'))
  try {
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const input = join(root, 'items.jsonl')
    const out = join(root, 'curated.jsonl')
    writeFileSync(input, JSON.stringify({
      id: 'x', prompt: '优化首页缓存命中逻辑避免重复请求', rubric: ['验收'], verifier: {}, warnings: [], trajectory: { steps: [] },
    }) + '\n', 'utf8')
    const r = spawnSync(process.execPath, [cli, 'curate', input, '--out', out, '--min-score', '100'], { encoding: 'utf8' })
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /筛选结果为 0 条/u)
    assert.equal(existsSync(out), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('任何命令读到空 items 文件都明确失败', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-empty-input-'))
  try {
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const input = join(root, 'items.jsonl')
    writeFileSync(input, '\n  \n', 'utf8')
    for (const command of ['sanitize', 'curate', 'polish', 'trace']) {
      const r = spawnSync(process.execPath, [cli, command, input, '--out', join(root, `${command}.jsonl`)], { encoding: 'utf8' })
      assert.notEqual(r.status, 0, `${command} 应拒绝空输入`)
      assert.match(r.stderr, /为空/u)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('export 没有可导出条目时明确失败，而不是写出空 YAML', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-empty-export-'))
  try {
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const input = join(root, 'items.jsonl')
    writeFileSync(input, '', 'utf8')
    const r = spawnSync(process.execPath, [cli, 'export', input, '--out', join(root, 'bench')], { encoding: 'utf8' })
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /为空|没有可导出的条目/u)
    const r2 = spawnSync(process.execPath, [cli, 'export', input, '--out', join(root, 'bench2'), '--gradeable-only'], { encoding: 'utf8' })
    assert.notEqual(r2.status, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('export 拒绝重复 id，避免评测结果串台与 bundle 目录互相覆盖', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-dup-id-'))
  try {
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const input = join(root, 'items.jsonl')
    const item = (id) => ({ id, prompt: '优化首页缓存命中避免重复请求导致的等待', rubric: ['验收项'], verifier: { status: 'accepted' }, warnings: [], trajectory: { steps: [] } })
    writeFileSync(input, [item('same'), item('same')].map(i => JSON.stringify(i)).join('\n') + '\n', 'utf8')
    const r = spawnSync(process.execPath, [cli, 'export', input, '--out', join(root, 'bench')], { encoding: 'utf8' })
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /id 重复/u)
    // --bundle 还要防归一化后撞名（caseSegment 把非字母数字统一变成 '-'）
    writeFileSync(input, [item('a b'), item('a-b')].map(i => JSON.stringify(i)).join('\n') + '\n', 'utf8')
    const r2 = spawnSync(process.execPath, [cli, 'export', input, '--bundle', '--out', join(root, 'bench2')], { encoding: 'utf8' })
    assert.notEqual(r2.status, 0)
    assert.match(r2.stderr, /id 重复/u)
    // safeCaseName 还会转小写，只差大小写的 id 同样会撞文件名
    writeFileSync(input, [item('CaseID'), item('caseid')].map(i => JSON.stringify(i)).join('\n') + '\n', 'utf8')
    const r3 = spawnSync(process.execPath, [cli, 'export', input, '--bundle', '--out', join(root, 'bench3')], { encoding: 'utf8' })
    assert.notEqual(r3.status, 0)
    assert.match(r3.stderr, /id 重复/u)
    // curate --benchmark 也按 safeCaseName 写单条 YAML，同样要挡住撞名覆盖
    const distinct = [item('CaseID'), item('caseid')].map((i, n) => ({ ...i, prompt: n === 0 ? '把首页缓存命中逻辑改成二级索引并加上监控面板' : '修复导出 CSV 时中文列名乱码并补充回归测试' }))
    writeFileSync(input, distinct.map(i => JSON.stringify(i)).join('\n') + '\n', 'utf8')
    const r4 = spawnSync(process.execPath, [cli, 'curate', input, '--out', join(root, 'curated.jsonl'), '--benchmark', join(root, 'bench4')], { encoding: 'utf8' })
    assert.notEqual(r4.status, 0)
    assert.match(r4.stderr, /id 重复/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CLI 读 JSONL 时对坏行给出可定位的错误', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-badjsonl-'))
  try {
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const input = join(root, 'items.jsonl')
    writeFileSync(input, JSON.stringify({ id: 'x', prompt: 'p', rubric: [], verifier: {}, warnings: [] }) + '\n   \n{broken\n', 'utf8')
    const r = spawnSync(process.execPath, [cli, 'polish', input, '--out', join(root, 'out.jsonl')], { encoding: 'utf8' })
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /items\.jsonl:3 不是合法 JSON/u)
    writeFileSync(input, '{"prompt":"没有 id"}\n', 'utf8')
    const r2 = spawnSync(process.execPath, [cli, 'polish', input, '--out', join(root, 'out2.jsonl')], { encoding: 'utf8' })
    assert.notEqual(r2.status, 0)
    assert.match(r2.stderr, /缺少非空字符串 id/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('apply-review 缺少 --review 时给出明确错误', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-review-flag-'))
  try {
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const input = join(root, 'items.jsonl')
    writeFileSync(input, JSON.stringify({ id: 'x', prompt: '优化首页缓存命中避免重复请求', rubric: [], verifier: {} }) + '\n', 'utf8')
    const r = spawnSync(process.execPath, [cli, 'apply-review', input], { encoding: 'utf8' })
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /需要 --review/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('复核服务拒绝无 id 的 items 行，不把坏数据带进界面', async () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-web-items-'))
  let server
  try {
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const input = join(root, 'items.jsonl')
    writeFileSync(input, JSON.stringify({ prompt: '没有 id 的条目', rubric: [] }) + '\n', 'utf8')
    server = await startReviewServer({ itemsPath: input, outPath: join(root, 'out.jsonl'), port: 0 })
    const port = server.address().port
    const response = await fetch(`http://127.0.0.1:${port}/api/items`)
    assert.equal(response.status, 500)
    const payload = await response.json()
    assert.match(payload.error, /缺少非空字符串 id/u)
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    rmSync(root, { recursive: true, force: true })
  }
})

test('parseReviewScore 拒绝布尔和空白串', () => {
  assert.equal(parseReviewScore(88), 88)
  assert.equal(parseReviewScore(' 92 '), 92)
  assert.equal(parseReviewScore(true), undefined)
  assert.equal(parseReviewScore('   '), undefined)
  assert.equal(parseReviewScore(null), undefined)
})

test('auditItems 拒绝非法 concurrency 造成空结果', async () => {
  let calls = 0
  const chat = async () => { calls++; return '{"verdicts":[]}' }
  const items = [{ id: 'a', prompt: '优化首页缓存命中逻辑', rubric: ['验收'] }]
  const results = await auditItems(items, chat, { concurrency: NaN })
  assert.equal(results.length, 1)
  assert.ok(results[0])
  assert.equal(calls, 1)
})

test('validate 无密钥时跳过 judge，而不是逐条记 judge error', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-no-key-'))
  try {
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const input = join(root, 'items.jsonl')
    const out = join(root, 'validated.jsonl')
    writeFileSync(input, JSON.stringify({
      id: 'x', prompt: '优化首页缓存命中逻辑', rubric: ['验收'], verifier: {}, warnings: [], trajectory: { steps: [] },
    }) + '\n', 'utf8')
    const r = spawnSync(process.execPath, [cli, 'validate', input, '--no-check', '--out', out], {
      encoding: 'utf8',
      env: { ...process.env, OPENCODE_GO_API_KEY: '   ', USERPROFILE: root, HOME: root },
    })
    assert.match(r.stderr, /judge 不可用，跳过/u)
    const item = JSON.parse(readFileSync(out, 'utf8').trim())
    assert.equal(item.validation.judge.status, 'skipped')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('runCheck 超时记为 error 而不是 fail', () => {
  // 用平台对应的阻塞命令：runCheck 会挑 sh/pwsh/cmd 里第一个可用的 shell
  const slow = process.platform === 'win32' ? 'Start-Sleep -Seconds 3' : 'sleep 3'
  const r = runCheck(slow, { cwd: process.cwd(), timeoutMs: 300 })
  assert.equal(r.status, 'error')
  assert.match(r.reason, /超时|终止/u)
  assert.equal(r.exitCode, null)
})

test('goldFiles 优先展示 gold 改动过的文件', async () => {
  const after = {}
  for (let i = 0; i < 10; i++) after[`noise${i}.txt`] = `无关内容 ${i}`
  after['app.py'] = 'def make_blue_button(): pass'
  assert.throws(() => goldFiles({ after }, { maxFiles: NaN }), /maxFiles/u)
  await assert.rejects(validateItems([], { concurrency: NaN }), /concurrency/u)
  await assert.rejects(validateItems([], { concurrency: 0 }), /concurrency/u)
  assert.throws(() => goldFiles({ after }, { maxChars: -1 }), /maxChars/u)
  const text = goldFiles({ after, gold: { permanentPaths: ['app.py'] } })
  assert.match(text, /app\.py/u)
  assert.ok(text.indexOf('app.py') < text.indexOf('noise0.txt'), '被改动文件应排在前面')
  assert.ok(!/noise[5-9]\.txt/u.test(text), '超出预算的噪声文件应被挤掉')
})

test('checks --normalize 重跑不覆盖 checkOriginal', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-checks-'))
  try {
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const input = join(root, 'items.jsonl')
    const original = 'pytest -q | Tee-Object -FilePath log.txt'
    writeFileSync(input, JSON.stringify({
      id: 'x', prompt: '优化首页缓存命中避免重复请求', rubric: [], verifier: { check: original }, warnings: [],
    }) + '\n', 'utf8')
    const out1 = join(root, 'once.jsonl')
    const r1 = spawnSync(process.execPath, [cli, 'checks', input, '--normalize', '--out', out1, '--report', join(root, 'r1.md')], { encoding: 'utf8', cwd: root })
    assert.equal(r1.status, 0, r1.stderr)
    const once = JSON.parse(readFileSync(out1, 'utf8').trim())
    assert.equal(once.verifier.check, 'pytest -q')
    assert.equal(once.verifier.checkOriginal, original)
    const out2 = join(root, 'twice.jsonl')
    const r2 = spawnSync(process.execPath, [cli, 'checks', out1, '--normalize', '--out', out2, '--report', join(root, 'r2.md')], { encoding: 'utf8', cwd: root })
    assert.equal(r2.status, 0, r2.stderr)
    const twice = JSON.parse(readFileSync(out2, 'utf8').trim())
    assert.equal(twice.verifier.checkOriginal, original, '重跑应保留最初的 check')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('curate 拒绝非法 --min-score，refine 拒绝非法 --limit', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-flags-'))
  try {
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const input = join(root, 'items.jsonl')
    writeFileSync(input, JSON.stringify({ id: 'x', prompt: '优化首页缓存命中避免重复请求', rubric: [], verifier: {}, warnings: [] }) + '\n', 'utf8')
    // 不带值的 flag 是布尔 true，不能让 Number(true)=1 静默生效
    const bare = spawnSync(process.execPath, [cli, 'curate', input, '--out', join(root, 'bare.jsonl'), '--min-score'], { encoding: 'utf8' })
    assert.notEqual(bare.status, 0)
    assert.match(bare.stderr, /--min-score 需要一个数值/u)
    for (const value of ['abc', '101', '-1']) {
      const r = spawnSync(process.execPath, [cli, 'curate', input, '--out', join(root, 'out.jsonl'), '--min-score', value], { encoding: 'utf8' })
      assert.notEqual(r.status, 0, `--min-score ${value} 应该被拒绝`)
      assert.match(r.stderr, /--min-score 必须是/u)
    }
    for (const value of ['abc', '0', '-2', '1.5']) {
      const r = spawnSync(process.execPath, [cli, 'refine', input, '--out', join(root, 'r.jsonl'), '--limit', value], { encoding: 'utf8' })
      assert.notEqual(r.status, 0, `--limit ${value} 应该被拒绝`)
      assert.match(r.stderr, /--limit 必须是/u)
    }
    // inspect 的 --max-turns 也走同一口径，aborted 值不该静默变成 0 条输出
    const sessionLike = join(root, 'session.jsonl')
    writeFileSync(sessionLike, JSON.stringify({ type: 'session', id: 'x', createdAt: 0 }) + '\n', 'utf8')
    const inspect = spawnSync(process.execPath, [cli, 'inspect', sessionLike, '--max-turns', 'abc'], { encoding: 'utf8' })
    assert.notEqual(inspect.status, 0)
    assert.match(inspect.stderr, /--max-turns 必须是/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('split 拒绝非法 --holdout 比例', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-holdout-'))
  try {
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const input = join(root, 'items.jsonl')
    writeFileSync(input, JSON.stringify({ id: 'x', prompt: '优化首页缓存命中避免重复请求', rubric: [], verifier: {}, warnings: [] }) + '\n', 'utf8')
    for (const value of ['abc', '-0.5', '2']) {
      const r = spawnSync(process.execPath, [cli, 'split', input, '--out', join(root, `out${value}`), '--holdout', value], { encoding: 'utf8' })
      assert.notEqual(r.status, 0, `--holdout ${value} 应该被拒绝`)
      assert.match(r.stderr, /--holdout 必须是/u)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CLI 各命令能吃带 BOM 的 JSONL', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-bom-'))
  try {
    const node = process.execPath
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const input = join(root, 'items.jsonl')
    const item = {
      id: 'bom-1',
      prompt: '修复首页加载缓慢的 bug，优化缓存命中逻辑。',
      rubric: ['缓存必须命中'],
      verifier: { status: 'accepted' },
      gold: { permanentPaths: [] },
      warnings: [],
      trajectory: { steps: [] },
    }
    // 模拟 Windows 工具写出的带 BOM 文件
    writeFileSync(input, '\uFEFF' + JSON.stringify(item) + '\n', 'utf8')
    const out = join(root, 'bench')
    const r = spawnSync(node, [cli, 'export', input, '--out', out], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    assert.ok(existsSync(join(out, 'benchmark.yaml')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('curate --benchmark 写出的单条 YAML 也要脱敏文本', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-curatebench-'))
  try {
    const node = process.execPath
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const input = join(root, 'items.jsonl')
    const item = {
      id: 'leak-curate',
      prompt: '修复首页加载缓慢的 bug，优化缓存命中逻辑。',
      rubric: ['把 C:\\Users\\tester\\桌面\\old.png 换成新图'],
      verifier: { status: 'accepted' },
      gold: { permanentPaths: [] },
      warnings: [],
      trajectory: { steps: [] },
    }
    writeFileSync(input, JSON.stringify(item) + '\n', 'utf8')
    const out = join(root, 'bench')
    const r = spawnSync(node, [cli, 'curate', input, '--out', join(root, 'curated.jsonl'), '--benchmark', out], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    for (const file of ['leak-curate.yaml', 'benchmark.yaml']) {
      const yaml = readFileSync(join(out, file), 'utf8')
      assert.doesNotMatch(yaml, /Users\\tester/u, `${file} 不应含真实路径`)
      assert.match(yaml, /<HOME>/u, `${file} 应含脱敏占位符`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('split 生成的数据集卡按 item 实际标志反映脱敏状态', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-splitcard-'))
  try {
    const node = process.execPath
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const input = join(root, 'items.jsonl')
    const item = (id, sanitized) => ({
      id, prompt: '修复首页加载缓慢的 bug，优化缓存命中逻辑。',
      rubric: ['缓存必须生效'], sanitized, verifier: {}, trajectory: { steps: [] },
    })
    // 已脱敏的数据集，卡片不应再警告「发布前必须 sanitize」
    writeFileSync(input, [item('a1', true), item('a2', true)].map(i => JSON.stringify(i)).join('\n'), 'utf8')
    const r = spawnSync(node, [cli, 'split', input, '--out', join(root, 'clean')], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    const card = readFileSync(join(root, 'clean', 'DATASET_CARD.md'), 'utf8')
    assert.match(card, /已执行脱敏/u)
    assert.doesNotMatch(card, /未脱敏/u)
    // 卡片引用了 manifest.json 的 grading，切分目录必须真有这份清单
    const manifest = JSON.parse(readFileSync(join(root, 'clean', 'manifest.json'), 'utf8'))
    assert.equal(manifest.cases, 2)
    assert.equal(manifest.split.train + manifest.split.holdout, 2)
    assert.ok('grading' in manifest && 'judgeOnly' in manifest.grading)
    // 未脱敏的数据集仍要警告
    writeFileSync(input, [item('b1', false)].map(i => JSON.stringify(i)).join('\n'), 'utf8')
    const r2 = spawnSync(node, [cli, 'split', input, '--out', join(root, 'dirty')], { encoding: 'utf8' })
    assert.equal(r2.status, 0, r2.stderr)
    assert.match(readFileSync(join(root, 'dirty', 'DATASET_CARD.md'), 'utf8'), /未脱敏/u)
    // 坏 split 文件要立刻报错，不能写出计数错误的卡片
    const badSplit = join(root, 'bad-split.json')
    writeFileSync(badSplit, '{"clusters":[]}', 'utf8')
    const bad = spawnSync(node, [cli, 'card', input, '--split', badSplit, '--out', join(root, 'bad-card.md')], { encoding: 'utf8' })
    assert.equal(bad.status, 1)
    assert.match(bad.stderr, /train\/holdout/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('导出可脚本化筛选与 manifest 评分类型统计', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-export-'))
  try {
    const items = [
      { id: 'with-check', prompt: '修复首页加载缓慢的 bug，优化缓存命中。', rubric: ['缓存必须生效'], verifier: { check: 'npm run build' }, trajectory: { steps: [] } },
      { id: 'with-tool', prompt: '把图表标题改得更清楚一些，保持原有布局。', rubric: ['标题清晰'], verifier: {}, trajectory: { steps: [{ tools: [{ name: 'edit' }] }] } },
      { id: 'judge-only', prompt: '这个方案能不能再详细一点，覆盖所有边界情况。', rubric: ['覆盖边界'], verifier: {}, trajectory: { steps: [] } },
    ]
    const input = join(root, 'items.jsonl')
    writeFileSync(input, items.map(i => JSON.stringify(i)).join('\n'), 'utf8')
    const node = process.execPath
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const full = join(root, 'full')
    const r1 = spawnSync(node, [cli, 'export', input, '--out', full], { encoding: 'utf8' })
    assert.equal(r1.status, 0, r1.stderr)
    let manifest = JSON.parse(readFileSync(join(full, 'manifest.json'), 'utf8'))
    assert.equal(manifest.grading.scripted, 2)
    assert.equal(manifest.grading.judgeOnly, 1)
    // taskSuccess 只有 with-check 能算出；with-tool 仅 contributes 工具选择准确率
    assert.equal(manifest.grading.withTaskSuccessCheck, 1)
    assert.equal(manifest.grading.toolOnly, 1)
    const only = join(root, 'only')
    const r2 = spawnSync(node, [cli, 'export', input, '--out', only, '--gradeable-only'], { encoding: 'utf8' })
    assert.equal(r2.status, 0, r2.stderr)
    manifest = JSON.parse(readFileSync(join(only, 'manifest.json'), 'utf8'))
    assert.equal(manifest.cases, 2)
    assert.equal(manifest.grading.judgeOnly, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('UI 耗时前缀被剥离，真实需求保留', () => {
  assert.equal(stripUiArtifacts('思考了 7m 6s\n\n### 示例数据平台'), '### 示例数据平台')
  assert.equal(stripUiArtifacts('  修改图表颜色  '), '修改图表颜色')
  // 正文里的「思考了」不该被误删
  assert.equal(stripUiArtifacts('请把这里思考了很久的问题解决掉'), '请把这里思考了很久的问题解决掉')
})

test('rubricKinds 与 rubric 在 polish/audit/人工复核后保持对齐', () => {
  const item = {
    id: 'kinds-1',
    prompt: '修复首页加载缓慢的 bug，优化缓存命中逻辑。',
    rubric: ['用户接受信号：可以', '缓存必须命中', '执行声明：我已经改好了', '首页打开要快'],
    rubricKinds: ['acceptance', 'requirement', 'execution', 'requirement'],
  }
  const polished = polishItem(item)
  assert.equal(polished.rubric.length, polished.rubricKinds.length, 'polish 后长度必须一致')
  assert.equal(polished.rubric.length, 2)
  assert.deepEqual(polished.rubricKinds, ['requirement', 'requirement'])

  // 已经清理过的 rubric：即使本轮没有要删的分句，失配的 kinds 也要补齐
  const stale = polishItem({
    ...item,
    rubric: ['缓存必须命中', '首页打开要快'],
    rubricKinds: ['requirement', 'requirement', 'requirement'],
  })
  assert.equal(stale.rubric.length, stale.rubricKinds.length)
  assert.deepEqual(stale.rubricKinds, ['requirement', 'requirement'])

  const audited = applyAudit(item, {
    verdicts: [
      { index: 0, verdict: 'unsupported', evidence: '无' },
      { index: 1, verdict: 'supported', evidence: '有' },
      { index: 2, verdict: 'unsupported', evidence: '无' },
      { index: 3, verdict: 'supported', evidence: '有' },
    ],
    notes: '',
  })
  assert.equal(audited.item.rubric.length, audited.item.rubricKinds.length, 'audit 后长度必须一致')
  assert.deepEqual(audited.item.rubricKinds, ['requirement', 'requirement'])
  // 指纹不匹配说明 rubric 在审计后被改过，旧下标已失效，必须拒绝应用
  const changed = applyAudit(item, {
    rubricHash: 'deadbeefdeadbeef',
    verdicts: [{ index: 0, verdict: 'unsupported' }],
  })
  assert.equal(changed.stale, true)
  assert.equal(changed.removed, 0)
  assert.equal(changed.item, item)
  // 旧审计文件没有指纹时保持兼容
  assert.equal(applyAudit(item, { verdicts: [{ index: 0, verdict: 'unsupported' }] }).removed, 1)
})

test('withRetry 只重试可恢复错误，保留 chat seam 参数', async () => {
  let calls = 0
  const flaky = async () => {
    calls++
    if (calls < 3) throw new Error('HTTP 429: rate limited')
    return 'ok'
  }
  assert.equal(await withRetry(flaky, { attempts: 4, delayMs: 1 }), 'ok')
  assert.equal(calls, 3)
  let permanent = 0
  await assert.rejects(withRetry(() => { permanent++; throw new Error('bad key') }, { attempts: 3, delayMs: 1 }), /bad key/u)
  assert.equal(permanent, 1, '不可恢复错误应立即失败')
  await assert.rejects(withRetry(() => 'ok', { attempts: NaN }), /attempts/u)
  await assert.rejects(withRetry(() => 'ok', { delayMs: -1 }), /delayMs/u)

  // 瞬时网络错误都要重试：这些是 fetch/Node 在抖动时抛的真实报文，
  // 旧正则只认小写 timeout/ECONN/fetch failed，导致它们一次失败就放弃。
  for (const message of ['socket hang up', 'EAI_AGAIN getaddrinfo', 'connect EHOSTUNREACH', 'TimeoutError: signal timed out', 'HTTP 503: unavailable']) {
    let n = 0
    const flakyNet = async () => { if (++n < 2) throw new Error(message); return 'ok' }
    assert.equal(await withRetry(flakyNet, { attempts: 3, delayMs: 1 }), 'ok', message)
    assert.equal(n, 2, message)
  }

  // refine 的 chat 必须只包一层 withRetry：曾出现 chat 自带重试、外面又包一层，
  // 持续失败时请求数从 3 变成 3×3=9，白耗时间与配额。
  const cliSource = readFileSync(fileURLToPath(new URL('../src/cli.js', import.meta.url)), 'utf8')
  assert.match(cliSource, /refineItems\(limited, chat,/u)
  assert.doesNotMatch(cliSource, /withRetry\(\(\) => chat\(system, prompt\)\)/u)
})

test('凭据 ref 能读不同缩进的 YAML', async () => {
  const dir = await mkdtemp(join(tmpdir(), 's2b-cred-'))
  const path = join(dir, 'c.yaml')
  try {
    for (const indent of ['  ', '    ', '\t']) {
      await writeFile(path, `refs:\n${indent}OPENCODE_GO_API_KEY: sk-test-abc\n`, 'utf8')
      assert.equal(await readCredentialRef('OPENCODE_GO_API_KEY', path), 'sk-test-abc', `indent ${JSON.stringify(indent)}`)
    }
    await writeFile(path, 'refs:\n  OPENCODE_GO_API_KEY: "sk-quoted"\n', 'utf8')
    assert.equal(await readCredentialRef('OPENCODE_GO_API_KEY', path), 'sk-quoted')
    // 相似但不同的 key 不能误命中
    await writeFile(path, 'refs:\n  OTHER_API_KEY: sk-wrong\n', 'utf8')
    assert.equal(await readCredentialRef('OPENCODE_GO_API_KEY', path), null)
    // 环境变量的尾随空白不能原样送进鉴权头
    const previous = process.env.OPENCODE_GO_API_KEY
    try {
      process.env.OPENCODE_GO_API_KEY = '  sk-test-trim  '
      assert.equal(await loadApiKey('OPENCODE_GO_API_KEY'), 'sk-test-trim')
      process.env.OPENCODE_GO_API_KEY = '   '
      process.env.S2B_TEST_BLANK_KEY = '   '
      assert.equal(await loadApiKey('S2B_TEST_BLANK_KEY'), null)
      await assert.rejects(createOpencodeGoChat({ apiKey: '   ' })('s', 'p'), /缺少/u)
      assert.throws(() => createOpencodeGoChat({ apiKey: 'k', timeoutMs: NaN }), /timeoutMs/u)
      delete process.env.S2B_TEST_BLANK_KEY
    } finally {
      if (previous === undefined) delete process.env.OPENCODE_GO_API_KEY
      else process.env.OPENCODE_GO_API_KEY = previous
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('复核界面 applyLocal 与服务端 applyReview 语义一致', () => {
  // 直接抽取 web/app.js 里的真实函数体执行，避免 DOM 依赖；
  // 这里锁住「本地预览」与「服务端落盘」的一致性，防止清空分数后界面显示旧值。
  const appSource = readFileSync(fileURLToPath(new URL('../web/app.js', import.meta.url)), 'utf8')
  const fn = /function applyLocal\(decisions\) \{([\s\S]*?)\n\}/u.exec(appSource)
  assert.ok(fn, '应能提取 applyLocal 函数体')
  const run = new Function('state', 'decisions', `function applyLocal(decisions) {${fn[1]}\n} applyLocal(decisions)`)
  const item = { id: 'x', prompt: '原始需求', rubric: ['原始条目'], review: { decision: '待定', score: 80 } }
  const state = { items: [item] }
  run(state, [{ id: 'x', decision: '采纳', score: null, prompt: '', rubric: [] }])
  assert.equal(item.review.score, null, '清空分数后本地也必须写 null')
  assert.equal(item.prompt, '原始需求', '空 prompt 表示不改，不能清空')
  assert.deepEqual(item.rubric, [], '显式空数组 rubric 表示删除全部标准，与服务端一致')
  run(state, [{ id: 'x', decision: '采纳', score: '90', prompt: '新需求', rubric: ['新条目'] }])
  assert.equal(item.review.score, 90, '有效分数应转成数字')
  assert.equal(item.prompt, '新需求')
  assert.deepEqual(item.rubric, ['新条目'])
  assert.deepEqual(item.rubricOriginal, ['原始条目'], '本地也要保留改前 rubric 供追溯')
})

test('audit 全部条目无依据时不静默保留，标记 allDropped', () => {
  const item = { id: 'all-bad', prompt: '优化首页加载缓慢的 bug，优化缓存命中。', rubric: ['写死 v9.9.9', '改了按钮颜色'] }
  const result = applyAudit(item, {
    verdicts: [
      { index: 0, verdict: 'unsupported', evidence: '无' },
      { index: 1, verdict: 'unsupported', evidence: '无' },
    ],
    notes: '',
  })
  assert.equal(result.allDropped, true)
  assert.equal(result.removed, 0)
  assert.deepEqual(result.droppedIndices, [0, 1])
  assert.deepEqual(result.item.rubric, item.rubric, '原样保留待人工处理')
})

test('apply-audit 按 id 复用已有审计明细，无需重跑 LLM', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-apply-audit-'))
  try {
    const items = [
      { id: 'a', prompt: '修复缓存 bug 并优化首页加载速度', rubric: ['真需求', '臆造的 v9.9.9'], verifier: {}, warnings: [] },
      { id: 'b', prompt: '优化首页加载速度并修复缓存 bug', rubric: ['全部臆造'], verifier: {}, warnings: [] },
    ]
    const itemsFile = join(root, 'items.jsonl')
    writeFileSync(itemsFile, items.map(i => JSON.stringify(i)).join('\n') + '\n', 'utf8')
    // 审计顺序与 items 相反，且 b 的 rubric 全被判 unsupported
    const audits = [
      { id: 'b', verdicts: [{ index: 0, verdict: 'unsupported', evidence: '无依据' }], notes: '' },
      { id: 'a', verdicts: [
        { index: 0, verdict: 'supported', evidence: '原话' },
        { index: 1, verdict: 'unsupported', evidence: '编造' },
      ], notes: '' },
    ]
    const auditFile = join(root, 'audit.json')
    writeFileSync(auditFile, JSON.stringify(audits))
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const out = join(root, 'out.jsonl')
    const r = spawnSync(process.execPath, [cli, 'apply-audit', itemsFile, '--audit', auditFile, '--out', out], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stderr, /全部被判 unsupported/u)
    const result = readFileSync(out, 'utf8').trim().split('\n').map(JSON.parse)
    assert.deepEqual(result.find(i => i.id === 'a').rubric, ['真需求'])
    assert.deepEqual(result.find(i => i.id === 'b').rubric, ['全部臆造'], '全部 unsupported 时保留原样')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('apply-audit 不会把别的条目的审计套到没有 id 匹配的条目上', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-audit-fallback-'))
  try {
    const items = [
      { id: 'A', prompt: '修复缓存 bug 并优化首页加载速度', rubric: ['真需求'], verifier: {}, warnings: [] },
      { id: 'B', prompt: '优化首页加载速度并补充回归测试', rubric: ['别的需求'], verifier: {}, warnings: [] },
      { id: 'C', prompt: '整理项目文档并统一格式', rubric: ['第三条需求'], verifier: {}, warnings: [] },
    ]
    const itemsFile = join(root, 'items.jsonl')
    writeFileSync(itemsFile, items.map(i => JSON.stringify(i)).join('\n') + '\n', 'utf8')
    // 审计只覆盖 C 和 A，且顺序与 items 不同；B 没有对应审计
    const audits = [
      { id: 'C', verdicts: [{ index: 0, verdict: 'unsupported', evidence: '无' }], notes: '' },
      { id: 'A', verdicts: [], notes: '' },
    ]
    const auditFile = join(root, 'audit.json')
    writeFileSync(auditFile, JSON.stringify(audits))
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const out = join(root, 'out.jsonl')
    const r = spawnSync(process.execPath, [cli, 'apply-audit', itemsFile, '--audit', auditFile, '--out', out], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    const result = readFileSync(out, 'utf8').trim().split('\n').map(JSON.parse)
    // B 不该被 C 或 A 的审计影响
    assert.deepEqual(result.find(i => i.id === 'B').rubric, ['别的需求'])
    assert.deepEqual(result.find(i => i.id === 'A').rubric, ['真需求'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('polish 清理第三人称接受信号，但保留同一行里的真实需求', () => {
  const cleaned = cleanRubric([
    '用户已接受本轮术语版更新，并说明当前有会话正在打包安装包；本轮更新先调查两个 ZIP，不得打断该会话。',
    '验收时以这两项证据同时存在作为用户确认信号。',
  ])
  assert.equal(cleaned.rubric.length, 1)
  assert.match(cleaned.rubric[0], /先调查两个 ZIP/u)
  assert.doesNotMatch(cleaned.rubric[0], /已接受/u)
  assert.equal(cleaned.meta.acceptance.length, 2)
  // 「用户确认后再提交」是真实需求，不该被误删
  const real = cleanRubric(['用户确认后再提交表单，避免误操作。'])
  assert.equal(real.rubric.length, 1)
})

test('polish 命令只报告本次真实改动数，重跑已清理数据应为 0', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-polish-report-'))
  try {
    const clean = {
      id: 'already-clean', prompt: '优化首页加载速度并修复缓存 bug', rubric: ['命中缓存'],
      rubricOriginal: ['命中缓存'], verifier: {}, gold: { permanentPaths: [] }, warnings: [],
    }
    const noisy = {
      id: 'noisy', prompt: '优化首页加载速度并修复缓存 bug',
      rubric: ['用户已接受本轮更新；本轮先调查两个 ZIP 不得打断会话。'],
      verifier: {}, gold: { permanentPaths: [] }, warnings: [],
    }
    const input = join(root, 'items.jsonl')
    writeFileSync(input, [clean, noisy].map(i => JSON.stringify(i)).join('\n') + '\n', 'utf8')
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const out = join(root, 'out.jsonl')
    const r = spawnSync(process.execPath, [cli, 'polish', input, '--out', out], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    // 旧写法按 rubricOriginal 计数会报 2；实际只有 noisy 变了
    assert.match(r.stdout, /本次改动 1 条/u)
    const r2 = spawnSync(process.execPath, [cli, 'polish', out, '--out', join(root, 'out2.jsonl')], { encoding: 'utf8' })
    assert.equal(r2.status, 0, r2.stderr)
    assert.match(r2.stdout, /本次改动 0 条/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('rubric 忠实度审计能标记并过滤无依据条目', () => {
  const item = {
    id: 'audit-1',
    prompt: '把首页图表放大一点，去掉旁边的大片空白。',
    context: ['之前说过要保留原有配色。'],
    rubricRules: ['图表放大', '保留配色'],
    rubric: ['图表主体应占据主要可视空间，不再留大片空白', '配色必须保留原有方案', '助手已经把按钮改成了蓝色并加了阴影'],
  }
  const prompt = buildAuditPrompt(item)
  assert.match(prompt, /用户本轮原话/u)
  assert.match(prompt, /把首页图表放大/u)
  assert.match(prompt, /助手已经把按钮改成了蓝色/u)
  assert.match(AUDIT_SYSTEM, /助手说/u)
  // 旧数据里 rubricRules 是字符串时不能让整批审计崩掉
  assert.doesNotThrow(() => buildAuditPrompt({ ...item, rubricRules: '图表放大' }))

  const result = parseAuditResult(JSON.stringify({
    verdicts: [
      { index: 0, verdict: 'supported', evidence: '原话说放大、去空白' },
      { index: 1, verdict: 'derived', evidence: '由前置需求推出' },
      { index: 2, verdict: 'unsupported', evidence: '原话没有蓝色按钮' },
    ],
    notes: '第三条无依据',
  }), 3)
  assert.equal(result.verdicts[0].verdict, 'supported')
  assert.equal(result.verdicts[2].verdict, 'unsupported')
  assert.equal(parseAuditResult('not json', 3), null)
  // 超出范围的 index 被忽略，缺失的补 derived
  const partial = parseAuditResult('{"verdicts":[{"index":9,"verdict":"supported"}]}', 2)
  assert.equal(partial.verdicts.length, 2)
  assert.equal(partial.verdicts[0].verdict, 'derived')
  // 模型漏填 index（null/空串）不能静默变成 0，否则 --filter 会删掉第 0 条
  const malformed = parseAuditResult('{"verdicts":[{"verdict":"unsupported"},{"index":"","verdict":"unsupported"}]}', 2)
  assert.equal(malformed.verdicts[0].verdict, 'derived')
  assert.equal(malformed.verdicts[1].verdict, 'derived')

  const { item: filtered, removed } = applyAudit(item, result)
  assert.equal(removed, 1)
  assert.equal(filtered.rubric.length, 2)
  assert.ok(filtered.rubricOriginal, '原始 rubric 要保留供复核')
  assert.match(auditReport([{ id: 'audit-1', ...result, error: null }]), /unsupported/u)
})

test('doctor 离线抓出 rubric 里凭空出现的版本号', () => {
  const item = {
    id: 'ver-1',
    prompt: '按之前的版本把图表放大，并定个版本。',
    context: [],
    rubricRules: ['图表放大', '定版本'],
    rubric: ['图表放大到占主要区域', '交付说明必须标明 v1.5.31'],
  }
  const issues = checkItem(item)
  assert.ok(issues.some(i => i.code === 'version-drift' && i.message.includes('v1.5.31')))
  // 原话里真有这个版本号时不报
  const withSource = checkItem({ ...item, rubricRules: ['定版本 v1.5.31'] })
  assert.ok(!withSource.some(i => i.code === 'version-drift'))
})

test('doctor 标出无法判分的笼统验收标准', () => {
  const item = {
    id: 'c1', prompt: '优化首页缓存命中逻辑避免重复请求', rubric: ['完成', '缓存命中率必须提升到 90% 以上'],
    verifier: { check: 'npm test' }, warnings: [],
  }
  const issues = checkItem(item)
  assert.ok(issues.some(i => i.code === 'vague-rubric' && i.message.includes('完成')))
  assert.ok(!checkItem({ ...item, rubric: ['缓存命中率必须提升到 90% 以上'] }).some(i => i.code === 'vague-rubric'))
  // 同一判据要影响筛选分数，体检警告才不只是摆设
  const solid = scoreItem({ ...item, rubric: ['缓存命中率必须提升到 90% 以上'] })
  const vagueScore = scoreItem(item)
  assert.ok(vagueScore.score < solid.score, `${vagueScore.score} 应低于 ${solid.score}`)
})

test('doctor 的 rubric-noise 只看当前 rubric，不被 rubricOriginal 的存在误导', () => {
  const base = {
    id: 'noise-1', prompt: '优化首页加载速度并修复缓存 bug',
    rubric: ['用户已接受本轮更新；本轮先调查两个 ZIP 不得打断会话。'],
  }
  assert.ok(checkItem(base).some(i => i.code === 'rubric-noise'))
  // applyAudit 会写入 rubricOriginal，但噪音可能还留在当前 rubric 里
  assert.ok(checkItem({ ...base, rubricOriginal: base.rubric }).some(i => i.code === 'rubric-noise'))
  // 真清干净了才不报
  assert.ok(!checkItem({ ...base, rubric: ['先调查两个 ZIP'], rubricOriginal: base.rubric }).some(i => i.code === 'rubric-noise'))
})

test('doctor 能识别正斜杠形式的未脱敏真实路径', () => {
  const base = { id: 'path-1', prompt: '修复首页加载速度的问题，优化缓存命中逻辑', rubric: ['缓存必须命中'] }
  const unsanitized = ws => checkItem({ ...base, workspace: { workspaceDir: ws } }).some(i => i.code === 'unsanitized')
  for (const ws of ['D:/work', 'D:\\work', 'C:/Users/tester/proj', '/home/user/proj', '/Users/h/proj']) {
    assert.equal(unsanitized(ws), true, ws)
  }
  assert.equal(unsanitized('<workspaceDir>'), false, '占位符不该报')
  assert.equal(unsanitized('workspaces/abc'), false, '相对工作区不该报')
  const sanitized = checkItem({ ...base, sanitized: true, workspace: { workspaceDir: '/home/user/proj' } })
  assert.equal(sanitized.some(i => i.code === 'unsanitized'), false, '已脱敏不该报')
})

test('parseArgs 支持 --key=value 且不吞掉后续位置参数', () => {
  const parsed = parseArgs(['doctor', 'items.jsonl', '--report=out/report.md', '--check-workspace'])
  assert.equal(parsed.command, 'doctor')
  assert.deepEqual(parsed.positionals, ['items.jsonl'])
  assert.equal(parsed.flags.report, 'out/report.md')
  assert.equal(parsed.flags['check-workspace'], true)
  const spaced = parseArgs(['export', 'a.jsonl', '--out', 'bench'])
  assert.equal(spaced.flags.out, 'bench')
  // 负数值是 flag 的值，不能被当成下一个 flag 或位置参数
  const negative = parseArgs(['split', 'items.jsonl', '--seed', '-7', '--holdout', '0.2'])
  assert.equal(negative.flags.seed, '-7')
  assert.equal(negative.flags.holdout, '0.2')
  assert.deepEqual(negative.positionals, ['items.jsonl'])
})

test('stats 命令输出按接受状态拆分，不重复报需求与 item', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-stats-'))
  try {
    const session = makeSession()
    const lines = [session.header, ...session.events].map(entry => JSON.stringify(entry))
    const file = join(root, 'session.jsonl')
    writeFileSync(file, lines.join('\n') + '\n', 'utf8')
    const node = process.execPath
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const result = spawnSync(node, [cli, 'stats', file], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /状态分布：accepted \d+ \/ corrected \d+ \/ implicit \d+ \/ unresolved \d+/u)
    assert.match(result.stdout, /需求\/item \d+/u)
    assert.doesNotMatch(result.stdout, /产出 item/u, '不该再重复报一次相同的 item 数')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('card 命令按 item 实际标志判断脱敏状态，不依赖 --sanitized', async () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-card-auto-'))
  try {
    const node = process.execPath
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const items = [
      { id: 'c1', prompt: '把图表放大并去掉多余空白区域。', rubric: ['图表放大'], sanitized: true },
      { id: 'c2', prompt: '优化首页缓存命中逻辑并修复 bug。', rubric: ['缓存命中'], sanitized: true },
    ]
    const input = join(root, 'items.jsonl')
    writeFileSync(input, items.map(i => JSON.stringify(i)).join('\n') + '\n', 'utf8')
    const card = join(root, 'CARD.md')
    const r = spawnSync(node, [cli, 'card', input, '--out', card], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    const text = readFileSync(card, 'utf8')
    assert.match(text, /items 已执行脱敏/u)
    assert.doesNotMatch(text, /未脱敏/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('复核 Web 列表把审计与体检发现带给复核者', () => {
  const item = {
    id: 'web-1',
    prompt: '修复首页加载缓慢的 bug，优化缓存命中逻辑。',
    rubric: ['图表放大到占主要区域', '交付说明必须标明 v1.5.31'],
    rubricRules: ['图表放大', '定版本'],
    context: [],
    rubricAudit: { dropped: [1], notes: '版本号无依据' },
    rubricOriginal: ['图表放大到占主要区域', '交付说明必须标明 v1.5.31'],
    trajectory: { steps: [] },
  }
  const view = summarize(item)
  assert.deepEqual(view.rubricAudit.dropped, [1])
  assert.equal(view.rubricOriginal.length, 2)
  assert.ok(view.doctorIssues.some(s => s.includes('version-drift')))
})

test('doctor 标出疑似粘贴整篇文档的超长 prompt', () => {
  const long = '做一个数据看板，支持按类别筛选并导出 CSV。'.repeat(200)
  assert.ok(checkItem({ id: 'long-1', prompt: long, rubric: ['能按类别筛选'] }).some(i => i.code === 'long-prompt'))
  const normal = checkItem({ id: 'ok-1', prompt: '把图表放大并去掉旁边的空白区域。', rubric: ['图表放大'] })
  assert.ok(!normal.some(i => i.code === 'long-prompt'))
})

test('doctor 检出评测器会拒绝的 id 冲突与不可用题目', () => {
  assert.equal(caseSegment('a b/c'), 'a-b-c')
  assert.equal(caseSegment('---'), 'case')
  const good = {
    id: 'ok-1',
    prompt: '一个足够长的、可以独立理解的需求描述，用来验证体检通过。',
    rubric: ['验收条目一', '验收条目二'],
    expectedTool: 'edit',
    verifier: { check: 'npm test' },
    source: { cwd: 'D:\\demo' },
    sanitized: true,
  }
  const clean = doctor([good])
  assert.equal(clean.ok, true)
  assert.equal(clean.errors.length, 0)

  const bad = doctor([
    { ...good, id: 'a b' },
    { ...good, id: 'a/b' },
    { ...good, id: '短', prompt: 'x', rubric: [], expectedTool: null, verifier: {}, sanitized: false },
  ])
  assert.equal(bad.ok, false)
  assert.ok(bad.errors.some(i => i.code === 'segment-collision'))
  assert.ok(bad.errors.some(i => i.code === 'short-prompt'))
  assert.ok(bad.warnings.some(i => i.code === 'empty-rubric'))
  assert.ok(bad.warnings.some(i => i.code === 'no-grading'))
  assert.match(doctorReport(bad, { items: [] }), /有问题需要先修复/u)

  // 报告的可脚本化评分必须和 checkItem 同标准：从轨迹推导工具名、归一化 check
  const step = tools => ({ tools })
  const call = (name, argumentsPreview = '') => ({ name, argumentsPreview })
  const derived = { ...good, id: 'derived', expectedTool: undefined, verifier: {}, trajectory: { steps: [step([call('edit')])] } }
  const suppressed = { ...good, id: 'suppressed', expectedTool: null, verifier: {}, trajectory: { steps: [step([call('edit')])] } }
  const gradedReport = doctorReport(doctor([]), { items: [derived, suppressed] })
  assert.match(gradedReport, /可脚本化评分：1\/2/u, '轨迹里的写工具应推导为可评分，显式 null 不计')

  // 评测器按大小写不敏感比较 segment；仅大小写不同的 id 也会被拒
  const caseOnly = doctor([{ ...good, id: 'Case-Alpha' }, { ...good, id: 'case-alpha' }])
  assert.equal(caseOnly.ok, false)
  assert.ok(caseOnly.errors.some(i => i.code === 'segment-collision'))

  // 极短 prompt 即使其他信号很好也不能进测评集
  const terse = scoreItem({ ...good, prompt: '可以了', verifier: { status: 'accepted', accepted: true } })
  assert.ok(terse.score <= 40)
  // 人工满分也不能把短 prompt 抬过上限
  const terseRated = scoreItem({
    ...good, prompt: '可以了', verifier: { status: 'accepted', accepted: true }, review: { score: 100 },
  })
  assert.ok(terseRated.score <= 40, `${terseRated.score} 不应超过 40`)

  // 强制降分/人工评分这类调整要在淘汰明细里可见，不能只显示「低于阈值」
  const report = curateItems([
    { ...good, id: 'shorty', prompt: '太短', verifier: { status: 'accepted' } },
    { ...good, id: 'scored', prompt: '优化首页加载速度修复缓存 bug 并补充回归测试', review: { score: 10 } },
  ], { minScore: 65, dedup: false }).report
  assert.match(report, /强制降到 40/u)
  assert.match(report, /人工评分 10/u)
})

test('内容寻址打包让重复文件走硬链接，内容仍可读', async () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-bundle-'))
  try {
    const a = join(root, 'a')
    const b = join(root, 'b')
    const blobs = join(root, 'blobs')
    mkdirSync(join(a, 'src'), { recursive: true })
    mkdirSync(join(b, 'src'), { recursive: true })
    writeFileSync(join(a, 'src', 'shared.py'), 'x'.repeat(500), 'utf8')
    writeFileSync(join(b, 'src', 'shared.py'), 'x'.repeat(500), 'utf8')
    writeFileSync(join(a, 'only.txt'), 'a', 'utf8')
    const sa = await bundleWorkspace(a, join(root, 'out-a'), blobs)
    const sb = await bundleWorkspace(b, join(root, 'out-b'), blobs)
    assert.equal(sa.files, 2)
    assert.equal(sa.skippedLinks, 0)
    assert.ok(sa.deduped >= 1)
    // 软链不跟随，但要计数报出来，不能静默丢文件
    let linkCreated = false
    try {
      symlinkSync(join(a, 'only.txt'), join(a, 'link.txt'))
      linkCreated = lstatSync(join(a, 'link.txt')).isSymbolicLink()
    } catch { /* 某些环境不允许建软链 */ }
    if (linkCreated) {
      const withLink = await bundleWorkspace(a, join(root, 'out-link'), blobs)
      assert.equal(withLink.skippedLinks, 1)
      assert.equal(existsSync(join(root, 'out-link', 'link.txt')), false)
    }
    assert.ok(sb.deduped >= 1)
    assert.equal(readFileSync(join(root, 'out-b', 'src', 'shared.py'), 'utf8'), 'x'.repeat(500))
    const blobCount = readdirSync(blobs).reduce(
      (sum, dir) => sum + readdirSync(join(blobs, dir)).length, 0)
    assert.equal(blobCount, 2, '共享内容只存两份（shared.py + only.txt）')
    // 成品工作区不能与用户源仓库共享 inode：写成品不得改坏原项目
    writeFileSync(join(root, 'out-a', 'only.txt'), 'MUTATED', 'utf8')
    assert.equal(readFileSync(join(a, 'only.txt'), 'utf8'), 'a', '写成品工作区不应改动源文件')
    assert.ok(await workspaceSize(a) > 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('bundle 打包失败的工作区路径不会泄进导出的 YAML', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-bundle-fail-'))
  try {
    const itemsFile = join(root, 'items.jsonl')
    const out = join(root, 'out')
    const item = {
      id: 'broken1',
      prompt: '修复缓存 bug 并优化首页加载速度',
      rubric: ['命中缓存'],
      verifier: { status: 'accepted' },
      gold: { permanentPaths: [] },
      warnings: [],
      trajectory: { steps: [] },
      workspace: { workspaceDir: 'Z:\\missing\\workspace-xyz', snapshotFile: 'Z:\\missing\\snap.zstd' },
    }
    writeFileSync(itemsFile, JSON.stringify(item) + '\n', 'utf8')
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const result = spawnSync(process.execPath, [cli, 'export', itemsFile, '--out', out, '--bundle'], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    const yaml = readFileSync(join(out, 'benchmark.yaml'), 'utf8').replace(/\\\\/gu, '\\')
    assert.doesNotMatch(yaml, /Z:\\missing/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('bundle 工作区目录名与 doctor 归一化一致，避免 a_b / "a b" 相互覆盖', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-bundle-name-'))
  try {
    const wsA = join(root, 'ws-a')
    const wsB = join(root, 'ws-b')
    mkdirSync(wsA, { recursive: true })
    mkdirSync(wsB, { recursive: true })
    writeFileSync(join(wsA, 'marker.txt'), 'FROM_A', 'utf8')
    writeFileSync(join(wsB, 'marker.txt'), 'FROM_B', 'utf8')
    const item = id => ({
      id,
      prompt: '修复缓存 bug 并优化首页加载速度',
      rubric: ['命中缓存'],
      verifier: { status: 'accepted' },
      gold: { permanentPaths: [] },
      warnings: [],
      trajectory: { steps: [] },
      workspace: { workspaceDir: id === 'a_b' ? wsA : wsB },
    })
    const itemsFile = join(root, 'items.jsonl')
    writeFileSync(itemsFile, [item('a_b'), item('a b')].map(i => JSON.stringify(i)).join('\n') + '\n', 'utf8')
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const out = join(root, 'out')
    const result = spawnSync(process.execPath, [cli, 'export', itemsFile, '--out', out, '--bundle'], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    // 旧的 `_` 替换规则会让两者都落到 workspaces/a_b，后者覆盖前者
    assert.equal(readFileSync(join(out, 'workspaces', 'a_b', 'marker.txt'), 'utf8'), 'FROM_A')
    assert.equal(readFileSync(join(out, 'workspaces', 'a-b', 'marker.txt'), 'utf8'), 'FROM_B')
    // 单条 YAML 文件名也不能撞名：两条 must 分别留下 a_b.yaml / a-b.yaml
    assert.match(readFileSync(join(out, 'a_b.yaml'), 'utf8'), /bench-a_b/u)
    assert.match(readFileSync(join(out, 'a-b.yaml'), 'utf8'), /bench-a b/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('materialize 工作区目录名与 doctor 归一化一致，避免 a_b / "a b" 覆盖', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-materialize-name-'))
  try {
    // 造一个最小快照：candidate 文件里放基线内容
    const repo = join(root, 'repo')
    mkdirSync(repo, { recursive: true })
    writeFileSync(join(repo, 'f.txt'), 'base\n', 'utf8')
    const item = {
      id: 'seed', prompt: '优化首页缓存命中逻辑',
      source: { cwd: repo, startTime: 1, endTime: 2 },
      gold: { touchedPaths: ['f.txt'], permanentPaths: [] },
    }
    const { compressed } = makeSnapshot(item, { cwd: repo, sessions: [], edits: [] })
    const snapFile = join(root, 'snap.json.zstd')
    writeFileSync(snapFile, compressed)
    const mkItem = id => ({ ...item, id, workspace: { snapshotFile: snapFile } })
    const itemsFile = join(root, 'items.jsonl')
    writeFileSync(itemsFile, [mkItem('a_b'), mkItem('a b')].map(i => JSON.stringify(i)).join('\n') + '\n', 'utf8')
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const out = join(root, 'workspaces')
    const r = spawnSync(process.execPath, [cli, 'materialize', itemsFile, '--out', out], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    // 两条各自物化到 a_b / a-b，且互不覆盖（都指向不同目录）
    assert.ok(existsSync(join(out, 'a_b', 'f.txt')))
    assert.ok(existsSync(join(out, 'a-b', 'f.txt')))
    const materialized = readFileSync(join(out, 'items.materialized.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    assert.equal(materialized.find(i => i.id === 'a_b').workspace.workspaceDir, join(out, 'a_b'))
    assert.equal(materialized.find(i => i.id === 'a b').workspace.workspaceDir, join(out, 'a-b'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('--no-dedup 的 manifest.bundle 如实报告未去重与实际落盘字节', () => {
  const root = mkdtempSync(join(tmpdir(), 's2b-nodedup-'))
  try {
    const ws = join(root, 'ws')
    mkdirSync(ws, { recursive: true })
    writeFileSync(join(ws, 'file.txt'), 'x'.repeat(2048), 'utf8')
    // --no-dedup 也必须跳过软链，和 dedup 路径一致；Windows 无权限建链时跳过这一半
    let linkCreated = false
    try { symlinkSync(join(ws, 'file.txt'), join(ws, 'linked.txt')); linkCreated = true } catch { /* 权限受限 */ }
    const item = {
      id: 'plain1', prompt: '修复缓存 bug 并优化首页加载速度', rubric: ['命中缓存'],
      verifier: { status: 'accepted' }, warnings: [], trajectory: { steps: [] },
      workspace: { workspaceDir: ws },
    }
    const itemsFile = join(root, 'items.jsonl')
    writeFileSync(itemsFile, JSON.stringify(item) + '\n', 'utf8')
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
    const out = join(root, 'out')
    const result = spawnSync(process.execPath, [cli, 'export', itemsFile, '--out', out, '--bundle', '--no-dedup'], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'))
    assert.equal(manifest.bundle.dedup, false)
    assert.ok(manifest.bundle.storedBytes >= 2048, '未去重时实际落盘字节应计工作区副本')
    assert.ok(manifest.bundle.logicalBytes >= 2048)
    if (linkCreated) assert.equal(existsSync(join(out, 'workspaces', 'plain1', 'linked.txt')), false, '软链不应复制进导出目录')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('benchmark YAML 导出包含 rubric 与 workspace', () => {
  const item = buildItems(makeSession())[0]
  const yaml = itemsToBenchmarkYaml([item], { name: 'demo' })
  assert.match(yaml, /name: "demo"/)
  assert.match(yaml, /【验收标准】/)
  assert.match(yaml, /workspace: "D:\/work"/)
  assert.match(yaml, /check: "python -m pytest tests\/ -q"/)
})

test('导出的 benchmark YAML 结构自洽，不依赖外部 parser', () => {
  // 项目不依赖任何评测器；这里直接校验自己生成的 YAML 骨架：
  // 顶层字段、case 数量/顺序、每个 case 的 prompt 块与 workspace。
  const first = buildItems(makeSession())[0]
  const items = [first, { ...first, id: `${first.id}-second`, source: { ...first.source } }]
  const yaml = itemsToBenchmarkYaml(items, { name: 'compat-demo' })
  assert.match(yaml, /^name: "compat-demo"$/mu)
  assert.match(yaml, /^cases:$/mu)
  const ids = [...yaml.matchAll(/^  - id: "((?:[^"\\]|\\.)*)"$/gmu)].map(match => JSON.parse(`"${match[1]}"`))
  assert.deepEqual(ids, items.map(item => item.id))
  assert.equal((yaml.match(/^    prompt: \|$/gmu) ?? []).length, items.length)
  assert.equal((yaml.match(/^    workspace: /gmu) ?? []).length, items.length)
  assert.match(yaml, /【验收标准】/u)
})
