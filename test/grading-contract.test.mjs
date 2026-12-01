import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { validateItems, validationReport, runCheck } from '../src/validate.js'
import { withGoldWorkspaces, isSafeRelativePath, applyGold } from '../src/goldworkspace.js'

function makeWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), 'contract-ws-'))
  writeFileSync(join(dir, 'state.txt'), 'initial', 'utf8')
  return dir
}

/** 一个 check：只有当 state.txt 变成 'done' 时才通过。 */
const CHECK = "node -e \"const fs=require('fs'); if(fs.readFileSync('state.txt','utf8').trim()!=='done') process.exit(1)\""

test('goldworkspace 准备初始与 gold 两份副本，源工作区只读', async () => {
  const ws = makeWorkspace()
  try {
    await withGoldWorkspaces(ws, { 'state.txt': 'done' }, async ({ initialDir, goldDir }) => {
      assert.equal(runCheck(CHECK, { cwd: initialDir }).status, 'fail')
      assert.equal(runCheck(CHECK, { cwd: goldDir }).status, 'pass')
    })
    // 源目录仍是 initial，没有被 gold 污染
    assert.equal(runCheck(CHECK, { cwd: ws }).status, 'fail')
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('validateItems 在 gold 态跑 check：标准答案通过则 check pass，初始态记为 fail', async () => {
  const ws = makeWorkspace()
  try {
    const item = {
      id: 'gold-1', prompt: '把状态改成 done', rubric: ['state.txt 为 done'],
      verifier: { check: CHECK },
      workspace: { workspaceDir: ws },
      after: { 'state.txt': 'done' },
    }
    const [result] = await validateItems([item], { runChecks: true, runJudge: false, concurrency: 1 })
    assert.equal(result.validation.check.status, 'pass', 'gold 态应通过')
    assert.equal(result.validation.checkInitial.status, 'fail', '初始态应失败')
    assert.equal(result.validation.checkBasis, 'gold-copy')
    // 源工作区未被改动
    assert.equal(runCheck(CHECK, { cwd: ws }).status, 'fail')
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('gold 状态不满足 check 时判 fail，暴露题目不可解', async () => {
  const ws = makeWorkspace()
  try {
    const item = {
      id: 'bad-gold', prompt: '需求', rubric: ['r'],
      verifier: { check: CHECK },
      workspace: { workspaceDir: ws },
      after: { 'other.txt': 'x' }, // 忘了改 state.txt
    }
    const [result] = await validateItems([item], { runChecks: true, runJudge: false })
    assert.equal(result.validation.check.status, 'fail')
    assert.equal(result.validation.checkBasis, 'gold-copy')
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('初始就 pass 的题目标记为可区分性失败（checkInitial pass）', async () => {
  const ws = makeWorkspace()
  writeFileSync(join(ws, 'state.txt'), 'done', 'utf8')
  try {
    const item = {
      id: 'fp', prompt: '需求', rubric: ['r'],
      verifier: { check: CHECK },
      workspace: { workspaceDir: ws },
      after: { 'state.txt': 'done' },
    }
    const [result] = await validateItems([item], { runChecks: true, runJudge: false })
    assert.equal(result.validation.check.status, 'pass')
    assert.equal(result.validation.checkInitial.status, 'pass', '初始就通过，无区分度')
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('缺 after 时降级为直接跑，checkBasis=direct 且区分度记 skipped', async () => {
  const ws = makeWorkspace()
  try {
    const item = {
      id: 'legacy', prompt: '需求', rubric: ['r'],
      verifier: { check: CHECK }, workspace: { workspaceDir: ws },
    }
    const [result] = await validateItems([item], { runChecks: true, runJudge: false })
    assert.equal(result.validation.checkBasis, 'direct')
    assert.equal(result.validation.check.status, 'fail')
    assert.equal(result.validation.checkInitial.status, 'skipped')
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('路径穿越的 gold.after 在 validate 中判 error，不静默通过', async () => {
  const ws = makeWorkspace()
  try {
    const item = {
      id: 'evil', prompt: '需求', rubric: ['r'],
      verifier: { check: CHECK }, workspace: { workspaceDir: ws },
      after: { '../evil.txt': 'pwned' },
    }
    const [result] = await validateItems([item], { runChecks: true, runJudge: false })
    assert.equal(result.validation.check.status, 'error')
    assert.match(result.validation.check.reason, /路径|gold/u)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('validationReport 说明 gold 口径并统计可区分条目', () => {
  const items = [
    { id: 'a', validation: { check: { status: 'pass' }, checkInitial: { status: 'fail' }, checkBasis: 'gold-copy' } },
    { id: 'b', validation: { check: { status: 'pass' }, checkInitial: { status: 'pass' }, checkBasis: 'gold-copy' } },
    { id: 'c', validation: { check: { status: 'fail' }, checkInitial: { status: 'fail' }, checkBasis: 'direct' } },
  ]
  const report = validationReport(items)
  assert.match(report, /判分口径与区分度/u)
  assert.match(report, /gold 工作区/u)
  assert.match(report, /初始 fail \+ gold pass/u)
  assert.match(report, /1\/2/u, '只有 a 是可区分的')
})

test('isSafeRelativePath 与 applyGold 拒绝危险路径', async () => {
  const ws = makeWorkspace()
  try {
    assert.equal(isSafeRelativePath('a.txt', ws), true)
    assert.equal(isSafeRelativePath('../evil.txt', ws), false)
    assert.equal(isSafeRelativePath('/tmp/evil.txt', ws), false)
    assert.equal(isSafeRelativePath('C:\\evil.txt', ws), false)
    const res = await applyGold({ 'ok.txt': 'x', '../bad.txt': 'y' }, ws)
    assert.equal(res.ok, false)
    assert.match(res.reason, /路径/u)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})
