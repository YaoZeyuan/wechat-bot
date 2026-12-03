import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import test from 'node:test'
import { SenderJobsService } from '../dist/sender-jobs.js'

async function sandbox(t, transport) {
  const temp = await realpath(tmpdir())
  const dataDir = await mkdtemp(join(temp, 'wechat-sender-test-'))
  assert.match(relative(temp, dataDir), /^wechat-sender-test-[a-z0-9]+$/i)
  const service = new SenderJobsService(
    { dataDir }, {}, { status: async () => ({ connected: true }) }, { send: transport },
  )
  t.after(async () => {
    service.onApplicationShutdown()
    await rm(dataDir, { recursive: true, force: true })
  })
  return service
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
  const service = await sandbox(t, async (request, progress) => {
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
  const service = await sandbox(t, async () => {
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
