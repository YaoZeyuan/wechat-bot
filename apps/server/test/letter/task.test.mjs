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

function fixture(t, answer, data = rows, options = {}) {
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
    } }, async (input, signal, progress) => {
      if (input.phase === 'model') return route
      inputs.push(input)
      if (options.report) progress?.(options.report)
      const out = await answer(input, signal)
      return JSON.stringify({ request: input, response: JSON.stringify(out), result: out, model })
    }, { sessions: () => sessions, create: (_reader, scope) => ({
      async batch(id, cursor) {
        assert(scope.sessions.some(row => row.id === id))
        assert.notEqual(id, 'secret')
        visited.push(id)
        const own = options.chats?.get(id) ?? data.filter(m => m.sessionId === id)
        if (options.page) return options.page(id, cursor, own)
        if (id === 'friend' && !cursor) return { items: [], scanned: 10, next: 'seek' }
        return { items: own, scanned: own.length, gaps: id === 'friend' ? ['2 条消息缺少发送者'] : [] }
      },
      async context(sessionId, messageId) {
        assert(scope.sessions.some(row => row.id === sessionId))
        const row = data.find(m => m.sessionId === sessionId && m.messageId === messageId)
        return [row, { ...row, mine: false, author: 'P7', text: '你已经做得很好了', messageId: 'message_1:5',
          ref: 'Mabcd' + row.ref.slice(-10) }]
      },
    }) }, options.now)
  }
  open()
  t.after(async () => { await tasks.close(); folder.remove() })
  const call = (action, rest = {}) => tasks.control({ action, accountRef: account, ...rest })
  const preview = async () => ({ ...start, scopeToken: (await call('preview', { year })).scopeToken })
  async function wait(id, status) {
    const timeout = AbortSignal.timeout(options.waitMs ?? 6000)
    while (true) {
      timeout.throwIfAborted()
      const view = await call('detail', { id, type: 'note', limit: 100 })
      if (typeof status === 'function' ? status(view.task) : view.task.status === status) return view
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
  const own = input.material?.batch?.messages[0]?.ref ?? ref
  return {
    text: phase === 'final' ? '亲爱的你，\n我很喜欢一月那句「还没写完，帮我先看看好吗？」。' : '版本 ' + phase,
    refs: [own], next: '查年初的反例',
    ...(phase === 'plan' ? { searches: [{ terms: ['帮我'], month: 1 }], expand: [ref] } : {}),
    ...(phase === 'read' ? { openNotes: ['N1'], notes: [{ kind: 'withdrawn', title: '改口', text: '一月已经开口，撤回终于', refs: [own] }] } : {}),
  }
}

// At just over half the 24k input budget, each synthetic message occupies
// exactly one batch. One room and a fixed timestamp order keep batch IDs stable.
function batches(count) {
  return Array.from({ length: count }, (_, i) => ({
    ...rows[0], ref: 'M' + String(i + 1).padStart(14, '0'), messageId: 'message_0:' + i,
    time: rows[0].time + i, text: '模拟原话' + (i + 1) + '。' + '晴'.repeat(12000),
  }))
}

function readNumbers(inputs) {
  return inputs.filter(i => i.phase === 'read').map(i => i.material.batchNumber)
}

// Reads in one wave wait for each other. A whole wave advances the model clock
// once, as does each serial turn. The real task launches and commits every call.
function modelClock() {
  const waves = []
  let modelMs = 0, started = 0, active = 0, peak = 0
  let wave = Promise.withResolvers()
  async function answer(input, signal) {
    if (input.phase === 'read') {
      const current = wave
      started++
      active++
      peak = Math.max(active, peak)
      if (active === 10 || started === input.material.totalBatches) {
        waves.push(active)
        modelMs += 120_000
        wave = Promise.withResolvers()
        current.resolve()
      }
      const abort = () => current.reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      try { await current.promise }
      finally { active--; signal.removeEventListener('abort', abort) }
    } else modelMs += 120_000
    return respond(input)
  }
  return { answer, waves, now: () => modelMs, peak: () => peak }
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
  assert.deepEqual(f.inputs.map(q => q.phase), ['plan','read','merge','review','draft','revise','final'])
  const read = f.inputs[1].material
  assert.equal(read.batch.messages.length, rows.length)
  assert.equal(read.searchResults[0].messages[0].ref, ref)
  assert.equal(read.context[0].messages.at(-1).mine, false)
  assert.equal(f.inputs[2].material.mergeLevel, 'annual')
  assert.equal(f.inputs[2].notebook.reports[0].notes[0].text, '一月已经开口，撤回终于')
  assert.deepEqual(f.inputs[3].notebook.merged.refs, [ref])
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
  assert.equal(rest.events.filter(e => e.label.startsWith('模型请求')).length, 7)
  assert.ok(rest.events.some(e => e.data.tool === 'query_my_exchanges'))
  assert.ok(rest.events.some(e => e.data.tool === 'save_note'))
  assert.deepEqual(f.visited, ['friend','work','friend'])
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
  const large = Array.from({ length: 228 }, (_, i) => ({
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
  assert.ok(reads > 16)
  assert.equal(f.inputs.filter(turn => turn.phase === 'review').length, 1)
  assert.ok(!f.inputs.find(turn => turn.phase === 'review').notebook.index.some(note => note.title === '回看场景1'))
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
  assert.equal(topics.at(-1).text, '复核' + reads)
  assert.equal(topics[0].text, '查证场景44')
  const tail = await f.call('detail', { id, type: 'note', limit: 3, before: Number.MAX_SAFE_INTEGER })
  assert.ok(tail.hasPrevious && !tail.hasMore)
  const prior = await f.call('detail', { id, type: 'note', limit: 3, before: tail.events[0].seq })
  assert.ok(prior.hasPrevious && prior.hasMore)
  const titles = [...prior.events, ...tail.events].map(e => e.data.text)
  assert.deepEqual(titles, [39,40,41,42,43,44].map(n => '查证场景' + n))
})

test('36 independent reports survive out-of-order completion and the final counterexample corrects the letter', async t => {
  const data = batches(36)
  data[0].text = '我不干了，帮我找人接一下。' + data[0].text
  data.at(-1).text = '我说的是不再值夜班。' + data.at(-1).text
  const last = data.at(-1).ref
  const finished = []
  const f = fixture(t, async (input, signal) => {
    const { phase, material, notebook } = input
    if (phase === 'plan') return { ...respond(input), text: '核对是否离职' }
    if (phase === 'read') {
      const n = material.batchNumber
      // Let later work claim the nine free slots, including the last page.
      while (n === 1 && !finished.includes(36)) {
        signal.throwIfAborted()
        await next()
      }
      const own = material.batch.messages[0]
      const correction = own.text.includes('不再值夜班')
      finished.push(n)
      return { text: '第' + n + '份记录', refs: [own.ref], next: '核对' + n, notes: [{
        kind: correction ? 'withdrawn' : 'scene', title: '场景' + n,
        text: correction ? '撤回离职判断' : '本批观察' + n, refs: [own.ref],
      }] }
    }
    if (phase === 'merge') {
      const corrected = notebook.reports.some(report => report.notes.some(note => note.text === '撤回离职判断'))
      return { text: corrected ? '只调整了夜班' : '已经离职', refs: corrected ? [ref, last] : [ref] }
    }
    if (phase === 'review') return { text: '已核对，' + notebook.merged.text, refs: notebook.merged.refs }
    const basis = phase === 'draft' ? notebook.review : notebook.draft
    return { text: '亲爱的你，' + basis.text, refs: basis.refs }
  }, data)
  const { id } = await f.call('start', await f.preview())
  const { task } = await f.wait(id, 'completed')
  assert.equal(task.read, 36)
  assert.equal(task.totalBatches, 36)
  assert.equal(task.reading.completed, 36)
  assert.ok(finished.indexOf(36) < finished.indexOf(1))
  const reads = f.inputs.filter(input => input.phase === 'read')
  assert.equal(reads.length, 36)
  for (const { material, notebook } of reads) {
    assert.equal(notebook.plan.text, '核对是否离职')
    assert.equal(notebook.handoff, undefined)
    if (material.batchNumber === 1) assert.equal(material.searchResults[0].messages[0].ref, ref)
    else assert.deepEqual(material.searchResults, [])
    assert.deepEqual(material.batch.messages.map(m => m.ref), [data[material.batchNumber - 1].ref])
    assert.doesNotMatch(JSON.stringify(notebook), /本批观察|撤回离职判断|份记录/)
  }
  assert.deepEqual(f.inputs.filter(i => i.phase !== 'read').map(i => i.phase),
    ['plan','merge','review','draft','revise','final'])
  const reports = f.inputs.find(i => i.phase === 'merge').notebook.reports
  assert.deepEqual(reports.map(r => r.batchNumber), data.map((_, i) => i + 1))
  assert.deepEqual(reports.map(r => r.refs[0]), data.map(m => m.ref))
  assert.deepEqual(reports.map(r => r.notes[0].refs[0]), data.map(m => m.ref))
  assert.equal(new Set(reports.flatMap(r => [r.ref, r.notes[0].ref])).size, 72)
  assert.match(task.letter, /只调整了夜班/)
  assert.doesNotMatch(task.letter, /已经离职/)
  assert.deepEqual(task.refs, [ref, last])
})

test('oversized reports retain their notes, merge in groups and receive a single annual review', async t => {
  const data = batches(16)
  let pauseGroup = true
  const f = fixture(t, input => {
    if (input.phase === 'read') {
      const own = input.material.batch.messages[0]
      return { text: '第' + input.material.batchNumber + '批', refs: [own.ref],
        notes: Array.from({ length: 4 }, (_, n) => ({
          title: '详情' + n, text: '模拟场景'.repeat(450), kind: 'scene', refs: [own.ref],
        })) }
    }
    if (input.phase === 'merge') {
      if (pauseGroup && input.material.groupNumber === 2) {
        throw new ReaderError(502, '模拟第二组返回失败')
      }
      return { text: '归并证据', refs: input.notebook.reports.flatMap(r => r.refs) }
    }
    return respond(input)
  }, data)
  const { id } = await f.call('start', await f.preview())
  const { task: interrupted } = await f.wait(id, 'failed')
  assert.equal(interrupted.read, 16)
  assert.match(interrupted.error, /第二组/)
  assert.deepEqual(f.store().get(account, id).groups.map(row => !!row), [true, false, true])
  pauseGroup = false
  await f.reopen()
  await f.call('resume', { id })
  await f.wait(id, 'completed')
  const merges = f.inputs.filter(i => i.phase === 'merge')
  const groups = merges.filter(i => i.material.mergeLevel === 'group')
  assert.deepEqual(groups.map(i => i.material.groupNumber).sort(), [1,2,2,3])
  assert.equal(readNumbers(f.inputs).length, data.length)
  const reports = [1,2,3].flatMap(n => groups.findLast(i => i.material.groupNumber === n).notebook.reports)
  assert.deepEqual(reports.map(r => r.refs[0]), data.map(row => row.ref))
  assert.ok(reports.every(r => r.notes.length === 4 && r.notes.every(n => n.text.length === 1800)))
  const annual = merges.filter(i => i.material.mergeLevel === 'annual')
  assert.equal(annual.length, 1)
  const numbers = annual[0].notebook.reports.flatMap(r => r.batchNumbers)
  assert.deepEqual(numbers, data.map((_, i) => i + 1))
  assert.equal(f.inputs.filter(i => i.phase === 'review').length, 1)
  assert.deepEqual(f.inputs.find(i => i.phase === 'review').notebook.merged.refs, data.map(row => row.ref))
})

test('pausing stops ten in-flight reads and a rebuilt task reuses already saved reports by batch number', async t => {
  let blocked = true
  const cancelled = []
  const f = fixture(t, async (input, signal) => {
    const n = input.material.batchNumber
    if (blocked && input.phase === 'read' && ![2, 5].includes(n)) {
      await new Promise((_, reject) => signal.addEventListener('abort', () => {
        cancelled.push(n)
        reject(signal.reason)
      }, { once: true }))
    }
    return respond(input)
  }, batches(16))
  const { id } = await f.call('start', await f.preview())
  const { task: live } = await f.wait(id, task => task.reading?.completed === 2
    && task.reading.active === 10 && readNumbers(f.inputs).length === 12)
  assert.deepEqual([live.reading.total, live.reading.queued, live.reading.failed, live.reading.limit, live.reading.max],
    [16, 4, 0, 10, 10])
  await f.call('pause', { id })
  const { task: paused } = await f.wait(id, 'paused')
  assert.equal(paused.read, 2)
  assert.equal(paused.reading.completed, 2)
  assert.equal(paused.reading.active, 0)
  assert.equal(cancelled.length, 10)
  assert.equal(readNumbers(f.inputs).length, 12)
  const before = f.inputs.length
  blocked = false
  await f.reopen()
  await f.call('resume', { id })
  const { task } = await f.wait(id, 'completed')
  assert.equal(task.read, 16)
  assert.deepEqual(readNumbers(f.inputs.slice(before)).sort((a, b) => a - b),
    [1,3,4,6,7,8,9,10,11,12,13,14,15,16])
  assert.equal(f.inputs.filter(i => i.phase === 'plan').length, 1)
  const reports = f.inputs.find(i => i.phase === 'merge').notebook.reports
  assert.equal(reports.length, 16)
  assert.equal(new Set(reports.map(r => r.ref)).size, 16)
})

test('a serial checkpoint entering a periodic review imports the old note references and reads only missing pages', async t => {
  const data = batches(14)
  let legacy = true
  const f = fixture(t, input => {
    if (legacy && input.phase === 'read') {
      throw new ReaderError(502, '模拟旧版本中断')
    }
    return respond(input)
  }, data)
  const { id } = await f.call('start', await f.preview())
  await f.wait(id, 'failed')
  const db = f.store()
  const old = db.get(account, id)
  const previous = []
  db.commit(old, () => {
    for (const row of data.slice(0, 12)) {
      const refs = [row.ref]
      const report = db.saveNote(old, { kind: 'read', title: '批次交接', text: '原交接', refs })
      const note = db.saveNote(old, { kind: 'scene', title: '已知场景', text: '旧场景', refs })
      previous.push({ report, note })
    }
    old.phase = 'review'
    old.summary.batches = old.summary.read = 12
    old.nextBatch = 13
    old.handoff = previous.at(-1).report
    delete old.summary.reading
    delete old.reports
    delete old.readAttempts
    delete old.readFailures
  })
  legacy = false
  const before = f.inputs.length
  await f.reopen()
  await f.call('resume', { id })
  const { task } = await f.wait(id, 'completed')
  assert.deepEqual(readNumbers(f.inputs.slice(before)).sort(), [13,14])
  assert.equal(task.read, 14)
  assert.equal(f.inputs.filter(i => i.phase === 'review').length, 1)
  const reports = f.inputs.find(i => i.phase === 'merge').notebook.reports
  assert.equal(reports.length, 14)
  assert.deepEqual(reports.slice(0, 12).map(report => report.ref), previous.map(p => p.report))
  assert.deepEqual(reports.slice(0, 12).map(report => report.notes[0].ref), previous.map(p => p.note))
  assert.deepEqual(reports.map(report => report.refs[0]), data.map(row => row.ref))
})

test('one timed-out report leaves all other batches committed and postpones merging until repaired', async t => {
  let stalled = true
  const f = fixture(t, input => {
    if (stalled && input.phase === 'read' && input.material.batchNumber === 2) {
      throw new DOMException('slow synthetic batch', 'TimeoutError')
    }
    return respond(input)
  }, batches(15))
  const { id } = await f.call('start', await f.preview())
  const { task: failed } = await f.wait(id, 'failed')
  assert.equal(failed.read, 14)
  assert.equal(failed.reading.completed, 14)
  assert.equal(failed.reading.failed, 1)
  assert.equal(failed.reading.active, 0)
  assert.equal(readNumbers(f.inputs).filter(n => n === 2).length, 3)
  assert.match(failed.error, /第 2 批.*超时/)
  assert.ok(f.inputs.every(i => i.phase === 'plan' || i.phase === 'read'))
  stalled = false
  const before = f.inputs.length
  await f.reopen()
  await f.call('resume', { id })
  const { task } = await f.wait(id, 'completed')
  assert.deepEqual(readNumbers(f.inputs.slice(before)), [2])
  assert.equal(task.reading.completed, 15)
  assert.equal(task.reading.failed, 0)
  assert.equal(task.read, 15)
  assert.deepEqual(f.inputs.slice(-5).map(i => i.phase), ['merge','review','draft','revise','final'])
})

test('36 two-minute reads take four concurrent waves and six serial turns on a virtual clock', async t => {
  const clock = modelClock()
  const f = fixture(t, clock.answer, batches(36), { now: clock.now })
  const { id } = await f.call('start', await f.preview())
  const { task } = await f.wait(id, 'completed')
  assert.equal(task.batches, 36)
  assert.equal(clock.peak(), 10)
  assert.deepEqual(clock.waves, [10,10,10,6])
  assert.equal(f.inputs.length, 42)
  assert.equal(task.elapsedMs, 20 * 60000)
})

test('filtering a large year preserves quiet months, rare events, and local search outside the reading budget', async t => {
  const quiet = { ...rows[1], sessionId: 'quiet@chatroom', text: '我终于决定搬家了' }
  const large = Array.from({ length: 13686 }, (_, i) => ({
    ...rows[2], sessionId: 'busy@chatroom', ref: 'M' + String(i + 50).padStart(14, '0'),
    time: new Date(year, i % 12, 1 + i % 28).getTime(), messageId: 'message_0:' + (50 + i),
    text: i === 0 ? 'https://example.org/unselected' : i % 3 ? '收到' : '大家来一起想想这个问题 ' + i,
  }))
  const f = fixture(t, respond, [rows[0], quiet, ...rows.slice(2), ...large])
  const { id } = await f.call('start', await f.preview())
  const { task } = await f.wait(id, 'completed')
  assert.equal(task.indexed, 13698)
  assert.equal(task.sampled, true)
  assert.ok(task.read < 2000)
  assert.equal(task.read, task.selectedCount)
  assert.ok(task.batches <= 36)
  const messages = f.inputs.filter(input => input.phase === 'read').flatMap(input => input.material.batch.messages)
  assert.equal(messages.length, task.read)
  assert.ok(messages.some(m => m.text === quiet.text))
  assert.equal(messages.some(m => m.text === '收到'), false)
  const db = f.store()
  const job = db.get(account, id)
  assert.equal(db.search(job, ['unselected'])[0].ref, large[0].ref)
  assert.equal(db.batch(job, 0).length, task.indexed - task.read)
  assert.equal(new Set(db.batch(job, 1).map(m => new Date(m.time).getMonth())).size, 12)
  t.diagnostic('indexed=' + task.indexed + ' selected=' + task.selectedCount + ' batches=' + task.batches)
})

test('a full simulated scope scans 2141 sessions and finishes all selected turns', {
  skip: !process.env.LETTER_BENCHMARK, timeout: 90000,
}, async t => {
  const chats = new Map()
  const sample = Array.from({ length: 13698 }, (_, i) => {
    const sessionId = i === 0 ? 'friend' : 'room' + (i % 2140) + '@chatroom'
    const message = { ...rows[i % 12], ref: 'M' + String(i + 1).padStart(14, '0'),
      text: i ? '今天想找时间去散步，第 ' + i + ' 天' : rows[0].text,
      sessionId, messageId: 'message_0:' + i, time: new Date(year, i % 12, i % 28 + 1).getTime() }
    const chat = chats.get(sessionId) ?? []
    chat.push(message)
    chats.set(sessionId, chat)
    return message
  })
  const clock = modelClock()
  let localMs
  const started = performance.now()
  const f = fixture(t, (input, signal) => {
    localMs ??= performance.now() - started
    return clock.answer(input, signal)
  }, sample, { chats, waitMs: 80000, now: () => performance.now() + clock.now() })
  const { id } = await f.call('start', await f.preview())
  const { task } = await f.wait(id, 'completed')
  assert.equal(task.scannedSessions, 2141)
  assert.equal(task.indexed, sample.length)
  assert.equal(task.batches, 36)
  assert.deepEqual(clock.waves, [10,10,10,6])
  assert.equal(clock.now(), 20 * 60000)
  assert.ok(task.elapsedMs >= clock.now())
  assert.ok(task.letter && !task.localFallback)
  assert.equal(f.inputs.at(-1).phase, 'final')
  t.diagnostic('mock reader + local selection ms=' + Math.round(localMs) + ' selected=' + task.selectedCount
    + ' batches=' + task.batches + ' peak=' + clock.peak() + ' turns=' + f.inputs.length
    + ' elapsed including 120s per turn=' + task.elapsedMs)
})

test('a busy room yields after two slices and resumes its own cursor without losing messages', async t => {
  const f = fixture(t, respond, rows, { page(id, cursor, own) {
    if (id === 'work') return { items: own, scanned: own.length }
    return { items: cursor ? [] : own, scanned: 1, next: cursor === '2' ? undefined : cursor ? '2' : '1' }
  } })
  const { id } = await f.call('start', await f.preview())
  const { task } = await f.wait(id, 'completed')
  assert.deepEqual(f.visited, ['friend','work','friend','friend'])
  assert.equal(task.scannedSessions, 2)
  assert.equal(task.read, 12)
})

test('an old checkpoint retains active time and excludes pauses after resume', async t => {
  let time = 0
  let active = true
  let pending = Promise.withResolvers()
  const f = fixture(t, async (input, signal) => {
    if (active) {
      time += 60000
      pending.resolve()
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    }
    return respond(input)
  }, rows, { now: () => time })
  const { id } = await f.call('start', await f.preview())
  await pending.promise
  await f.call('pause', { id })
  const db = f.store()
  const saved = db.get(account, id)
  delete saved.summary.elapsedMs
  delete saved.summary.budgetMs
  delete saved.summary.selectedCount
  saved.summary.startedAt -= 58 * 60000
  db.commit(saved, () => {})
  pending = Promise.withResolvers()
  await f.reopen()
  await f.call('resume', { id })
  await pending.promise
  await f.call('pause', { id })
  const { task } = await f.wait(id, 'paused')
  assert.equal(task.elapsedMs, 60000)
  time += 24 * 3600000
  active = false
  await f.reopen()
  await f.call('resume', { id })
  const done = await f.wait(id, 'completed')
  assert.equal(done.task.elapsedMs, 60000)
  assert.equal(done.task.read, rows.length)
})

test('a full scan reads every conversation after the former deadline', async t => {
  let time = 0
  const f = fixture(t, respond, rows, { now: () => time, page(id, cursor, own) {
    time += 16 * 60000
    return { items: own, scanned: own.length }
  } })
  const { id } = await f.call('start', await f.preview())
  const { task } = await f.wait(id, 'completed')
  assert.equal(task.scannedSessions, 2)
  assert.equal(task.indexed, rows.length)
  assert.ok(!task.gaps.some(s => s.includes('还有未查记录')))
  assert.equal(task.elapsedMs, 32 * 60000)
  assert.ok(task.letter)
})

test('slow turns read all selected batches and revise the letter past one hour', async t => {
  let time = 0
  const f = fixture(t, input => {
    if (input.phase === 'read') time += 48 * 60000
    else time += 10000
    return respond(input)
  }, rows.map(m => ({ ...m, text: m.text.repeat(450) })), { now: () => time })
  const { id } = await f.call('start', await f.preview())
  const { task } = await f.wait(id, 'completed')
  assert.deepEqual(f.inputs.slice(-4).map(i => i.phase), ['review','draft','revise','final'])
  assert.equal(task.read, task.selectedCount)
  assert.equal(task.budgetMs, undefined)
  assert.ok(task.elapsedMs > 3600000)
})

test('timeouts preserve the current turn until an explicit resume', async t => {
  let stuck = true
  const f = fixture(t, input => {
    if (stuck && input.phase === 'final') throw new DOMException('slow', 'TimeoutError')
    return respond(input)
  })
  const { id } = await f.call('start', await f.preview())
  const { task } = await f.wait(id, 'failed')
  assert.equal(task.letter, undefined)
  assert.match(task.error, /超时/)
  assert.equal(f.inputs.filter(q => q.phase === 'final').length, 3)
  stuck = false
  await f.call('resume', { id })
  const done = await f.wait(id, 'completed')
  assert.equal(done.task.letter, respond({ phase: 'final' }).text)
  assert.equal(f.inputs.filter(q => q.phase === 'revise').length, 1)
})

test('only failed conversations are scanned again, with no duplicated coverage or turn loss', async t => {
  let offline = true
  const f = fixture(t, respond, rows, { page(id, position, own) {
    if (id === 'work' && offline) throw new ReaderError(503, '无法读取此会话')
    return { items: own, scanned: own.length, gaps: ['3 条消息缺少发送者'] }
  } })
  const { id } = await f.call('start', await f.preview())
  const failed = await f.wait(id, 'failed')
  assert.equal(failed.task.queue.failed, 1)
  assert.equal(failed.task.scannedSessions, 1)
  assert.equal(f.inputs.length, 0)
  const detail = await f.call('detail', { id, type: 'coverage', status: 'failed', after: 0, limit: 30 })
  assert.equal(detail.events.length, 1)
  assert.match(detail.events[0].data.error, /此会话/)
  await f.reopen()
  offline = false
  await f.call('resume', { id })
  const done = await f.wait(id, 'completed')
  assert.equal(done.task.queue.succeeded, 2)
  assert.equal(done.task.queue.failed, 0)
  assert.equal(done.task.indexed, rows.length)
  assert.ok(done.task.gaps.some(gap => gap.includes('6 条')))
  assert.equal(f.visited.filter(session => session === 'friend').length, 1)
  const covered = await f.call('detail', { id, type: 'coverage', after: 0, limit: 1 })
  assert.equal(covered.hasMore, true)
  assert.equal(covered.events[0].data.unknown, 3)
  const last = await f.call('detail', { id, type: 'coverage', after: covered.events[0].seq, limit: 1 })
  assert.equal(last.hasMore, false)
  assert.equal(last.events[0].data.status, 'completed')
})

test('a running tool can report live counts without writing its MCP polling state to the letter database', async t => {
  const ready = Promise.withResolvers()
  const release = Promise.withResolvers()
  const f = fixture(t, async input => {
    if (input.phase === 'plan') {
      ready.resolve()
      await release.promise
    }
    return respond(input)
  }, rows, { report: { type: 'mcp_progress', label: '模拟补查进度', data: { total: 25, queued: 15, running: 10 } } })
  const { id } = await f.call('start', await f.preview())
  await ready.promise
  try {
    const view = await f.call('detail', { type: 'trace', id, limit: 50 })
    assert.equal(view.task.lookup.queued, 15)
    assert.equal(f.store().get(account, id).summary.lookup, undefined)
    assert.ok(view.events.every(row => row.label !== '模拟补查进度'))
  } finally { release.resolve() }
  await f.wait(id, 'completed')
})
