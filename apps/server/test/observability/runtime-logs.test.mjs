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

test('task logs keep debug wait records alongside ordinary progress', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wechat-bot-export-log-'))
  const logs = new RuntimeLogService(dir)
  t.after(async () => {
    await logs.onApplicationShutdown()
    await rm(dir, { recursive: true, force: true })
  })
  const event = { module: '岁末来信导出', event: 'annual_export_progress', status: 'running', jobId: 'fixture-export' }
  logs.lifecycle({ ...event, stage: '查询本人发言' })
  logs.lifecycle({ ...event, stage: '仍在等待 · 定位对话窗口', level: 'debug', durationMs: 15_004,
    count: 24, totalCount: 120 })
  logs.lifecycle({ ...event, jobId: 'other-export', stage: '查询本人发言' })
  const buffered = await logs.events({ reference: event.jobId })
  assert.equal(buffered.length, 2)
  assert.equal(buffered.find(entry => entry.level === 'debug')?.total_count, 120)
  await logs.onApplicationShutdown()
  const task = await logs.events({ reference: event.jobId })
  assert.equal(task.length, 2)
  assert.deepEqual(task.map(entry => entry.id), buffered.map(entry => entry.id))
  assert.equal(task.find(entry => entry.stage === '查询本人发言')?.level, 'info')
  const wait = task.find(entry => entry.level === 'debug')
  assert.equal(wait?.step_during_ms, 15_004)
  assert.equal(wait?.business_status, 'running')
  assert.equal(wait?.count, 24)
  assert.equal(wait?.total_count, 120)
})

test('slow annual reads retain the operation, batch and progress before the log flushes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wechat-bot-annual-query-log-'))
  const logs = new RuntimeLogService(dir)
  t.after(async () => {
    await logs.onApplicationShutdown()
    await rm(dir, { recursive: true, force: true })
  })
  const item = { module: '岁末来信导出', event: 'annual_export_query', stage: '查询群聊前文 · 长时间未返回',
    jobId: 'fixture-job', level: 'warning', status: 'running', durationMs: 62_000, count: 2, totalCount: 17,
    annualQuery: { operation: 'window_neighbors', session_index: 1, session_total: 2, query_index: 6, limit: 30,
      query: 'fixture-private-sql' } }
  logs.lifecycle(item)
  const [entry] = await logs.events({ reference: item.jobId })
  assert.equal(entry.level, 'warning')
  assert.equal(entry.failed, false)
  assert.equal(entry.step_during_ms, 62_000)
  assert.equal(entry.count, 2)
  assert.equal(entry.total_count, 17)
  assert.equal(entry.annual_query.operation, 'window_neighbors')
  assert.equal(entry.annual_query.query_index, 6)
  assert.equal(entry.annual_query.limit, 30)
  assert.equal(Object.hasOwn(entry.annual_query, 'query'), false)
})

test('annual SQL requests and responses share an operation, and their raw fields are bounded', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wechat-bot-annual-sql-log-'))
  const logs = new RuntimeLogService(dir)
  t.after(async () => {
    await logs.onApplicationShutdown()
    await rm(dir, { recursive: true, force: true })
  })
  const trace = 'a'.repeat(32)
  const task = 'b'.repeat(32)
  const started = Date.now()
  logs.annualSql(trace, task, 'session-2.windows-12', started, {
    phase: 'request', sequence: 1, database: 'message/message_0.db',
    sql: 'SELECT create_time FROM sample WHERE local_id=?', bindings: '[12]',
  })
  const [request] = await logs.events({ reference: task })
  assert.equal(request.event, 'sql.query.request')
  assert.match(logs.payload(request, 0, 65536).text, /分库\nmessage\/message_0.db\n\nSQL\nSELECT.*\?\n\n绑定参数\n\[12\]/)

  logs.annualSql(trace, task, 'session-2.windows-12', started, {
    phase: 'result', sequence: 1, durationMs: 182.2, rows: 3, partial: true,
    result: '甲'.repeat(1500) + '中'.repeat(30) + '🙂'.repeat(495),
  })
  logs.annualSql(trace, task, 'session-2.windows-1', started, {
    phase: 'error', sequence: 1, durationMs: 2.5, errorCode: 'SQLITE_BUSY',
  })
  const rows = await logs.events({ reference: task, operationId: request.operation_id })
  assert.equal(rows.length, 2)
  const result = rows.find(row => row.event === 'sql.query.result')
  assert.equal(result.step_during_ms, 182.2)
  assert.equal(result.count, 3)
  assert.equal(result.operation_id, request.operation_id)
  const payload = logs.payload(result, 0, 65536).text
  assert.match(payload, /已读取 3 行（调用方提前结束读取）/)
  assert.equal(payload.split('原始返回\n')[1], '甲'.repeat(1500) + '.....' + '🙂'.repeat(495))
  await logs.onApplicationShutdown()
  const reopened = new RuntimeLogService(dir)
  try {
    assert.equal((await reopened.events({ reference: task, operationId: request.operation_id })).length, 2)
    assert.equal(reopened.payload(result, 0, 65536).text, payload)
  } finally {
    await reopened.onApplicationShutdown()
  }
  assert.deepEqual(await readFile(logs.writer.path).catch(error => error.code), 'ENOENT')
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
