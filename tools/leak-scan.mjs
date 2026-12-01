/**
 * 发布前泄露扫描：只扫 git 跟踪的文件。
 *
 * 用法：
 *   node tools/leak-scan.mjs                     # 基础规则
 *   node tools/leak-scan.mjs 项目名,用户名,业务词  # 额外把项目名/用户名当关键词
 *
 * 额外关键词从命令行传入，而不是写在本文件里——否则扫描器会把自身的规则
 * 当成命中，既产生假阳性，又把真实项目名留在了仓库里。
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const SELF = 'tools/leak-scan.mjs'
const extra = (process.argv[2] ?? '').split(',').map(item => item.trim()).filter(Boolean)

const files = execFileSync('git', ['ls-files'], { encoding: 'utf8' })
  .split(/\r?\n/u)
  .filter(Boolean)
  .filter(file => file !== SELF)

const key = value => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')

const PATTERNS = [
  ['家目录路径', /C:\\+Users\\+[A-Za-z0-9_.-]+/gu],
  ['盘符路径', /\b[A-Z]:\\+(?:Projects|AI数据分析|caches|Users)\\+[^\s"'`)]{0,60}/gu],
  ['疑似密钥', /\bsk-[A-Za-z0-9]{16,}/gu],
  ['内部凭据名', /(OPENCODE_(?:GO_API_KEY|FAILOVER_KEY_\d|1_API_KEY))/gu],
  ['邮箱', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu],
  ['手机号', /\b1[3-9]\d{9}\b/gu],
  ['内网 IP', /\b(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/gu],
  ['DSH 会话目录', /\.dsh[\\/]sessions/gu],
  ...extra.map(term => [`自定义关键词 ${term}`, new RegExp(key(term), 'gu')]),
]

let total = 0
for (const file of files) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    continue
  }
  if (text.includes('\u0000')) continue // 二进制

  const hits = []
  for (const [label, pattern] of PATTERNS) {
    const matches = text.match(pattern)
    if (!matches) continue
    hits.push({ label, samples: [...new Set(matches)].slice(0, 3) })
  }
  if (hits.length === 0) continue

  total += hits.reduce((sum, hit) => sum + hit.samples.length, 0)
  console.log(`\n${file}`)
  for (const hit of hits) {
    console.log(`  [${hit.label}] ${hit.samples.join(' | ').slice(0, 150)}`)
  }
}
console.log(`\n合计命中 ${total} 处，涉及文件见上。`)
