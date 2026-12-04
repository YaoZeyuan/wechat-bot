import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { findExport, sendExport } from '../dist/download.js'

const account = 'a'.repeat(24)
const readyId = 'b'.repeat(32)
const waitingId = 'c'.repeat(32)
const foreignId = 'd'.repeat(32)
const docs = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x11, 0xff])
const disposition = 'attachment; filename="wechat-chat.zip"; filename*=UTF-8\'\'%E8%81%8A%E5%A4%A9.zip'
const ready = {
  id: readyId, status: 'completed', format: 'html', session_name: '测试会话',
  path: 'private-export-path',
}

async function listening(t, handler) {
  const server = createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  return 'http://127.0.0.1:' + server.address().port
}

function json(response, data, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(data))
}

async function upstreamFixture(t, {
  selected = { account_ref: account }, redirect = false, exportJob = ready,
  extension = 'zip', csv = false, contents = docs, attachment = disposition,
} = {}) {
  let transfers = 0
  const origin = await listening(t, (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    if (url.pathname === '/api/reader/local-accounts') {
      if (redirect) {
        response.writeHead(302, { Location: '/unexpected' })
        response.end()
      } else {
        json(response, { selected })
      }
      return
    }
    if (url.pathname === '/unexpected' || url.searchParams.get('account_ref') !== account) {
      transfers++
      json(response, {}, 500)
      return
    }
    const base = '/api/reader/exports/chat'
    if (url.pathname === base + '/' + readyId) {
      json(response, exportJob)
    } else if (url.pathname === base + '/' + waitingId) {
      json(response, { id: waitingId, status: 'running', format: 'txt' })
    } else if (url.pathname === base + '/' + readyId + '/' + extension) {
      transfers++
      response.writeHead(200, {
        'Content-Type': csv ? 'text/csv; charset=utf-8' : 'application/zip', 'Content-Disposition': attachment,
        'Content-Length': contents.length, 'X-Private-Upstream-Header': 'private-header',
      })
      response.end(contents)
    } else {
      json(response, { message: 'private metadata' }, 404)
    }
  })
  return { origin, transfers: () => transfers }
}

async function relayFixture(t, origin) {
  return listening(t, async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    try {
      await sendExport(origin, url.pathname.slice(1), request, response)
    } catch (error) {
      if (!response.headersSent && !response.destroyed) json(response, { message: error.message }, error.status ?? 500)
    }
  })
}

test('looks up a completed export for the selected account and omits source paths', async t => {
  const server = await upstreamFixture(t)
  assert.deepEqual(await findExport(server.origin, readyId), {
    account, item: { id: readyId, title: '测试会话', format: 'html', extension: 'zip' },
  })
  const unselected = await upstreamFixture(t, { selected: null })
  await assert.rejects(findExport(unselected.origin, readyId), { status: 409 })
  assert.equal(server.transfers(), 0)
  assert.equal(unselected.transfers(), 0)
})

test('relays original binary bytes and filenames for the current account only', async t => {
  const server = await upstreamFixture(t)
  const relay = await relayFixture(t, server.origin)
  const response = await fetch(relay + '/' + readyId)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-disposition'), disposition)
  assert.equal(response.headers.get('content-length'), String(docs.length))
  assert.equal(response.headers.get('x-private-upstream-header'), null)
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), docs)

  for (const id of [waitingId, foreignId, 'another-endpoint']) {
    const rejected = await fetch(relay + '/' + id)
    assert.equal(rejected.status, 404)
    assert.doesNotMatch(await rejected.text(), /private/)
  }
  const wrongMethod = await fetch(relay + '/' + readyId, { method: 'POST' })
  assert.equal(wrongMethod.status, 405)
  assert.equal(server.transfers(), 1)
})

test('relays a roster CSV with its original Save As filename and BOM', async t => {
  const filename = '测试群-成员导出-共1人-导出时间-2026-12-04.csv'
  const attachment = `attachment; filename="wechat-roster.csv"; filename*=UTF-8''${encodeURIComponent(filename)}`
  const contents = Buffer.from('\ufeff"群 ID","群昵称"\r\n')
  const exportJob = { ...ready, format: 'csv', session_name: '测试群', download_name: filename }
  const server = await upstreamFixture(t, { exportJob, extension: 'csv', csv: true, contents, attachment })
  assert.deepEqual((await findExport(server.origin, readyId)).item,
    { id: readyId, title: '测试群', format: 'csv', extension: 'csv', filename })
  const relay = await relayFixture(t, server.origin)
  const response = await fetch(relay + '/' + readyId)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-disposition'), attachment)
  assert.equal(response.headers.get('content-type'), 'text/csv; charset=utf-8')
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), contents)
})

test('passes the Moments archive filename to native save and download', async t => {
  const filename = '本机账号-朋友圈记录-2026-03-02~2026-03-05-共2条.zip'
  const attachment = `attachment; filename="wechat-moments.zip"; filename*=UTF-8''${encodeURIComponent(filename)}`
  const exportJob = { ...ready, kind: 'moments', session_name: '我的朋友圈', download_name: filename }
  const server = await upstreamFixture(t, { exportJob, attachment })
  const expected = { id: readyId, title: '我的朋友圈', format: 'html', extension: 'zip', filename }
  assert.deepEqual(await findExport(server.origin, readyId), { account, item: expected })
  const relay = await relayFixture(t, server.origin)
  const response = await fetch(relay + '/' + readyId)
  assert.equal(response.headers.get('content-disposition'), attachment)
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), docs)

  const invalid = await upstreamFixture(t, { exportJob: { ...exportJob, download_name: '../' + filename } })
  assert.equal((await findExport(invalid.origin, readyId)).item.filename, undefined)
})

test('rejects unsupported origins and upstream redirects without fetching their targets', async t => {
  await assert.rejects(findExport('http://example.invalid:8000', readyId), { status: 503 })
  await assert.rejects(findExport('http://127.0.0.1:8000@elsewhere.invalid/', readyId), { status: 503 })
  const server = await upstreamFixture(t, { redirect: true })
  await assert.rejects(findExport(server.origin, readyId), { status: 502 })
  assert.equal(server.transfers(), 0)
})
