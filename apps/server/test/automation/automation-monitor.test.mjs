import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3-multiple-ciphers'
import { AndroidSender } from '../../dist/sender/android-sender.js'
import { AutomationMonitoringController } from '../../dist/automation/automation-monitor.js'
import { startServer } from '../../dist/main.js'
import { ReaderState } from '../../dist/reader/reader-state.js'
import { groupSummaryAttachment } from '../../dist/reports/report-previews.js'
import { RuntimeLogService } from '../../dist/observability/runtime-logs.js'
import { SenderJobsService } from '../../dist/sender/sender-jobs.js'

const key = 'ef'.repeat(32)
const group = '1234567890@chatroom'
const table = 'Msg_' + createHash('md5').update(group).digest('hex')

function encrypted(path, commands) {
  const db = new Database(path)
  try {
    db.pragma("cipher = 'sqlcipher'")
    db.pragma('legacy = 4')
    db.pragma(`key = "x'${key}'"`)
    db.exec(commands)
  } finally {
    db.close()
  }
}

async function until(check) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (await check()) return
    await delay(60)
  }
  assert.fail('timed out waiting for fixture monitoring')
}

test('integrated polling validates model prerequisites and delivers configured replies through the dry-run queue', async t => {
  const android = t.mock.method(AndroidSender.prototype, 'send', async (job) => {
    assert.equal(job.mode, 'dry_run')
    assert.equal(job.target.id, group)
    return { ok: true, uncertain: false, sent: job.messages.length }
  })
  const prefix = fileURLToPath(new URL('../../../../debug/monitor-http-fixture-', import.meta.url))
  mkdirSync(dirname(prefix), { recursive: true })
  const folder = mkdtempDisposableSync(prefix)
  let app
  t.after(async () => {
    await app?.close()
    folder.remove()
  })
  const source = join(folder.path, 'db_storage')
  const dataDir = join(folder.path, 'app')
  const keys = join(folder.path, 'keys.json')
  const manifest = {}
  const messagePath = join(source, 'message/message_0.db')
  for (const [filename, setup] of [
    ['contact/contact.db', `CREATE TABLE contact (id INTEGER PRIMARY KEY, username TEXT, nick_name TEXT, remark TEXT);
      INSERT INTO contact VALUES (1, 'fixture-owner', '本人', ''), (2, 'fixture-member', '成员', '本机备注'),
        (3, '${group}', '测试群', ''), (4, 'fixture-reviewer', '评价员', '');`],
    ['session/session.db', `CREATE TABLE SessionTable (username TEXT, last_timestamp INTEGER);
      INSERT INTO SessionTable VALUES ('${group}', 1710000000);`],
    ['message/message_0.db', `CREATE TABLE Name2Id (user_name TEXT);
      INSERT INTO Name2Id VALUES ('fixture-owner'), ('fixture-member'), ('${group}'), ('fixture-reviewer');
      CREATE TABLE ${table} (local_id INTEGER PRIMARY KEY, sort_seq INTEGER, create_time INTEGER,
        local_type INTEGER, message_content TEXT, real_sender_id INTEGER, source TEXT);
      INSERT INTO ${table} VALUES (1, 1, 1710000000, 1, 'fixture-member:\n@助手', 2, NULL);`],
  ]) {
    const path = join(source, filename)
    mkdirSync(dirname(path), { recursive: true })
    encrypted(path, setup)
    manifest[filename] = { enc_key: key }
  }
  writeFileSync(keys, JSON.stringify(manifest))
  app = await startServer({ dataDir, port: 0 })
  const base = `http://127.0.0.1:${app.getHttpServer().address().port}/api`
  const request = async (path, method = 'GET', body, expected = 200) => {
    const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const json = await response.json()
    assert.equal(response.status, expected, JSON.stringify(json))
    return json
  }
  const groupPath = '/reader/monitored-groups/' + encodeURIComponent(group)
  assert.equal((await request('/reader/status')).enabled, false)
  await request('/reader/status', 'PUT', { enabled: true }, 409)
  await request('/reader/local-account', 'PUT', { account: 'fixture-owner', database_path: source, key_manifest_path: keys })
  await request('/reader/monitored-groups', 'PUT', { group_id: group, name: '测试群', enabled: true })
  await request(groupPath + '/plugins/chat_trial', 'PUT', { enabled: true })
  assert.equal((await request('/reader/status', 'PUT', { enabled: true })).enabled, true)
  await request('/reader/status', 'PUT', { enabled: false })
  await request(groupPath + '/plugins/chat_trial', 'PUT', { enabled: false })
  await request(groupPath + '/plugins/self_intro', 'PUT', { enabled: true, assistant_name: '助手', intro_reply: '合成介绍' })
  await request('/reader/status', 'PUT', { enabled: true, interval_seconds: 1 })
  await until(async () => Boolean((await request('/reader/status')).last_success_at))
  assert.deepEqual(await request('/sender/history'), [])
  encrypted(messagePath, `INSERT INTO ${table} VALUES (2, 2, 1710000001, 1, 'fixture-member:\n@助手', 2, NULL)`)
  await until(async () => (await request('/sender/history')).length === 1)
  const [job] = await request('/sender/history')
  assert.equal(job.source, 'self_intro')
  assert.equal(job.target.kind, 'group')
  assert.equal(job.target.id, group)
  await until(() => android.mock.callCount() === 1)
  assert.equal((await request('/reader/status', 'PUT', { enabled: false })).running, false)

  await request(groupPath + '/plugins/ai_chat', 'PUT', { enabled: true })
  assert.match((await request('/reader/status', 'PUT', { enabled: true }, 409)).detail, /AI 问答缺少/)
  const aiFolder = join(dataDir, 'plugins', 'ai_chat')
  mkdirSync(aiFolder, { recursive: true })
  writeFileSync(join(aiFolder, 'config.json'), JSON.stringify({
    reply_prefix: '只按合成材料回答',
    providers: { compatible: { base_url: 'https://ai-chat.fixture.invalid/v1', api_key: 'fixture-ai-only',
      models: { default: 'fixture-base' }, timeout_seconds: 10 } },
    routes: { short: { provider: 'compatible', model: 'default', prefixes: ['ask'] },
      override: { provider: 'compatible', model: 'default', prefixes: ['older'] } },
  }))
  const routes = await request(groupPath + '/plugins/ai_chat/routes/override', 'PUT', {
    base_url: 'https://ai-chat.fixture.invalid/override', timeout_seconds: 10, prefixes: ['ask+'], strip_prefixes: ['ask+'],
    model: { id: 'fixture-routed', thinking: null, web_search: false },
  })
  assert.equal(routes.find(route => route.id === 'override').has_api_key, true)
  assert.doesNotMatch(JSON.stringify(routes), /fixture-ai-only/)
  await request(groupPath + '/plugins/member_review', 'PUT', { enabled: true, history_count: 2, max_chars: 80 })
  assert.match((await request('/reader/status', 'PUT', { enabled: true }, 409)).detail, /群友评价缺少/)
  await request('/reader/global-ai', 'PUT', {
    base_url: 'https://review.fixture.invalid/v1', timeout_seconds: 10, provider: 'compatible', thinking: 'disabled',
    model: 'fixture-review', api_key: 'fixture-review-only',
  })
  const realFetch = globalThis.fetch
  const modelCalls = []
  let aborted = false
  let failReview = false
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const target = new URL(input)
    if (target.hostname === '127.0.0.1') return realFetch(input, init)
    if (!['ai-chat.fixture.invalid', 'review.fixture.invalid'].includes(target.hostname)) {
      throw new Error('不允许测试访问其他服务')
    }
    const payload = JSON.parse(init.body)
    modelCalls.push({ target, payload, authorization: init.headers.Authorization })
    if (payload.messages.some(item => item.content.includes('等待后停止'))) {
      return new Promise((resolve, reject) => {
        const cancel = () => { aborted = true; reject(init.signal.reason) }
        if (init.signal.aborted) cancel()
        else init.signal.addEventListener('abort', cancel, { once: true })
      })
    }
    if (target.hostname === 'review.fixture.invalid' && failReview) return new Response(null, { status: 503 })
    return Response.json({ choices: [{ message: { content: '合成模型回复' } }] })
  })
  await request('/reader/status', 'PUT', { enabled: true, interval_seconds: 1 })
  encrypted(messagePath, `INSERT INTO ${table} VALUES
    (3, 3, 1710000002, 1, 'fixture-member:\n我计划核对这份数据', 2, NULL),
    (4, 4, 1710000003, 49, 'fixture-reviewer:\n<appmsg><type>57</type><title>aSk+：问一个问题</title>
       <refermsg><type>1</type><displayname>证人</displayname><content>引用的事实</content></refermsg></appmsg>', 4, NULL),
    (5, 5, 1710000004, 1, 'fixture-reviewer:\n赞美 @成员', 4, '<msgsource><atuserlist>fixture-member</atuserlist></msgsource>'),
    (6, 6, 1710000004, 1, 'fixture-member:\n命令后才出现的消息', 2, NULL)`)
  await until(() => android.mock.callCount() === 3)
  assert.equal(modelCalls.length, 2)
  assert.equal(modelCalls[0].target.pathname, '/override/chat/completions')
  assert.equal(modelCalls[0].authorization, 'Bearer fixture-ai-only')
  assert.equal(modelCalls[0].payload.model, 'fixture-routed')
  assert.equal(modelCalls[0].payload.messages[0].content, '只按合成材料回答')
  assert.match(modelCalls[0].payload.messages[1].content, /^评价员: 问一个问题\n\n> 证人：引用的事实$/)
  assert.equal(modelCalls[1].authorization, 'Bearer fixture-review-only')
  assert.equal(modelCalls[1].payload.model, 'fixture-review')
  const evidence = modelCalls[1].payload.messages[0].content
  assert.match(evidence, /我计划核对这份数据/)
  assert.match(evidence, /要求 80 字以内/)
  assert.doesNotMatch(evidence, /命令后才出现的消息|问一个问题|赞美 @成员/)
  assert.deepEqual(android.mock.calls[2].arguments[0].messages[0].mentions,
    [{ group_nickname: '成员', username: '成员', remark: '本机备注' }])

  failReview = true
  encrypted(messagePath, `INSERT INTO ${table} VALUES
    (7, 7, 1710000005, 1, 'fixture-reviewer:\n锐评 @成员', 4, '<msgsource><atuserlist>fixture-member</atuserlist></msgsource>')`)
  await until(async () => (await request('/sender/history')).some(row => row.source === 'member_review' && row.status === 'failed'))
  const failed = (await request('/sender/history')).find(row => row.source === 'member_review' && row.status === 'failed')
  assert.match((await request('/sender/history/' + failed.id + '/retry', 'POST', undefined, 409)).detail, /重新发送指令/)
  assert.equal(android.mock.callCount(), 3)
  encrypted(messagePath, `INSERT INTO ${table} VALUES (8, 8, 1710000006, 1, 'fixture-reviewer:\nask+ 等待后停止', 4, NULL)`)
  await until(() => modelCalls.length === 4)
  assert.equal((await request('/reader/status', 'PUT', { enabled: false })).running, false)
  assert.equal(aborted, true)
  assert.equal(android.mock.callCount(), 3)

  await request(groupPath + '/plugins/ai_chat', 'PUT', { enabled: false })
  await request(groupPath + '/plugins/member_review', 'PUT', { enabled: false })
  await request(groupPath + '/plugins/chat_summary', 'PUT', { enabled: true })
  const summaryPdf = Buffer.from('%PDF-1.4\n% 合成报告')
  const summaryHtml = []
  const sender = app.get(SenderJobsService)
  const logs = app.get(RuntimeLogService)
  const summaryMonitor = new AutomationMonitoringController({ dataDir, port: 0 }, app.get(ReaderState), sender,
    (reader, dataDir, event, signal, options) => groupSummaryAttachment(reader, dataDir, event, signal, {
      ...options,
      generate: async (_settings, prompt) => {
        assert.match(prompt, /指令前的聊天记录/)
        assert.match(prompt, /我计划核对这份数据/)
        assert.doesNotMatch(prompt, /梳理50|再发一条之后的消息/)
        return { answer: '合成日报', model: 'fixture-review', seconds: 0.2 }
      },
      pdf: async html => { summaryHtml.push(html); return summaryPdf },
    }), logs)
  try {
    await summaryMonitor.configure({ enabled: true, interval_seconds: 1 })
    encrypted(messagePath, `INSERT INTO ${table} VALUES
      (9, 9, 1710000007, 1, 'fixture-reviewer:\n梳理20', 4, NULL),
      (10, 10, 1710000008, 1, 'fixture-reviewer:\n梳理50', 4, NULL),
      (11, 11, 1710000008, 1, 'fixture-reviewer:\n再发一条之后的消息', 4, NULL)`)
    await until(() => android.mock.callCount() === 5)
    assert.match(android.mock.calls[3].arguments[0].messages[0].text, /最小梳理50条/)
    const file = android.mock.calls[4].arguments[0].messages[0]
    assert.equal(file.type, 'file')
    assert.deepEqual(readFileSync(file.path), summaryPdf)
    assert.match(file.filename, /^群聊梳理-最近\d+条\.pdf$/)
    assert.match(summaryHtml[0], /合成日报/)
    assert.equal(summaryHtml.length, 1)
  } finally {
    await summaryMonitor.onApplicationShutdown()
  }

  await request('/reader/deliveries')
  const db = new DatabaseSync(join(dataDir, 'automation.db'))
  try {
    db.prepare(`INSERT INTO deliveries (id, group_id, message_id, handler, status, task)
      VALUES (1,?,?,?,'pending',?)`).run(group, 'm1', 'open_baidu',
      JSON.stringify({ version: 1, group_id: group, trigger_message_id: 'm1', reply: { content: { type: 'text', text: '合成任务' } } }))
  } finally {
    db.close()
  }
  assert.equal((await request('/reader/tasks'))[0].delivery_id, 1)
  assert.equal((await request('/reader/tasks/1/claim', 'POST')).delivery_id, 1)
  await request('/reader/tasks/1/claim', 'POST', undefined, 409)
  assert.deepEqual(await request('/reader/tasks/1/result', 'PUT', { status: 'sent' }), { status: 'sent' })
  assert.deepEqual(await request('/reader/tasks/1/result', 'PUT', { status: 'sent' }), { status: 'sent' })
  await request('/reader/tasks/1/result', 'PUT', { status: 'send_failed' }, 409)
  await logs.onApplicationShutdown()
  const events = await logs.events()
  const modelEvents = events.filter(event => event.event.startsWith('model.complete.'))
  const requests = modelEvents.filter(event => event.event === 'model.complete.request')
  assert.equal(requests.length, 5)
  assert.deepEqual(new Set(requests.map(event => event.module)), new Set(['ai_chat', 'member_review', 'chat_summary']))
  assert.equal(new Set(requests.map(event => event.trace_id)).size, requests.length)
  assert.equal(modelEvents.filter(event => event.event === 'model.complete.error').length, 2)
  for (const entry of requests) {
    const related = modelEvents.filter(event => event.trace_id === entry.trace_id)
    assert.equal(related.length, 2)
    assert.ok(related.every(event => event.http_request_id === null && event.job_id === entry.job_id))
  }
  const polling = events.filter(event => event.event === 'automation.poll' && event.stage === 'process_messages')
  assert.ok(polling.length > 0)
  for (const entry of polling) {
    const history = events.find(event => event.trace_id === entry.trace_id && event.stage === 'read_history')
    assert.ok(history?.count > 0)
    assert.equal(typeof history.step_during_ms, 'number')
    assert.ok(history.total_during_ms >= history.step_during_ms)
  }
  const summary = requests.find(event => event.module === 'chat_summary')
  const summaryEvents = events.filter(event => event.trace_id === summary.trace_id && event.job_id === summary.job_id)
  for (const stage of ['render_pdf', 'stage_pdf', 'queue_reply']) {
    assert.ok(summaryEvents.some(event => event.stage === stage && event.step_during_ms >= 0), stage)
  }
  assert.doesNotMatch(readFileSync(logs.writer.path, 'utf8'), /fixture-ai-only|fixture-review-only|引用的事实|合成模型回复/)
})
