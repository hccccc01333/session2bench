import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { auditGraders, gradeAuditReport } from '../src/gradeaudit.js'

function makeWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), 'gradeaudit-ws-'))
  writeFileSync(join(dir, 'answer.txt'), 'old', 'utf8')
  return dir
}

function makeItem(workspaceDir, overrides = {}) {
  return {
    id: 'item-1',
    verifier: { status: 'accepted', check: 'node -e "process.exit(0)"' },
    workspace: { workspaceDir },
    gold: { after: { 'answer.txt': 'new' } },
    ...overrides,
  }
}

/** 注入的 check：直接读当前 cwd 里的文件，以此区分初始副本和 gold 副本。 */
function stateCheck(_check, { cwd }) {
  const value = readFileSync(join(cwd, 'answer.txt'), 'utf8')
  return value === 'new'
    ? { status: 'pass', exitCode: 0, output: '' }
    : { status: 'fail', exitCode: 1, output: 'answer.txt 仍是 old' }
}

function scanFor(dir, name) {
  const found = []
  const walk = current => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.name === name) found.push(full)
      if (entry.isDirectory()) walk(full)
    }
  }
  if (existsSync(dir)) walk(dir)
  return found
}

test('初始 fail + gold pass 判为 reliable，且不改动源工作区', async () => {
  const ws = makeWorkspace()
  try {
    const records = await auditGraders([makeItem(ws)], { runCheckFn: stateCheck })
    assert.equal(records.length, 1)
    assert.equal(records[0].verdict, 'reliable')
    assert.equal(records[0].initial.status, 'fail')
    assert.equal(records[0].initial.exitCode, 1)
    assert.equal(records[0].gold.status, 'pass')
    assert.equal(records[0].gold.exitCode, 0)
    assert.equal(records[0].reason, '')
    // 原始工作区不能被 gold 写入污染，也不能残留审计产生的文件
    assert.equal(readFileSync(join(ws, 'answer.txt'), 'utf8'), 'old')
    assert.deepEqual(readdirSync(ws), ['answer.txt'])
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('初始 pass 判为 false-positive', async () => {
  const ws = makeWorkspace()
  try {
    const records = await auditGraders([makeItem(ws)], {
      runCheckFn: () => ({ status: 'pass', exitCode: 0, output: '' }),
    })
    assert.equal(records[0].verdict, 'false-positive')
    assert.match(records[0].reason, /初始工作区/u)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('gold 仍 fail 判为 false-negative', async () => {
  const ws = makeWorkspace()
  try {
    const records = await auditGraders([makeItem(ws)], {
      runCheckFn: () => ({ status: 'fail', exitCode: 3, output: 'nope' }),
    })
    assert.equal(records[0].verdict, 'false-negative')
    assert.equal(records[0].initial.status, 'fail')
    assert.equal(records[0].gold.status, 'fail')
    assert.match(records[0].reason, /仍失败/u)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('缺少 check、工作区或 gold.after 时判 skipped 并给出原因', async () => {
  const ws = makeWorkspace()
  try {
    let called = 0
    const records = await auditGraders([
      makeItem(ws, { verifier: { status: 'accepted' } }),
      makeItem(ws, { gold: undefined }),
      makeItem(join(ws, 'missing-dir')),
    ], {
      runCheckFn: () => { called++; return { status: 'fail', exitCode: 1, output: '' } },
    })
    assert.deepEqual(records.map(record => record.verdict), ['skipped', 'skipped', 'skipped'])
    assert.ok(records.every(record => record.reason && record.reason.length > 0))
    assert.equal(called, 0)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('check 返回 error 或抛异常都记 error，不冒充 fail', async () => {
  const ws = makeWorkspace()
  try {
    const first = await auditGraders([makeItem(ws)], {
      runCheckFn: () => ({ status: 'error', exitCode: null, reason: 'check 执行超时', output: '' }),
    })
    assert.equal(first[0].verdict, 'error')
    assert.equal(first[0].initial.status, 'error')
    assert.match(first[0].reason, /超时/u)

    const goldError = await auditGraders([makeItem(ws)], {
      runCheckFn: (_check, { cwd }) => cwd.endsWith('gold')
        ? { status: 'error', exitCode: null, reason: 'gold 侧崩溃' }
        : { status: 'fail', exitCode: 1 },
    })
    assert.equal(goldError[0].verdict, 'error')
    assert.match(goldError[0].reason, /gold 工作区/u)

    const thrown = await auditGraders([makeItem(ws)], {
      runCheckFn: () => { throw new Error('注入失败') },
    })
    assert.equal(thrown[0].verdict, 'error')
    assert.match(thrown[0].reason, /注入失败/u)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('gold.after 路径穿越被拒绝，临时目录外不产生文件', async () => {
  const ws = makeWorkspace()
  const tmpRoot = mkdtempSync(join(tmpdir(), 'gradeaudit-root-'))
  const outside = mkdtempSync(join(tmpdir(), 'gradeaudit-outside-'))
  try {
    const unsafe = makeItem(ws, {
      id: 'evil',
      gold: { after: {
        'answer.txt': 'new',
        '../evil.txt': 'pwned',
        'C:\\evil.txt': 'pwned',
        [join(outside, 'abs.txt')]: 'pwned',
      } },
    })
    let called = 0
    const records = await auditGraders([unsafe], {
      tmpRoot,
      runCheckFn: () => { called++; return { status: 'fail', exitCode: 1, output: '' } },
    })
    assert.equal(records[0].verdict, 'skipped')
    assert.match(records[0].reason, /路径/u)
    assert.equal(called, 0, '路径校验失败时不应执行 check')
    assert.equal(scanFor(tmpRoot, 'evil.txt').length, 0)
    assert.equal(existsSync(join(outside, 'abs.txt')), false)
    // 校验失败也必须清理临时副本
    assert.deepEqual(readdirSync(tmpRoot), [])
  } finally {
    rmSync(ws, { recursive: true, force: true })
    rmSync(tmpRoot, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('报告统计、明细与可靠率正确，空记录有明确说明', () => {
  const records = [
    { id: 'a', check: 'npm test', verdict: 'reliable', reason: '' },
    { id: 'b', check: 'pytest', verdict: 'reliable', reason: '' },
    { id: 'c', check: 'pytest -q', verdict: 'false-positive', reason: '初始已通过' },
    { id: 'd', check: 'go test', verdict: 'false-negative', reason: 'gold 仍失败' },
    { id: 'e', check: '', verdict: 'skipped', reason: '没有 check' },
    { id: 'f', check: 'make test', verdict: 'error', reason: '超时' },
  ]
  const report = gradeAuditReport(records)
  assert.match(report, /总数：6/u)
  assert.match(report, /reliable：2/u)
  assert.match(report, /false-positive：1/u)
  assert.match(report, /false-negative：1/u)
  assert.match(report, /error：1/u)
  assert.match(report, /skipped：1/u)
  assert.match(report, /判分器可靠率 = 2 \/ 4/u)
  assert.match(report, /50\.0%/u)
  assert.ok(report.includes('- c（false-positive）：pytest -q'))
  assert.ok(report.includes('原因：初始已通过'))
  assert.ok(report.includes('- f（error）：make test'))
  assert.match(gradeAuditReport([]), /没有审计记录/u)
})

test('maxItems 限制处理条数且保持输入顺序', async () => {
  const ws = makeWorkspace()
  try {
    const items = ['x', 'y', 'z'].map(id => makeItem(ws, { id }))
    let calls = 0
    const records = await auditGraders(items, {
      maxItems: 2,
      runCheckFn: () => { calls++; return { status: 'fail', exitCode: 1, output: '' } },
    })
    assert.deepEqual(records.map(record => record.id), ['x', 'y'])
    assert.equal(calls, 4, '每条要跑初始和 gold 两次')
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})
