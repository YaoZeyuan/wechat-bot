import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import test from 'node:test'
import { RuntimeLogService } from '../../dist/observability/runtime-logs.js'
import { SenderJobsController, SenderJobsService } from '../../dist/sender/sender-jobs.js'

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

test('serves reports, matching model detail and phone step captures for recorded jobs', async t => {
  const png = Buffer.from('89504e470d0a1a0a0000', 'hex')
  const { service, logs } = await sandbox(t, async (request, progress) => {
    assert.equal(request.captureScreens, true)
    await progress('设备画面已保留', { image: png })
    return { ok: true, uncertain: false, sent: request.messages.length }
  })
  const request = job([{ type: 'text', text: '摘要' }])
  const pdf = Buffer.from('%PDF-1.4 synthetic')
  service.stageGeneratedPdf(request.request_id, '报告.pdf', pdf)
  await logs.model({
    source: 'chat_summary', provider: 'fixture', model: 'fixture-model', prompt: '这条任务的输入', jobId: request.request_id,
  }, async () => ({ answer: '这条任务的输出', model: 'fixture-model' }))
  service.queue(request, 'chat_summary')
  const state = await terminal(service, request.request_id)
  assert.deepEqual(state.reports, ['pdf'])
  assert.deepEqual(service.report(request.request_id, 'pdf'), { data: pdf, name: '报告.pdf' })
  assert.throws(() => service.report(request.request_id, 'trial-html'), { status: 404 })
  const step = state.steps.indexOf('设备画面已保留')
  assert.deepEqual(state.screens, [step])
  assert.deepEqual(service.historyScreen(request.request_id, step), png)
  assert.throws(() => service.historyScreen(request.request_id, -1), { status: 404 })
  const model = await service.modelHistory(request.request_id)
  assert.equal(model.length, 2)
  assert.match(model.find(entry => entry.request_body).request_body, /这条任务的输入/)
  assert.match(model.find(entry => entry.response_body).response_body, /这条任务的输出/)

  const trial = job([{ type: 'text', text: '审判' }])
  const html = Buffer.from('<!doctype html><html><p>审判报告</p></html>')
  service.beginTrialHistory(trial)
  service.stageGeneratedTrialHtml(trial.request_id, '审判.html', html)
  const failed = service.updateTrialHistory(trial.request_id, 'failed', '生成下一步失败')
  assert.equal(failed.trial_resumable, true)
  assert.deepEqual(service.job(trial.request_id).reports, ['trial-html'])
  assert.deepEqual(service.report(trial.request_id, 'trial-html').data, html)
  service.setTrialResume(async id => {
    service.updateTrialHistory(id, 'running', '从前一阶段继续')
    return { request_id: id }
  })
  assert.deepEqual(await service.retry(trial.request_id), { request_id: trial.request_id })
  assert.equal(service.job(trial.request_id).status, 'running')
})

test('normalizes the send preview and counts code points without altering the raw draft', async t => {
  const { service } = await sandbox(t, async () => ({ ok: true, uncertain: false, sent: 1 }))
  const input = { text: '😀\u0000\r\n文字', dry_run: true }
  assert.deepEqual(service.preview(input), {
    target: '文件传输助手', text: input.text, dry_run: true, normalized_text: '😀\n文字',
    chars: 4, original_chars: 6, lines: 2, probe: '😀',
    warnings: ['文本已规范化：CRLF 转为 LF、控制字符已移除'],
  })
  assert.equal(service.draft(input).messages[0].text, input.text)
  assert.match(service.preview({ text: '\u0000' }).warnings.at(-1), /只剩空白/)
})

test('requires an explicit same-origin JSON request before changing phone settings', () => {
  let calls = 0
  const controller = new SenderJobsController({ prepareDevice: () => { calls++; return { ready: true } } })
  const req = (origin, json = true) => ({
    protocol: 'http', get: name => name === 'Origin' ? origin : '127.0.0.1:8000',
    is: type => json && type === 'application/json',
  })
  assert.throws(() => controller.prepareDevice({ confirm: true }, req('http://127.0.0.1:9000')), { status: 403 })
  assert.throws(() => controller.prepareDevice({ confirm: true }, req('http://127.0.0.1:8000', false)), { status: 422 })
  assert.throws(() => controller.prepareDevice({}, req('http://127.0.0.1:8000')), { status: 422 })
  assert.equal(calls, 0)
  assert.deepEqual(controller.prepareDevice({ confirm: true }, req('http://127.0.0.1:8000')), { ready: true })
  assert.equal(calls, 1)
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
