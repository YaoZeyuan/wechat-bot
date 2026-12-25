const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vue = require('vue')
const { parse } = require('vue/compiler-sfc')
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

test('switching the selected account clears the prior letter immediately and ignores late data', async t => {
  const mine = vue.ref({ account_ref: account })
  const replies = []
  const request = async () => new Promise(resolve => replies.push(resolve))
  const page = component(t, 'YearEndLetter.vue', {}, request, '{current,tasks}', {
    './readerContext': { selectedReaderAccount: mine, readerContextError: vue.ref('') },
  })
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
