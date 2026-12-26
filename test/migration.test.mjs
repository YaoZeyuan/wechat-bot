import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { apply, workbenchRuntime } from '../dist/host.js'

const plugin = fileURLToPath(new URL('../', import.meta.url))
const runtime = workbenchRuntime(plugin)
const workspaceBuilt = existsSync(runtime.entry) && existsSync(join(runtime.webDist, 'index.html'))
const timeout = () => AbortSignal.timeout(10_000)

function mcp(base, method, params, protocolVersion, { notification = false, origin } = {}) {
  return fetch(base + '/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(protocolVersion ? { 'MCP-Protocol-Version': protocolVersion } : {}),
      ...(origin ? { Origin: origin } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', ...(notification ? {} : { id: 1 }), method, params }),
    signal: timeout(),
  })
}

test('DSH starts the built workbench, serves its pages and loopback MCP, then releases the port', {
  skip: workspaceBuilt ? false : 'Build the workspace server and Vue workbench to run this integration test.',
  timeout: 70_000,
}, async t => {
  const temp = await realpath(tmpdir())
  const directory = await realpath(await mkdtemp(join(temp, 'dsh-workbench-migration-')))
  assert.equal(dirname(directory), temp)
  assert.match(basename(directory), /^dsh-workbench-migration-[a-z0-9]+$/i)
  const dataDir = join(directory, 'workspace')
  const previousWechatDirectory = process.env.WECHAT_DATA_DIR
  process.env.WECHAT_DATA_DIR = join(directory, 'empty-wechat')
  let host, handler, discovery, dispose
  t.after(async () => {
    if (previousWechatDirectory === undefined) delete process.env.WECHAT_DATA_DIR
    else process.env.WECHAT_DATA_DIR = previousWechatDirectory
    try {
      await dispose?.()
    } finally {
      if (host?.listening) await new Promise(resolve => host.close(resolve))
      await rm(directory, { recursive: true, force: true })
    }
  })

  apply({
    provide(name, value) { assert.equal(name, 'wechatWorkbench'); discovery = value },
    effect(setup) { dispose = setup() },
    webServer: { register(route) { handler = route.handler; return () => {} } },
  }, { dataDir })
  host = createServer((request, response) => {
    if (request.headers['x-test-user'] !== '1') {
      response.writeHead(401).end()
      return
    }
    return handler(request, response, { principal: { kind: 'owner' } })
  })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  const control = `http://127.0.0.1:${host.address().port}/wechat-workbench`
  const call = async (action, body) => {
    const response = await fetch(control + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Wechat-Workbench': '1', 'X-Test-User': '1' },
      body: JSON.stringify(body),
      signal: action === '/start' ? AbortSignal.timeout(50_000) : timeout(),
    })
    assert.equal(response.status, 200)
    return response.json()
  }

  assert.equal(discovery.status().status, 'stopped')
  assert.equal((await fetch(control + '/status', { signal: timeout() })).status, 401)
  const running = await call('/start', { port: 0 })
  assert.equal(running.status, 'running', running.error)
  assert.deepEqual(discovery.status(), running)
  assert.match(running.url, /^http:\/\/127\.0\.0\.1:\d+$/)
  const health = await (await fetch(running.url + '/api/health', { signal: timeout() })).json()
  assert.equal(health.ok, true)
  assert.equal(health.runtime, 'node')

  const index = await readFile(join(runtime.webDist, 'index.html'), 'utf8')
  for (const route of ['/history?session=fixture%40chatroom', '/moments', '/setup', '/service', '/runtime-logs', '/agent-debug']) {
    const response = await fetch(running.url + route, { signal: timeout() })
    assert.equal(response.status, 200, route)
    assert.equal(await response.text(), index)
  }
  const asset = /<script type="module"[^>]+src="([^"]+)"/.exec(index)?.[1]
  assert.match(asset, /^\/assets\//)
  const script = await fetch(running.url + asset, { signal: timeout() })
  assert.equal(script.status, 200)
  assert.match(script.headers.get('Content-Type'), /javascript/)
  await script.arrayBuffer()

  const protocol = '2025-11-25'
  const init = await mcp(running.url, 'initialize', { protocolVersion: protocol })
  assert.equal(init.status, 200)
  assert.equal((await init.json()).result.protocolVersion, protocol)
  const initialized = await mcp(running.url, 'notifications/initialized', {}, protocol, { notification: true })
  assert.equal(initialized.status, 202)
  const tools = await mcp(running.url, 'tools/list', {}, protocol)
  assert.equal(tools.status, 200)
  assert.deepEqual((await tools.json()).result.tools.map(tool => tool.name), [
    'query_group_history', 'query_group_member_history', 'query_group_message', 'query_group_context',
    'find_group_members', 'search_group_messages', 'summarize_group_messages',
    'currentUser', 'list_my_conversations', 'submit_queries', 'get_query_progress', 'get_query_result',
  ])
  const noAccount = await mcp(running.url, 'tools/call', {
    name: 'query_group_history',
    arguments: { account_ref: '0'.repeat(24), group_id: 'fixture@chatroom' },
  }, protocol)
  assert.equal((await noAccount.json()).result.isError, true)
  assert.equal((await mcp(running.url, 'ping', {}, protocol, { origin: 'https://outside.invalid' })).status, 403)

  assert.equal((await call('/stop', {})).status, 'stopped')
  assert.equal(discovery.status().status, 'stopped')
  const released = createServer()
  released.listen(Number(new URL(running.url).port), '127.0.0.1')
  await once(released, 'listening')
  await new Promise(resolve => released.close(resolve))
  const log = await readFile(join(dataDir, 'logs', 'server.log'), 'utf8')
  assert.match(log, /"event":"server_startup"/)
  assert.match(log, /"event":"server_shutdown"/)
  const logs = await fetch(control + '/logs', { headers: { 'X-Test-User': '1' }, signal: timeout() })
  const { items } = await logs.json()
  assert.ok(items.some(item => item.source === 'server' && item.message.includes('服务已开始监听')))
  assert.ok(items.some(item => item.source === 'server' && item.message.includes('server_shutdown')))
  assert.ok(items.some(item => item.source === 'plugin' && item.message.includes('本机服务已停止')))
})
