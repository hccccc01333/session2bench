/** 合并多个 JSONL，去掉 BOM，按行校验。 */
import { readFileSync, writeFileSync } from 'node:fs'

const out = process.argv[2]
const inputs = process.argv.slice(3)
const lines = []
for (const file of inputs) {
  const text = readFileSync(file, 'utf8').replace(/^\uFEFF/u, '')
  for (const line of text.split(/\r?\n/u)) {
    if (line.trim()) lines.push(line)
  }
}
const rows = lines.map((line, i) => {
  try {
    return JSON.parse(line)
  } catch (error) {
    throw new Error(`${inputs.join(',')} 第 ${i + 1} 行不是合法 JSON: ${error.message}`)
  }
})
writeFileSync(out, rows.map(r => JSON.stringify(r)).join('\n') + '\n')
console.log(`合并 ${rows.length} 条 -> ${out}`)
for (const r of rows) {
  console.log(`  ${(r.id ?? '').padEnd(16)} before=${Object.keys(r.before ?? {}).length} after=${Object.keys(r.after ?? {}).length} base=${String(r.workspace?.baseCommit ?? '').slice(0, 8)} warn=${(r.workspace?.warnings ?? []).length}`)
}
