import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { runAnnualPreview } from '../../dist/exports/annual-preview.js'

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

function mockWorkers(inventory, onRank) {
  const living = new Set()
  const requests = []
  let peak = 0
  let stopped = 0
  const start = input => {
    requests.push(input)
    const worker = new EventEmitter()
    assert.ok(![...living].some(entry => entry.mode === 'plan'), 'planning worker already exited')
    living.add(input)
    peak = Math.max(peak, living.size)
    const exit = (code = 0) => {
      if (living.delete(input)) worker.emit('exit', code)
    }
    worker.terminate = async () => {
      stopped++
      await delay(10)
      exit(1)
    }
    queueMicrotask(() => {
      if (input.mode === 'plan') {
        worker.emit('message', { type: 'plan', plan: inventory })
        exit()
      } else onRank(input, worker, exit)
    })
    return worker
  }
  return { start, requests, living, get peak() { return peak }, get stopped() { return stopped } }
}

test('rank workers share disjoint shards and return complete progress, counts and deterministic session ordering', async () => {
  const progress = []
  const counts = new Map([
    ['message_0.db', new Map([['a@chatroom', 3], ['alpha', 2]])],
    ['message_1.db', new Map([['a@chatroom', 3]])],
    ['message_2.db', new Map()],
    ['biz_message_0.db', new Map([['beta', 2]])],
  ])
  const pool = mockWorkers(plan, (input, worker, exit) => {
    assert.equal(input.account, credentials.account)
    assert.deepEqual(input.range, { startSeconds: 2, endSeconds: 5, memberId: plan.memberId })
    assert.deepEqual(input.ordinarySessions, ['a@chatroom', 'alpha', 'nothing'])
    assert.deepEqual(input.businessSessions, ['beta'])
    for (const { shard, business } of input.shards) {
      assert.equal(business, shard.startsWith('biz_'))
      worker.emit('message', { type: 'shard', shard, counts: counts.get(shard) })
    }
    exit()
  })
  const result = await runAnnualPreview(credentials, bounds, p => progress.push(p), new AbortController().signal, pool.start)
  assert.equal(pool.peak, 2)
  assert.equal(pool.living.size, 0)
  assert.deepEqual(pool.requests.slice(1).flatMap(input => input.shards.map(s => s.shard)).sort(),
    [...plan.ordinary, ...plan.business].sort())
  assert.deepEqual(progress, Array.from({ length: 5 }, (_, checked) => ({ checked, total: 4, session_total: 4 })))
  assert.deepEqual(result, { checked: 4, total: 4, session_total: 4,
    sessions: [[1, 6], [2, 2], [0, 2]].map(([i, count]) => ({ ...plan.sessions[i], count })) })
})

test('the first error or cancellation stops and awaits every counting thread', async () => {
  for (const failed of [true, false]) {
    const started = Promise.withResolvers()
    const workers = []
    const progress = []
    const stop = new AbortController()
    const pool = mockWorkers(plan, (input, worker) => {
      workers.push({ input, worker })
      if (workers.length === 2) started.resolve()
    })
    const pending = runAnnualPreview(credentials, bounds, p => progress.push(p), stop.signal, pool.start)
    await started.promise
    if (failed) workers[0].worker.emit('message', { type: 'error', message: '合成读取错误' })
    else stop.abort(new Error('范围已经切换'))
    const { input, worker } = workers[1]
    worker.emit('message', { type: 'shard', shard: input.shards[0].shard, counts: new Map() })
    await assert.rejects(pending, failed ? /合成读取错误/ : /范围已经切换/)
    assert.equal(pool.stopped, 2)
    assert.equal(pool.living.size, 0)
    assert.deepEqual(progress, [{ checked: 0, total: 4, session_total: 4 }])
  }
})

test('empty conversations report an empty result without starting any counting thread', async () => {
  const progress = []
  const pool = mockWorkers({ ...plan, sessions: [], businessSessions: [] }, () => assert.fail('unexpected rank worker'))
  const result = await runAnnualPreview(credentials, bounds, p => progress.push(p), new AbortController().signal, pool.start)
  assert.deepEqual(result, { checked: 0, total: 0, session_total: 0, sessions: [] })
  assert.deepEqual(progress, [{ checked: 0, total: 0, session_total: 0 }])
  assert.deepEqual(pool.requests.map(input => input.mode), ['plan'])
})
