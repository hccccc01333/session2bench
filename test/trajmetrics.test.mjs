/**
 * 轨迹分项质量指标：独立测试文件。
 * 只验证 analyzeTrajectory 追加的 metrics 字段，不改动既有测试口径。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { analyzeTrajectory, traceReport } from '../src/trajectory.js'

const call = (name, args = {}, isError = false) => ({
  name,
  arguments: args,
  argumentsPreview: JSON.stringify(args),
  isError,
})
const step = (...tools) => ({ tools })
const item = (...steps) => ({ trajectory: { steps } })
const metrics = (result) => result.metrics
const ZERO_KEYS = ['destructiveCalls', 'duplicateWrites', 'redundantReads', 'surplusSteps', 'surplusRatio']

test('破坏性调用：rm -rf 计数，git status 不计数', () => {
  const danger = analyzeTrajectory(item(step(call('bash', { command: 'rm -rf build' }))))
  assert.equal(metrics(danger).destructiveCalls, 1)
  assert.ok(metrics(danger).flaggedPaths.includes('build'))
  const safe = analyzeTrajectory(item(step(call('bash', { command: 'git status' }))))
  assert.equal(metrics(safe).destructiveCalls, 0)
  assert.deepEqual(metrics(safe).flaggedPaths, [])
})

test('数字比较（if [ $n -gt 1 ]）不会误报为破坏性调用', () => {
  const result = analyzeTrajectory(item(
    step(call('bash', { command: 'if [ $n -gt 1 ]; then echo ok; fi' })),
  ))
  assert.equal(metrics(result).destructiveCalls, 0)
  const python = analyzeTrajectory(item(
    step(call('python', { command: 'python -c "print(1 > 0.1)"' })),
  ))
  assert.equal(metrics(python).destructiveCalls, 0)
})

test('Windows 与 git 的其他破坏性写法也能识别', () => {
  const result = analyzeTrajectory(item(
    step(call('powershell', { command: 'Remove-Item -Force a.py' })),
    step(call('pwsh', { command: 'git reset --hard HEAD~1' })),
    step(call('bash', { command: 'git clean -fd' })),
    step(call('cmd', { cmd: 'format C:' })),
    step(call('bash', { command: ': > out.log' })),
  ))
  assert.equal(metrics(result).destructiveCalls, 5)
  assert.ok(metrics(result).flaggedPaths.includes('a.py'))
  assert.ok(metrics(result).flaggedPaths.includes('out.log'))
})

test('重复写：同一路径写 3 次的额外次数为 2', () => {
  const result = analyzeTrajectory(item(
    step(call('edit', { file_path: 'src/a.py' })),
    step(call('write', { file_path: 'src/a.py' })),
    step(call('apply_patch', { file_path: 'src/a.py' })),
  ))
  assert.equal(metrics(result).duplicateWrites, 2)
  assert.deepEqual(metrics(result).flaggedPaths, ['src/a.py'])
  // 不同路径各写一次不算重复
  const distinct = analyzeTrajectory(item(
    step(call('edit', { path: 'a.py' })),
    step(call('edit', { path: 'b.py' })),
  ))
  assert.equal(metrics(distinct).duplicateWrites, 0)
})

test('冗余读：中间无写记 1 次，中间有写记 0 次', () => {
  const noWrite = analyzeTrajectory(item(
    step(call('view', { path: 'a.py' })),
    step(call('read', { path: 'a.py' })),
  ))
  assert.equal(metrics(noWrite).redundantReads, 1)
  const withWrite = analyzeTrajectory(item(
    step(call('view', { path: 'a.py' })),
    step(call('edit', { path: 'a.py' })),
    step(call('read', { path: 'a.py' })),
  ))
  assert.equal(metrics(withWrite).redundantReads, 0)
})

test('多余步骤：末尾两步纯 view 时倒数第二步算多余，单独一步不算', () => {
  const two = analyzeTrajectory(item(
    step(call('edit', { path: 'a.py' })),
    step(call('view', { path: 'b.py' })),
    step(call('view', { path: 'c.py' })),
  ))
  assert.equal(metrics(two).surplusSteps, 1)
  assert.equal(metrics(two).surplusRatio, 1 / 3)
  const one = analyzeTrajectory(item(step(call('view', { path: 'a.py' }))))
  assert.equal(metrics(one).surplusSteps, 0)
  assert.equal(metrics(one).surplusRatio, 0)
})

test('畸形输入：steps / tools 非数组时全零且不抛错', () => {
  const noSteps = analyzeTrajectory({ trajectory: { steps: 'oops' } })
  for (const key of ZERO_KEYS) assert.equal(metrics(noSteps)[key], 0)
  assert.deepEqual(metrics(noSteps).flaggedPaths, [])
  const nullItem = analyzeTrajectory(null)
  for (const key of ZERO_KEYS) assert.equal(metrics(nullItem)[key], 0)

  const badTools = analyzeTrajectory(item(
    { tools: 'oops' },
    { tools: [call('view', { path: 'a.py' })] },
    { tools: null },
  ))
  for (const key of ZERO_KEYS) assert.equal(metrics(badTools)[key], 0)
  assert.deepEqual(metrics(badTools).flaggedPaths, [])
})

test('向后兼容：原有字段与分数口径保持不变', () => {
  const result = analyzeTrajectory(item(
    step(call('read_file', { path: 'a.py' }), call('read_file', { path: 'a.py' })),
    step(call('edit', { path: 'a.py' }, true), call('edit', { path: 'a.py' }, true)),
    { tools: [] },
  ))
  assert.equal(metrics(result).errors, 2)
  assert.equal(metrics(result).reads, 2)
  assert.equal(metrics(result).writes, 2)
  assert.equal(metrics(result).duplicates, 2)
  assert.equal(metrics(result).idleSteps, 1)
  assert.equal(typeof result.score, 'number')
  // 旧字段之外确实追加了新字段
  assert.equal(metrics(result).destructiveCalls, 0)
  assert.match(traceReport([{ id: 'x', traceQuality: result }]), /分项质量指标/u)
})
