/**
 * 池子探测（不花 API）：逐会话 build，只留精简摘要，量出四条判据的候选规模。
 * 完整 item 立即丢弃，避免全量 build 时的 V8 堆溢出。
 */
import { writeFileSync } from 'node:fs'
import { basename } from 'node:path'
import { findSessionFiles, readSession } from '../src/session.js'
import { buildItems } from '../src/items.js'

const root = process.argv[2]
const out = process.argv[3] ?? 'pool-slim.jsonl'

/** 模拟 extractGraderPaths：从 check 里抓出被引用的测试文件路径。 */
function graderPaths(check) {
  if (!check) return []
  const found = []
  for (const token of String(check).split(/\s+/u)) {
    const clean = token.replace(/^['"`&]+|['"`;,]+$/gu, '')
    if (!/[\\/]/u.test(clean)) continue
    if (!/\.(?:py|js|mjs|cjs|ts|rs|go|java)$/iu.test(clean)) continue
    if (!/test|spec/iu.test(clean)) continue
    found.push(clean.replace(/\\/gu, '/').replace(/^\.\//u, ''))
  }
  return found
}

const files = await findSessionFiles(root)
console.log(`发现 ${files.length} 个会话文件`)

const slim = []
const failures = []
let done = 0
for (const file of files) {
  done += 1
  if (done % 100 === 0) console.log(`  ${done}/${files.length} …`)
  try {
    const session = await readSession(file)
    const items = buildItems(session, {})
    for (const item of items) {
      const goldPaths = (item.gold?.files ?? []).map(f => String(f.path ?? '').replace(/\\/gu, '/'))
      const check = item.verifier?.check ?? null
      const gp = graderPaths(check)
      const hit = gp.filter(p => goldPaths.some(g => g === p || g.endsWith('/' + p) || p.endsWith('/' + g)))
      slim.push({
        id: item.id,
        session: basename(file),
        cwd: item.source?.cwd ?? '',
        turn: item.source?.turn ?? null,
        accepted: Boolean(item.verifier?.accepted),
        status: item.verifier?.status ?? null,
        check,
        graderPaths: gp,
        graderHitInGold: hit,
        rubricN: (item.rubric ?? []).length,
        rulesN: (item.rubricRules ?? []).length,
        hasAfter: Boolean(item.after && Object.keys(item.after).length),
        goldFiles: goldPaths.length,
        toolCalls: item.trajectory?.toolCallCount ?? 0,
      })
    }
  } catch (error) {
    failures.push(`${file}: ${error.message}`)
  }
}

writeFileSync(out, slim.map(x => JSON.stringify(x)).join('\n') + '\n')

const withCheck = slim.filter(x => x.check)
const highSignal = slim.filter(x => x.graderHitInGold.length > 0)
const accepted = slim.filter(x => x.accepted)
console.log('\n===== 汇总 =====')
console.log(`会话文件        ${files.length}（失败 ${failures.length}）`)
console.log(`item 总数       ${slim.length}`)
console.log(`带接受信号      ${accepted.length}`)
console.log(`带 check        ${withCheck.length}`)
console.log(`高信号(测试文件在 gold 里) ${highSignal.length}`)
console.log(`  其中带接受信号 ${highSignal.filter(x => x.accepted).length}`)
console.log(`有 after 快照   ${slim.filter(x => x.hasAfter).length}`)
if (failures.length) console.log(`\n前 5 个失败：\n` + failures.slice(0, 5).map(f => '  ' + f).join('\n'))
