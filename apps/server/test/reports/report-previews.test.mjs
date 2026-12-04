import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createAutomationDatabase } from '../../dist/automation/automation-config.js'
import { groupSummaryAttachment, ReportPreviewsController } from '../../dist/reports/report-previews.js'
import { renderReportMarkdown } from '../../dist/reports/report-rendering.js'
import { RuntimeLogService } from '../../dist/observability/runtime-logs.js'
import { ReaderError } from '../../dist/shared/input.js'

const group = '12345@chatroom'
const date = '2026-12-02'
const pdf = Buffer.from('%PDF-1.4\n% test')

function fixture(t) {
  const prefix = fileURLToPath(new URL('../../../../debug/report-fixture-', import.meta.url))
  mkdirSync(dirname(prefix), { recursive: true })
  const folder = mkdtempDisposableSync(prefix)
  t.after(() => folder.remove())
  const settings = { dataDir: folder.path, port: 0 }
  const db = createAutomationDatabase(settings.dataDir)
  db(connection => {
    connection.prepare('INSERT INTO monitored_groups VALUES (?, ?, 1)').run(group, '示例群')
    connection.prepare('INSERT INTO group_plugin_settings VALUES (?, ?, ?)').run(group, 'chat_trial', JSON.stringify({
      trial_hours: 2, trial_limit: 8, trial_clerk: 'fixture-clerk', trial_auto_warn: true,
      trial_intro: '示例群公告', trial_prompt: '示例群规', trial_summary: '请汇总裁决',
    }))
    connection.prepare('INSERT INTO model_connections VALUES (?, ?)').run('default', JSON.stringify({
      summary_prompt: '只整理事实', model: 'fixture-summary',
    }))
  })
  const rangeCalls = []
  const reader = {
    account: 'fixture-account',
    accountRef: 'fixture-account-ref',
    conversation: () => ({ original_name: '示例群' }),
    history(id, range) {
      rangeCalls.push(range)
      assert.equal(id, group)
      const earliest = {
        messageId: 'test-one', timestampMs: Date.parse('2026-12-01T17:00:00Z'), text: '先讨论抽样范围',
        sender: { username: 'private-user-1', group_nickname: '张三', display_name: '联系备注甲' }, quotes: [],
      }
      const latest = {
        messageId: 'test-two', timestampMs: Date.parse('2026-12-02T04:00:00Z'), text: '认可这一步',
        sender: { username: 'private-user-2', display_name: '李四' }, quotes: [{ sender: '张三', text: '先讨论抽样范围' }],
      }
      if (range.limit === 8) return { items: [latest, earliest], has_more: false }
      if (!range.before) return { items: [latest], has_more: true, last: [latest.timestampMs, 2, 'msg0'] }
      return { items: [earliest], has_more: false }
    },
  }
  const readers = {
    selected(expectedRef) {
      if (expectedRef !== undefined) assert.equal(expectedRef, reader.accountRef)
      return reader
    },
  }
  return { settings, readers, rangeCalls }
}

function response() {
  return {
    headers: {},
    set(name, value) { this.headers[name] = value; return this },
    type(value) { this.contentType = value; return this },
    send(value) { this.body = value; return this },
    sendFile(path) { this.body = readFileSync(path, 'utf8'); return this },
  }
}

test('trial previews run asynchronously, anonymize senders and persist a sanitized local HTML report', async t => {
  const { settings, readers, rangeCalls } = fixture(t)
  const calls = []
  let invalidPenalty = true
  const generate = async (_connection, prompt, options) => {
    calls.push({ prompt, ...options })
    if (options.json) {
      const answer = invalidPenalty
        ? '{"verdicts":[{"uid":"U99","notify_content":"未知成员"}]}'
        : JSON.stringify({ verdicts: [{ uid: 'U02', notify_content: '被裁定人：@U02' }] })
      invalidPenalty = false
      return { answer, model: 'fixture-clerk', seconds: 0.101 }
    }
    const answer = options.model === 'fixture-clerk'
      ? '| 成员 | 说明 |\n| --- | --- |\n| @U01 | 示例 |'
      : '裁决 @U01\n<script>alert(1)</script>'
    return { answer, model: options.model || 'fixture-judge', seconds: 0.101 }
  }
  const logs = new RuntimeLogService(settings.dataDir)
  const controller = new ReportPreviewsController(settings, readers, generate, async () => pdf, logs)
  assert.deepEqual(controller.status(group), { status: 'idle', steps: [] })
  const example = controller.requestPreview(group)
  assert.match(example.text, /示例群公告/)
  assert.match(example.text, /@U01/)
  const scheduled = controller.start(group)
  assert.equal(scheduled.status, 'running')
  assert.equal(controller.start(group).id, scheduled.id)
  for (let attempt = 0; attempt < 100 && controller.status(group).status === 'running'; attempt += 1) {
    await delay(10)
  }
  const done = controller.status(group)
  assert.equal(done.status, 'completed', JSON.stringify(done.steps))
  assert.equal(done.url, '/api/reader/trial-preview/' + done.id)
  assert.match(done.steps.join('\n'), /处罚 JSON 修正后已通过校验/)
  assert.equal(rangeCalls[0].limit, 8)
  assert.equal(rangeCalls[0].endSeconds - rangeCalls[0].startSeconds, 7201)
  assert.match(calls[0].prompt, /@U01：\n先讨论抽样范围/)
  assert.doesNotMatch(calls[0].prompt, /张三|private-user-1/)
  assert.equal(calls.filter(call => !call.json && call.model !== 'fixture-clerk').length, 3)
  assert.equal(calls.filter(call => call.json).length, 2)
  const result = response()
  controller.report(done.id, result)
  assert.equal(result.contentType, 'text/html')
  assert.match(result.body, /<table>/)
  assert.match(result.body, /Content-Security-Policy/)
  assert.match(result.body, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.match(result.body, /被裁定人：@李四/)
  assert.throws(() => controller.report('..', response()), ReaderError)
  await logs.onApplicationShutdown()
  const events = (await logs.events()).filter(event => event.module === 'trial_preview')
  assert.equal(events.filter(event => event.event === 'model.complete.request').length, calls.length)
  assert.equal(events.filter(event => event.event === 'model.complete.result').length, calls.length)
  assert.equal(new Set(events.map(event => event.trace_id)).size, 1)
  assert.ok(events.every(event => event.job_id === scheduled.id))
  for (const stage of ['read_history', 'judge', 'clerk', 'penalty', 'validate_penalty', 'write_html', 'run']) {
    assert.ok(events.some(event => event.event === 'report.generate' && event.stage === stage
      && event.step_during_ms >= 0), stage)
  }
  assert.doesNotMatch(readFileSync(logs.writer.path, 'utf8'), /先讨论抽样范围|示例群公告|被裁定人|private-user-1/)
})

test('summary preview reads the whole Beijing day, joins concurrent work and reuses the cached PDF', async t => {
  const { settings, readers, rangeCalls } = fixture(t)
  const modelCalls = []
  const renderCalls = []
  const logs = new RuntimeLogService(settings.dataDir)
  const controller = new ReportPreviewsController(settings, readers, async (connection, prompt, options) => {
    modelCalls.push({ connection, prompt, options })
    return { model: 'fixture-summary', seconds: 0.01, answer: '## 小结\n\n建议核对抽样范围。' }
  }, async html => {
    renderCalls.push(html)
    return pdf
  }, logs)
  const request = { group_id: group, day: date }
  const first = response()
  const concurrent = response()
  await Promise.all([controller.summary(request, first), controller.summary(request, concurrent)])
  await controller.summary(request, response())
  assert.equal(modelCalls.length, 1)
  assert.equal(renderCalls.length, 1)
  assert.equal(rangeCalls.length, 2)
  assert.equal(rangeCalls[0].startSeconds, Date.parse('2026-12-01T16:00:00Z') / 1000)
  assert.equal(rangeCalls[0].endSeconds, Date.parse('2026-12-02T16:00:00Z') / 1000)
  assert.deepEqual(rangeCalls[1].before.slice(1), [2, 'msg0'])
  assert.equal(modelCalls[0].options.system, '只整理事实')
  assert.match(modelCalls[0].prompt, /张三 · 2026-12-02 01:00:00[\s\S]*李四 · 2026-12-02 12:00:00/)
  assert.match(renderCalls[0], /<h2>小结<\/h2>/)
  assert.equal(first.contentType, 'application/pdf')
  assert.match(decodeURIComponent(first.headers['Content-Disposition']), /群聊梳理-示例群-20261202\.pdf/)
  assert.deepEqual(first.body, pdf)
  assert.deepEqual(concurrent.body, pdf)
  await assert.rejects(controller.summary({ ...request, day: '2026-02-30' }, response()), /梳理日期无效/)
  await assert.rejects(controller.summary({ ...request, group_id: '67890@chatroom' }, response()), /未找到所选监听群/)
  await logs.onApplicationShutdown()
  const events = (await logs.events()).filter(event => event.module === 'summary_preview')
  const render = events.find(event => event.stage === 'render_pdf')
  const cache = events.find(event => event.stage === 'read_cache' && event.business_status === 'hit')
  assert.ok(render.trace_id)
  assert.ok(cache.trace_id)
  assert.notEqual(cache.trace_id, render.trace_id)
  assert.equal(events.find(event => event.stage === 'write_cache').trace_id, render.trace_id)
  assert.doesNotMatch(readFileSync(logs.writer.path, 'utf8'), /建议核对抽样范围|示例群|private-user/)
})

test('report Markdown escapes embedded HTML and renders only HTTP(S) hyperlinks', () => {
  const html = renderReportMarkdown('[可信](https://example.test/path) [不安全](javascript:evil)\n\n<div>文本</div>')
  assert.match(html, /href="https:\/\/example\.test\/path"/)
  assert.doesNotMatch(html, /href="javascript:/)
  assert.match(html, /&lt;div&gt;文本&lt;\/div&gt;/)
})

test('an automatic count summary reads records before its trigger and prepares a PDF for the sender', async t => {
  const { settings, readers, rangeCalls } = fixture(t)
  const event = { group_id: group, message_id: 'test-two', timestamp_ms: Date.parse('2026-12-02T04:00:00Z'), text: '梳理 50' }
  const abort = new AbortController()
  const sent = await groupSummaryAttachment(readers.selected(), settings.dataDir, event, abort.signal, {
    generate: async (_model, prompt, options) => {
      assert.equal(options.signal, abort.signal)
      assert.match(prompt, /指令前的聊天记录（北京时间） · 1 条[\s\S]*先讨论抽样范围/)
      assert.doesNotMatch(prompt, /认可这一步/)
      return { answer: '合成梳理', model: 'test-summary', seconds: 0 }
    },
    pdf: async html => { assert.match(html, /合成梳理/); return pdf },
  })
  assert.equal(rangeCalls.length, 2)
  assert.equal(rangeCalls[0].endSeconds, event.timestamp_ms / 1000 + 1)
  assert.deepEqual(sent, { filename: '群聊梳理-最近1条.pdf', bytes: pdf })
  await assert.rejects(groupSummaryAttachment(readers.selected(), settings.dataDir, { ...event, text: '梳理 1' }), /最小梳理50条/)
  assert.equal(await groupSummaryAttachment(readers.selected(), settings.dataDir, { ...event, text: '普通发言' }), null)
  abort.abort()
  await assert.rejects(groupSummaryAttachment(readers.selected(), settings.dataDir, event, abort.signal), { name: 'AbortError' })
})
