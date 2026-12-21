import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { createWorkbenchRoute } from '../dist/host.js'
import { NativeSaveBridge } from '../dist/native-save.js'

async function localServer(t, handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  return 'http://127.0.0.1:' + server.address().port
}

test('native save only lets the authenticated DSH client claim and finish a completed current-account job', async t => {
  const account = 'a'.repeat(24)
  const id = 'b'.repeat(32)
  const requestId = 'c'.repeat(32)
  const anotherId = 'd'.repeat(32)
  const downloadName = '工作台-联系人-共2人.csv'
  const upstream = await localServer(t, (req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1')
    res.setHeader('Content-Type', 'application/json')
    if (path.pathname === '/api/reader/local-accounts') return res.end(JSON.stringify({ selected: { account_ref: account } }))
    assert.equal(path.pathname, '/api/reader/exports/chat/' + id)
    assert.equal(path.searchParams.get('account_ref'), account)
    res.end(JSON.stringify({ id, status: 'completed', format: 'csv', session_name: '联系人', download_name: downloadName }))
  })
  const bridge = new NativeSaveBridge()
  const service = { status: () => ({ status: 'running', url: upstream }), nativeSave: () => bridge }
  const handle = createWorkbenchRoute(service)
  const host = await localServer(t, (request, response) => {
    if (request.headers['x-auth'] !== '1') return response.writeHead(401).end()
    return handle(request, response, { principal: { kind: 'owner' } })
  })
  const base = host + '/wechat-workbench'
  const rpc = (action, body = {}, headers = {}) => fetch(base + '/native-save/' + action, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-wechat-workbench': '1', 'x-auth': '1', ...headers },
    body: JSON.stringify(body),
  })
  assert.equal((await rpc('session', {}, { 'x-auth': '0' })).status, 401)
  assert.equal((await rpc('session', {}, { 'sec-fetch-site': 'cross-site' })).status, 403)
  assert.deepEqual(await (await rpc('session')).json(), { grant: bridge.grant, url: upstream })
  assert.match(bridge.grant, /^[a-f0-9]{64}$/)
  assert.equal(await (await fetch(base + '/status', { headers: { 'x-auth': '1' } })).text(), JSON.stringify(service.status()))

  const results = []
  const send = message => results.push(message)
  bridge.receive({ type: 'wechat-native-save-request', requestId, id }, send)
  assert.deepEqual(await (await rpc('claim')).json(), {
    request: { requestId, item: { id, title: '联系人', format: 'csv', extension: 'csv', filename: downloadName } },
  })
  assert.deepEqual(await (await rpc('claim')).json(), { request: null })
  bridge.receive({ type: 'wechat-native-save-request', requestId: anotherId, id }, send)
  assert.equal((await rpc('result', { requestId: anotherId, status: 'saved' })).status, 404)
  assert.equal((await rpc('result', { requestId, status: 'saved' })).status, 200)
  assert.deepEqual(results.map(({ requestId, status }) => [requestId, status]), [[anotherId, 'busy'], [requestId, 'saved']])

  bridge.receive({ type: 'wechat-native-save-request', requestId: anotherId, id }, send)
  bridge.receive({ type: 'wechat-native-save-cancel', requestId: anotherId }, send)
  assert.deepEqual(await (await rpc('claim')).json(), { request: null })
})
