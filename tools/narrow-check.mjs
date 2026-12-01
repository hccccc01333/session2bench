/**
 * 验证假设：把 check 收窄到「本轮 after 里出现的测试文件」，假阴性会不会消失。
 * 只在本地跑 pytest，不调用任何 LLM。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const file = process.argv[2]
const rows = readFileSync(file, 'utf8')
  .replace(/^\uFEFF/u, '')
  .split(/\r?\n/u)
  .filter(Boolean)
  .map(line => JSON.parse(line))

const PY = 'python'

for (const item of rows) {
  const dir = item.workspace?.workspaceDir
  const after = item.after ?? {}
  const testFiles = Object.keys(after).filter(p => /(^|\/)test_.*\.py$/u.test(p))
  console.log(`\n=== ${item.id}  after=${Object.keys(after).length}  测试文件=${testFiles.length}`)
  if (!dir || !existsSync(dir) || testFiles.length === 0) {
    console.log('  跳过：无工作区或无 after 测试文件')
    continue
  }
  const backups = new Map()
  try {
    for (const [rel, content] of Object.entries(after)) {
      const target = join(dir, rel)
      const backup = existsSync(target) ? readFileSync(target) : null
      backups.set(rel, backup)
      writeFileSync(target, content)
    }
    let output
    let ok = false
    try {
      output = execFileSync(PY, ['-m', 'pytest', ...testFiles, '-q'], {
        cwd: dir, encoding: 'utf8', timeout: 180_000, stdio: ['ignore', 'pipe', 'pipe'],
      })
      ok = true
    } catch (error) {
      output = `${error.stdout ?? ''}${error.stderr ?? ''}` || error.message
    }
    const tail = String(output).replace(/\r/gu, '').split('\n').filter(Boolean).slice(-4).join(' | ')
    console.log(`  收窄后: ${ok ? 'PASS ✔' : 'FAIL ✘'}  ${tail.slice(0, 220)}`)
  } finally {
    for (const [rel, backup] of backups) {
      const target = join(dir, rel)
      if (backup === null) rmSync(target, { force: true })
      else writeFileSync(target, backup)
    }
  }
}
