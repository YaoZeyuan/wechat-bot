const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const ts = require('typescript')
const vue = require('vue')
const { parse, compileScript } = require('vue/compiler-sfc')
const { renderToString } = require('vue/server-renderer')

function load(name, deps, globals) {
  const source = readFileSync(path.join(__dirname, '../src', name + '.ts'), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const exports = {}
  new Function('exports', 'require', ...Object.keys(globals), outputText)(exports, key => deps[key], ...Object.values(globals))
  return exports
}

function harness(format, kind = 'chat', embedded = false, nativeSave = false) {
  const account = 'a'.repeat(24)
  const id = 'b'.repeat(32)
  const requestId = 'c'.repeat(32)
  const selected = vue.shallowRef({ account_ref: account })
  const requests = [], downloads = [], saves = [], timers = new Set()
  const session = kind === 'moments' ? null : 'fixture'
  const job = { id, kind, session_id: session ?? '', created_at: '2026-12-01T09:00:00+08:00', format, status: 'queued', can_cancel: true }
  let get = () => Response.json({ ...job, status: 'completed' })
  let cancel = () => Response.json({ ...job, status: 'cancelling', can_cancel: false })
  const api = load('workspaceExports', { './api': { readerImageUrl: value => value } }, {
    fetch: async (url, options) => {
      requests.push([url, options])
      if (url.includes('/cancel?')) return cancel()
      if (options.method === 'POST') return Response.json(job, { headers: { 'X-Request-ID': requestId } })
      return get(url)
    },
  })
  const tracker = load('submittedExport', {
    vue, './readerContext': { selectedReaderAccount: selected }, './workspaceExports': api,
    './dshWorkbench': { isDshWorkbench: embedded, hasDshFileSave: nativeSave },
    './workspaceFileSave': { saveWorkspaceFile: (...args) => saves.push(args) },
  }, {
    setTimeout: fn => { timers.add(fn); return fn },
    clearTimeout: fn => timers.delete(fn),
    document: { body: { append() {} }, createElement: () => ({ click() { downloads.push(this.href) }, remove() {} }) },
  })
  return {
    job, account, selected, requests, downloads, saves, timers, api, requestId,
    submit: (range = 'day', start = '', end = '') => tracker.submitExport(account, session, format, range, start, end),
    onGet: fn => { get = fn },
    onCancel: fn => { cancel = fn },
    async tick() {
      for (const fn of [...timers]) { timers.delete(fn); fn() }
      await new Promise(resolve => setImmediate(resolve))
    },
  }
}

test('DSH launch grant is removed from the address and retained only in the current tab', async () => {
  const grant = 'f'.repeat(64)
  const address = new URL('http://127.0.0.1:8000/history?session=fixture#dsh-workbench=' + grant)
  const stored = new Map()
  const requests = []
  const state = { position: 0 }
  const window = {
    location: address,
    history: { state, replaceState(previous, title, url) {
      assert.equal(previous, state)
      address.href = url.href
    } },
    sessionStorage: { getItem: key => stored.get(key), setItem: (key, value) => stored.set(key, value) },
  }
  const embedded = load('dshWorkbench', {}, { URL, window })
  embedded.initializeDshWorkbench()
  assert.equal(embedded.isDshWorkbench, true)
  assert.equal(embedded.hasDshFileSave, true)
  assert.equal(address.href, 'http://127.0.0.1:8000/history?session=fixture')
  let saveResult = { status: 'saved' }
  const reload = load('dshWorkbench', {}, { URL, window, fetch: async (...request) => {
    requests.push(request)
    return Response.json(saveResult)
  } })
  reload.initializeDshWorkbench()
  assert.equal(reload.isDshWorkbench, true)
  assert.equal(reload.hasDshFileSave, true)
  const id = 'b'.repeat(32)
  const account = 'a'.repeat(24)
  assert.deepEqual(await reload.requestDshFileSave(id, account), { status: 'saved' })
  const [[path, options]] = requests
  assert.equal(path, '/api/reader/exports/native-save')
  assert.equal(options.method, 'POST')
  assert.equal(options.headers['X-Wechat-Workbench-Grant'], grant)
  assert.equal(options.redirect, 'error')
  assert.deepEqual(JSON.parse(options.body), { id, account_ref: account })
  saveResult = { status: 'saved', path: 'D:/测试导出/岁末来信' }
  assert.deepEqual(await reload.requestDshFileSave(id, account), saveResult)
  const browser = load('dshWorkbench', {}, { URL, window: { ...window, sessionStorage: { getItem: () => null } } })
  browser.initializeDshWorkbench()
  assert.equal(browser.isDshWorkbench, false)
  assert.equal(browser.hasDshFileSave, false)
  await assert.rejects(browser.requestDshFileSave(id, account), /无法打开 DSH 保存窗口/)
  address.hash = '#dsh-workbench'
  reload.initializeDshWorkbench()
  assert.equal(reload.isDshWorkbench, true)
  assert.equal(reload.hasDshFileSave, false)
  assert.match(reload.dshExportGuidance, /导出任务/)
})

test('the workspace help links send only the DSH launch grant to their local browser-opening endpoints', async () => {
  const grant = 'a'.repeat(64)
  const requests = []
  const window = { location: new URL('http://127.0.0.1:8000/history#dsh-workbench=' + grant), history: { replaceState() {} } }
  const bridge = load('dshWorkbench', {}, { URL, window, fetch: async (...args) => {
    requests.push(args)
    return new Response(null, { status: 204 })
  } })
  bridge.initializeDshWorkbench()
  await bridge.requestDshDocs('project')
  await bridge.requestDshDocs('chat-history')
  const options = {
    method: 'POST', headers: { 'X-Wechat-Workbench-Grant': grant },
    credentials: 'omit', redirect: 'error', cache: 'no-store',
  }
  assert.deepEqual(requests, [['/api/workspace/docs/open', options], ['/api/workspace/docs/chat-history/open', options]])
  window.location.hash = '#dsh-workbench'
  bridge.initializeDshWorkbench()
  await assert.rejects(bridge.requestDshDocs('chat-history'), /重新打开内嵌页面/)
  assert.equal(requests.length, 2)
})

test('DSH panel launch persists inside the iframe without enabling host controls in the system browser', () => {
  const grant = 'e'.repeat(64)
  const address = new URL('http://127.0.0.1:8000/history#dsh-workbench-panel=' + grant)
  const stored = new Map()
  const window = {
    parent: {}, location: address,
    history: { replaceState(state, title, url) { address.href = url.href } },
    sessionStorage: { getItem: key => stored.get(key), setItem: (key, value) => stored.set(key, value) },
  }
  for (const pathname of ['/history', '/service']) {
    address.pathname = pathname
    const embedded = load('dshWorkbench', {}, { URL, window })
    embedded.initializeDshWorkbench()
    assert.equal(embedded.isDshWorkbench, true)
    assert.equal(embedded.isDshWorkbenchPanel, true)
    assert.equal(embedded.hasDshFileSave, true)
    assert.equal(address.hash, '')
  }
  window.parent = window
  const browser = load('dshWorkbench', {}, { URL, window })
  browser.initializeDshWorkbench()
  assert.equal(browser.isDshWorkbenchPanel, false)
  assert.equal(browser.hasDshFileSave, false)
  address.hash = '#dsh-workbench-panel=' + grant
  browser.initializeDshWorkbench()
  assert.equal(browser.isDshWorkbench, false)
  assert.equal(browser.hasDshFileSave, false)
  assert.equal(address.hash, '')
})

test('DSH service status is accepted only from the managed parent with a matching address', () => {
  const requests = [], states = []
  const listeners = new Set()
  const origin = 'dsh-app://app'
  const url = 'http://127.0.0.1:8000'
  const parent = { postMessage: (...args) => requests.push(args) }
  const window = {
    parent, location: new URL(url),
    addEventListener: (type, listener) => { if (type === 'message') listeners.add(listener) },
    removeEventListener: (type, listener) => { if (type === 'message') listeners.delete(listener) },
  }
  const data = { type: 'wechat-workbench:state', status: 'running', requestedPort: 8000, url }
  const emit = event => { for (const listener of listeners) listener({ source: parent, origin, data, ...event }) }
  const context = { isDshWorkbenchPanel: true }
  const bridge = load('dshService', { './dshWorkbench': context }, { window })
  const unsubscribe = bridge.watchDshService(state => states.push(state))
  bridge.requestDshService('status')
  bridge.requestDshService('stop')
  assert.deepEqual(requests, [[{ type: 'wechat-workbench:status' }, '*'], [{ type: 'wechat-workbench:stop' }, '*']])
  emit({ source: {} })
  emit({ origin: 'https://unrelated.example' })
  emit({ origin: 'null' })
  emit({ data: { ...data, url: 'http://127.0.0.1:9000' } })
  emit({ data: { ...data, requestedPort: '8000' } })
  emit({ data: { ...data, status: 'stopped' } })
  emit({ data: { ...data, error: { message: 'failed' } } })
  assert.deepEqual(states, [])
  emit({})
  emit({ origin: 'http://localhost:5173', data: { ...data, status: 'stopping', requestedPort: 0 } })
  assert.deepEqual(states, [
    { status: 'running', requestedPort: 8000, url, error: undefined },
    { status: 'stopping', requestedPort: 0, url, error: undefined },
  ])
  unsubscribe()
  assert.equal(listeners.size, 0)
  context.isDshWorkbenchPanel = false
  bridge.watchDshService(state => states.push(state))
  bridge.requestDshService('stop')
  assert.equal(listeners.size, 0)
  assert.equal(requests.length, 2)
})

test('DSH manual and automatic saves for the same job share progress and allow retry', async () => {
  const account = 'a'.repeat(24)
  const id = 'b'.repeat(32)
  let calls = 0
  let finish
  const saves = load('workspaceFileSave', { vue, './dshWorkbench': { requestDshFileSave: () => {
    calls++
    return new Promise(resolve => { finish = resolve })
  } } }, {})
  const automatic = saves.saveWorkspaceFile(id, account)
  await saves.saveWorkspaceFile(id, account)
  assert.equal(calls, 1)
  assert.equal(saves.workspaceFileSaveProgress(id, account).status, 'pending')
  finish({ status: 'cancelled' })
  await automatic
  assert.equal(saves.workspaceFileSaveProgress(id, account).status, 'cancelled')
  const retried = saves.saveWorkspaceFile(id, account)
  assert.equal(calls, 2)
  finish({ status: 'saved', path: 'D:/测试导出/岁末来信' })
  await retried
  assert.deepEqual(saves.workspaceFileSaveProgress(id, account), { status: 'saved', path: 'D:/测试导出/岁末来信' })
})

test('DSH roster submission queues a ready CSV for the current account and optional group', async () => {
  const requests = []
  const account = 'a'.repeat(24)
  const signal = new AbortController().signal
  const api = load('workspaceExports', { './api': { readerImageUrl: value => value } }, {
    fetch: async (url, request) => {
      requests.push([url, request])
      return Response.json({ id: 'b'.repeat(32), kind: 'roster', status: 'completed', format: 'csv' })
    },
  })
  for (const group of [undefined, 'fixture@chatroom']) {
    const job = await api.submitRosterExport(account, group, signal)
    const [url, request] = requests.at(-1)
    assert.equal(url, '/api/reader/exports/roster')
    assert.equal(request.method, 'POST')
    assert.equal(request.signal, signal)
    assert.deepEqual(JSON.parse(request.body), { account_ref: account, ...(group ? { group_id: group } : {}) })
    assert.equal(api.exportDownloadUrl(job, account), '/api/reader/exports/chat/' + job.id + '/csv?account_ref=' + account)
  }
})

test('folder exports save through DSH and never expose a browser file URL', async () => {
  const account = 'a'.repeat(24)
  const id = 'b'.repeat(32)
  const api = load('workspaceExports', { './api': { readerImageUrl: value => value } }, {})
  const filename = path.join(__dirname, '../src/WorkspaceExportSave.vue')
  const { descriptor } = parse(readFileSync(filename, 'utf8'), { filename })
  const script = compileScript(descriptor, { id: 'native-folder-save', inlineTemplate: true })
  const { outputText } = ts.transpileModule(script.content, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const saves = []
  let clicked
  async function render(format, hasDshFileSave, progress) {
    const exports = {}
    const deps = { vue, './workspaceExports': api, './dshWorkbench': { hasDshFileSave },
      './workspaceFileSave': { workspaceFileSaveProgress: () => progress, saveWorkspaceFile: (...args) => saves.push(args) } }
    new Function('require', 'exports', 'window', outputText)(
      key => deps[key], exports, { location: new URL('http://127.0.0.1:8000') })
    const app = vue.createSSRApp(exports.default, { jobId: id, accountRef: account, format })
    app.component('a-button', (_, { attrs, slots }) => {
      clicked = attrs.onClick
      return vue.h('button', null, slots.default())
    })
    return renderToString(app)
  }
  assert.throws(() => api.exportDownloadUrl({ id, format: 'folder' }, account), /DSH/)
  const folder = await render('folder', true, { status: 'saved', path: 'D:/测试导出/岁末来信' })
  assert.match(folder, /保存文件夹/)
  assert.match(folder, /文件夹已保存到 D:\/测试导出\/岁末来信/)
  assert.doesNotMatch(folder, /下载地址/)
  clicked()
  assert.deepEqual(saves, [[id, account]])
  const noGrant = await render('folder', false)
  assert.match(noGrant, /DSH 工作台/)
  assert.doesNotMatch(noGrant, /下载地址/)
  const folderError = await render('folder', true, { status: 'failed', detail: '目录不可写' })
  assert.match(folderError, /目录不可写/)
  assert.doesNotMatch(folderError, /下载地址/)
  const legacy = await render('html', false)
  assert.match(legacy, /下载地址/)
  assert.ok(legacy.includes('/' + id + '/zip?account_ref=' + account))
})

for (const [format, kind] of [['txt', 'chat'], ['html', 'moments']]) {
  test('尚未启用原生保存的 DSH 标签保留 ' + format + ' 导出任务', async () => {
    const h = harness(format, kind, true)
    const task = h.submit()
    await h.tick()
    await h.tick()
    assert.equal(task.pending, false)
    assert.equal(task.job.status, 'completed')
    assert.equal(task.job.id, h.job.id)
    assert.deepEqual(h.downloads, [])
    assert.deepEqual(h.saves, [])
    assert.equal(h.timers.size, 0)
  })

  test('DSH ' + format + ' 导出完成后自动请求保存一次，可先关闭进度窗口', async () => {
    const h = harness(format, kind, true, true)
    const dialog = vue.effectScope()
    const task = dialog.run(h.submit)
    dialog.stop()
    await h.tick()
    await h.tick()
    await h.tick()
    assert.equal(task.job.status, 'completed')
    assert.deepEqual(h.saves, [[h.job.id, h.account]])
    assert.deepEqual(h.downloads, [])
    assert.equal(h.timers.size, 0)
  })
}

for (const [format, range, suffix] of [
  ['markdown', 'all', 'md'], ['html', 'all', 'zip'],
  ['markdown', 'year', 'md'], ['markdown', 'halfyear', 'md'], ['html', 'month', 'zip'], ['html', 'custom', 'zip'],
]) {
  test('朋友圈 ' + format + ' ' + range + ' 使用本账号与日期范围，关闭弹窗后仅下载一次', async () => {
    const h = harness(format, 'moments')
    const scope = vue.effectScope()
    scope.run(() => h.submit(range, '2026-01-01', '2026-12-01'))
    scope.stop()
    const [url, request] = h.requests[0]
    assert.equal(url, '/api/reader/exports/moments')
    assert.deepEqual(JSON.parse(request.body), { account_ref: h.account, format, range,
      ...(range === 'custom' ? { start: '2026-01-01', end: '2026-12-01' } : {}) })
    await h.tick()
    await h.tick()
    await h.tick()
    assert.deepEqual(h.downloads, ['/api/reader/exports/chat/' + h.job.id + '/' + suffix + '?account_ref=' + h.account])
    assert.equal(h.timers.size, 0)
  })
}

for (const [format, suffix] of [['html', 'zip'], ['txt', 'txt']]) {
  test(format + ' download survives closing the submitting component and triggers once', async () => {
    const h = harness(format)
    const dialog = vue.effectScope()
    const task = dialog.run(h.submit)
    dialog.stop()
    await h.tick()
    assert.equal(task.job.request_id, h.requestId)
    await h.tick()
    assert.equal(task.pending, false)
    assert.deepEqual(h.downloads, ['/api/reader/exports/chat/' + h.job.id + '/' + suffix + '?account_ref=' + h.account])
    assert.equal(h.timers.size, 0)
    h.onGet(() => Response.json([{ ...h.job, status: 'completed' }]))
    await h.api.listChatExports(h.account, new AbortController().signal)
    await h.tick()
    assert.equal(h.downloads.length, 1)
  })
}

test('an account switch invalidates a late completion, even after switching back', async () => {
  const h = harness('html')
  let finish
  h.onGet(() => new Promise(resolve => { finish = resolve }))
  const task = h.submit()
  await h.tick()
  await h.tick()
  h.selected.value = { account_ref: 'other' }
  h.selected.value = { account_ref: h.account }
  finish(Response.json({ ...h.job, status: 'completed' }))
  await h.tick()
  assert.equal(task.pending, false)
  assert.equal(task.job, undefined)
  assert.deepEqual(h.downloads, [])
})

test('a failed status request retains its own HTTP request id and the original submission', async () => {
  const h = harness('txt')
  const trace = 'd'.repeat(32)
  h.onGet(() => Response.json({ detail: '未找到这次导出' }, { status: 404, headers: { 'X-Request-ID': trace } }))
  const task = h.submit()
  await h.tick()
  await h.tick()
  assert.equal(task.pending, false)
  assert.equal(task.job.id, h.job.id)
  assert.equal(task.job.request_id, h.requestId)
  assert.equal(task.requestId, trace)
  assert.deepEqual(h.downloads, [])
})

test('only a capable queued or running export exposes cancellation', () => {
  const h = harness('html')
  assert.equal(h.api.canCancelChatExport({ status: 'running' }), false)
  for (const status of ['queued', 'running', 'cancelling', 'cancelled', 'completed', 'failed']) {
    assert.equal(h.api.canCancelChatExport({ status, can_cancel: true }), ['queued', 'running'].includes(status))
  }
})

test('朋友圈 HTML 的统计阶段只报告已经检查的动态', () => {
  const { job, api } = harness('html', 'moments')
  const scanning = { ...job, status: 'running', image_progress: { phase: 'scanning', scanned_posts: 1200, total: null } }
  assert.deepEqual(api.momentsImageProgress(scanning), {
    title: '正在统计需要下载的图片', detail: '已检查 1,200 条动态', meter: { max: 1 },
  })
  assert.equal(api.momentsImageProgress({ ...scanning, status: 'cancelled' }).meter, undefined)
  for (const values of [{ format: 'markdown' }, { kind: 'chat' }, { status: 'queued' }, { image_progress: undefined }]) {
    assert.equal(api.momentsImageProgress({ ...scanning, ...values }), undefined)
  }
})

test('扫描获得图片总数后显示缓存核对进度，待下载数仍待核定', () => {
  const { job, api } = harness('html', 'moments')
  const status = (checked, total, state = 'running') => api.momentsImageProgress({
    ...job, status: state, image_progress: { phase: 'scanning', scanned_posts: 100, checked, total, to_download: null },
  })
  assert.deepEqual(status(0, 1234), {
    title: '正在核对图片缓存', detail: '已核对 0 / 1,234 张', meter: { value: 0, max: 1234 },
  })
  assert.equal(status(31, 1234).detail, '已核对 31 / 1,234 张')
  assert.equal(status(31, 1234, 'cancelled').title, '图片缓存核对未完成')
  assert.equal(status(0, 0).meter, undefined)
  assert.equal(status(null, 1234).detail, '已检查 100 条动态')
})

test('下载进度的分母仅含计划下载项，完成数包括下载、失败和队列内缓存复用', () => {
  const { job, api } = harness('html', 'moments')
  const progress = { phase: 'downloading', scanned_posts: 12, total: 21, cached: 10,
    unavailable: 1, to_download: 10, downloaded: 3, failed: 1, reused: 2 }
  const running = { ...job, status: 'running', image_progress: progress }
  const result = api.momentsImageProgress(running)
  assert.equal(result.title, '已下载 3 / 10 张')
  assert.equal(result.remaining, '剩余 4 张')
  assert.equal(result.detail, '共 21 张图片 · 已缓存 10 张 · 下载时复用缓存 2 张 · 下载失败 1 张 · 缺少可用地址 1 张')
  assert.deepEqual(result.meter, { value: 6, max: 10 })
  const retrying = { ...running, image_progress: { ...progress, retrying: 2 } }
  assert.match(api.momentsImageProgress(retrying).detail, /重试中 2 张 · 下载失败 1 张/)
  assert.equal(api.momentsImageProgress(retrying).remaining, '剩余 4 张')
  assert.doesNotMatch(api.momentsImageProgress({ ...retrying, status: 'cancelled' }).detail, /重试中/)
  const cancelled = api.momentsImageProgress({ ...running, status: 'cancelled' })
  assert.equal(cancelled.remaining, '未处理 4 张')
  assert.equal(cancelled.title, result.title)
  const done = api.momentsImageProgress({ ...running, status: 'completed', image_progress: { ...progress, phase: 'done', downloaded: 7 } })
  assert.equal(done.remaining, '剩余 0 张')
  assert.deepEqual(done.meter, { value: 10, max: 10 })
})

test('真实空范围、全部缓存、只有不可用地址都没有虚构的下载任务', () => {
  const { job, api } = harness('html', 'moments')
  for (const [cached, unavailable, title] of [
    [0, 0, '所选范围没有图片'], [5, 0, '全部图片已缓存'], [0, 2, '没有需要下载的图片'],
  ]) {
    const result = api.momentsImageProgress({ ...job, status: 'running', image_progress: { phase: 'done',
      scanned_posts: 5, total: cached + unavailable, cached, unavailable, to_download: 0, downloaded: 0, failed: 0, reused: 0 } })
    assert.equal(result.title, title)
    assert.equal(result.meter, undefined)
  }
})

test('an accepted cancellation survives a stale poll, stops polling when cancelled, and never downloads', async () => {
  const h = harness('txt')
  const task = h.submit()
  await h.tick()
  let finish
  h.onGet(() => new Promise(resolve => { finish = resolve }))
  await h.tick()
  task.updateJob(await h.api.cancelChatExport(h.job.id, h.account))
  assert.equal(task.job.status, 'cancelling')
  assert.equal(task.job.request_id, h.requestId)
  assert.equal(h.requests.at(-1)[0], '/api/reader/exports/chat/' + h.job.id + '/cancel?account_ref=' + h.account)
  assert.equal(h.requests.at(-1)[1].method, 'POST')
  finish(Response.json({ ...h.job, status: 'running' }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(task.job.status, 'cancelling')
  h.onGet(() => Response.json({ ...h.job, status: 'cancelled' }))
  await h.tick()
  assert.equal(task.job.status, 'cancelled')
  assert.equal(task.pending, false)
  assert.equal(h.timers.size, 0)
  assert.deepEqual(h.downloads, [])
})

test('a rejected cancellation leaves the original export available', async () => {
  const h = harness('html')
  const task = h.submit()
  await h.tick()
  h.onCancel(() => Response.json({ detail: '旧接口' }, { status: 405 }))
  await assert.rejects(h.api.cancelChatExport(task.job.id, h.account), error => error.status === 405)
  assert.equal(task.job.id, h.job.id)
  assert.equal(task.pending, true)
  await h.tick()
  assert.equal(task.job.status, 'completed')
  assert.equal(h.downloads.length, 1)
})
