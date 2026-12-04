import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import test from 'node:test'
import { BatchedRuntimeLog, RuntimeLogService } from '../../dist/observability/runtime-logs.js'

async function fixture(t, size, interval) {
  const parent = await mkdtemp(join(tmpdir(), 'wechat-bot-logs-test-'))
  const logPath = join(parent, 'logs', 'server.log')
  const logger = new BatchedRuntimeLog(logPath, size, interval)
  t.after(async () => {
    await logger.close()
    await rm(logPath, { force: true })
    const { rmdir } = await import('node:fs/promises')
    await rmdir(join(parent, 'logs'))
    await rmdir(parent)
  })
  return { logPath, logger }
}

async function written(logPath, expectedSize) {
  const deadline = Date.now() + 2500
  do {
    const content = await readFile(logPath, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
      return ''
    })
    const rows = content.split('\n').filter(Boolean)
    if (rows.length >= expectedSize) return rows.map(row => JSON.parse(row).id)
    await wait(20)
  } while (Date.now() < deadline)
  assert.fail('buffered log file did not contain expected rows')
}

test('batches at the count threshold and flushes the remaining record on exit', async t => {
  const { logger, logPath } = await fixture(t, 2, 5000)
  logger.record({ id: 'one' })
  await assert.rejects(readFile(logPath), { code: 'ENOENT' })
  logger.record({ id: 'two' })
  assert.deepEqual(await written(logPath, 2), ['one', 'two'])
  logger.record({ id: 'three' })
  await logger.close()
  assert.deepEqual(await written(logPath, 3), ['one', 'two', 'three'])
})

test('flushes a partial batch when its timer expires', async t => {
  const { logger, logPath } = await fixture(t, 1000, 25)
  logger.record({ id: 'timer' })
  assert.deepEqual(await written(logPath, 1), ['timer'])
})

test('Pino persists a failed step and an aborted HTTP request on the same trace without raw errors or URLs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wechat-bot-runtime-log-'))
  const logs = new RuntimeLogService(dir)
  t.after(async () => {
    await logs.onApplicationShutdown()
    await rm(dir, { recursive: true, force: true })
  })
  const headers = new Map()
  const response = Object.assign(new EventEmitter(), {
    statusCode: 200, headersSent: false,
    setHeader: (name, value) => headers.set(name, value),
    getHeader: name => headers.get(name),
  })
  const request = { path: '/api/example', method: 'POST', headers: { 'content-length': '17' },
    route: { path: '/api/example' }, url: '/api/example?input=secret-query' }
  const error = Object.assign(new Error('private detail'), { code: 'SQLITE_BUSY' })
  logs.middleware(request, response, () => {
    assert.equal(logs.currentTraceId(), headers.get('X-Trace-ID'))
    logs.lifecycle({ module: '读取与监听', event: 'history_test', stage: '查询失败', startedAt: performance.now(), error, count: 0 })
  })
  response.emit('close')
  response.emit('finish')
  await logs.onApplicationShutdown()
  const disk = await readFile(logs.writer.path, 'utf8')
  assert.doesNotMatch(disk, /private detail|secret-query/)
  const [step, http] = disk.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(step.level, 'error')
  assert.equal(step.error_code, 'SQLITE_BUSY')
  assert.ok(Number.isFinite(Date.parse(step.timestamp)))
  assert.equal(step.trace_id, headers.get('X-Trace-ID'))
  assert.equal(http.trace_id, step.trace_id)
  assert.equal(http.level, 'warning')
  assert.equal(http.business_status, 'aborted')
  assert.equal(http.http_status, null)
  assert.equal(http.request_bytes, 17)
  const reopened = await logs.events()
  assert.equal(reopened.length, 2)
  assert.equal(reopened.find(row => row.event === 'history_test').count, 0)
  assert.equal(reopened.find(row => row.event === 'http_request').failed, true)
})

test('business detail is buffered separately from Pino and remains readable after restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wechat-bot-business-log-'))
  const logs = new RuntimeLogService(dir)
  t.after(async () => {
    await logs.onApplicationShutdown()
    await rm(dir, { recursive: true, force: true })
  })
  const prompt = '样例模型输入'
  const answer = '样例模型输出'
  await logs.withBusinessTrace(async () => {
    const model = { source: 'ai_chat', provider: 'compatible', model: 'model-a', prompt, jobId: 'job-a' }
    await logs.model(model, async () => ({ answer, model: 'model-a' }))
    await assert.rejects(logs.model(model, async () => { throw new Error('模型接口返回 HTTP 429') }), /HTTP 429/)
  })
  const run = (await logs.events()).slice().reverse()
  assert.deepEqual(run.map(item => item.event), [
    'model.complete.request', 'model.complete.result', 'model.complete.request', 'model.complete.error',
  ])
  assert.equal(new Set(run.map(item => item.trace_id)).size, 1)
  assert.equal(run[0].operation_id, run[1].operation_id)
  assert.equal(run[3].http_status, 429)
  assert.equal(run[3].job_id, 'job-a')
  assert.equal(run[3].failed, true)
  assert.ok(run[3].duration_ms >= 0)
  const first = logs.payload(run[0], 0, 5)
  const rest = logs.payload(run[0], first.next_offset, 65536)
  assert.match(first.text + rest.text, /样例模型输入/)
  assert.match(logs.payload(run[1], 0, 65536).text, /样例模型输出/)

  for (let index = 0; index < 12; index++) {
    await logs.businessOperation({ operation: 'fixture.run', source: 'test', request: [{ label: '输入', text: '测试' }] }, async () => index)
  }
  assert.match(logs.payload(run[0], 0, 65536).text, /样例模型输入/)
  await logs.onApplicationShutdown()
  const disk = await readFile(logs.writer.path, 'utf8')
  assert.ok(!disk.includes(prompt) && !disk.includes(answer))
  assert.ok(!disk.includes('模型接口返回 HTTP 429'))
  const reopened = new RuntimeLogService(dir)
  t.after(() => reopened.onApplicationShutdown())
  const persisted = (await reopened.events()).find(item => item.id === run[0].id)
  assert.equal(persisted.event, run[0].event)
  assert.ok(persisted.payload_bytes > 0)
  assert.match(reopened.payload(persisted, 0, 65536).text, /样例模型输入/)
})
