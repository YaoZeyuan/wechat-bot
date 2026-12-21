import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readServerLogs } from '../dist/server-logs.js'

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'wechat-workbench-logs-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  await mkdir(join(dataDir, 'logs'))
  return { dataDir, file: join(dataDir, 'logs', 'server.log') }
}

const timestamp = '2026-12-20T12:00:00.000Z'
const startup = { timestamp, level: 'error', record_kind: 'lifecycle', event: 'server_startup', stage: '监听端口失败' }

test('missing logs are empty and an unreadable log has a safe error', async t => {
  const { dataDir, file } = await fixture(t)
  assert.deepEqual(await readServerLogs(dataDir), { items: [] })
  await mkdir(file)
  const result = await readServerLogs(dataDir)
  assert.deepEqual(result.items, [])
  assert.match(result.error, /服务日志/)
  assert.ok(!result.error.includes(dataDir))
})

test('offline logs show diagnostics newest first without raw input, business details or incomplete lines', async t => {
  const { dataDir, file } = await fixture(t)
  await writeFile(file, [
    JSON.stringify({ ...startup, error_type: 'Error', error_code: 'EADDRINUSE', stack: 'private', message: 'private' }),
    JSON.stringify({ timestamp, level: 'info', event: 'business_operation', payload: 'private' }),
    'invalid',
    JSON.stringify({ timestamp, level: 'warning', event: 'http_request', method: 'GET', http_status: 503,
      route: '/api/example?input=private', summary: 'private' }),
    '{"timestamp":',
  ].join('\n'))
  assert.deepEqual(await readServerLogs(dataDir), { items: [
    { timestamp, level: 'warning', message: 'HTTP GET · 503' },
    { timestamp, level: 'error', message: '监听端口失败 · server_startup · Error · EADDRINUSE' },
  ] })
})

test('offline logs only include the last 50 events within a bounded tail', async t => {
  const { dataDir, file } = await fixture(t)
  const lines = Array.from({ length: 51 }, (_, index) => JSON.stringify({
    ...startup, timestamp: new Date(Date.parse(timestamp) + index).toISOString(),
  }))
  await writeFile(file, lines.join('\n') + '\n')
  const { items } = await readServerLogs(dataDir)
  assert.equal(items.length, 50)
  assert.equal(items[0].timestamp, '2026-12-20T12:00:00.050Z')
  assert.equal(items.at(-1).timestamp, '2026-12-20T12:00:00.001Z')

  await writeFile(file, [lines[0], 'x'.repeat(128 * 1024), lines[1], ''].join('\n'))
  assert.deepEqual((await readServerLogs(dataDir)).items, [items.at(-1)])
})
