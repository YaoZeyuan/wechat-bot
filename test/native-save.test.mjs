import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtempDisposable, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

async function annualFixture(t) {
  const account = 'a'.repeat(24)
  const id = 'b'.repeat(32)
  const requestId = 'c'.repeat(32)
  const bridge = new NativeSaveBridge()
  const root = await mkdtempDisposable(join(tmpdir(), 'annual-native-save-'))
  t.after(() => root.remove())
  const source = join(await realpath(root.path), 'exports', '20251230-' + id, 'wechat-annual')
  const output = join(await realpath(root.path), '目标文件夹')
  const filename = '岁末来信聊天文本-2025-01-01~2025-12-30'
  await mkdir(source, { recursive: true })
  await mkdir(output)
  await writeFile(join(source, '导出索引.txt'), '合成索引')
  await writeFile(join(source, 'C00000000000001-单聊-小林.txt'), '合成对话')
  let selected = account
  let fetches = 0
  let pause
  const upstream = await localServer(t, async (req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1')
    res.setHeader('Content-Type', 'application/json')
    if (path.pathname === '/api/reader/local-accounts') return res.end(JSON.stringify({ selected: { account_ref: selected } }))
    assert.equal(path.searchParams.get('account_ref'), account)
    if (path.pathname === '/api/reader/exports/chat/' + id) {
      return res.end(JSON.stringify({ id, status: 'completed', kind: 'annual', format: 'folder',
        session_name: '岁末来信', path: source }))
    }
    assert.equal(path.pathname, '/api/reader/exports/chat/' + id + '/folder')
    assert.equal(req.headers['x-wechat-workbench-grant'], bridge.grant)
    fetches++
    if (pause) await pause()
    res.end(JSON.stringify({ id, filename, path: source }))
  })
  const service = { status: () => ({ status: 'running', url: upstream }), nativeSave: () => bridge }
  const route = createWorkbenchRoute(service)
  const host = await localServer(t, (req, res) => route(req, res, { principal: { kind: req.headers['x-peer'] ?? 'owner' } }))
  const base = host + '/wechat-workbench'
  const rpc = (step, body = {}, headers = {}) => fetch(base + '/native-save/' + step, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-wechat-workbench': '1', ...headers },
    body: JSON.stringify(body),
  })
  const results = []
  const request = () => bridge.receive({ type: 'wechat-native-save-request', requestId, id }, message => results.push(message))
  const cancel = () => bridge.receive({ type: 'wechat-native-save-cancel', requestId }, () => {})
  return { request, cancel, id, requestId, rpc, results, source, output, filename, base,
    fetches: () => fetches, select: value => { selected = value }, block: wait => { pause = wait } }
}

test('an annual claim publishes only metadata and copies TXT without overwriting an existing destination', async t => {
  const f = await annualFixture(t)
  f.request()
  assert.equal((await f.rpc('claim', {}, { 'x-peer': 'guest' })).status, 403)
  const { request } = await (await f.rpc('claim')).json()
  assert.deepEqual(request, {
    requestId: f.requestId, item: { id: f.id, title: '岁末来信', format: 'folder' },
  })
  assert.equal((await fetch(f.base + '/exports/' + f.id + '/download')).status, 404)
  assert.equal((await f.rpc('result', { requestId: f.requestId, status: 'saved', path: f.output })).status, 404)
  assert.equal((await f.rpc('result', { requestId: f.requestId, status: 'saved', directory: '..' })).status, 400)
  assert.equal(f.results.length, 0)
  assert.equal(f.fetches(), 0)
  const existing = join(f.output, f.filename)
  await mkdir(existing)
  await writeFile(join(existing, '保留.txt'), '已有文件')
  const body = { requestId: f.requestId, status: 'saved', directory: f.output }
  assert.equal((await f.rpc('result', body)).status, 200)
  assert.equal(f.fetches(), 1)
  assert.equal(await readFile(join(existing, '保留.txt'), 'utf8'), '已有文件')
  const actual = join(f.output, f.filename + ' (2)')
  assert.equal(await readFile(join(actual, '导出索引.txt'), 'utf8'), '合成索引')
  assert.equal(await readFile(join(actual, 'C00000000000001-单聊-小林.txt'), 'utf8'), '合成对话')
  assert.deepEqual(f.results, [{ type: 'wechat-native-save-result', requestId: f.requestId, status: 'saved', path: actual }])
  assert.equal((await f.rpc('result', body)).status, 404)
})

test('account changes, user cancellation and old DSH picker failures leave the destination untouched', async t => {
  const f = await annualFixture(t)
  const finish = (status, fields) => f.rpc('result', { requestId: f.requestId, status, ...fields })
  for (const [status, fields] of [['cancelled'], ['failed', { reason: 'directory-unavailable' }]]) {
    f.request()
    await f.rpc('claim')
    assert.equal((await finish(status, fields)).status, 200)
  }
  f.request()
  await f.rpc('claim')
  f.select('d'.repeat(24))
  assert.equal((await finish('saved', { directory: f.output })).status, 200)
  assert.deepEqual(f.results.map(({ status, path, reason }) => [status, path, reason]),
    [['cancelled', undefined, undefined], ['failed', undefined, 'directory-unavailable'], ['failed', undefined, undefined]])
  assert.equal(f.fetches(), 0)
  assert.deepEqual(await readdir(f.output), [])
})

test('a claimed annual folder cannot copy twice or leave files after IPC cancellation during source lookup', async t => {
  const f = await annualFixture(t)
  const seen = Promise.withResolvers()
  const release = Promise.withResolvers()
  f.block(() => { seen.resolve(); return release.promise })
  f.request()
  await f.rpc('claim')
  const body = { requestId: f.requestId, status: 'saved', directory: f.output }
  const saving = f.rpc('result', body)
  try {
    await seen.promise
    assert.equal((await f.rpc('result', body)).status, 404)
    f.cancel()
  } finally {
    release.resolve()
    await saving
  }
  assert.equal(f.fetches(), 1)
  assert.equal(f.results.at(-1).status, 'cancelled')
  assert.deepEqual(await readdir(f.output), [])
})
