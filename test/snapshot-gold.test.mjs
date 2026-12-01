import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildGoldAfterSnapshot, readSnapshot } from '../src/snapshot.js'

function makeItem(files, overrides = {}) {
  return {
    id: 'item-gold',
    source: { cwd: '/fake/project' },
    gold: { files },
    ...overrides,
  }
}

function decode(compressed) {
  // 走 readSnapshot 的同一路径：写临时文件再读，验证 zstd 产物可被现有流程消费。
  const dir = mkdtempSync(join(tmpdir(), 'gold-snap-'))
  const file = join(dir, 'snap.json.zstd')
  writeFileSync(file, compressed)
  try {
    return readSnapshot(file)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('从 gold.files 构造 before/after：edit 用 oldPreview，write 用空基线', () => {
  const item = makeItem([
    { path: 'a.py', op: 'edit', contentPreview: 'new A', contentLength: 5, oldPreview: 'old A' },
    { path: 'tests/test_a.py', op: 'write', contentPreview: 'assert 1', contentLength: 8, oldPreview: '' },
  ])
  const { payload } = buildGoldAfterSnapshot(item)
  assert.equal(payload.after['a.py'], 'new A')
  assert.equal(payload.before['a.py'], 'old A')
  assert.equal(payload.after['tests/test_a.py'], 'assert 1')
  assert.equal(payload.before['tests/test_a.py'], '')
  assert.equal(payload.source, 'gold.files')
  assert.deepEqual(payload.changedPaths.sort(), ['a.py', 'tests/test_a.py'])
})

test('内容不完整的条目被跳过并告警，不影响其他文件', () => {
  const item = makeItem([
    { path: 'good.py', op: 'edit', contentPreview: 'ok', contentLength: 2, oldPreview: '' },
    { path: 'bad.py', op: 'edit', contentPreview: 'trunc', contentLength: 100, oldPreview: 'x' },
  ])
  const { payload, warnings } = buildGoldAfterSnapshot(item)
  assert.equal(payload.after['good.py'], 'ok')
  assert.equal(payload.after['bad.py'], undefined)
  assert.equal(payload.skippedFiles, 1)
  assert.ok(warnings.some(w => w.includes('bad.py') && w.includes('不完整')))
})

test('temporary 与可疑路径被排除', () => {
  const item = makeItem([
    { path: 'tmp_probe.py', op: 'write', contentPreview: 'x', contentLength: 1, temporary: true },
    { path: '../escape.py', op: 'write', contentPreview: 'x', contentLength: 1 },
    { path: 'keep.py', op: 'write', contentPreview: 'y', contentLength: 1 },
  ])
  const { payload, warnings } = buildGoldAfterSnapshot(item)
  assert.deepEqual(Object.keys(payload.after), ['keep.py'])
  assert.ok(warnings.some(w => w.includes('escape.py')))
})

test('没有 gold.files 时 after 为空并告警', () => {
  const { payload, warnings } = buildGoldAfterSnapshot(makeItem([]))
  assert.deepEqual(payload.after, {})
  assert.ok(warnings.some(w => w.includes('没有可用的完整文件内容')))
})

test('baseCommit / cwd 透传到 payload，供 materialize 使用', () => {
  const item = makeItem([{ path: 'a.py', op: 'edit', contentPreview: 'new', contentLength: 3, oldPreview: 'old' }])
  const { payload } = buildGoldAfterSnapshot(item, { baseCommit: 'abc123', baseCommitTime: 123 })
  assert.equal(payload.baseCommit, 'abc123')
  assert.equal(payload.baseCommitTime, 123)
  assert.equal(payload.cwd, '/fake/project')
})

test('压缩产物可被 readSnapshot 正常解压', () => {
  const item = makeItem([{ path: 'a.py', op: 'edit', contentPreview: 'new', contentLength: 3, oldPreview: 'old' }])
  const { compressed } = buildGoldAfterSnapshot(item)
  const payload = decode(compressed)
  assert.equal(payload.after['a.py'], 'new')
  assert.equal(payload.itemId, 'item-gold')
})
