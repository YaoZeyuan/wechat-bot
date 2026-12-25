import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as next } from 'node:timers/promises'
import test from 'node:test'
import { LetterTasks } from '../../dist/letter/tasks.js'
import { LetterStore } from '../../dist/letter/store.js'
import { ReaderError } from '../../dist/shared/input.js'

const account = 'a'.repeat(24)
const second = 'b'.repeat(24)
const model = 'mock / winter'
const year = 2024
const start = { accountRef: account, year, excluded: ['secret'], model }
const rows = Array.from({ length: 12 }, (_, i) => ({
  ref: 'M' + String(i + 1).padStart(14, '0'), mine: true, text: i ? '这回我们一起改吧 ' + (i + 1) : '还没写完，帮我先看看好吗？',
  source: '原话', time: new Date(year, i, 12).getTime(), localTime: year + '-' + (i + 1) + '-12',
  sessionId: i ? 'work' : 'friend', messageId: 'message_0:' + i, author: 'P0', people: { P7: { nickname: '小满' } },
  conversation: { ref: i ? 'C8' : 'C2', kind: i ? 'group' : 'private' },
}))

function fixture(t, answer, data = rows) {
  const folder = mkdtempDisposableSync(join(tmpdir(), 'letter-flow-'))
  const reader = { accountRef: account }
  const sessions = [...new Set([...data.map(m => m.sessionId), 'friend', 'secret'])].map(id =>
    ({ id, name: id + '示例', kind: id === 'friend' ? 'private' : 'group' }))
  const visited = []
  const inputs = []
  let tasks, store, selected = account, route = model, changed
  const open = () => {
    store = new LetterStore(folder.path)
    tasks = new LetterTasks(store, { onSelectionChanged(handler) {
      changed = handler
      return () => { changed = undefined }
    }, selected: ref => {
      if (ref !== selected) throw new ReaderError(409, '已切换账号')
      return reader
    } }, async (input, signal) => {
      if (input.phase === 'model') return route
      inputs.push(input)
      const out = await answer(input, signal)
      return JSON.stringify({ request: input, response: JSON.stringify(out), result: out, model })
    }, { sessions: () => sessions, create: (_reader, scope) => ({
      async batch(id, cursor) {
        assert(scope.sessions.some(row => row.id === id))
        assert.notEqual(id, 'secret')
        visited.push(id)
        const own = data.filter(m => m.sessionId === id)
        if (id === 'friend' && !cursor) return { items: [], scanned: 10, next: 'seek' }
        return { items: own, scanned: own.length, gaps: id === 'friend' ? ['2 条消息缺少发送者'] : [] }
      },
      async context(sessionId, messageId) {
        assert(scope.sessions.some(row => row.id === sessionId))
        const row = data.find(m => m.sessionId === sessionId && m.messageId === messageId)
        return [row, { ...row, mine: false, author: 'P7', text: '你已经做得很好了', messageId: 'message_1:5',
          ref: 'Mabcd' + row.ref.slice(-10) }]
      },
    }) })
  }
  open()
  t.after(async () => { await tasks.close(); folder.remove() })
  const call = (action, rest = {}) => tasks.control({ action, accountRef: account, ...rest })
  const preview = async () => ({ ...start, scopeToken: (await call('preview', { year })).scopeToken })
  async function wait(id, status) {
    const timeout = AbortSignal.timeout(6000)
    while (true) {
      timeout.throwIfAborted()
      const view = await call('detail', { id, type: 'note', limit: 100 })
      if (view.task.status === status) return view
      if (view.task.status !== 'running') assert.fail(JSON.stringify(view.task))
      await next()
    }
  }
  return { call, preview, wait, inputs, visited, switchTo: ref => { selected = reader.accountRef = ref; changed?.() },
    route: name => { route = name }, reopen: async () => { await tasks.close(); open() }, store: () => store }
}

const ref = rows[0].ref
function respond(input) {
  const { phase } = input
  return {
    text: phase === 'final' ? '亲爱的你，\n我很喜欢一月那句「还没写完，帮我先看看好吗？」。' : '版本 ' + phase,
    refs: [ref], next: '查年初的反例',
    ...(phase === 'plan' ? { searches: [{ terms: ['帮我'], month: 1 }], expand: [ref] } : {}),
    ...(phase === 'read' ? { openNotes: ['N1'], notes: [{ kind: 'withdrawn', title: '改口', text: '一月已经开口，撤回终于', refs: [ref] }] } : {}),
  }
}

test('private annual task previews the scope, verifies sources, reads quiet months and writes to completion', async t => {
  const f = fixture(t, respond)
  const settings = await f.preview()
  const { sample } = await f.call('sample', settings)
  assert.match(JSON.stringify(sample), /帮我先看看/)
  assert.equal(f.inputs.length, 0)
  assert.deepEqual(f.visited, ['friend','friend'])
  f.visited.length = 0
  await assert.rejects(f.call('start', { ...settings, excluded: ['wrong'] }), /排除/)
  const { id } = await f.call('start', settings)
  await assert.rejects(f.call('start', settings))
  const { task, events } = await f.wait(id, 'completed')
  assert.deepEqual(task.months, [1,2,3,4,5,6,7,8,9,10,11,12])
  assert.equal(task.read, 12)
  assert.equal(task.batches, task.totalBatches)
  assert.match(task.letter, /亲爱的你/)
  assert.equal(task.excludedCount, 1)
  assert.ok(task.gaps.some(msg => msg.includes('2 条')))
  assert.deepEqual(f.inputs.map(q => q.phase), ['plan','read','review','draft','revise','final'])
  const read = f.inputs[1].material
  assert.equal(read.batch.messages.length, rows.length)
  assert.equal(read.searchResults[0].messages[0].ref, ref)
  assert.equal(read.context[0].messages.at(-1).mine, false)
  assert.deepEqual(f.inputs[2].notebook.notes[0].refs, [ref])
  assert.equal(f.inputs.at(-1).notebook.draft.text, '版本 revise')
  assert.match(JSON.stringify(f.inputs.at(-1).notebook), /撤回终于/)
  assert.doesNotMatch(JSON.stringify(f.inputs), /message_0:|sessionId|secret/)
  assert.ok(events.some(event => event.data.kind === 'withdrawn'))
  const source = await f.call('detail', { id, type: 'source', ref })
  assert.equal(source.events[0].data.messageId, rows[0].messageId)
  const first = await f.call('detail', { id, type: 'trace', limit: 2 })
  assert.equal(first.hasMore, true)
  const latest = await f.call('detail', { id, type: 'trace', limit: 2, before: Number.MAX_SAFE_INTEGER })
  assert.ok(latest.hasPrevious && !latest.hasMore)
  const rest = await f.call('detail', { id, type: 'trace', after: first.events.at(-1).seq, limit: 100 })
  assert.ok(rest.events.every(e => e.seq > first.events.at(-1).seq))
  assert.deepEqual(latest.events, rest.events.slice(-2))
  assert.equal(rest.events.filter(e => e.label.startsWith('模型请求')).length, 6)
  assert.ok(rest.events.some(e => e.data.tool === 'query_my_exchanges'))
  assert.ok(rest.events.some(e => e.data.tool === 'save_note'))
  assert.deepEqual(f.visited, ['friend','friend','work'])
  f.switchTo(second)
  assert.deepEqual((await f.call('list', { accountRef: second })).items, [])
  await assert.rejects(f.call('detail', { accountRef: second, id, type: 'source', ref }), /当前读取账号/)
  await assert.rejects(f.call('detail', { id, type: 'note' }), /切换账号/)
})

test('pause mid-draft, rebuild the whole task runtime and continue with prior evidence and revision history', async t => {
  const ready = Promise.withResolvers()
  let blocked = true
  const f = fixture(t, async (input, signal) => {
    if (input.phase === 'revise' && blocked) {
      ready.resolve()
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    }
    return respond(input)
  })
  const { id } = await f.call('start', await f.preview())
  await ready.promise
  await f.call('pause', { id })
  const paused = await f.wait(id, 'paused')
  const before = [...f.visited]
  assert.equal(paused.events.at(-1).data.kind, 'draft')
  await f.reopen()
  f.route('other')
  await assert.rejects(f.call('resume', { id }), /模型/)
  f.route(model)
  blocked = false
  await f.call('resume', { id })
  const done = await f.wait(id, 'completed')
  assert.deepEqual(f.visited, before)
  assert.equal(done.events.filter(e => e.data.kind === 'draft').length, 1)
  assert.deepEqual(f.inputs.at(-2).notebook.draft.refs, [ref])
  assert.equal(f.inputs.at(-2).notebook.handoff.next, '查年初的反例')
  assert.match(JSON.stringify(f.inputs.at(-2).notebook), /撤回终于/)
  await assert.rejects(f.call('resume', { id }))
})

test('a failed turn is retried at its last committed position with the same selected model', async t => {
  let bad = true
  const f = fixture(t, input => bad && input.phase === 'read' ? { ...respond(input), refs: ['Mdeadbeefab1234'] } : respond(input))
  const options = await f.preview()
  f.route('unapproved')
  await assert.rejects(f.call('start', options), /模型/)
  f.route(model)
  const { id } = await f.call('start', options)
  const failed = await f.wait(id, 'failed')
  assert.equal(failed.task.read, 0)
  assert.equal(failed.events.length, 1)
  bad = false
  await f.call('resume', { id })
  const done = await f.wait(id, 'completed')
  assert.equal(done.task.read, 12)
  assert.equal(done.events.filter(e => e.data.kind === 'plan').length, 1)
  assert.equal(done.events.filter(e => e.data.kind === 'read').length, 1)
})

test('an empty year and excluded conversations cannot generate a fictional letter', async t => {
  const f = fixture(t, respond, [])
  const p = await f.preview()
  await assert.rejects(f.call('start', { ...p, excluded: ['friend','secret'] }), /至少/)
  const { id } = await f.call('start', p)
  const result = await f.wait(id, 'failed')
  assert.match(result.task.error, /没有可确认/)
  assert.equal(f.inputs.length, 0)
})

test('a selection change cancels an in-flight request and invalidates the prior preview even when returning', async t => {
  const started = Promise.withResolvers()
  const f = fixture(t, async (_input, signal) => {
    started.resolve(signal)
    await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  })
  const stale = await f.preview()
  const { id } = await f.call('start', await f.preview())
  const signal = await started.promise
  f.switchTo(second)
  assert.equal(signal.aborted, true)
  f.switchTo(account)
  const paused = await f.wait(id, 'paused')
  assert.equal(paused.task.read, 0)
  await assert.rejects(f.call('start', stale), /预览/)
})

test('a long year preserves the earliest review and retrieves old notes beyond the current directory', async t => {
  const large = Array.from({ length: 160 }, (_, i) => ({
    ...rows[i % 12], ref: 'M' + String(i + 1).padStart(14, '0'), messageId: 'message_0:' + i,
    text: '那段时间我想先做一点试试。'.repeat(122), sessionId: 'friend',
  }))
  let reads = 0
  const f = fixture(t, input => {
    if (input.phase === 'read') {
      const own = input.material.batch.messages[0]
      reads++
      return { text: '本轮结束', refs: [own.ref], notes: [{ kind: 'scene',
        title: '回看场景' + reads, text: reads === 1 ? '安静的周末微风' : '后续材料', refs: [own.ref] }] }
    }
    if (input.phase === 'review') {
      return { text: '复核' + reads, refs: [ref], searches: [{ terms: ['周末微风'] }] }
    }
    return respond(input)
  }, large)
  const { id } = await f.call('start', await f.preview())
  const { task } = await f.wait(id, 'completed')
  assert.equal(task.read, large.length)
  assert.ok(reads > 12)
  assert.ok(f.inputs.find(turn => turn.phase === 'draft').notebook.index.some(note => note.title === '回看场景1'))
  const saved = f.store()
  const job = saved.get(account, id)
  saved.commit(job, () => {
    for (let i = 0; i < 45; i++) saved.saveNote(job, {
      kind: 'review', title: '核对', text: '查证场景' + i, refs: [ref],
    })
  })
  const topics = saved.reviews(job)
  assert.equal(topics.length, 24)
  assert.equal(topics.at(-1).text, '复核12')
  assert.equal(topics[0].text, '查证场景44')
  const tail = await f.call('detail', { id, type: 'note', limit: 3, before: Number.MAX_SAFE_INTEGER })
  assert.ok(tail.hasPrevious && !tail.hasMore)
  const prior = await f.call('detail', { id, type: 'note', limit: 3, before: tail.events[0].seq })
  assert.ok(prior.hasPrevious && prior.hasMore)
  const titles = [...prior.events, ...tail.events].map(e => e.data.text)
  assert.deepEqual(titles, [39,40,41,42,43,44].map(n => '查证场景' + n))
})
