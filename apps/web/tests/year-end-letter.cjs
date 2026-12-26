const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vue = require('vue')
const { parse, compileScript } = require('vue/compiler-sfc')
const { renderToString } = require('vue/server-renderer')
const ts = require('typescript')

function load(file, imports, window, result = 'exports') {
  const source = fs.readFileSync(path.resolve(__dirname, '../src', file), 'utf8')
  const code = file.endsWith('.vue') ? parse(source).descriptor.scriptSetup.content : source
  const { outputText } = ts.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  return new Function('require', 'exports', 'window', 'defineProps', 'defineEmits', outputText + '\nreturn ' + result)(
    name => imports[name], {}, window, () => imports.props, () => imports.emit)
}
const account = 'a'.repeat(24)
const id = 'b'.repeat(32)
const tick = () => new Promise(resolve => setImmediate(resolve))

test('letter requests are owner-panel only, tied to the task ID and cancelled while waiting for DSH', async () => {
  const listeners = new Set()
  const sent = []
  const parent = { postMessage: (body, target) => sent.push({ body, target }) }
  const window = { parent, location: new URL('http://127.0.0.1:8000'), setTimeout, clearTimeout,
    addEventListener: (_, fn) => listeners.add(fn), removeEventListener: (_, fn) => listeners.delete(fn) }
  const origin = 'dsh-app://app'
  const emit = (data, source = parent) => listeners.forEach(fn => fn({ origin, data, source }))
  const imports = { './dshWorkbench': { isDshWorkbenchPanel: false } }
  imports['./dshService'] = load('dshService.ts', imports, window)
  imports['./agentBridge'] = load('agentBridge.ts', imports, window)
  const { requestLetter } = load('letterBridge.ts', imports, window)
  await assert.rejects(requestLetter(account, 'list', {}), /DSH/)
  assert.equal(sent.length, 0)
  imports['./dshWorkbench'].isDshWorkbenchPanel = true
  const controller = new AbortController()
  const cancelled = requestLetter(account, 'list', {}, controller.signal)
  controller.abort()
  await assert.rejects(cancelled, /abort/i)
  assert.equal(listeners.size, 0)
  const pending = requestLetter(account, 'detail', { id, type: 'note' })
  assert.ok(sent.every(entry => entry.body.type === 'wechat-workbench:status'))
  const ready = { type: 'wechat-workbench:state', status: 'running', requestedPort: 8000, url: window.location.origin }
  emit(ready, {})
  assert.equal(sent.length, 2)
  emit(ready)
  const { body, target } = sent.at(-1)
  assert.equal(target, origin)
  assert.equal(body.type, 'wechat-workbench:letter')
  assert.deepEqual(body.payload, { action: 'detail', id, accountRef: account, type: 'note' })
  const reply = { requestId: body.requestId, result: { task: { id: 'other' }, events: [] } }
  emit({ ...reply, type: 'wechat-workbench:agent-result' })
  assert.equal(listeners.size, 1)
  emit({ ...reply, type: 'wechat-workbench:letter-result' })
  await assert.rejects(pending, /无效/)
  assert.equal(listeners.size, 0)
})

function component(t, name, props, requestLetter, keys, imports = {}) {
  const scope = vue.effectScope()
  const stopped = []
  const deps = { props, ...imports, vue: { ...vue, onUnmounted: fn => stopped.push(fn) }, './letterBridge': { requestLetter, errorText: String } }
  const result = scope.run(() => load(name, deps, { clearTimeout, setTimeout }, keys))
  t.after(() => { stopped.forEach(fn => fn()); scope.stop() })
  return result
}

test('changing the scope clears the input sample, preview token and exclusions stay bound to the same year and account', async t => {
  const calls = []
  let created
  const request = async (accountRef, action, payload) => {
    calls.push({ action, accountRef, payload })
    if (action === 'preview') return { model: 'fixture', scopeToken: String(payload.year),
      sessions: [{ id: 'p', kind: 'private', name: '同名' }, { id: 'g', kind: 'group', name: '同名' }] }
    if (action === 'sample') return { sample: '这条样例来自排除前的范围' }
    if (action === 'start') return { id }
  }
  const page = component(t, 'LetterScope.vue', { accountRef: account, busy: false }, request,
    '{year,include,showSample,sample,chosen,confirmed,canStart,begin}', { emit: (_, value) => { created = value } })
  await tick()
  await page.showSample()
  assert.match(page.sample.value, /排除前/)
  assert.equal(page.canStart.value, false)
  page.confirmed.value = true
  assert.equal(page.canStart.value, true)
  page.include(['g'], false)
  assert.equal(page.sample.value, '')
  assert.equal(page.confirmed.value, false)
  assert.equal(page.chosen.value, 1)
  page.include(['p'], false)
  assert.equal(page.canStart.value, false)
  page.year.value -= 1
  await tick()
  assert.equal(page.chosen.value, 2)
  page.include(['p'], false)
  await page.showSample()
  page.confirmed.value = true
  await page.begin()
  assert.equal(created, id)
  const year = page.year.value
  const input = { year, scopeToken: String(year), excluded: ['p'] }
  assert.deepEqual(calls.slice(-2), [
    { accountRef: account, action: 'sample', payload: input },
    { accountRef: account, action: 'start', payload: { ...input, model: 'fixture' } },
  ])
})

test('a rapid year change discards the previous sample, page and consent, then ignores stale previews', async t => {
  const requests = []
  const request = async (_, action, body, signal) => new Promise(resolve => {
    requests.push({ action, year: body.year, signal, resolve })
  })
  const scope = component(t, 'LetterScope.vue', { accountRef: account, busy: false }, request,
    '{year,page,confirmed,sample,showSample,canStart,preview,chosen}')
  const current = scope.year.value
  const fixture = (year, count) => ({
    model: 'fixture', scopeToken: String(year),
    sessions: Array.from({ length: count }, (_, n) => ({ kind: 'private', name: '测试' + n, id: String(n) })),
  })
  requests[0].resolve(fixture(current, 90))
  await tick()
  scope.page.value = 2
  scope.confirmed.value = true
  assert.equal(scope.canStart.value, true)
  const staleSample = scope.showSample()
  scope.year.value = current - 1
  assert.equal(requests[1].signal.aborted, true)
  assert.equal(scope.page.value, 0)
  assert.equal(scope.confirmed.value, false)
  assert.equal(scope.canStart.value, false)
  scope.year.value = current - 2
  assert.equal(requests[2].signal.aborted, true)
  assert.equal(requests[3].year, current - 2)
  requests[3].resolve(fixture(current - 2, 8))
  await tick()
  requests[1].resolve({ sample: '过期记录' })
  requests[2].resolve(fixture(current - 1, 19))
  await staleSample
  await tick()
  assert.equal(scope.preview.value.scopeToken, String(current - 2))
  assert.equal(scope.chosen.value, 8)
  assert.equal(scope.sample.value, '')
  assert.equal(scope.canStart.value, false)
})

test('letter progress separates local candidates, selected material and model reading across sessions and pauses', async t => {
  const task = vue.reactive({
    id, status: 'running', scopeCount: 44, scannedSessions: 7, currentSession: 8, scanned: 12578,
    indexed: 702, read: 0, elapsedMs: 754000,
  })
  const page = component(t, 'LetterReading.vue', { accountRef: account, task }, async () => ({ task }),
    '{duration,scanning,currentSession,progress,oldLetter}')
  assert.equal(page.duration(task.elapsedMs), '00:12:34')
  assert.equal(page.duration(378754000), '105:12:34')
  assert.equal(page.currentSession.value, 8)
  assert.equal(page.progress.value.done, 7)
  assert.equal(page.progress.value.total, 44)
  task.status = 'paused'
  assert.equal(page.currentSession.value, undefined)
  Object.assign(task, { selectedCount: 161, sampled: true, status: 'running', read: 26 })
  assert.equal(page.scanning.value, false)
  assert.equal(page.progress.value.done, 26)
  assert.equal(page.progress.value.total, 161)
  assert.equal(page.currentSession.value, undefined)
  task.status = 'completed'
  assert.equal(page.oldLetter.value, true)
  await tick()
  const older = { ...task, selectedCount: undefined, sampled: undefined, localFallback: true }
  const previous = component(t, 'LetterReading.vue', { accountRef: account, task: older }, async () => ({ task: older }),
    '{progress,oldLetter,completed}')
  assert.equal(previous.progress.value.total, 702)
  assert.equal(previous.oldLetter.value, true)
  await tick()
  assert.equal(previous.completed.value.id, id)
})

test('V2 uses the writing task queue for progress even when other local callers use the same service', async t => {
  const calls = []
  const queue = { total: 25, succeeded: 4, failed: 0, cancelled: 0, running: 10, queued: 11,
    active: 10, queueDepth: 19, limit: 10 }
  const task = vue.reactive({ id, scopeCount: 25, indexed: 1300, elapsedMs: 3800000, read: 0, status: 'running', queue })
  const page = component(t, 'LetterReading.vue', { accountRef: account, task }, async (...args) => {
    calls.push(args)
    return { id }
  }, '{progress,currentSession,scanning,recheck,resumeText,control,oldLetter,duration}', { emit() {} })
  assert.equal(page.duration(task.elapsedMs), '01:03:20')
  assert.equal(page.scanning.value, true)
  assert.equal(page.progress.value.done, 4)
  assert.equal(page.progress.value.total, 25)
  assert.equal(page.currentSession.value, undefined)
  assert.equal(page.recheck.value, false)
  task.status = 'failed'
  Object.assign(task.queue, { succeeded: 23, running: 0, queued: 0, failed: 2, active: 5, queueDepth: 0 })
  assert.equal(page.progress.value.done, 23)
  assert.equal(page.recheck.value, true)
  assert.match(page.resumeText.value, /补查/)
  await page.control('resume')
  assert.deepEqual(calls[0].slice(0, 3), [account, 'resume', { id }])
  Object.assign(task.queue, { succeeded: 25, failed: 0 })
  Object.assign(task, { status: 'running', selectedCount: 190, read: 32 })
  assert.equal(page.recheck.value, false)
  assert.equal(page.progress.value.done, 32)
  assert.equal(page.progress.value.total, 190)
  task.status = 'completed'
  assert.equal(page.oldLetter.value, false)
})

test('parallel reading shows batch retries and model limits separately from MCP queries and earlier letters', async () => {
  const filename = path.resolve(__dirname, '../src/LetterReading.vue')
  const { descriptor } = parse(fs.readFileSync(filename, 'utf8'), { filename })
  const script = compileScript(descriptor, { id: 'letter-progress', inlineTemplate: true })
  const { outputText } = ts.transpileModule(script.content, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const compiled = {}
  const deps = { vue, './letterBridge': { dateTime: String, letterStatus: { running: '运行中' } } }
  new Function('require', 'exports', outputText)(name => deps[name] || (() => null), compiled)
  const task = {
    id, status: 'running', stage: '分批精读', months: [], gaps: [], scopeCount: 44, excludedCount: 0, scanned: 300,
    read: 106, indexed: 160, selectedCount: 142, batches: 20, totalBatches: 36,
    queue: { total: 44, succeeded: 44, failed: 0, running: 0, queued: 0, active: 9, limit: 10, queueDepth: 11 },
    lookup: { total: 17, succeeded: 6, running: 8, queued: 3, failed: 0 },
    reading: { total: 36, completed: 20, active: 4, queued: 11, failed: 1, limit: 5, max: 10, retryAfterMs: 1201 },
  }
  async function render() {
    const app = vue.createSSRApp(compiled.default, { accountRef: account, task })
    app.component('a-button', () => null)
    return (await renderToString(app)).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ')
  }
  const text = await render()
  assert.match(text, /模型精读.*已完成 20 \/ 36 批.*进行中 4.*等待 11.*待重试 1/)
  assert.match(text, /当前并发上限 5 批.*最大并发 10 批.*模型限流，约 2 秒后重试/)
  assert.match(text, /模型补查.*完成 6 \/ 17.*执行中 8.*排队 3/)
  assert.match(text, /本机 MCP 查询.*执行中 9 \/ 10.*排队 11/)
  assert.doesNotMatch(text, /已读批次/)
  task.status = 'paused'
  assert.doesNotMatch(await render(), /秒后重试/)
  task.status = 'running'
  task.stage = '全年汇总'
  Object.assign(task.reading, { completed: 36, active: 0, queued: 0, failed: 0, retryAfterMs: 0 })
  assert.match(await render(), /全年汇总.*已完成 36 \/ 36 批/)
  delete task.reading
  assert.match(await render(), /已读批次 20 \/ 36/)
})

test('coverage pages keep the account and selected letter, and failure filter resets the cursor and aborts stale replies', async t => {
  const requests = []
  const request = (_, __, data, signal) => new Promise(resolve => requests.push({ data, signal, resolve }))
  const page = component(t, 'LetterCoverage.vue', { accountRef: account, task: { id } }, request,
    '{onlyFailed,after,rows,load,more}')
  assert.deepEqual(requests[0].data, { id, type: 'coverage', after: 0, limit: 30 })
  requests[0].resolve({ events: [{ type: 'coverage', seq: 77, data: { name: '例子' } }], hasMore: true })
  await tick()
  assert.equal(page.rows.value[0].seq, 77)
  assert.equal(page.more.value, true)
  const older = page.load([0, 77])
  page.onlyFailed.value = true
  await tick()
  assert.equal(requests[1].signal.aborted, true)
  assert.deepEqual(requests[2].data, { id, type: 'coverage', after: 0, limit: 30, status: 'failed' })
  requests[2].resolve({ events: [{ type: 'coverage', seq: 27, data: { status: 'failed', name: '补查样例', error: '文件不可读' } }], hasMore: false })
  await tick()
  requests[1].resolve({ events: [{ type: 'coverage', seq: 82, data: { name: '旧查询' } }], hasMore: true })
  await older
  assert.equal(page.rows.value.length, 1)
  assert.equal(page.rows.value[0].name, '补查样例')
  assert.equal(page.more.value, false)
})

test('select all and clear act across filtered pages and both invalidate the sample and consent', async t => {
  const sessions = Array.from({ length: 3000 }, (_, i) => ({
    name: '示例 ' + i, id: 'chat-' + i, kind: i % 2 ? 'group' : 'private',
  }))
  const request = async (_, action) => action === 'preview'
    ? { sessions, scopeToken: 'test', model: 'fixture' }
    : { sample: 'fixture' }
  const page = component(t, 'LetterScope.vue', { accountRef: account, busy: false }, request,
    '{include,includeAll,visible,chosen,kind,search,page,showSample,sample,confirmed,canStart}')
  await tick()
  page.page.value = 2
  page.include(page.visible.value.map(item => item.id), false)
  assert.equal(page.chosen.value, 2970)
  page.search.value = 'chat-1234'
  await tick()
  assert.equal(page.visible.value.length, 1)
  await page.showSample()
  page.confirmed.value = true
  page.includeAll(false)
  assert.equal(page.chosen.value, 0)
  assert.equal(page.sample.value, '')
  assert.equal(page.confirmed.value, false)
  page.include(['chat-1234', 'chat-2999'], true)
  assert.equal(page.chosen.value, 2)
  page.kind.value = 'excluded'
  await tick()
  assert.equal(page.visible.value.length, 0)
  await page.showSample()
  page.confirmed.value = true
  assert.equal(page.canStart.value, true)
  page.includeAll(true)
  assert.equal(page.chosen.value, 3000)
  assert.equal(page.sample.value, '')
  assert.equal(page.canStart.value, false)
})

test('annual export opens first and historical letter requests only start when opening the archive', async t => {
  const mine = vue.ref({ account_ref: account })
  const items = [{ id: 'old', status: 'completed' }, { id, status: 'running' }]
  const actions = []
  const page = component(t, 'YearEndLetter.vue', {}, async (_, action) => { actions.push(action); return { items } },
    '{current,active,refresh,view}', {
      './readerContext': { selectedReaderAccount: mine, readerContextError: vue.ref('') },
    })
  await tick()
  assert.equal(page.view.value, 'annual')
  assert.deepEqual(actions, [])
  page.view.value = 'archive'
  await tick()
  assert.deepEqual(actions, ['list'])
  assert.equal(page.current.value.id, id)
  page.active.value = 'old'
  await page.refresh()
  assert.equal(page.current.value.id, 'old')
  page.view.value = 'annual'
  await page.refresh()
  await tick()
  assert.deepEqual(actions, ['list', 'list'])
})

test('switching the selected account clears the prior letter immediately and ignores late data', async t => {
  const mine = vue.ref({ account_ref: account })
  const replies = []
  const request = async () => new Promise(resolve => replies.push(resolve))
  const page = component(t, 'YearEndLetter.vue', {}, request, '{current,tasks,view}', {
    './readerContext': { selectedReaderAccount: mine, readerContextError: vue.ref('') },
  })
  page.view.value = 'archive'
  mine.value = { account_ref: 'd'.repeat(24) }
  replies[1]({ items: [{ id, status: 'completed' }] })
  await tick()
  replies[0]({ items: [{ id: 'old', status: 'completed' }] })
  await tick()
  assert.equal(page.current.value.id, id)
  mine.value = null
  assert.equal(page.current.value, undefined)
  assert.equal(page.tasks.value.length, 0)
})

test('historical letter controls cannot start or pause a model turn', async t => {
  const calls = []
  const page = component(t, 'LetterReading.vue', { accountRef: account, task: { id, status: 'paused' }, readOnly: true },
    async (...args) => calls.push(args), '{control}')
  await page.control('resume')
  await page.control('pause')
  assert.deepEqual(calls, [])
})

test('annual export submits the exact preview and selected session list to the local endpoints', async () => {
  const calls = []
  const api = load('annualExport.ts', {
    './workspaceExports': {
      async exportResponse(url, options) {
        calls.push({ url, options })
        return { json: async () => ({ id }) }
      },
    },
  })
  const { signal } = new AbortController()
  await api.startAnnualPreview(account, 2026, signal)
  await api.startAnnualPreview(account, 'last365', signal)
  await api.getAnnualPreview(account, id, signal)
  await api.startAnnualExport(account, id, ['alice', 'example@chatroom'], signal)
  await api.startAnnualExport(account, id, ['alice'], signal, 2025)
  await api.startAnnualExport(account, id, ['alice'], signal, 'last365')
  assert.deepEqual(calls.map(({ url, options }) => [url, options.method, options.body && JSON.parse(options.body), options.signal]), [
    ['annual/preview', 'POST', { account_ref: account, year: 2026 }, signal],
    ['annual/preview', 'POST', { account_ref: account, range: 'last365' }, signal],
    ['annual/preview/' + id + '?account_ref=' + account, undefined, undefined, signal],
    ['annual', 'POST', { account_ref: account, preview_id: id, session_ids: ['alice', 'example@chatroom'] }, signal],
    ['annual', 'POST', { account_ref: account, preview_id: id, session_ids: ['alice'], year: 2025 }, signal],
    ['annual', 'POST', { account_ref: account, preview_id: id, session_ids: ['alice'], range: 'last365' }, signal],
  ])
})

test('annual export confirmation describes the context around every own message in the chosen dates', () => {
  const filename = path.resolve(__dirname, '../src/AnnualExport.vue')
  const { descriptor } = parse(fs.readFileSync(filename, 'utf8'), { filename })
  const confirmation = descriptor.template.content.match(/<a-modal [\s\S]*?<\/a-modal>/)?.[0]
  assert.ok(confirmation)
  assert.match(confirmation, /所选日期内每条本人发言/)
  assert.match(confirmation, /前文和引用上下文/)
  assert.match(confirmation, /重叠的消息只写一次/)
})

test('annual ranking and top 50 stay independent of the export confirmation range', async t => {
  const scans = []
  const exports = []
  const sessions = Array.from({ length: 63 }, (_, i) => ({
    id: 'sample-' + i, name: '会话 ' + i, kind: i % 2 ? 'private' : 'group', count: 63 - i,
  }))
  const props = vue.reactive({ accountRef: account })
  const stub = {
    startAnnualPreview: (account, range, signal) => new Promise(resolve => scans.push({ account, range, signal, resolve })),
    startAnnualExport: async (...args) => { exports.push(args); return { id: 'finished' } },
  }
  const page = component(t, 'AnnualExport.vue', props, undefined,
    '{currentYear,exportRange,confirming,preview,search,onlySelected,page,visible,selected,selectTop,choose,openExport,closeExport,submit,submitted,refreshPreview,pending}',
    { './annualExport': stub })
  await tick()
  assert.equal(scans.length, 0)
  assert.equal(page.pending.value, false)
  void page.refreshPreview()
  void page.refreshPreview()
  assert.equal(scans.length, 1)
  assert.equal(scans[0].range, page.currentYear)
  scans[0].resolve({ id, status: 'completed', sessions })
  await tick()
  assert.deepEqual([...page.selected.value], sessions.slice(0, 50).map(item => item.id))
  page.page.value = 2
  assert.equal(page.visible.value[0].id, 'sample-50')
  page.choose('sample-50', true)
  page.search.value = '会话 2'
  assert.equal(page.page.value, 0)
  assert.equal(page.visible.value[0].id, 'sample-2')
  page.choose('sample-2', false)
  page.onlySelected.value = true
  assert.ok(!page.visible.value.some(item => item.id === 'sample-2'))
  assert.equal(page.selected.value.has('sample-50'), true)
  assert.equal(page.confirming.value, false)
  await page.submit()
  assert.equal(exports.length, 0)
  page.openExport()
  assert.equal(page.exportRange.value, 'preview')
  page.exportRange.value = page.currentYear - 1
  page.closeExport()
  assert.equal(page.confirming.value, false)
  assert.equal(exports.length, 0)
  page.openExport()
  assert.equal(page.exportRange.value, 'preview')
  page.exportRange.value = 'last365'
  await page.submit()
  const scope = sessions.slice(0, 51).filter(item => item.id !== 'sample-2').map(item => item.id)
  assert.deepEqual(exports[0].slice(0, 3), [account, id, scope])
  assert.equal(exports[0][4], 'last365')
  assert.equal(page.confirming.value, false)
  assert.equal(scans.length, 1)
  assert.equal(page.submitted.value.id, 'finished')
  page.selectTop()
  assert.equal(page.selected.value.has('sample-50'), false)
  assert.equal(page.selected.value.has('sample-2'), true)
  void page.refreshPreview()
  assert.equal(page.selected.value.size, 0)
  assert.equal(page.search.value, '')
  assert.equal(page.onlySelected.value, false)
  assert.equal(scans[1].range, page.currentYear)
  props.accountRef = 'c'.repeat(24)
  assert.equal(scans[1].signal.aborted, true)
  assert.equal(scans.length, 2)
  assert.equal(page.pending.value, false)
  assert.equal(page.submitted.value, undefined)
  assert.equal(page.selected.value.size, 0)
  scans[1].resolve({ status: 'completed', id: 'stale', sessions })
  await tick()
  assert.equal(page.preview.value, undefined)
  void page.refreshPreview()
  assert.equal(scans[2].account, props.accountRef)
  assert.equal(scans[2].range, page.currentYear)
  scans[2].resolve({ status: 'completed', id: 'last', sessions: sessions.slice(-2) })
  await tick()
  assert.equal(page.preview.value.id, 'last')
  assert.equal(page.selected.value.size, 2)
})

test('annual top selection reapplies presets and custom counts to the whole ranking, then permits manual changes', async t => {
  const sessions = Array.from({ length: 138 }, (_, i) => ({
    id: 'chat-' + i, name: '会话 ' + i, kind: i % 2 ? 'group' : 'private', count: 138 - i,
  }))
  sessions.splice(3, 0, { id: 'empty', name: '零发言', kind: 'private', count: 0 })
  let scans = 0
  const stub = {
    startAnnualPreview: async () => { scans++; return { id, status: 'completed', sessions } },
  }
  const page = component(t, 'AnnualExport.vue', { accountRef: account }, undefined,
    '{refreshPreview,topOptions,topInput,topError,search,onlySelected,page,visible,selectTop,selected,choose}', { './annualExport': stub })
  const top = n => Array.from({ length: n }, (_, i) => 'chat-' + i)
  assert.equal(scans, 0)
  await page.refreshPreview()
  assert.equal(page.topInput.value, '50')
  assert.deepEqual(page.topOptions, ['10', '30', '50', '100', '全部'])
  assert.deepEqual([...page.selected.value], top(50))
  page.page.value = 3
  page.selectTop('100')
  assert.deepEqual([...page.selected.value], top(100))
  assert.equal(page.page.value, 3)
  page.search.value = 'chat-135'
  page.onlySelected.value = true
  assert.equal(page.visible.value.length, 0)
  for (const size of ['10', '30', '50']) {
    page.selectTop(size)
    assert.deepEqual([...page.selected.value], top(Number(size)))
  }
  page.selectTop('全部')
  assert.equal(page.visible.value[0].id, 'chat-135')
  assert.deepEqual([...page.selected.value], top(138))
  page.topInput.value = ' 72 '
  page.selectTop()
  assert.equal(page.topInput.value, '72')
  assert.deepEqual([...page.selected.value], top(72))
  page.choose('chat-5', false)
  page.choose('chat-135', true)
  const fineTuned = [...page.selected.value]
  for (const invalid of ['', '   ', '0', '-2', '2.5', '1e3', '20个', '9007199254740992']) {
    page.topInput.value = invalid
    page.selectTop()
    assert.match(page.topError.value, /正整数/)
    assert.deepEqual([...page.selected.value], fineTuned)
  }
  page.selectTop('200')
  assert.equal(page.topError.value, '')
  assert.deepEqual([...page.selected.value], top(138))
  assert.equal(scans, 1)
  await page.refreshPreview()
  assert.equal(page.topInput.value, '50')
  assert.deepEqual([...page.selected.value], top(50))
})

test('the annual preview polls while counting, preserves the status and defaults after the final page', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const responses = [{ id, status: 'running', checked: 3, total: 5, session_total: 51 }, {
    id, status: 'completed', checked: 5, total: 5, session_total: 51,
    sessions: [{ id: 'room', name: '测试群', kind: 'group', count: 3 }],
  }]
  const requests = []
  const stub = {
    startAnnualPreview: async () => ({ id, status: 'running', checked: 0, total: 0 }),
    getAnnualPreview: async (...args) => { requests.push(args); return responses.shift() },
  }
  const page = component(t, 'AnnualExport.vue', { accountRef: account }, undefined,
    '{preview,pending,canSubmit,selected,refreshPreview}', { './annualExport': stub })
  t.mock.timers.tick(1000)
  assert.equal(page.pending.value, false)
  assert.equal(requests.length, 0)
  await page.refreshPreview()
  assert.equal(page.pending.value, true)
  assert.equal(page.canSubmit.value, false)
  t.mock.timers.tick(1000)
  await tick()
  assert.deepEqual(requests[0].slice(0, 2), [account, id])
  assert.equal(page.preview.value.checked, 3)
  assert.equal(page.preview.value.total, 5)
  assert.equal(page.preview.value.session_total, 51)
  assert.equal(page.canSubmit.value, false)
  t.mock.timers.tick(1000)
  await tick()
  assert.equal(page.pending.value, false)
  assert.equal(page.canSubmit.value, true)
  assert.deepEqual([...page.selected.value], ['room'])
})

test('annual progress separates planning from current-session and overall message meters', async () => {
  const filename = path.resolve(__dirname, '../src/AnnualExportJobs.vue')
  const { descriptor } = parse(fs.readFileSync(filename, 'utf8'), { filename })
  const script = compileScript(descriptor, { id: 'annual-progress', inlineTemplate: true })
  const { outputText } = ts.transpileModule(script.content, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const compiled = {}
  const deps = { vue, './workspaceExports': {
    listChatExports: async () => [], isChatExportPending: job => ['queued', 'running'].includes(job.status),
    canCancelChatExport: job => job.can_cancel,
  } }
  new Function('require', 'exports', outputText)(name => deps[name] || (() => null), compiled)
  async function render(overrides) {
    const submitted = { id, kind: 'annual', status: 'running', count: 0, total_count: null, processed_sessions: 0,
      total_sessions: 2, current_session: '合成会话', created_at: '2026-01-01', ...overrides }
    const app = vue.createSSRApp(compiled.default, { accountRef: account, submitted })
    app.component('a-button', { render() { return vue.h('button', this.$slots.default()) } })
    app.component('RouterLink', {
      props: ['to'],
      render() { return vue.h('a', { href: this.to.path + '?' + new URLSearchParams(this.to.query) }, this.$slots.default()) },
    })
    return renderToString(app)
  }
  const queued = await render({ status: 'queued', can_cancel: true })
  assert.match(queued, /已提交，排队中.*自动计算导出范围.*取消导出/)
  assert.doesNotMatch(queued, /合成会话|已处理|已写入|每写入|正在计算导出范围|<progress /)
  const planning = await render({ total_sessions: 3, annual_progress: {
    phase: 'planning', planned_sessions: 1, planned_count: 600, current_own: 1000, active_sessions: 2,
  } })
  assert.match(planning, /正在计算导出范围.*并行处理 2 个会话.*当前展示 合成会话.*1,000 条本人发言.*1 \/ 3.*600 条待导出消息/)
  assert.doesNotMatch(planning, /已写入/)
  const anchors = await render({ annual_progress: { phase: 'planning', planned_sessions: 0, planned_count: 0,
    current_own: 22, current_stage: 'anchors', current_checked: 1, current_total: 3 } })
  assert.match(anchors, /查找本人发言.*已找到 22 条本人发言/)
  assert.doesNotMatch(anchors, /查找本人发言进度|已处理 1 \/ 3/)
  assert.match(anchors, /计算全部会话范围" max="2" value="0"/)
  assert.equal(anchors.match(/<progress /g).length, 1)
  const positions = await render({ annual_progress: { phase: 'planning', planned_sessions: 0, planned_count: 0,
    current_own: 140, current_stage: 'positions', current_checked: 0, current_total: 8, current_workers: 5 } })
  assert.match(positions, /读取消息位置.*0%.*5 个读取进程并行扫描分库.*读取消息位置进度" max="8" value="0".*0 \/ 8 个分库/)
  assert.match(positions, /计算全部会话范围" max="2" value="0"/)
  const scanning = await render({ annual_progress: { phase: 'planning', planned_sessions: 0, planned_count: 0,
    current_own: 140, current_stage: 'positions', current_checked: 7, current_total: 8, current_workers: 1 } })
  assert.match(scanning, /读取消息位置.*87\.5%.*7 \/ 8 个分库/)
  assert.doesNotMatch(scanning, /读取进程并行/)
  const windows = await render({ annual_progress: { phase: 'planning', planned_sessions: 0, planned_count: 0,
    current_own: 2400, current_stage: 'windows', current_checked: 0, current_total: 2400, current_workers: 1 } })
  assert.match(windows, /定位对话窗口.*0%.*定位对话窗口进度" max="2400" value="0".*0 \/ 2,400 条本人发言/)
  assert.equal(windows.match(/<progress /g).length, 2)
  assert.doesNotMatch(windows, /读取进程并行定位窗口/)
  const parallelWindows = await render({ total_sessions: 1, annual_progress: { phase: 'planning', planned_sessions: 0,
    planned_count: 0, active_sessions: 1, current_own: 2400, current_stage: 'windows',
    current_checked: 120, current_total: 2400, current_workers: 4 } })
  assert.match(parallelWindows, /定位对话窗口.*5%.*4 个读取进程并行定位窗口.*max="2400" value="120".*120 \/ 2,400 条本人发言/)
  assert.doesNotMatch(parallelWindows, /并行处理 \d+ 个会话/)
  const sharedWindows = await render({ total_sessions: 2, current_session: '合成群聊', annual_progress: {
    phase: 'planning', planned_sessions: 0, planned_count: 0, active_sessions: 2, current_own: 600,
    current_stage: 'windows', current_checked: 120, current_total: 600, current_workers: 5,
  } })
  assert.match(sharedWindows, /并行处理 2 个会话.*当前展示 合成群聊.*20%.*5 个读取进程并行定位窗口.*120 \/ 600 条本人发言/)
  assert.match(sharedWindows, /计算全部会话范围" max="2" value="0"/)
  const references = await render({ annual_progress: { phase: 'planning', planned_sessions: 0, planned_count: 0,
    current_own: 22, current_stage: 'references', current_checked: 3, current_total: 7, current_workers: 3 } })
  assert.match(references, /查找引用上下文.*42\.8%.*3 个读取进程并行查找引用.*查找引用上下文进度" max="7" value="3".*3 \/ 7 条引用/)
  assert.doesNotMatch(references, /读取进程并行定位窗口/)
  const counting = await render({ annual_progress: { phase: 'planning', planned_sessions: 0, planned_count: 0,
    current_own: 22, current_stage: 'counting', current_checked: 3, current_total: 4 } })
  assert.match(counting, /统计范围消息.*75%.*统计范围消息进度" max="4" value="3".*3 \/ 4 段范围/)
  const unknown = await render({ total_sessions: undefined, annual_progress: { phase: 'planning', planned_sessions: 1,
    planned_count: 600, current_own: 22, current_stage: 'counting', current_checked: 3 } })
  assert.match(unknown, /统计范围消息.*3 段范围.*已计算 <strong>1<\/strong> 个会话/)
  assert.doesNotMatch(unknown, /<progress |NaN|Infinity/)
  const writing = await render({ count: 1000, total_count: 2200, processed_sessions: 0,
    annual_progress: { phase: 'writing', session_count: 400, session_total: 1600, active_sessions: 2 } })
  assert.match(writing, /并行处理 2 个会话.*当前展示 合成会话/)
  assert.equal(writing.match(/<progress /g).length, 2)
  assert.match(writing, /当前会话.*25%.*当前会话导出进度.*max="1600" value="400".*400 \/ 1,600 条消息/)
  assert.match(writing, /全部会话.*45\.4%.*全部会话导出进度.*max="2200" value="1000".*1,000 \/ 2,200 条消息/)
  const empty = await render({ total_count: 0, annual_progress: { phase: 'writing', session_count: 0, session_total: 0, active_sessions: 1 } })
  assert.match(empty, /没有可导出的消息/)
  assert.doesNotMatch(empty, /<progress |NaN|Infinity|并行处理|当前展示/)
  const old = await render({ count: 40, request_id: id })
  assert.match(old, /已写入.*40.*导出会话进度/)
  assert.doesNotMatch(old, /并行处理|当前展示/)
  assert.match(old, new RegExp('/runtime-logs\\?reference=' + id + '&amp;live=1'))
  assert.match(old, new RegExp('/runtime-logs\\?source=business&amp;event=sql\\.query&amp;reference=' + id + '&amp;live=1'))
  assert.match(old, /查看 SQL 记录/)
})

test('annual progress selects the new job, ignores other export kinds and updates a cancellation', async t => {
  const queries = []
  const cancelled = []
  const jobs = vue.reactive({ accountRef: account, submitted: undefined })
  const stub = {
    listChatExports: (account, signal) => new Promise(resolve => queries.push({ account, signal, resolve })),
    isChatExportPending: () => false,
    canCancelChatExport: job => job.status === 'running',
    cancelChatExport: async (id, account) => { cancelled.push([id, account]); return { id, kind: 'annual', status: 'cancelled', count: 1000 } },
  }
  const page = component(t, 'AnnualExportJobs.vue', jobs, undefined,
    '{current,jobs,cancel}', { './workspaceExports': stub })
  const finished = { id: 'first', kind: 'annual', status: 'completed', count: 50 }
  queries[0].resolve([{ id: 'chat', kind: 'chat' }, finished])
  await tick()
  assert.deepEqual(page.jobs.value.map(item => item.id), ['first'])
  jobs.submitted = { id, kind: 'annual', status: 'running', processed_sessions: 10, total_sessions: 50, count: 1000 }
  await tick()
  assert.equal(page.current.value.count, 1000)
  assert.equal(page.current.value.id, id)
  await page.cancel()
  assert.equal(queries[1].signal.aborted, true)
  assert.deepEqual(cancelled, [[id, account]])
  assert.equal(page.current.value.status, 'cancelled')
  queries[1].resolve([finished, jobs.submitted])
  await tick()
  assert.equal(page.current.value.status, 'cancelled')
})

test('journal opens at the newest entries and preserves an expanded page while writing', async t => {
  const input = vue.reactive({ accountRef: account, type: 'note', task: { id, updatedAt: 1 } })
  const calls = []
  const request = async (_owner, _action, page) => {
    calls.push(page)
    const newest = page.before === Number.MAX_SAFE_INTEGER
    return { hasPrevious: newest, hasMore: !newest, events: [{ seq: newest ? 90 : 5 }] }
  }
  const journal = component(t, 'LetterJournal.vue', input, request, '{feed,first,load,events}')
  await tick()
  assert.equal(journal.first.value, 90)
  journal.feed.value = { querySelector: () => true }
  input.task.updatedAt++
  await tick()
  assert.equal(calls.length, 1)
  journal.feed.value = undefined
  await journal.load({ before: journal.first.value })
  assert.equal(calls[1].before, 90)
  input.task.updatedAt++
  await tick()
  assert.equal(journal.first.value, 5)
  assert.equal(calls.length, 2)
  await journal.load()
  assert.equal(journal.first.value, 90)
})

test('JSONL export reads every trace page and uses DSH save with the selected task', async t => {
  let file
  const request = async (owner, action, payload) => {
    assert.equal(owner, account)
    assert.equal(payload.id, id)
    if (action === 'export') { file = payload.file; return { status: 'saved' } }
    assert.equal(payload.type, 'trace')
    return { hasMore: !payload.after, events: [{ seq: payload.after === 0 ? 2 : 6, data: '两行\n文字' }] }
  }
  const page = component(t, 'LetterJournal.vue', { accountRef: account, task: { id }, type: 'trace' }, request, '{exportAll}')
  await tick()
  await page.exportAll()
  assert.equal(file.type, 'application/x-ndjson')
  const rows = (await file.text()).trimEnd().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(rows.map(row => row.seq), [2, 6])
  assert.equal(rows[1].data, '两行\n文字')
})
