import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import test from 'node:test'
import { RuntimeLogService } from '../../dist/observability/runtime-logs.js'
import { SenderJobsService } from '../../dist/sender/sender-jobs.js'

async function sandbox(t, transport) {
  const temp = await realpath(tmpdir())
  const dataDir = await mkdtemp(join(temp, 'wechat-sender-test-'))
  assert.match(relative(temp, dataDir), /^wechat-sender-test-[a-z0-9]+$/i)
  const logs = new RuntimeLogService(dataDir)
  const service = new SenderJobsService(
    { dataDir }, {}, { status: async () => ({ connected: true }) }, { send: transport }, logs,
  )
  t.after(async () => {
    service.beforeApplicationShutdown()
    await logs.onApplicationShutdown()
    await rm(dataDir, { recursive: true, force: true })
  })
  return { service, logs }
}

function job(messages) {
  return {
    version: 1, request_id: randomUUID(), mode: 'dry_run',
    target: { kind: 'file_helper', id: 'filehelper', name: '文件传输助手' }, messages,
  }
}

async function terminal(service, id) {
  const deadline = Date.now() + 3000
  do {
    const state = service.job(id)
    if (['completed', 'failed', 'uncertain'].includes(state.status)) return state
    await wait(10)
  } while (Date.now() < deadline)
  assert.fail('sender task did not finish')
}

test('uses a durable idempotent queue and resolves a validated staged attachment', async t => {
  const calls = []
  const { service } = await sandbox(t, async (request, progress) => {
    calls.push(request)
    progress('设备替身准备完成')
    return { ok: true, uncertain: false, sent: request.messages.length }
  })
  const asset_id = randomUUID()
  assert.deepEqual(service.upload(asset_id, '测试文件.txt', Buffer.from('fixture')), { asset_id })
  const request = job([{ type: 'text', text: '替身文本' }, { type: 'file', asset_id }])
  assert.equal(service.queue(request).status, 'queued')
  service.queue(request)
  assert.throws(() => service.queue({ ...request, messages: [{ type: 'text', text: '冲突' }] }), { status: 409 })
  const state = await terminal(service, request.request_id)
  assert.equal(state.status, 'completed')
  assert.deepEqual(state.items, ['sent', 'sent'])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].mode, 'dry_run')
  assert.equal(calls[0].messages[1].filename, '测试文件.txt')
  assert.equal(service.history(0, 10)[0].id, request.request_id)
  assert.equal(state.steps.length, state.step_times_ms.length)
})

test('blocks automatic whole-job retry when delivery may have reached the phone', async t => {
  let called = 0
  const { service } = await sandbox(t, async () => {
    called++
    return { ok: false, uncertain: true, sent: 1, error: '设备结果待核对' }
  })
  const request = job([{ type: 'text', text: '准备' }, { type: 'text', text: '替身断线' }])
  service.queue(request)
  const state = await terminal(service, request.request_id)
  assert.equal(state.status, 'uncertain')
  assert.throws(() => service.retry(request.request_id), { status: 409 })
  assert.equal(called, 1)
})

test('keeps each queued sender job on its submitting trace and creates a new trace for retry', async t => {
  const privateProgress = '设备进度包含个人名字'
  const privateError = '设备错误包含私密详情'
  const privateText = '测试消息正文不应写入摘要'
  let executions = 0
  const { service, logs } = await sandbox(t, async (_request, progress) => {
    progress(privateProgress)
    if (++executions === 1) return { ok: false, uncertain: false, sent: 0, error: privateError }
    return { ok: true, uncertain: false, sent: 1 }
  })
  const submit = () => {
    const request = job([{ type: 'text', text: privateText }])
    return logs.withBusinessTrace(() => {
      service.queue(request)
      return { id: request.request_id, trace: logs.currentTraceId() }
    }, { fresh: true })
  }
  const first = submit()
  const next = submit()
  assert.notEqual(first.trace, next.trace)
  assert.equal((await terminal(service, first.id)).status, 'failed')
  assert.equal((await terminal(service, next.id)).status, 'completed')
  const retry = logs.withBusinessTrace(() => ({ id: service.retry(first.id).request_id, trace: logs.currentTraceId() }), { fresh: true })
  assert.notEqual(retry.trace, first.trace)
  assert.equal((await terminal(service, retry.id)).status, 'completed')
  await logs.onApplicationShutdown()
  const disk = await readFile(logs.writer.path, 'utf8')
  assert.ok(!disk.includes(privateProgress) && !disk.includes(privateError) && !disk.includes(privateText))
  const events = (await logs.events()).filter(event => event.event === 'sender_job')
  for (const { id, trace } of [first, next, retry]) {
    const matching = events.filter(event => event.job_id === id && event.trace_id === trace)
    assert.ok(matching.some(event => event.business_status === 'queued'))
    assert.ok(matching.some(event => event.business_status === 'running' && typeof event.step_during_ms === 'number'))
    const final = matching.find(event => event.business_status === (id === first.id ? 'failed' : 'completed'))
    assert.ok(final && typeof final.total_during_ms === 'number')
  }
  assert.ok(events.some(event => event.job_id === first.id && event.trace_id === retry.trace))
})
