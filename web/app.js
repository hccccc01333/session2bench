const els = {
  summary: document.getElementById('summary'),
  tbody: document.getElementById('items-body'),
  filterForm: document.getElementById('filter-form'),
  q: document.getElementById('q'),
  decisionFilter: document.getElementById('decision-filter'),
  tierFilter: document.getElementById('tier-filter'),
  status: document.getElementById('status'),
  dialog: document.getElementById('edit-dialog'),
  form: document.getElementById('edit-form'),
  dialogId: document.getElementById('dialog-id'),
  score: document.getElementById('score'),
  prompt: document.getElementById('prompt'),
  rubric: document.getElementById('rubric'),
  original: document.getElementById('original'),
  cancel: document.getElementById('cancel-btn'),
  saveNext: document.getElementById('save-next-btn'),
  selectAll: document.getElementById('select-all'),
  selectionCount: document.getElementById('selection-count'),
  bulkAccept: document.getElementById('bulk-accept'),
  bulkReject: document.getElementById('bulk-reject'),
  bulkPending: document.getElementById('bulk-pending'),
  downloadYaml: document.getElementById('download-yaml'),
  downloadJsonl: document.getElementById('download-jsonl'),
  progress: document.getElementById('review-progress'),
  progressText: document.getElementById('progress-text'),
  context: document.getElementById('context'),
  steps: document.getElementById('steps'),
}

const state = { items: [], filtered: [], editing: null, selected: new Set() }

function cell(label, value, className = '') {
  const td = document.createElement('td')
  td.dataset.label = label
  if (className) td.className = className
  td.textContent = value
  return td
}

function render() {
  const fragment = document.createDocumentFragment()
  els.tbody.replaceChildren()
  for (const item of state.filtered) {
    const tr = document.createElement('tr')

    const selectTd = cell('选择', '')
    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    checkbox.className = 'row-checkbox'
    checkbox.checked = state.selected.has(item.id)
    checkbox.setAttribute('aria-label', `选择条目 ${item.id}`)
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) state.selected.add(item.id)
      else state.selected.delete(item.id)
      updateSelectionUI()
    })
    selectTd.append(checkbox)
    tr.append(selectTd)

    const rowHeader = document.createElement('th')
    rowHeader.scope = 'row'
    rowHeader.className = 'mono'
    rowHeader.textContent = item.id
    tr.append(rowHeader)

    tr.append(cell('需求', item.prompt.length > 160 ? `${item.prompt.slice(0, 160)}…` : item.prompt, 'prompt-cell'))

    const quality = item.quality
    tr.append(cell('质量', quality ? `${quality.score} / ${quality.tier}` : '—', quality ? `tier tier-${quality.tier}` : ''))

    const statusText = `${item.status}${item.review?.decision ? ` · ${item.review.decision}` : ''}`
    tr.append(cell('状态', statusText))

    const checks = [`check ${item.check}`, `judge ${item.judge}`]
    if (item.traceScore !== null) checks.push(`轨迹 ${item.traceScore}`)
    tr.append(cell('验证', checks.join(' · ')))

    tr.append(cell('决策', item.review?.decision ?? '待定'))

    const actionTd = cell('操作', '')
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = '编辑'
    button.setAttribute('aria-label', `复核条目 ${item.id}`)
    button.addEventListener('click', () => openDialog(item))
    actionTd.append(button)
    tr.append(actionTd)

    fragment.append(tr)
  }
  els.tbody.append(fragment)
  const reviewed = state.items.filter(item => item.review?.decision && item.review.decision !== '待定').length
  els.summary.textContent = `共 ${state.items.length} 条，显示 ${state.filtered.length} 条，已决策 ${reviewed} 条。`
  els.progress.max = state.items.length
  els.progress.value = reviewed
  els.progressText.textContent = `${reviewed}/${state.items.length}`
  updateSelectionUI()
}

function updateSelectionUI() {
  const count = state.selected.size
  els.selectionCount.textContent = count ? `已选择 ${count} 条` : '未选择条目'
  const visible = state.filtered
  const selectedVisible = visible.filter(item => state.selected.has(item.id)).length
  els.selectAll.checked = visible.length > 0 && selectedVisible === visible.length
  els.selectAll.indeterminate = selectedVisible > 0 && selectedVisible < visible.length
}

function applyFilter() {
  const q = els.q.value.trim().toLocaleLowerCase()
  const decision = els.decisionFilter.value
  const tier = els.tierFilter.value
  state.filtered = state.items.filter(item => {
    if (decision !== 'all' && (item.review?.decision ?? '待定') !== decision) return false
    if (tier !== 'all' && item.quality?.tier !== tier) return false
    if (!q) return true
    return `${item.id} ${item.prompt}`.toLocaleLowerCase().includes(q)
  })
  render()
}

function openDialog(item) {
  state.editing = item
  els.dialogId.textContent = item.id
  els.score.value = item.review?.score ?? ''
  els.prompt.value = item.prompt
  els.rubric.value = (item.rubric ?? []).join('\n')
  const decision = item.review?.decision ?? '待定'
  const radio = els.form.querySelector(`input[name="decision"][value="${decision}"]`)
  if (radio) radio.checked = true
  els.context.textContent = (item.context ?? []).length
    ? item.context.map((entry, index) => `${index + 1}. ${entry}`).join('\n\n')
    : '（无前置需求）'
  els.steps.textContent = (item.steps ?? []).length
    ? item.steps.map((step, index) => `[${index + 1}] 助手：${step.assistant || '（无文字）'}\n工具：${(step.tools ?? []).join('、') || '无'}`).join('\n\n')
    : '（没有可用的轨迹摘要）'
  els.original.textContent = [
    '源状态：' + item.status,
    item.acceptanceMessage ? `接受信号：${item.acceptanceMessage}` : '',
    '原始规则稿：' + (item.rubricRules ?? []).join('；'),
    '被清理的元数据：' + (item.rubricMeta
      ? `接受信号 ${item.rubricMeta.acceptance?.length ?? 0} / 执行声明 ${item.rubricMeta.execution?.length ?? 0} / 验证命令 ${item.rubricMeta.verification?.length ?? 0}`
      : '无'),
    (item.goldPaths ?? []).length ? `改动文件：${item.goldPaths.join('、')}` : '改动文件：无',
    '警告：' + (item.warnings ?? []).join('；'),
    item.rubricAudit
      ? `审计剔除条目：${(item.rubricAudit.dropped ?? []).map(i => `#${i + 1}`).join('、') || '无'}\n审计说明：${item.rubricAudit.notes || '无'}`
      : '',
    (item.doctorIssues ?? []).length ? `体检问题：\n${item.doctorIssues.join('\n')}` : '',
  ].filter(Boolean).join('\n')
  els.status.textContent = ''
  els.dialog.showModal()
  els.prompt.focus()
}

function currentDecision() {
  const item = state.editing
  if (!item) return null
  const decision = els.form.querySelector('input[name="decision"]:checked')?.value ?? '待定'
  const scoreRaw = els.score.value.trim()
  return {
    id: item.id,
    decision,
    score: scoreRaw === '' ? null : Number(scoreRaw),
    prompt: els.prompt.value,
    rubric: els.rubric.value.split(/\r?\n/u).map(line => line.trim()).filter(Boolean),
  }
}

function applyLocal(decisions) {
  for (const decision of decisions) {
    const item = state.items.find(candidate => candidate.id === decision.id)
    if (!item) continue
    // 必须与服务端 applyReview + web.js 的入参归一化逐字对应，否则清空分数或
    // 留空 prompt/rubric 后，界面显示的值会和真正落盘的文件不一致。
    const score = decision.score === null || decision.score === '' || !Number.isFinite(Number(decision.score))
      ? null
      : Number(decision.score)
    item.review = { ...(item.review ?? {}), decision: decision.decision, score }
    // 空串 prompt 当「不改」；rubric 是数组就当显式编辑（含空数组=删除全部标准），与服务端一致。
    if (typeof decision.prompt === 'string' && decision.prompt.trim()) item.prompt = decision.prompt
    if (Array.isArray(decision.rubric)) {
      // 与服务端 applyReview 一致：人工改 rubric 要保留改前版本供追溯
      if (!item.rubricOriginal) item.rubricOriginal = item.rubric
      item.rubric = decision.rubric
      if (Array.isArray(item.rubricKinds)) delete item.rubricKinds
    }
  }
}

async function postDecisions(decisions, button) {
  if (!decisions.length) return null
  if (button) button.disabled = true
  try {
    const response = await fetch('/api/review', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decisions }),
      // 服务器卡住时按钮会永远 disabled；给保存也加一个明确的截止时间。
      signal: AbortSignal.timeout(60_000),
    })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`)
    applyLocal(decisions)
    applyFilter()
    return result
  } catch (error) {
    // AbortSignal.timeout 抛的是 TimeoutError，不是 AbortError
    els.status.textContent = error.name === 'TimeoutError'
      ? '保存超时：服务器在 60 秒内未响应，请检查服务状态。'
      : `保存失败：${error.message}`
    return null
  } finally {
    if (button) button.disabled = false
  }
}

async function saveReview(event) {
  event.preventDefault()
  if (!els.form.reportValidity()) return
  const decision = currentDecision()
  if (!decision) return
  const result = await postDecisions([decision], document.getElementById('save-btn'))
  if (!result) return
  els.dialog.close()
  els.status.textContent = `已保存 ${decision.id}（${decision.decision}），文件共 ${result.total} 条。`
}

async function saveAndNext() {
  if (!els.form.reportValidity()) return
  const decision = currentDecision()
  if (!decision) return
  const result = await postDecisions([decision], els.saveNext)
  if (!result) return
  const next = state.filtered.find(item =>
    item.id !== decision.id && (item.review?.decision ?? '待定') === '待定'
  )
  if (next) {
    openDialog(next)
    els.status.textContent = `已保存 ${decision.id}，继续复核 ${next.id}。`
  } else {
    els.dialog.close()
    els.status.textContent = `已保存 ${decision.id}（${decision.decision}），当前筛选下没有待定条目了。`
  }
}

async function bulkReview(decisionValue, button) {
  const decisions = [...state.selected].map(id => ({ id, decision: decisionValue }))
  const result = await postDecisions(decisions, button)
  if (!result) return
  state.selected.clear()
  applyFilter()
  els.status.textContent = `已批量标记 ${result.saved} 条为「${decisionValue}」，文件共 ${result.total} 条。`
}

async function download(path, filename) {
  try {
    // 导出要走脱敏 + 序列化，正常很快；服务器若卡住，要有明确超时提示而不是永远转圈。
    const response = await fetch(path, { signal: AbortSignal.timeout(120_000) })
    if (!response.ok) {
      // 服务端对空数据集等情况会返回 400 + {error}，只显示状态码会让用户不知道该改什么。
      let reason = `HTTP ${response.status}`
      try {
        const payload = await response.json()
        if (typeof payload?.error === 'string' && payload.error) reason = payload.error
      } catch {
        // 非 JSON 错误响应保留状态码即可
      }
      throw new Error(reason)
    }
    const blob = await response.blob()
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    document.body.append(link)
    link.click()
    link.remove()
    // 立即 revoke 会在部分浏览器里取消尚未开始的下载；延后到下一个宏任务再释放。
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    els.status.textContent = `已导出 ${filename}。`
  } catch (error) {
    els.status.textContent = error.name === 'TimeoutError' ? '导出超时：服务器在 120 秒内未响应，请检查服务状态。' : `导出失败：${error.message}`
  }
}

els.filterForm.addEventListener('submit', (event) => {
  event.preventDefault()
  applyFilter()
})
els.selectAll.addEventListener('change', () => {
  if (els.selectAll.checked) {
    for (const item of state.filtered) state.selected.add(item.id)
  } else {
    for (const item of state.filtered) state.selected.delete(item.id)
  }
  render()
})
els.cancel.addEventListener('click', () => els.dialog.close())
els.form.addEventListener('submit', saveReview)
els.saveNext.addEventListener('click', saveAndNext)
els.bulkAccept.addEventListener('click', () => bulkReview('采纳', els.bulkAccept))
els.bulkReject.addEventListener('click', () => bulkReview('拒绝', els.bulkReject))
els.bulkPending.addEventListener('click', () => bulkReview('待定', els.bulkPending))
els.downloadYaml.addEventListener('click', () => download('/api/export/benchmark', 'benchmark.yaml'))
els.downloadJsonl.addEventListener('click', () => download('/api/export/jsonl', 'items.jsonl'))

async function load() {
  try {
    // AbortSignal.timeout 会抛 name === 'TimeoutError'；和手动 AbortController 的
    // 'AbortError' 不同，这里单独提示，避免把「服务器卡住」误报成解析失败。
    const response = await fetch('/api/items', { signal: AbortSignal.timeout(30_000) })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const data = await response.json()
    state.items = data.items
    applyFilter()
  } catch (error) {
    els.tbody.replaceChildren()
    els.summary.textContent = '载入失败'
    els.status.textContent = error.name === 'TimeoutError' ? '载入超时：服务器在 30 秒内未响应。' : `载入失败：${error.message}`
  }
}

load()
