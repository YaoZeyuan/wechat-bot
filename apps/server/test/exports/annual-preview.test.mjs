import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { runAnnualPreview } from '../../dist/exports/annual-preview.js'
import { maxAnnualReadProcesses, reserveAnnualReadSlots } from '../../dist/exports/annual-read-slots.js'

const credentials = { account: 'fixture', databasePath: 'fixture-db', manifestPath: 'fixture-grant' }
const bounds = { start: 1001, end: 4001 }
const plan = {
  memberId: 'fixture-owner',
  sessions: [
    { id: 'beta', name: '同名', kind: 'private' },
    { id: 'a@chatroom', name: '群聊', kind: 'group' },
    { id: 'alpha', name: '同名', kind: 'private' },
    { id: 'nothing', name: '范围之外', kind: 'private' },
  ],
  ordinary: ['message_0.db', 'message_1.db', 'message_2.db'],
  business: ['biz_message_0.db'],
  businessSessions: ['beta'],
}

function emitSqlPair(child, database, sequence) {
  child.emit('message', { type: 'sql', event: { phase: 'request', sequence, database, sql: 'SELECT count(*) FROM fixture', bindings: '[]' } })
  child.emit('message', { type: 'sql', event: { phase: 'result', sequence, durationMs: 2, rows: 1, result: '{"count":1}' } })
}

function mockWorkers(inventory, onRank) {
  const living = new Set()
  const requests = []
  let peak = 0
  let stopped = 0
  const start = () => {
    const child = new EventEmitter()
    child.exitCode = null
    let request
    const exit = (code = 0) => {
      if (child.exitCode !== null) return
      child.exitCode = code
      child.emit('exit', code)
      setImmediate(() => {
        living.delete(request)
        child.emit('close', code)
      })
    }
    child.kill = () => {
      stopped++
      void delay(10).then(() => exit(1))
      return true
    }
    child.send = (input, callback) => {
      request = input
      requests.push(input)
      assert.ok(![...living].some(entry => entry.mode === 'plan'), 'planning process already closed')
      living.add(input)
      peak = Math.max(peak, living.size)
      queueMicrotask(() => {
        callback(null)
        if (input.mode === 'plan') {
          if (input.traceSql) emitSqlPair(child, 'session/session.db', 1)
          child.emit('message', { type: 'plan', plan: inventory })
          exit()
        } else onRank(input, child, exit)
      })
      return true
    }
    return child
  }
  return { start, requests, living, get peak() { return peak }, get stopped() { return stopped } }
}

test('up to ten rank processes share disjoint shards and return complete progress, counts and deterministic session ordering', async () => {
  const progress = []
  const sql = []
  const inventory = { ...plan, ordinary: Array.from({ length: 11 }, (_, i) => 'message_' + i + '.db') }
  const counts = new Map([
    ['message_0.db', new Map([['a@chatroom', 3], ['alpha', 2]])],
    ['message_1.db', new Map([['a@chatroom', 3]])],
    ['message_2.db', new Map()],
    ['biz_message_0.db', new Map([['beta', 2]])],
  ])
  const pool = mockWorkers(inventory, (input, child, exit) => {
    assert.equal(input.account, credentials.account)
    assert.deepEqual(input.range, { startSeconds: 2, endSeconds: 5, memberId: plan.memberId })
    assert.deepEqual(input.ordinarySessions, ['a@chatroom', 'alpha', 'nothing'])
    assert.deepEqual(input.businessSessions, ['beta'])
    assert.equal(input.traceSql, true)
    for (const [i, { shard, business }] of input.shards.entries()) {
      assert.equal(business, shard.startsWith('biz_'))
      emitSqlPair(child, 'message/' + shard, i + 1)
      child.emit('message', { type: 'shard', shard, counts: counts.get(shard) ?? new Map() })
    }
    exit()
  })
  const result = await runAnnualPreview(credentials, bounds, p => progress.push(p), new AbortController().signal, pool.start,
    (scope, event) => sql.push({ scope, event }))
  assert.equal(pool.peak, 10)
  assert.equal(pool.living.size, 0)
  assert.deepEqual(pool.requests.slice(1).flatMap(input => input.shards.map(s => s.shard)).sort(),
    [...inventory.ordinary, ...inventory.business].sort())
  assert.deepEqual(progress, Array.from({ length: 13 }, (_, checked) => ({ checked, total: 12, session_total: 4 })))
  assert.deepEqual(result, { checked: 12, total: 12, session_total: 4,
    sessions: [[1, 6], [2, 2], [0, 2]].map(([i, count]) => ({ ...plan.sessions[i], count })) })
  assert.equal(sql.length, 26)
  assert.equal(sql[0].scope, 'plan')
  assert.deepEqual([...new Set(sql.map(x => x.scope))].sort(),
    ['plan', ...Array.from({ length: 10 }, (_, i) => 'rank-' + (i + 1)).sort()])
  for (const scope of new Set(sql.map(x => x.scope))) {
    const events = sql.filter(x => x.scope === scope).map(x => x.event)
    assert.deepEqual(events.map(e => [e.phase, e.sequence]),
      Array.from({ length: events.length / 2 }, (_, i) => [['request', i + 1], ['result', i + 1]]).flat())
  }
})

test('the first error or cancellation stops and awaits every counting process', async () => {
  for (const failed of [true, false]) {
    const started = Promise.withResolvers()
    const workers = []
    const progress = []
    const sql = []
    const stop = new AbortController()
    const pool = mockWorkers(plan, (input, worker) => {
      workers.push({ input, worker })
      if (workers.length === 4) started.resolve()
    })
    const pending = runAnnualPreview(credentials, bounds, p => progress.push(p), stop.signal, pool.start,
      (scope, event) => sql.push({ scope, event }))
    await started.promise
    if (failed) workers[0].worker.emit('message', { type: 'error', message: '合成读取错误' })
    else stop.abort(new Error('范围已经切换'))
    const { input, worker } = workers[1]
    emitSqlPair(worker, 'message/' + input.shards[0].shard, 1)
    worker.emit('message', { type: 'shard', shard: input.shards[0].shard, counts: new Map() })
    await assert.rejects(pending, failed ? /合成读取错误/ : /范围已经切换/)
    assert.equal(pool.stopped, 4)
    assert.equal(pool.living.size, 0)
    assert.deepEqual(sql.map(x => x.scope), ['plan', 'plan'])
    assert.deepEqual(progress, [{ checked: 0, total: 4, session_total: 4 }])
  }
})

test('rank processes only use the capacity left by an export', async () => {
  const stop = new AbortController()
  const exportSlots = await reserveAnnualReadSlots(maxAnnualReadProcesses - 2, stop.signal)
  try {
    const pool = mockWorkers(plan, (input, child, exit) => {
      for (const { shard } of input.shards) child.emit('message', { type: 'shard', shard, counts: new Map() })
      exit()
    })
    const result = await runAnnualPreview(credentials, bounds, () => {}, stop.signal, pool.start)
    assert.equal(pool.peak, 2)
    assert.equal(result.checked, 4)
    assert.equal(pool.living.size, 0)
  } finally {
    exportSlots.release()
  }
})

test('cancellation while waiting for shared capacity does not start discovery', async () => {
  const stop = new AbortController()
  const exportSlots = await reserveAnnualReadSlots(maxAnnualReadProcesses, stop.signal)
  try {
    const pending = runAnnualPreview(credentials, bounds, () => assert.fail('unexpected progress'),
      stop.signal, () => assert.fail('unexpected process'))
    stop.abort(new Error('账号已切换'))
    await assert.rejects(pending, /账号已切换/)
  } finally {
    exportSlots.release()
  }
})

test('spawn failure releases the discovery slot without waiting for a missing exit event', async () => {
  const signal = new AbortController().signal
  const pending = runAnnualPreview(credentials, bounds, () => assert.fail('unexpected progress'), signal, () => {
    const child = new EventEmitter()
    child.send = () => true
    child.kill = () => false
    queueMicrotask(() => {
      child.emit('error', new Error('synthetic spawn failure'))
      child.emit('close', null)
    })
    return child
  })
  await assert.rejects(pending, /统计进程已中断/)
  const next = await reserveAnnualReadSlots(maxAnnualReadProcesses, signal)
  assert.equal(next.size, maxAnnualReadProcesses)
  next.release()
})

test('empty conversations report an empty result without starting any counting process', async () => {
  const progress = []
  const pool = mockWorkers({ ...plan, sessions: [], businessSessions: [] }, () => assert.fail('unexpected rank worker'))
  const result = await runAnnualPreview(credentials, bounds, p => progress.push(p), new AbortController().signal, pool.start)
  assert.deepEqual(result, { checked: 0, total: 0, session_total: 0, sessions: [] })
  assert.deepEqual(progress, [{ checked: 0, total: 0, session_total: 0 }])
  assert.deepEqual(pool.requests.map(input => input.mode), ['plan'])
})
