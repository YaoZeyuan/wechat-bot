import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import test from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { createWorkbenchRoute } from '../dist/host.js'
import { LetterBridge } from '../dist/letter-bridge.js'
import { McpController } from '../apps/server/dist/mcp/mcp-controller.js'

const taskId = 'a'.repeat(32)
const input = { action: 'start', accountRef: 'f'.repeat(24), scopeToken: 'c'.repeat(32), year: 2026,
  model: 'synthetic', excluded: ['room@chatroom'] }

test('only the local DSH owner can submit letter commands with the workbench marker', async () => {
  const submitted = []
  const route = createWorkbenchRoute({
    letter(command) {
      submitted.push(command)
      if (command.action === 'resume') throw Object.assign(new Error('工作台服务已停止'), { status: 409 })
      return { id: taskId }
    },
  })
  const local = '127.0.0.1:8111'
  async function submit({ kind = 'owner', method = 'POST', url = '/wechat-workbench/letter', host = local,
    origin = 'http://' + local, peer = '127.0.0.1', marker = '1', format = 'application/json', body = input } = {}) {
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      method, url, socket: { remoteAddress: peer },
      headers: { host, origin, 'x-wechat-workbench': marker, 'content-type': format },
    })
    const response = {
      writeHead(status, headers) { this.status = status; this.headers = headers },
      end(payload) { this.body = JSON.parse(payload) },
    }
    await route(request, response, kind ? { principal: { kind } } : undefined)
    return response
  }
  for (const options of [
    { kind: 'guest' }, { kind: null }, { kind: 'plugin' }, { marker: '' },
    { origin: 'https://example.invalid' }, { peer: '192.0.2.1' }, { host: 'other.invalid' },
  ]) assert.equal((await submit(options)).status, 403)
  assert.equal((await submit({ method: 'GET' })).status, 404)
  assert.equal((await submit({ url: '/wechat-workbench/letter/start' })).status, 404)
  assert.equal((await submit({ format: 'text/plain' })).status, 415)
  assert.equal((await submit({ body: [input] })).status, 400)
  assert.equal((await submit({ body: { data: 'x'.repeat(1024 * 1024) } })).status, 413)
  assert.deepEqual(submitted, [])
  const reply = await submit()
  assert.equal(reply.status, 200)
  assert.equal(reply.headers['Cache-Control'], 'no-store')
  assert.deepEqual(reply.body, { id: taskId })
  assert.deepEqual(submitted, [input])
  const stopped = await submit({ body: { action: 'resume', id: taskId, accountRef: input.accountRef } })
  assert.equal(stopped.status, 409)
  assert.equal(stopped.body.error, '工作台服务已停止')
})

function ipc() {
  const sent = []
  const child = Object.assign(new EventEmitter(), {
    connected: true,
    send(message, callback) { sent.push(message); callback(null) },
  })
  const respond = (index, fields) => child.emit('message', {
    type: 'wechat-bot:letter-result', requestId: sent[index].requestId, ...fields,
  })
  return { bridge: new LetterBridge(child), child, sent, respond }
}

test('letter IPC routes simultaneous requests by ID and ignores stale, unrelated and duplicate replies', async () => {
  const { bridge, child, sent, respond } = ipc()
  const start = bridge.request(input)
  const list = bridge.request({ action: 'list', accountRef: input.accountRef })
  assert.equal(sent[0].type, 'wechat-bot:letter-control')
  assert.deepEqual(sent[0].input, input)
  assert.match(sent[0].requestId, /^[a-f0-9]{32}$/)
  assert.notEqual(sent[0].requestId, sent[1].requestId)
  respond(0, { type: 'wechat-bot:agent-result', value: { id: 'unrelated' } })
  respond(0, { requestId: 'e'.repeat(32), value: { id: 'stale' } })
  respond(1, { value: { items: [] } })
  respond(1, { value: { items: ['stale'] } })
  assert.deepEqual(await list, { items: [] })
  respond(0, { value: { id: taskId } })
  assert.deepEqual(await start, { id: taskId })
  const failed = bridge.request(input)
  respond(2, { error: '请重新预览当前账号' })
  await assert.rejects(failed, { status: 422, message: '请重新预览当前账号' })
  child.emit('disconnect')
})

test('letter IPC releases in-flight requests on disconnect, send failures and queue saturation', async () => {
  const { bridge, child, sent } = ipc()
  const pending = Array.from({ length: 16 }, () => assert.rejects(bridge.request(input), { status: 422 }))
  assert.throws(() => bridge.request(input))
  assert.equal(sent.length, 16)
  child.connected = false
  child.emit('disconnect')
  await Promise.all(pending)
  assert.throws(() => bridge.request(input))
  for (const send of [() => { throw new Error('closed') }, (_, callback) => callback(new Error('closed'))]) {
    const fixture = ipc()
    fixture.child.send = send
    await assert.rejects(fixture.bridge.request(input), { status: 422 })
  }
})

test('the public MCP route rejects letter actions and private cross-session tools before looking up an account', async () => {
  const mcp = new McpController({ selected() { assert.fail('unexpected account access') } })
  async function call(method, params = {}) {
    const request = { get: () => undefined, is: () => true, body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })) }
    const response = { status(code) { assert.equal(code, 200); return this }, json(body) { this.body = body } }
    await mcp.post(request, response)
    return response.body
  }
  const { result } = await call('tools/list')
  assert.ok(result.tools.length)
  assert.deepEqual(result.tools.filter(t => !t.name.includes('group')).map(t => t.name), [
    'currentUser', 'list_my_conversations', 'submit_queries', 'get_query_progress', 'get_query_result',
  ])
  for (const name of ['letter', 'start_letter', 'year_end_letter', 'read_my_message_batch', 'read_notes', 'save_note']) {
    assert.equal((await call('tools/call', { name, arguments: input })).error.code, -32602)
  }
  assert.equal((await call('wechat-bot:letter-control', input)).error.code, -32601)
})

// Run the compiled DSH desktop entry with a persistent iframe ref. No actual DSH,
// browser, file save or WeChat service is involved.
async function panel(t) {
  const javascript = await readFile(new URL('../dist/desktop/client.js', import.meta.url), 'utf8')
  const origin = 'http://127.0.0.1:8111'
  const calls = [], replies = [], saves = []
  const listeners = new Set()
  const guest = { postMessage(message, target) { replies.push([structuredClone(message), target]) } }
  let plugin, view, index
  const state = [], effects = []
  runInNewContext(javascript, {
    window: {
      __ModuleLoader__: { load(entry) { plugin = entry } },
      setInterval() {}, clearInterval() {},
      addEventListener(type, fn) { if (type === 'message') listeners.add(fn) },
      removeEventListener(type, fn) { if (type === 'message') listeners.delete(fn) },
      location: { href: 'dsh-app://app/' },
    },
    URL, AbortController, AbortSignal, Blob,
    async fetch(url, init) {
      if (url === '/wechat-workbench/status') return Response.json({
        status: 'running', requestedPort: 8111, checks: { listenerReady: true }, url: origin,
      })
      if (url === '/wechat-workbench/native-save/session') return Response.json({})
      calls.push([url, init.method, init.headers['X-Wechat-Workbench'], JSON.parse(init.body)])
      if (JSON.parse(init.body).action === 'resume') return Response.json({ error: '请切换到原账号' }, { status: 409 })
      return Response.json({ id: taskId })
    },
  })
  plugin.factory(() => ({
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(initial) {
      const slot = index++
      if (!(slot in state)) state[slot] = initial
      return [state[slot], next => { state[slot] = next }]
    },
    useRef(initial) { return state[index++] ??= { current: initial } },
    useEffect(start, deps) {
      const slot = index++
      const previous = effects[slot]
      if (previous && deps.every((value, i) => Object.is(previous.deps[i], value))) return
      previous?.stop?.()
      effects[slot] = { deps, stop: start() }
    },
  })).apply({
    effect(setup) { t.after(setup()) },
    slots: {
      inject(_, register) { t.after(register()) },
      register({ name }, render) { if (name === 'sidebar.right.pane.tab') view = render; return () => {} },
    },
    sidebarRightTabs: { register() { return () => {} } },
    fileActions: {
      canSaveAs: true,
      async save(source, mode) {
        saves.push([source.name, mode, await (await source.read()).text()])
        return { status: 'saved' }
      },
    },
  })
  t.after(() => { for (const hook of effects) hook?.stop?.() })
  function iframe(node) {
    if (node?.type === 'iframe') return node
    for (const child of node?.children ?? []) {
      const found = iframe(child)
      if (found) return found
    }
  }
  let frame
  for (let i = 0; i < 3; i++) {
    index = 0
    frame = iframe(view({ sessionId: 'dsh' }))
    await turn()
  }
  frame.props.ref.current = { contentWindow: guest }
  function send(requestId, payload, fields) {
    const data = { type: 'wechat-workbench:letter', requestId, payload }
    for (const fn of listeners) fn({ origin, source: guest, data, ...fields })
  }
  return { origin, calls, replies, saves, send }
}

test('desktop relays only the exact active frame’s letter command, including request ID and HTTP failure', async t => {
  const { origin, calls, replies, send } = await panel(t)
  send('stranger', input, { source: {} })
  send('different-origin', input, { origin: 'http://127.0.0.1:8112' })
  send('too-long'.repeat(15), input)
  send(1, input)
  send('invalid', null)
  send('begin', input)
  send('retry', { action: 'resume', id: taskId })
  await turn()
  assert.deepEqual(calls, [
    ['/wechat-workbench/letter', 'POST', '1', input],
    ['/wechat-workbench/letter', 'POST', '1', { action: 'resume', id: taskId }],
  ])
  assert.equal(replies.length, 2)
  assert.deepEqual(replies.find(([reply]) => reply.requestId === 'begin'),
    [{ type: 'wechat-workbench:letter-result', requestId: 'begin', result: { id: taskId } }, origin])
  const [failure, target] = replies.find(([reply]) => reply.requestId === 'retry')
  assert.equal(target, origin)
  assert.match(failure.error, /请切换到原账号.*409/)
})

test('desktop saves a JSONL blob locally, rejects an invalid filename or MIME type, and never posts the file to the service', async t => {
  const { origin, calls, replies, saves, send } = await panel(t)
  const data = '{"note":"模拟事件"}\n'
  const file = new Blob([data], { type: 'application/x-ndjson' })
  send('bad-id', { action: 'export', id: '../other', file })
  send('bad-type', { action: 'export', id: taskId, file: new Blob([data], { type: 'text/html' }) })
  send('ok', { action: 'export', id: taskId, file })
  await turn()
  assert.deepEqual(calls, [])
  assert.deepEqual(saves, [['year-end-letter-' + taskId + '.jsonl', 'saveAs', data]])
  assert.equal(replies.length, 3)
  assert.equal(replies.filter(([reply]) => reply.error).length, 2)
  assert.deepEqual(replies.find(([reply]) => reply.requestId === 'ok'),
    [{ type: 'wechat-workbench:letter-result', requestId: 'ok', result: { status: 'saved' } }, origin])
})
