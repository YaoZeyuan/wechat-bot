import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const client = await readFile(new URL('../dist/desktop/client.js', import.meta.url), 'utf8')
const turn = () => new Promise((resolve) => setImmediate(resolve))

function text(node) {
  if (typeof node === 'string') return node
  return node?.children?.map(text).join('') ?? ''
}

function button(tree, label) {
  for (const node of tree?.children ?? []) {
    if (node?.type === 'button' && text(node) === label) return node
    const found = button(node, label)
    if (found) return found
  }
}

function session(fetch, fileActions = {}) {
  let registration
  const panels = new Map()
  const navigation = []
  const states = []
  const cleanups = []
  const effects = []
  let index = 0
  runInNewContext(client, {
    window: {
      __ModuleLoader__: { load(plugin) { registration = plugin } },
      location: { href: 'dsh-app://app/' },
      setInterval: () => 1,
      clearInterval() {},
      setTimeout: (callback) => setImmediate(callback),
    },
    URL,
    AbortController,
    AbortSignal,
    fetch,
  })
  assert.equal(registration.id, 'dsh-wechat-workbench-desktop')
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
    slots: {
      inject(_name, register) { cleanups.push(register()) },
      register({ name }, render) {
        panels.set(name, render)
        return () => panels.delete(name)
      },
    },
    layout: { selectPanel(name) { navigation.push(name) } },
    sidebarRight: { openTab(kind, { params }) { navigation.push(kind, params.url) } },
    fileActions,
  })
  function view() {
    index = 0
    return panels.get('main')()
  }
  return { view, navigation, dispose() {
    effects.forEach(({ cleanup }) => cleanup?.())
    cleanups.reverse().forEach((cleanup) => cleanup())
  } }
}

const stopped = { status: 'stopped', requestedPort: 8000, checks: { listenerReady: false } }
const running = { status: 'running', requestedPort: 8000, url: 'http://127.0.0.1:8000', checks: { listenerReady: true } }

test('panel opens the marked DSH browser tab only after the service starts', async (t) => {
  const requests = []
  const renderer = session(async (path, options) => {
    requests.push({ path, options })
    if (path.endsWith('/start')) return Response.json(running)
    if (path.endsWith('/exports')) return Response.json({ items: [] })
    return Response.json(stopped)
  })
  t.after(renderer.dispose)
  assert.equal(button(renderer.view(), '打开内嵌工作台').props.disabled, true)
  await turn()
  const initial = renderer.view()
  assert.match(text(initial), /验证点.*服务状态 · 自动.*内嵌浏览 · 人工/)
  assert.equal(requests.length, 1)
  button(initial, '启动服务').props.onClick()
  await turn()
  assert.equal(requests[1].path, '/wechat-workbench/start')
  assert.equal(requests[1].options.method, 'POST')
  assert.equal(requests[1].options.headers['X-Wechat-Workbench'], '1')
  assert.deepEqual(JSON.parse(requests[1].options.body), { port: 8000 })

  const ready = renderer.view()
  assert.match(text(ready), /本机监听和健康检查已通过/)
  assert.equal(button(ready, '打开内嵌工作台').props.disabled, false)
  button(ready, '打开内嵌工作台').props.onClick()
  await turn()
  await turn()
  assert.deepEqual(renderer.navigation, [null, 'browser', 'http://127.0.0.1:8000/#dsh-workbench'])

  button(ready, '停止服务').props.onClick()
  await turn()
  assert.equal(requests.at(-1).path, '/wechat-workbench/stop')
  assert.equal(button(renderer.view(), '打开内嵌工作台').props.disabled, true)
})

test('panel loads completed exports automatically and keeps CSV filenames in DSH Desktop Save As', async (t) => {
  const downloaded = []
  const exportId = 'a'.repeat(32)
  const filename = '本机账号-联系人-共1人-导出时间-2026-12-04.csv'
  const renderer = session(
    async (path) => {
      if (path === '/wechat-workbench/status') return Response.json(running)
      if (path === '/wechat-workbench/exports') {
        return Response.json({ items: [{ id: exportId, title: '联系人', format: 'csv', extension: 'csv', filename }] })
      }
      assert.equal(String(path), 'dsh-app://app/wechat-workbench/exports/' + exportId + '/download')
      return new Response('export bytes', { headers: { 'content-type': 'text/csv' } })
    },
    {
      canSaveAs: true,
      async save(source, mode) {
        downloaded.push(mode, source.name, await (await source.read(new AbortController().signal)).text())
        return { status: 'saved', path: 'test.csv' }
      },
    },
  )
  t.after(renderer.dispose)
  renderer.view()
  await turn()
  renderer.view()
  await turn()
  button(renderer.view(), '保存文件').props.onClick()
  await turn()
  assert.deepEqual(downloaded, ['saveAs', filename, 'export bytes'])
  assert.match(text(renderer.view()), /文件已保存/)
})
