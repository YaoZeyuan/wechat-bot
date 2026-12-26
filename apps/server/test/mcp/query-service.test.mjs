import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { LetterScanPool } from '../../dist/letter/scan-pool.js'
import { McpController } from '../../dist/mcp/mcp-controller.js'
import { QueryService } from '../../dist/mcp/query-service.js'
import { ReaderError } from '../../dist/shared/input.js'

// All fixtures use a fake account selector, a local in-memory material index,
// or a stubbed worker page. No desktop session or private account is involved.
const account = 'a'.repeat(24)
const other = 'b'.repeat(24)
const task = 'c'.repeat(32)
const room = 'fixture@chatroom'
const peer = 'friend'
const start = new Date(2025, 0, 1).valueOf()
const middle = new Date(2025, 1, 1).valueOf()
const end = new Date(2025, 2, 1).valueOf()
const conversations = [
  { id: room, name: '周末群', kind: 'group' },
  { id: peer, name: '好友', kind: 'private' },
]
const user = { account_ref: account }
const term = (id, session_id = room, extra = {}) => ({ id, session_id, start_ms: start, end_ms: end, ...extra })
const request = (request_id, queries, fields = {}) => ({ ...user, request_id, queries, ...fields })
function message(n, fields = {}) {
  return { ref: 'M' + n.toString(16).padStart(14, '0'), sessionId: room, messageId: 'message_0:' + n,
    time: start + n, mine: true, source: '原话', text: '模拟 ' + n, ...fields }
}

function accounts() {
  let current = account
  const listeners = new Set()
  const reader = {
    accountRef: account, ownerUsername: () => 'synthetic-owner',
    conversations: (_q, _kind, offset, count) => ({ items: conversations.slice(offset, offset + count), has_more: false }),
  }
  return {
    reader, listeners,
    currentUser() {
      return { account_ref: this.selected().accountRef, nickname: '合成用户' }
    },
    selected(ref) {
      if (!current) throw new ReaderError(422, '未选择读取账号')
      if (ref != null && current !== ref) throw new ReaderError(409, '工作台读取账号已变化')
      return reader
    },
    onSelectionChanged(handler) { listeners.add(handler); return () => listeners.delete(handler) },
    select(ref) {
      current = ref
      reader.accountRef = ref
      for (const listener of listeners) listener()
    },
  }
}

function setup(t, data = []) {
  const readers = accounts()
  const service = new QueryService(readers)
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE material (job TEXT, session TEXT, stamp INTEGER, batch INTEGER, data TEXT)')
  const insert = db.prepare('INSERT INTO material VALUES (?,?,?,?,?)')
  for (const row of data) insert.run(row.job ?? task, row.sessionId, row.time, row.batch === undefined ? 1 : row.batch, JSON.stringify(row))
  const job = { account, scope: { sessions: conversations, start, end, taskId: task }, summary: { id: task } }
  const detach = service.attach(job, { db })
  t.after(async () => { await service.onModuleDestroy(); db.close() })
  const submit = (name, queries) => service.call('submit_queries', request(name, queries, { task_id: job.summary.id }))
  return { readers, service, job, detach, submit, db }
}

const progress = (service, batch_id) => service.call('get_query_progress', { ...user, batch_id })
const get = (service, batch_id, args) => service.call('get_query_result', { ...user, batch_id, ...args })
async function finish(service, { batch_id }) {
  for (let i = 0; i < 100; i++) {
    await turn()
    const { progress: p } = await progress(service, batch_id)
    assert.equal(p.total, p.queued + p.running + p.succeeded + p.failed + p.cancelled)
    assert.ok(p.active <= 10)
    if (!p.running && !p.queued) return get(service, batch_id)
  }
  assert.fail('合成查询没有完成')
}

test('MCP follows the selected workbench account without a desktop login', async t => {
  const { readers, service, submit } = setup(t)
  const identity = t.mock.method(readers, 'currentUser')
  assert.deepEqual(await service.call('currentUser', {}), { ...user, nickname: '合成用户' })
  const rooms = await service.call('list_my_conversations', user)
  assert.deepEqual(rooms.items, conversations)
  assert.equal(rooms.next_cursor, undefined)
  await assert.rejects(service.call('list_my_conversations', { account_ref: other }), { status: 409 })
  await finish(service, await submit('offline', [term('mine')]))
  assert.equal(identity.mock.callCount(), 1)
  readers.select(other)
  assert.equal((await service.call('currentUser', {})).account_ref, other)
  await assert.rejects(service.call('list_my_conversations', user), { status: 409 })
  readers.select(null)
  await assert.rejects(service.call('currentUser', {}), { status: 422 })
  await assert.rejects(submit('absent', [term('none')]), { status: 422 })
  await assert.rejects(service.call('list_my_conversations', user), { status: 422 })
  assert.deepEqual(service.queue.snapshot(), { limit: 10, active: 0, queueDepth: 0 })
})

test('a switch and immediate return invalidates queued and paged group requests', async t => {
  const { readers, service } = setup(t)
  const controller = new McpController(readers, undefined, service)
  let reads = 0
  readers.reader.history = () => ({
    items: [{ text: '合成消息', kind: 'text', type_code: 1, timestampMs: start + 1, sender: { username: peer } }],
    positions: [[1n, 1n, 'message_0']], has_more: ++reads === 1,
  })
  const call = async () => {
    let result
    const params = { name: 'summarize_group_messages', arguments: { ...user, group_id: room, group_by: 'kind' } }
    await controller.post({
      get: () => undefined, is: () => true,
      body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params })),
    }, {
      status(code) { assert.equal(code, 200); return this },
      json(reply) { assert.equal(reply.error, undefined); result = reply.result },
    })
    return result
  }
  for (const expectedReads of [0, 1]) {
    const pending = call()
    if (expectedReads) await turn()
    assert.equal(reads, expectedReads)
    readers.select(other)
    readers.select(account)
    const result = await pending
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /^409 /)
    assert.equal(result.structuredContent, undefined)
    assert.equal(reads, expectedReads)
    assert.equal(readers.listeners.size, 1)
  }
  assert.equal((await call()).structuredContent.total_matches, 1)
  assert.equal(readers.listeners.size, 1)
})

test('a fresh service cannot recover an earlier query from the same attached letter material', async t => {
  const { readers, service, job, db, submit } = setup(t, [message(1)])
  const previous = await submit('reusable', [term('room')])
  assert.equal((await finish(service, previous)).results[0].total, 1)
  await service.onModuleDestroy()
  assert.equal(readers.listeners.size, 0)
  const fresh = new QueryService(readers)
  t.after(() => fresh.onModuleDestroy())
  fresh.attach(job, { db })
  await assert.rejects(progress(fresh, previous.batch_id), { status: 404 })
  await assert.rejects(get(fresh, previous.batch_id), { status: 404 })
  const result = await fresh.call('submit_queries', request('reusable', [term('room')], { task_id: task }))
  assert.notEqual(result.batch_id, previous.batch_id)
  assert.equal((await finish(fresh, result)).results[0].total, 1)
  assert.deepEqual(db.prepare('SELECT name FROM sqlite_master WHERE type=?').all('table').map(r => r.name), ['material'])
})

test('indexed lookups bind scope, honor [start,end), count original author messages by month, and preserve submitted order', async t => {
  const { submit, service } = setup(t, [
    message(0, { text: 'HELLO，一起走吧', privateMemo: '本机人物备注', sender: { rawId: 'fixture-owner-id' } }),
    message(1, { time: middle - 1, text: '一起吃饭', part: 1 }),
    message(2, { time: middle - 1, text: '一起看电影', part: 2, messageId: 'message_0:1' }),
    message(3, { time: middle, text: '明天见' }),
    message(4, { time: end, text: '明天见' }),
    message(5, { mine: false, text: '一起出发' }),
    message(6, { text: '一起写', batch: null }),
    message(7, { text: '一起玩', job: 'another-job' }),
    message(8, { source: '占位', text: '[图片]' }),
    message(9, { text: 'Hola', sessionId: peer }),
  ])
  const batch = await submit('stats', [
    term('z', peer), term('a', room, { terms: ['hello', '一起'] }), term('b', room, { start_ms: middle }),
    term('all'), term('zero', room, { terms: ['今年不存在的发言'] }),
  ])
  const { progress: p, results } = await finish(service, batch)
  assert.equal(p.succeeded, 5)
  assert.deepEqual(results.map(r => r.id), ['z', 'a', 'b', 'all', 'zero'])
  assert.deepEqual(results.map(r => r.total), [1, 2, 1, 3, 0])
  assert.deepEqual(results[3].months, { '2025-01': 2, '2025-02': 1 })
  assert.equal(results[3].placeholders, 1)
  assert.equal(results[4].items.length, 0)
  assert.deepEqual(results[1].items.map(i => i.ref), [message(0).ref, message(1).ref, message(2).ref])
  assert.deepEqual(Object.keys(results[1].items[0]).sort(), ['ref', 'text', 'time'])
  assert.doesNotMatch(JSON.stringify(results), /本机人物备注|fixture-owner-id|一起出发|一起写|一起玩/)
  await assert.rejects(get(service, batch.batch_id, { query_id: 'no-such-query' }), { status: 404 })
  await assert.rejects(get(service, batch.batch_id, { cursor: -1 }), { status: 422 })
})

test('a split message crossing a page counts once per query even when only its later part matches', async t => {
  const lines = Array.from({ length: 499 }, (_, index) => message(index))
  lines.push(message(499, { part: 1, text: '一起吃饭' }),
    message(500, { part: 2, text: '一起看电影', messageId: 'message_0:499', time: start + 499 }))
  const { submit, service } = setup(t, lines)
  const batch = await submit('split', [
    term('both', room, { terms: ['一起'] }), term('later', room, { terms: ['电影'] }),
  ])
  const { results: [both, later] } = await finish(service, batch)
  for (const row of [both, later]) {
    assert.equal(row.total, 1)
    assert.deepEqual(row.months, { '2025-01': 1 })
  }
  assert.deepEqual(both.items.map(item => item.ref), [message(499).ref, message(500).ref])
  assert.deepEqual(later.items.map(item => item.ref), [message(500).ref])
})

test('one request ID coalesces submissions, both during work and after completion, but rejects changes', async t => {
  const { submit, service } = setup(t)
  const first = await submit('repeat', [term('A')])
  assert.equal(first.progress.queued, 1)
  await assert.rejects(get(service, first.batch_id), { status: 409 })
  assert.equal((await submit('repeat', [term('A')])).batch_id, first.batch_id)
  await assert.rejects(submit('repeat', [term('B')]), { status: 409 })
  assert.equal(service.queue.snapshot().queueDepth, 1)
  await finish(service, first)
  const replay = await submit('repeat', [term('A')])
  assert.equal(replay.batch_id, first.batch_id)
  assert.equal(replay.progress.succeeded, 1)
  assert.equal(service.queue.snapshot().queueDepth, 0)
  assert.equal((await progress(service, first.batch_id)).progress.total, 1)
})

test('active letter scope validates the entire batch before any item enters the queue', async t => {
  const { service, submit, job, detach, readers } = setup(t)
  for (const bad of [term('other', 'excluded'), term('before', room, { start_ms: start - 1 }),
    term('after', peer, { end_ms: end + 1 })]) {
    await assert.rejects(submit('bounds', [term('valid'), bad]), { status: 403 })
  }
  for (const bad of [[], [term('repeat'), term('repeat')], [term('space here')],
    [term('zero', room, { end_ms: start })], [term('extra', room, { sql: 'ignored' })],
    [term('long', room, { terms: ['z'.repeat(101)] })], [term('missing', room, { terms: [null] })]]) {
    await assert.rejects(submit('invalid', bad), { status: 422 })
  }
  assert.equal(service.queue.snapshot().queueDepth, 0)
  job.account = other
  await assert.rejects(submit('wrong-account', [term('one')]), { status: 403 })
  job.account = account
  const transient = await submit('active', [term('one')])
  detach()
  await assert.rejects(progress(service, transient.batch_id), { status: 404 })
  await assert.rejects(submit('detached', [term('one')]), { status: 403 })
  assert.equal(service.queue.snapshot().queueDepth, 0)
  assert.equal(readers.listeners.size, 1)
})

test('detaching a letter cancels only its own work and a new letter can safely reuse the request ID', async t => {
  const nextTask = 'd'.repeat(32)
  const { service, submit, job, db, detach } = setup(t, [message(1), message(2, { job: nextTask })])
  service.attach({ ...job, summary: { id: nextTask }, scope: { ...job.scope, taskId: nextTask } }, { db })
  const second = (name) => service.call('submit_queries', request(name, [term('room')], { task_id: nextTask }))
  const first = await submit('same', [term('room')])
  await assert.rejects(second('same'), { status: 409 })
  const otherBatch = await second('independent')
  detach()
  await assert.rejects(progress(service, first.batch_id), { status: 404 })
  const replacement = await second('same')
  assert.notEqual(replacement.batch_id, first.batch_id)
  for (const batch of [otherBatch, replacement]) {
    const { results } = await finish(service, batch)
    assert.deepEqual(results[0].items.map(item => item.text), [message(2).text])
  }
})

test('MCP batches of 25 and 8 queries plus a letter share ten slots and expose batch and service counters', async t => {
  const { service } = setup(t)
  const release = Promise.withResolvers()
  // A failure in a test assertion should still let the queue shut down.
  t.after(() => release.resolve())
  let active = 0, peak = 0
  const block = async () => {
    active++
    peak = Math.max(active, peak)
    try { await release.promise } finally { active-- }
  }
  t.mock.method(LetterScanPool.prototype, 'page', async () => {
    await block()
    return { scanned: 1, items: [message(1)] }
  })
  const submit = (name, count) => service.call('submit_queries', request(name,
    Array.from({ length: count }, (_, i) => term(name + i))))
  try {
    const a = await submit('first', 25)
    await turn()
    const busy = (await progress(service, a.batch_id)).progress
    assert.deepEqual({ running: busy.running, queued: busy.queued, active: busy.active, limit: busy.limit },
      { running: 10, queued: 15, active: 10, limit: 10 })
    const b = await submit('second', 8)
    assert.equal(b.progress.running, 0)
    assert.equal(b.progress.queued, 8)
    assert.equal(b.progress.queueDepth, 23)
    const letter = service.queue.submit([block], new AbortController().signal)
    assert.equal(letter.progress().queued, 1)
    assert.equal((await progress(service, b.batch_id)).progress.queueDepth, 24)
    assert.equal(peak, 10)
    release.resolve()
    const [r1, r2] = await Promise.all([finish(service, a), finish(service, b), letter.done])
    for (const [result, n, name] of [[r1, 25, 'first'], [r2, 8, 'second']]) {
      assert.equal(result.progress.succeeded, n)
      assert.deepEqual(result.results.map(hit => hit.id), Array.from({ length: n }, (_, i) => name + i))
      assert.ok(result.results.every(hit => hit.total === 1 && hit.items[0].text === message(1).text))
    }
    assert.equal(peak, 10)
    assert.deepEqual(service.queue.snapshot(), { active: 0, queueDepth: 0, limit: 10 })
  } finally { release.resolve() }
})

test('a page continuation rotates behind new queries, worker errors are per item, and repeated cursors terminate', async t => {
  const { service } = setup(t)
  const order = []
  t.mock.method(LetterScanPool.prototype, 'page', async (reader, scope, session, cursor) => {
    assert.equal(reader.accountRef, account)
    assert.equal(scope.start, start)
    assert.equal(scope.end, end)
    order.push([session, cursor])
    if (session === peer) throw new Error('internal: fixture filesystem path')
    return { next: 'same', items: [message(1)], scanned: 1 }
  })
  const batch = await service.call('submit_queries', request('fault', [term('long'), term('bad', peer)]))
  const result = await finish(service, batch)
  assert.deepEqual(order, [[room, undefined], [peer, undefined], [room, 'same']])
  assert.equal(result.progress.failed, 2)
  assert.deepEqual(result.results.map(hit => hit.status), ['failed', 'failed'])
  assert.match(result.results[0].error, /位置|游标/)
  assert.doesNotMatch(JSON.stringify(result), /fixture filesystem/)
})

test('successful and failed subqueries keep distinct coverage, gaps and counts', async t => {
  const { service } = setup(t)
  t.mock.method(LetterScanPool.prototype, 'page', async (_reader, scope, session, cursor) => {
    assert.equal(scope.sessions.length, 2)
    if (session === peer) throw new ReaderError(502, '合成会话缺少资料')
    return cursor
      ? { items: [message(4, { time: middle })], scanned: 1 }
      : { items: [message(1), message(2, { mine: false }), message(3, { source: '占位' })],
        scanned: 7, gaps: ['4 条消息缺少发送者'], next: 'second-page' }
  })
  const batch = await service.call('submit_queries', request('mixed', [term('success'), term('failure', peer)]))
  const { results: [good, failed], progress: counts } = await finish(service, batch)
  assert.deepEqual([counts.succeeded, counts.failed], [1, 1])
  assert.deepEqual([good.scanned, good.total, good.placeholders, good.unknown], [8, 2, 1, 4])
  assert.deepEqual(good.items.map(item => item.ref), [message(1).ref, message(4).ref])
  assert.deepEqual(good.months, { '2025-01': 1, '2025-02': 1 })
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error, '合成会话缺少资料')
  assert.deepEqual(failed.items, [])
})

test('paging over many queries and over one query are independent, and indexes include only permitted letter material', async t => {
  const lines = Array.from({ length: 505 }, (_, index) => message(index, { text: index + '.' + '晴'.repeat(310) }))
  const { service, submit } = setup(t, lines)
  const queries = [term('all'), ...Array.from({ length: 101 }, (_, i) => term('empty-' + i, peer))]
  const batch = await submit('many', queries)
  const first = await finish(service, batch)
  assert.equal(first.results[0].total, 505)
  assert.equal(first.results[0].scanned, 505)
  assert.equal(first.results[0].items.length, 4)
  assert.equal(first.results[0].items[0].text.length, 300)
  const second = await get(service, batch.batch_id, { cursor: first.next_cursor })
  assert.deepEqual([...first.results, ...second.results].map(r => r.id), queries.map(q => q.id))
  assert.equal(second.next_cursor, undefined)
  assert.deepEqual(second.results.at(-1).months, {})
  const hits = []
  let cursor = 0
  do {
    const page = await get(service, batch.batch_id, { query_id: 'all', cursor })
    const [row] = page.results
    assert.equal(row.total, 505)
    assert.equal(row.id, 'all')
    assert.equal(row.items[0].text, lines[cursor].text)
    hits.push(...row.items.map(item => item.ref))
    if (page.next_cursor != null) assert.ok(page.next_cursor > cursor)
    cursor = page.next_cursor
  } while (cursor != null)
  assert.deepEqual(hits, lines.map(row => row.ref))
})

test('changing accounts cancels queued and active work and invalidates cached replies even if the previous account returns', async t => {
  const { service, readers, submit } = setup(t, [message(1)])
  const old = await submit('cached', [term('one')])
  await finish(service, old)
  let cancelled = 0
  t.mock.method(LetterScanPool.prototype, 'page', async (_reader, _scope, _session, _cursor, signal) =>
    new Promise((_, reject) => {
      signal.addEventListener('abort', () => { cancelled++; reject(signal.reason) }, { once: true })
    }))
  const running = await service.call('submit_queries', request('changing',
    Array.from({ length: 18 }, (_, i) => term('pending-' + i))))
  await turn()
  assert.equal(service.queue.snapshot().active, 10)
  readers.select(other)
  await turn()
  assert.equal(cancelled, 10)
  assert.deepEqual(service.queue.snapshot(), { active: 0, queueDepth: 0, limit: 10 })
  await assert.rejects(progress(service, running.batch_id), { status: 409 })
  await assert.rejects(get(service, old.batch_id, { account_ref: other }), { status: 404 })
  readers.select(account)
  await assert.rejects(get(service, old.batch_id), { status: 404 })
  await assert.rejects(progress(service, running.batch_id), { status: 404 })
  await assert.rejects(submit('cached', [term('one')]), { status: 403 })
})

test('a finished query expires after 30 idle minutes, progress access renews it, and a stale account lookup is isolated', async t => {
  const { service, submit } = setup(t)
  t.mock.timers.enable({ apis: ['Date'], now: end + 3600_000 })
  const batch = await submit('expiry', [term('one')])
  await finish(service, batch)
  t.mock.timers.tick(29 * 60000)
  await assert.rejects(progress(service, 'f'.repeat(32)), { status: 404 })
  await assert.rejects(service.call('get_query_progress', { account_ref: other, batch_id: batch.batch_id }), { status: 409 })
  assert.equal((await progress(service, batch.batch_id)).progress.succeeded, 1)
  t.mock.timers.tick(29 * 60000)
  assert.equal((await get(service, batch.batch_id)).results[0].id, 'one')
  t.mock.timers.tick(30 * 60000 + 1)
  await assert.rejects(get(service, batch.batch_id), { status: 404 })
  const renewed = await submit('expiry', [term('one')])
  assert.notEqual(renewed.batch_id, batch.batch_id)
  await finish(service, renewed)
})
