import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { createContext, runInContext, runInNewContext } from 'node:vm'

const client = await readFile(new URL('../dist/desktop/client.js', import.meta.url), 'utf8')
const turn = () => new Promise((resolve) => setImmediate(resolve))

function text(node) {
  if (typeof node === 'string') return node
  return node?.children?.map(text).join('') ?? ''
}

function button(tree, label) {
  for (const node of tree?.children ?? []) {
    if (node?.type === 'button' && (text(node) === label || node.props['aria-label'] === label)) return node
    const found = button(node, label)
    if (found) return found
  }
}

function startService(tree) {
  const power = button(tree, '启动服务')
  assert.equal(power.props.type, 'submit')
  assert.equal(power.props.disabled, false)
  let prevented = false
  find(tree, node => node?.type === 'form').props.onSubmit({ preventDefault() { prevented = true } })
  assert.equal(prevented, true)
}

function find(tree, match) {
  if (match(tree)) return tree
  for (const child of tree?.children ?? []) {
    const found = find(child, match)
    if (found) return found
  }
}

function session(fetch, fileActions = {}, directoryPicker) {
  let registration
  const panels = new Map()
  const navigation = []
  const tabKinds = []
  const states = []
  const cleanups = []
  const effects = []
  const timers = new Set()
  const messages = new Set()
  let index = 0
  runInNewContext(client, {
    window: {
      __ModuleLoader__: { load(plugin) { registration = plugin } },
      __DSH_DIRECTORY_PICKER__: directoryPicker,
      location: { href: 'dsh-app://app/' },
      setInterval: callback => { timers.add(callback); return callback },
      clearInterval(callback) { timers.delete(callback) },
      setTimeout: (callback) => setImmediate(callback),
      addEventListener(type, callback) {
        assert.equal(type, 'message')
        messages.add(callback)
      },
      removeEventListener(_type, callback) { messages.delete(callback) },
    },
    URL,
    Blob,
    AbortController,
    AbortSignal,
    fetch,
  })
  assert.equal(registration.id, 'dsh-plugin-wechat-bot-desktop')
  registration.factory(() => ({
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(initial) {
      const current = index++
      if (!(current in states)) states[current] = initial
      return [states[current], (next) => { states[current] = next }]
    },
    useRef(initial) {
      const current = index++
      if (!(current in states)) states[current] = { current: initial }
      return states[current]
    },
    useEffect(effect, dependencies) {
      const current = index++
      const previous = effects[current]
      if (previous && dependencies.every((value, position) => Object.is(value, previous.dependencies[position]))) return
      previous?.cleanup?.()
      effects[current] = { dependencies, cleanup: effect() }
    },
  })).apply({
    effect(setup) { cleanups.push(setup()) },
    slots: {
      inject(_name, register) { cleanups.push(register()) },
      register({ name }, render) {
        panels.set(name, render)
        return () => panels.delete(name)
      },
    },
    sidebarRightTabs: {
      register(definition) {
        tabKinds.push(definition)
        return () => tabKinds.splice(tabKinds.indexOf(definition), 1)
      },
    },
    sidebarRight: {
      openTab(kind, options) {
        navigation.push(kind)
        if (options?.params?.url) navigation.push(options.params.url)
      },
    },
    fileActions,
  })
  function render(name, props) {
    index = 0
    return panels.get(name)(props)
  }
  return {
    view: props => render('sidebar.right.pane.tab', props),
    sidebar: (wide) => render('sidebar.footer.action', { wide }),
    tick() { for (const callback of timers) callback() },
    sendMessage(event) { for (const callback of messages) callback(event) },
    navigation, tabKinds, panels, dispose() {
      effects.forEach(({ cleanup }) => cleanup?.())
      cleanups.reverse().forEach((cleanup) => cleanup())
    },
  }
}

const stopped = { status: 'stopped', requestedPort: 8000, checks: { listenerReady: false } }
const running = { status: 'running', requestedPort: 8000, url: 'http://127.0.0.1:8000', checks: { listenerReady: true } }

test('reloading the classic desktop script registers the new revision in the same window', () => {
  const ids = []
  const page = createContext({ window: { __ModuleLoader__: { load(entry) { ids.push(entry.id) } } } })
  runInContext(client, page)
  runInContext(client, page)
  assert.deepEqual(ids, ['dsh-plugin-wechat-bot-desktop', 'dsh-plugin-wechat-bot-desktop'])
})

test('the standalone sidebar row opens a project tab and has an accessible collapsed button', t => {
  const renderer = session(() => assert.fail('navigation should not contact the service'))
  t.after(renderer.dispose)
  assert.equal(renderer.panels.has('main'), false)
  assert.equal(renderer.tabKinds[0].kind, 'wechat-workbench')
  assert.equal(renderer.tabKinds[0].guide[0].title(), '微信工作台')
  const sidebar = renderer.sidebar(true)
  assert.equal(sidebar.props['data-wide'], '')
  assert.match(text(sidebar), /flex:0 0 100%/)
  button(sidebar, '微信工作台').props.onClick()
  assert.deepEqual(renderer.navigation, ['wechat-workbench'])
  assert.equal(button(renderer.sidebar(false), '微信').props['aria-label'], '微信工作台')
})

test('an embedded export invokes native Save As while the workbench tab is closed', async t => {
  const id = 'a'.repeat(32)
  const requestId = 'b'.repeat(32)
  const saved = []
  const renderer = session(async (path, options) => {
    if (path === '/wechat-workbench/native-save/claim') {
      return Response.json({ request: { requestId, item: { id, title: '朋友圈', format: 'markdown', extension: 'md' } } })
    }
    if (path === '/wechat-workbench/native-save/result') {
      saved.push(JSON.parse(options.body))
      return Response.json({ ok: true })
    }
    assert.equal(String(path), 'dsh-app://app/wechat-workbench/exports/' + id + '/download')
    return new Response('export contents')
  }, {
    canSaveAs: true,
    async save(source, mode) {
      saved.push(mode, source.name, await (await source.read(new AbortController().signal)).text())
      return { status: 'saved' }
    },
  })
  t.after(renderer.dispose)
  renderer.tick()
  renderer.tick()
  await turn()
  await turn()
  assert.deepEqual(saved, ['saveAs', '朋友圈.md', 'export contents', { requestId, status: 'saved' }])
})

test('annual folders use the existing native picker and report directory selections, cancellation and unsupported clients', async t => {
  const id = 'a'.repeat(32)
  const requestId = 'b'.repeat(32)
  const directory = 'D:\\用户导出目录'
  const cases = [
    [{ pick: async () => directory }, { requestId, status: 'saved', directory }],
    [{ pick: async () => null }, { requestId, status: 'cancelled' }],
    [undefined, { requestId, status: 'failed', reason: 'directory-unavailable' }],
  ]
  for (const [picker, expected] of cases) {
    const result = Promise.withResolvers()
    const renderer = session(async (path, options) => {
      if (path === '/wechat-workbench/native-save/claim') {
        return Response.json({ request: { requestId, item: { id, title: '岁末来信', format: 'folder' } } })
      }
      assert.equal(path, '/wechat-workbench/native-save/result')
      result.resolve(JSON.parse(options.body))
      return Response.json({ ok: true })
    }, {
      canSaveAs: true,
      async save() { assert.fail('目录保存不走文件下载') },
    }, picker)
    t.after(renderer.dispose)
    renderer.tick()
    assert.deepEqual(await result.promise, expected)
  }
})

test('the same tab opens the workbench on startup and restores its settings on stop', async (t) => {
  const requests = []
  const posted = []
  const guest = { postMessage: (...args) => posted.push(args) }
  const renderer = session(async (path, options) => {
    requests.push({ path, options })
    if (path.endsWith('/start')) return Response.json(running)
    if (path.endsWith('/stop')) return Response.json(stopped)
    assert.equal(path, '/wechat-workbench/status')
    return Response.json(stopped)
  })
  t.after(renderer.dispose)
  assert.equal(button(renderer.view(), '启动服务').props.disabled, true)
  await turn()
  const initial = renderer.view()
  assert.equal(find(initial, node => node?.type === 'nav'), undefined)
  assert.equal(find(initial, node => node?.type === 'iframe'), undefined)
  assert.match(find(initial, node => node?.type === 'img').props.src, /^data:image\/svg\+xml;base64,/)
  assert.equal(text(find(initial, node => node?.type === 'form')), '微信工作台监听端口')
  const power = button(initial, '启动服务')
  assert.equal(power.props.title, '启动服务')
  assert.ok(find(power, node => node?.type === 'svg'))
  assert.equal(requests.length, 1)
  startService(initial)
  assert.equal(button(renderer.view(), '启动服务').props.disabled, true)
  await turn()
  assert.equal(requests[1].path, '/wechat-workbench/start')
  assert.equal(requests[1].options.method, 'POST')
  assert.equal(requests[1].options.headers['X-Wechat-Workbench'], '1')
  assert.deepEqual(JSON.parse(requests[1].options.body), { port: 8000 })

  renderer.view()
  await turn()
  const ready = find(renderer.view(), node => node?.type === 'iframe')
  assert.equal(ready.props.src, 'http://127.0.0.1:8000/history#dsh-workbench-panel')
  ready.props.ref.current = { contentWindow: guest }
  ready.props.onLoad()
  assert.equal(posted.at(-1)[0].status, 'running')
  assert.equal(posted.at(-1)[1], running.url)
  assert.deepEqual(renderer.navigation, [])

  const data = { type: 'wechat-workbench:stop' }
  renderer.sendMessage({ source: {}, origin: running.url, data })
  renderer.sendMessage({ source: guest, origin: 'https://outside.example', data })
  assert.equal(requests.length, 2)
  renderer.sendMessage({ source: guest, origin: running.url, data })
  await turn()
  assert.equal(requests.at(-1).path, '/wechat-workbench/stop')
  assert.equal(button(renderer.view(), '启动服务').props.disabled, false)
})

test('Agent bridge accepts only the workbench frame, binds the tab session and correlates run requests', async t => {
  const runId = 'a'.repeat(32)
  const calls = []
  const responses = []
  const guest = { postMessage: (data, origin) => responses.push([JSON.parse(JSON.stringify(data)), origin]) }
  const saves = []
  const renderer = session(async (path, options) => {
    if (path.endsWith('/status')) return Response.json(running)
    if (path.endsWith('/native-save/claim')) return Response.json({ request: null })
    if (path.endsWith('/native-save/session')) return Response.json({})
    calls.push([path, options.method ?? 'GET', options.body && JSON.parse(options.body)])
    if (path.endsWith('?after=2')) return Response.json({ runId, status: 'running', events: [{ seq: 3 }] })
    return Response.json({ runId })
  }, {
    canSaveAs: true,
    async save(source, mode) {
      saves.push({ mode, name: source.name, text: await (await source.read()).text() })
      return { status: 'saved' }
    },
  })
  t.after(renderer.dispose)
  const render = sessionId => renderer.view({ sessionId })
  render('old')
  await turn()
  render('old')
  await turn()
  const frame = find(render('old'), node => node?.type === 'iframe')
  frame.props.ref.current = { contentWindow: guest }
  render('current')
  responses.length = 0
  function send(action, payload, overrides) {
    const data = { type: 'wechat-workbench:agent', requestId: action + '-request', action, payload }
    renderer.sendMessage({ origin: running.url, source: guest, data, ...overrides })
  }
  const input = { groupId: 'room@chatroom', memberId: 'a', text: '你怎么看我？', sessionId: 'untrusted' }
  send('start', input, { source: {} })
  send('start', input, { origin: 'http://127.0.0.1:9000' })
  send('poll', { runId: '../stop', after: 1 })
  send('poll', { runId, after: -1 })
  send('cancel', { runId: 'invalid' })
  send('export', { runId, file: 'invalid' })
  send('stop', {})
  assert.equal(calls.length, 0)
  send('start', input)
  send('poll', { runId, after: 2 })
  send('cancel', { runId })
  await turn()
  assert.deepEqual(calls, [
    ['/wechat-workbench/agent/runs', 'POST', { ...input, sessionId: 'current' }],
    ['/wechat-workbench/agent/runs/' + runId + '?after=2', 'GET', undefined],
    ['/wechat-workbench/agent/runs/' + runId + '/cancel', 'POST', {}],
  ])
  assert.deepEqual(responses, ['start', 'poll', 'cancel'].map(action => [{
    type: 'wechat-workbench:agent-result', requestId: action + '-request',
    result: action === 'poll' ? { runId, status: 'running', events: [{ seq: 3 }] } : { runId },
  }, running.url]))
  const lines = '{"phase":"tool"}\n'
  const file = new Blob([lines], { type: 'application/x-ndjson' })
  send('export', { runId, file }, { source: {} })
  send('export', { runId, file: new Blob([lines], { type: 'text/html' }) })
  send('export', { runId, file, name: 'ignored.html' })
  await turn()
  assert.deepEqual(saves, [{ mode: 'saveAs', name: 'agent-' + runId + '.jsonl', text: lines }])
  assert.deepEqual(responses.at(-1)[0].result, { runId, status: 'saved' })
})

test('the launch form validates the port and submits a custom port once', async t => {
  const ports = []
  const renderer = session(async (path, options) => {
    if (path.endsWith('/start')) ports.push(JSON.parse(options.body).port)
    return Response.json(stopped)
  })
  t.after(renderer.dispose)
  renderer.view()
  await turn()
  const port = find(renderer.view(), node => node?.type === 'input')
  port.props.onChange({ currentTarget: { value: '65536' } })
  startService(renderer.view())
  assert.match(text(renderer.view()), /0–65535/)
  assert.deepEqual(ports, [])
  port.props.onChange({ currentTarget: { value: '0' } })
  const form = renderer.view()
  startService(form)
  startService(form)
  await turn()
  assert.deepEqual(ports, [0])
})

test('a failed launch offers diagnostics and can return to the power button', async t => {
  const requests = []
  const failed = { ...stopped, status: 'failed', error: '端口 8000 已被占用' }
  let snapshot = stopped
  let logs = []
  const renderer = session(async (path, options) => {
    requests.push(path)
    if (path.endsWith('/status')) return Response.json(snapshot)
    if (path.endsWith('/start')) return Response.json(snapshot = failed)
    assert.equal(path, '/wechat-workbench/logs')
    assert.equal(options.cache, 'no-store')
    assert.equal(options.credentials, 'same-origin')
    return Response.json({ items: logs })
  })
  t.after(renderer.dispose)
  renderer.view()
  await turn()
  const initial = renderer.view()
  assert.equal(button(initial, '启动服务').props.disabled, false)
  assert.equal(find(initial, node => node?.type === 'input').props.value, '8000')
  assert.equal(button(initial, '查看运行日志'), undefined)
  startService(initial)
  await turn()
  const failure = renderer.view()
  assert.match(text(failure), /启动或运行失败/)
  assert.match(text(failure), /端口 8000 已被占用/)
  button(failure, '查看运行日志').props.onClick()
  renderer.view()
  await turn()
  assert.match(text(renderer.view()), /暂无运行日志/)
  logs = [{ source: 'plugin', timestamp: '2026-12-20T10:00:00.000Z', level: 'error', message: failed.error }]
  button(renderer.view(), '刷新日志').props.onClick()
  renderer.view()
  await turn()
  assert.match(text(renderer.view()), /工作台插件错误端口 8000 已被占用/)
  logs.push({ ...logs[0], source: 'server', message: '监听端口失败 · EADDRINUSE' })
  button(renderer.view(), '刷新日志').props.onClick()
  renderer.view()
  await turn()
  assert.match(text(renderer.view()), /本机服务错误监听端口失败 · EADDRINUSE/)
  button(renderer.view(), '返回启动面板').props.onClick()
  assert.equal(button(renderer.view(), '启动服务').props.disabled, false)
  assert.equal(requests.filter(path => path.endsWith('/start')).length, 1)
})

test('status and log request failures leave the panel diagnostics and log location accessible', async t => {
  const renderer = session(async path => {
    const status = path.endsWith('/status') ? 500 : 503
    return Response.json({ error: '接口异常' }, { status })
  })
  t.after(renderer.dispose)
  renderer.view()
  await turn()
  const failure = renderer.view()
  assert.match(text(failure), /状态暂不可读/)
  assert.equal(button(failure, '启动服务').props.disabled, true)
  button(failure, '查看运行日志').props.onClick()
  renderer.view()
  await turn()
  const panel = renderer.view()
  assert.match(text(panel), /控制页错误读取服务状态失败.*HTTP 500/)
  assert.match(text(panel), /无法更新日志.*HTTP 503.*server\.log/)
  assert.equal(button(panel, '刷新日志').props.disabled, false)
})

test('native-capable DSH opens the workbench with a host-issued save grant', async (t) => {
  const grant = 'b'.repeat(64)
  const renderer = session(async (path, options) => {
    if (path.endsWith('/status')) return Response.json(running)
    assert.equal(path, '/wechat-workbench/native-save/session')
    assert.equal(options.method, 'POST')
    assert.equal(options.credentials, 'same-origin')
    return Response.json({ grant, url: running.url })
  }, { canSaveAs: true })
  t.after(renderer.dispose)
  renderer.view()
  await turn()
  renderer.view()
  await turn()
  assert.equal(find(renderer.view(), node => node?.type === 'iframe').props.src,
    `http://127.0.0.1:8000/history#dsh-workbench-panel=${grant}`)
  assert.deepEqual(renderer.navigation, [])
})

for (const item of [
  { title: '联系人', format: 'csv', extension: 'csv', filename: '本机账号-联系人-共1人-导出时间-2026-12-04.csv' },
  { title: '我的朋友圈', format: 'markdown', extension: 'md', filename: '本机账号-朋友圈记录-2026-03-02~2026-03-05-共2条.md' },
]) {
  test(`the workbench native save relay preserves ${item.extension} filenames`, async (t) => {
    const downloaded = []
    const exportId = 'a'.repeat(32)
    const renderer = session(
      async (path) => {
        if (path === '/wechat-workbench/native-save/claim') {
          return Response.json({ request: { requestId: 'b'.repeat(32), item: { ...item, id: exportId } } })
        }
        if (path === '/wechat-workbench/native-save/result') return Response.json({ ok: true })
        assert.equal(String(path), 'dsh-app://app/wechat-workbench/exports/' + exportId + '/download')
        return new Response('export bytes')
      },
      {
        canSaveAs: true,
        async save(source, mode) {
          downloaded.push(mode, source.name, await (await source.read(new AbortController().signal)).text())
          return { status: 'saved', path: item.filename }
        },
      },
    )
    t.after(renderer.dispose)
    renderer.tick()
    await turn()
    assert.deepEqual(downloaded, ['saveAs', item.filename, 'export bytes'])
  })
}
