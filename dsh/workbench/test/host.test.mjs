import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { apply, createWorkbenchRoute, workbenchRuntime } from '../dist/host.js'

test('resolves the workspace builds when DSH links the source plugin folder', async () => {
  const plugin = fileURLToPath(new URL('../', import.meta.url))
  const workspace = await realpath(fileURLToPath(new URL('../../../', import.meta.url)))
  assert.deepEqual(workbenchRuntime(plugin), {
    entry: join(workspace, 'apps', 'server', 'dist', 'main.js'),
    webDist: join(workspace, 'web', 'dist'),
    pluginsDir: join(workspace, 'plugins'),
  })
})

test('resolves assembled plugin resources and honors an explicit runtime directory', async t => {
  const plugin = await realpath(await mkdtemp(join(tmpdir(), 'wechat-workbench-layout-')))
  t.after(() => rm(plugin, { recursive: true, force: true }))
  assert.equal(workbenchRuntime(plugin).entry, join(plugin, 'runtime', 'server', 'dist', 'main.js'))
  const source = fileURLToPath(new URL('../', import.meta.url))
  assert.equal(workbenchRuntime(source, plugin).webDist, join(plugin, 'web'))
})

test('exposes read-only service discovery and registers the control route without starting it', async () => {
  let route
  let released = false
  let shutdown
  let capability
  apply({
    connection: { requestRejection: () => 401 },
    provide(name, value) {
      assert.equal(name, 'wechatWorkbench')
      capability = value
    },
    effect(setup) { shutdown = setup() },
    webServer: { register(value) { route = value; return () => { released = true } } },
  })
  assert.equal(route.path, '/wechat-workbench')
  assert.equal(route.auth, 'required')
  assert.equal(typeof route.handler, 'function')
  assert.deepEqual(Object.keys(capability), ['status'])
  assert.deepEqual(capability.status(), { status: 'stopped', requestedPort: 8000, checks: { listenerReady: false } })
  await shutdown()
  assert.equal(released, true)
})

test('DSH passes the authenticated owner to the panel, and missing or non-owner peers cannot read logs or start', async t => {
  let route, dispose
  const dataDir = await mkdtemp(join(tmpdir(), 'wechat-workbench-host-'))
  apply({
    connection: { admit() { assert.fail('WebServer already admitted this request') } },
    provide() {},
    effect(setup) { dispose = setup() },
    webServer: { register(value) { route = value; return () => {} } },
  }, { dataDir, runtimeDir: dataDir })
  const server = createServer((request, response) => {
    const kind = request.headers['x-test-peer']
    return route.handler(request, response, kind ? { principal: { kind } } : undefined)
  })
  t.after(async () => {
    server.close()
    await dispose()
    await rm(dataDir, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}/wechat-workbench`
  const owner = { 'x-test-peer': 'owner' }
  const start = headers => fetch(base + '/start', {
    method: 'POST', headers: { 'X-Wechat-Workbench': '1', 'Content-Type': 'application/json', ...headers }, body: '{}',
  })
  for (const headers of [{}, { 'x-test-peer': 'guest' }]) {
    assert.equal((await fetch(base + '/status', { headers })).status, 403)
    assert.equal((await fetch(base + '/logs', { headers })).status, 403)
    assert.equal((await start(headers)).status, 403)
  }
  const status = await fetch(base + '/status', { headers: owner })
  assert.equal(status.status, 200)
  assert.deepEqual(await status.json(), { status: 'stopped', requestedPort: 8000, checks: { listenerReady: false } })
  assert.equal((await fetch(base + '/logs', { headers: { ...owner, origin: 'https://outside.invalid' } })).status, 403)
  assert.deepEqual(await (await fetch(base + '/logs', { headers: owner })).json(), { items: [] })
  const failed = await (await start(owner)).json()
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /ENOENT/)
  const logs = await fetch(base + '/logs', { headers: owner })
  assert.equal(logs.headers.get('cache-control'), 'no-store')
  const { items } = await logs.json()
  assert.equal(items[0].message, failed.error)
  assert.equal(items[0].level, 'error')
  assert.equal(items[0].source, 'plugin')
  assert.match(items.at(-1).message, /开始检查/)
})

test('checks request locality and input before changing the service state', async t => {
  let state = { status: 'stopped', requestedPort: 8000, checks: { listenerReady: false } }
  const starts = []
  const server = createServer(createWorkbenchRoute({
    status: () => state,
    start(port) {
      starts.push(port)
      return Promise.resolve(state = { status: 'running', requestedPort: port, checks: { listenerReady: true } })
    },
    stop() {
      return Promise.resolve(state = { status: 'stopped', requestedPort: state.requestedPort, checks: { listenerReady: false } })
    },
  }, request => request.headers['x-fixture-auth'] === '1' ? undefined : 401))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close() })
  const base = `http://127.0.0.1:${server.address().port}/wechat-workbench`
  const get = path => fetch(base + path, { headers: { 'X-Fixture-Auth': '1' } })
  const control = (path, value, headers = {}) => fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Wechat-Workbench': '1', 'X-Fixture-Auth': '1', ...headers },
    body: JSON.stringify(value),
  })
  assert.equal((await fetch(base + '/status')).status, 401)
  assert.equal((await control('/start', {}, { 'x-fixture-auth': '0' })).status, 401)
  assert.equal((await (await get('/status')).json()).status, 'stopped')
  assert.equal((await get('/exports')).status, 404)
  assert.equal((await get('/exports/' + 'a'.repeat(32) + '/download')).status, 409)
  assert.equal((await control('/start', {}, { Origin: 'https://outside.example' })).status, 403)
  assert.equal((await control('/start', {}, { 'x-wechat-workbench': '0' })).status, 403)
  assert.equal((await control('/start', { port: 65536 })).status, 400)
  assert.equal(starts.length, 0)
  assert.equal((await (await control('/start', { port: 0 })).json()).status, 'running')
  assert.deepEqual(starts, [0])
  assert.equal((await (await control('/stop', {})).json()).status, 'stopped')
})
