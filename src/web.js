/**
 * 本地 Web 复核服务。只监听 127.0.0.1，不接受任意文件路径参数，防止被当成文件读取代理。
 */

import { createServer } from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, extname, join } from 'node:path'
import { applyReview } from './review.js'
import { itemsToBenchmarkYaml } from './yaml.js'
import { checkItem } from './doctor.js'
import { sanitizeItem } from './dataset.js'

const WEB_DIR = fileURLToPath(new URL('../web/', import.meta.url))
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
}

async function readItems(path) {
  const text = await readFile(path, 'utf8')
  const items = text.replace(/^\uFEFF/u, '').split(/\r?\n/u).filter(line => line.trim()).map((line, index) => {
    let parsed
    try {
      parsed = JSON.parse(line)
    } catch (error) {
      throw new Error(`${path}:${index + 1} 不是合法 JSON：${error.message}`)
    }
    // 和 CLI readItemsFile 同口径：没有 id 的行在复核界面里无法定位、无法保存。
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.id !== 'string' || !parsed.id) {
      throw new Error(`${path}:${index + 1} 缺少非空字符串 id，不能作为 item 处理`)
    }
    return parsed
  })
  if (items.length === 0) throw new Error(`${path} 为空：没有任何 item 可处理`)
  return items
}

/** 列表用的精简视图，避免把完整轨迹发到浏览器。 */
export function summarize(item) {
  return {
    id: item.id,
    prompt: item.prompt ?? '',
    rubric: item.rubric ?? [],
    rubricRules: item.rubricRules ?? [],
    rubricMeta: item.rubricMeta ?? null,
    rubricAudit: item.rubricAudit ?? null,
    rubricOriginal: item.rubricOriginal ?? [],
    doctorIssues: checkItem(item).map(i => `[${i.level}] ${i.code}: ${i.message}`),
    context: item.context ?? [],
    steps: (item.trajectory?.steps ?? []).slice(-8).map(step => ({
      assistant: String(step.assistantPreview ?? '').slice(0, 600),
      tools: (step.tools ?? []).map(call => call.name).filter(Boolean),
    })),
    goldPaths: item.gold?.permanentPaths ?? [],
    warnings: item.warnings ?? [],
    status: item.verifier?.status ?? 'unknown',
    acceptanceMessage: item.verifier?.acceptanceMessage ?? '',
    check: item.validation?.check?.status ?? 'none',
    judge: item.validation?.judge?.status ?? 'none',
    traceScore: item.traceQuality?.score ?? null,
    quality: item.quality ?? null,
    review: item.review ?? null,
  }
}

function json(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

async function readBody(req, limit = 1_000_000) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** 只接受数字或数字串；true/空白串会被 Number() 悄悄转成 1/0，污染人工测分。 */
export function parseReviewScore(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined
  if (typeof value === 'string' && value.trim() === '') return undefined
  const score = Number(value)
  return Number.isFinite(score) ? score : undefined
}

/** 创建复核服务。itemsPath 只读来源，outPath 为回写目标。 */
export function createReviewServer({ itemsPath, outPath }) {
  let items = []
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (url.pathname === '/api/items' && req.method === 'GET') {
        if (!items.length) items = await readItems(itemsPath)
        return json(res, 200, {
          source: itemsPath,
          out: outPath,
          items: items.map(summarize),
        })
      }
      if (url.pathname === '/api/review' && req.method === 'POST') {
        if (!items.length) items = await readItems(itemsPath)
        const body = await readBody(req)
        if (!Array.isArray(body.decisions)) return json(res, 400, { error: 'decisions 必须是数组' })
        const reviews = new Map()
        for (const decision of body.decisions) {
          if (!decision?.id || typeof decision.id !== 'string') continue
          reviews.set(decision.id, {
            id: decision.id,
            decision: ['采纳', '拒绝', '待定'].includes(decision.decision) ? decision.decision : '待定',
            score: parseReviewScore(decision.score),
            prompt: typeof decision.prompt === 'string' ? decision.prompt : undefined,
            rubric: Array.isArray(decision.rubric) ? decision.rubric.filter(line => typeof line === 'string' && line.trim()) : undefined,
          })
        }
        const applied = applyReview(items, reviews)
        items = applied.items
        // 和 CLI 的 writeItemsFile 一致：--out 指向尚不存在的子目录时自动建父目录，
        // 否则第一次复核就会 ENOENT 500。
        await mkdir(dirname(outPath), { recursive: true })
        await writeFile(outPath, items.map(item => JSON.stringify(item)).join('\n') + '\n', 'utf8')
        return json(res, 200, {
          ok: true,
          total: items.length,
          saved: reviews.size,
          updated: applied.stats.updated,
          rejected: applied.stats.rejected,
        })
      }
      if (url.pathname === '/api/export/benchmark' && req.method === 'GET') {
        if (!items.length) items = await readItems(itemsPath)
        // 和 cmdExport 一致：空数据不能导出「cases: 空」的 YAML，评测器会跑 0 条还显示成功。
        if (!items.length) return json(res, 400, { error: '没有可导出的条目' })
        // YAML 是分发出去的成品，先脱敏文本；工作区路径保留以便定位。
        const yamlItems = items.map(item => sanitizeItem(item, { keepWorkspacePaths: true }).item)
        const yaml = itemsToBenchmarkYaml(yamlItems)
        res.writeHead(200, {
          'content-type': 'text/yaml; charset=utf-8',
          'content-disposition': 'attachment; filename="benchmark.yaml"',
          'cache-control': 'no-store',
        })
        return res.end(yaml)
      }
      if (url.pathname === '/api/export/jsonl' && req.method === 'GET') {
        if (!items.length) items = await readItems(itemsPath)
        if (!items.length) return json(res, 400, { error: '没有可导出的条目' })
        // 这是供人下载分享的成品，和 sanitize 命令的默认口径一致：连 workspace
        // 路径一起脱敏。之前直接导出内存里的原始 items，会把本地路径/邮箱/密钥泄出去。
        const body = items.map(item => JSON.stringify(sanitizeItem(item).item)).join('\n') + '\n'
        res.writeHead(200, {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'content-disposition': 'attachment; filename="items.jsonl"',
          'cache-control': 'no-store',
        })
        return res.end(body)
      }
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        const body = await readFile(join(WEB_DIR, 'index.html'))
        res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store' })
        return res.end(body)
      }
      if (req.method === 'GET' && /^\/(?:app\.js|styles\.css)$/u.test(url.pathname)) {
        const name = url.pathname.slice(1)
        const body = await readFile(join(WEB_DIR, name))
        res.writeHead(200, { 'content-type': MIME[extname(name)], 'cache-control': 'no-store' })
        return res.end(body)
      }
      return json(res, 404, { error: 'not found' })
    } catch (error) {
      return json(res, 500, { error: error.message })
    }
  })
}

/** 启动服务，返回.close()。 */
export async function startReviewServer(options) {
  const server = createReviewServer(options)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 8765, '127.0.0.1', resolve)
  })
  return server
}
