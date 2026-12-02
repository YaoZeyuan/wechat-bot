const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const ts = require('typescript')
const vue = require('vue')

function load(name, deps, globals) {
  const source = readFileSync(path.join(__dirname, '../src', name + '.ts'), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
  const exports = {}
  new Function('exports', 'require', ...Object.keys(globals), outputText)(exports, key => deps[key], ...Object.values(globals))
  return exports
}

function harness(format) {
  const account = 'a'.repeat(24)
  const id = 'b'.repeat(32)
  const requestId = 'c'.repeat(32)
  const selected = vue.shallowRef({ account_ref: account })
  const requests = [], downloads = [], timers = new Set()
  const job = { id, session_id: 'fixture', created_at: '2026-12-01T09:00:00+08:00', format, status: 'queued', can_cancel: true }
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
  const tracker = load('submittedExport', { vue, './readerContext': { selectedReaderAccount: selected }, './workspaceExports': api }, {
    setTimeout: fn => { timers.add(fn); return fn },
    clearTimeout: fn => timers.delete(fn),
    document: { body: { append() {} }, createElement: () => ({ click() { downloads.push(this.href) }, remove() {} }) },
  })
  return {
    job, account, selected, requests, downloads, timers, api, requestId,
    submit: () => tracker.submitExport(account, 'fixture', format, 'day', '', ''),
    onGet: fn => { get = fn },
    onCancel: fn => { cancel = fn },
    async tick() {
      for (const fn of [...timers]) { timers.delete(fn); fn() }
      await new Promise(resolve => setImmediate(resolve))
    },
  }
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
