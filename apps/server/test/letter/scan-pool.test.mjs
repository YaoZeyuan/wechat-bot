import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import test from 'node:test'
import { LetterScanPool } from '../../dist/letter/scan-pool.js'

const account = { accountRef: 'mock' }
const bound = {
  taskId: 'task', start: 10, end: 50,
  sessions: Array.from({ length: 12 }, (_, i) => ({ id: 'fixture' + i, name: '示例' + i, kind: 'private' })),
}
const snapshot = { account: 'synthetic', databasePath: 'fixtures-only', manifestPath: 'fixture-options' }

function fixture(t, options = {}) {
  const workers = []
  const signal = new AbortController().signal
  let current = { ...snapshot }
  const pool = new LetterScanPool({
    workerCredentials(expected) {
      assert.equal(expected, account.accountRef)
      if (!current) throw new Error('已切换账号')
      return { ...current }
    },
  }, {
    workers: 2,
    spawn() {
      const events = new EventEmitter()
      const pending = []
      const child = Object.assign(events, {
        pending, connected: true, exitCode: null, signalCode: null,
        send(input, cb) { pending.push(input); cb(null) },
        answer(fields = {}) {
          const { id, sessionId } = pending.shift()
          this.emit('message', { id, type: 'wechat-bot:letter-page',
            page: { items: [{ sessionId, text: '合成片段' }], scanned: 1 }, ...fields })
        },
        kill() {
          this.connected = false
          this.signalCode = 'SIGTERM'
          this.emit('close')
        },
      })
      workers.push(child)
      return child
    },
    ...options,
  })
  t.after(() => pool.close())
  return { pool, workers, select: next => { current = next }, page: (i, cursor, cancel = signal) =>
    pool.page(account, bound, 'fixture' + i, cursor, cancel) }
}

test('the private scan pool reuses children, bounds parallel work and correlates interleaved cursor results', async t => {
  const { pool, workers, page } = fixture(t)
  const first = page(0)
  const second = page(1)
  const third = page(2)
  assert.equal(workers.length, 2)
  const [a, b] = workers
  const request = a.pending[0]
  assert.deepEqual(request.setup.scope, bound)
  assert.deepEqual(request.setup.grant, snapshot)
  assert.notEqual(request.id, b.pending[0].id)
  // A stale reply and a message intended for another protocol cannot advance a cursor.
  a.emit('message', { type: 'wechat-bot:letter-page', id: b.pending[0].id, error: '错误的编号' })
  a.emit('message', { type: 'wechat-bot:letter-result', id: request.id, error: '错误的通道' })
  b.answer()
  assert.equal((await second).items[0].sessionId, 'fixture1')
  assert.equal(b.pending[0].sessionId, 'fixture2')
  assert.equal(b.pending[0].setup, undefined)
  b.answer()
  await third
  a.answer({ page: { scanned: 40, items: [], next: 'resume.2' } })
  const reopened = page(0, (await first).next)
  assert.equal(a.pending[0].cursor, 'resume.2')
  assert.equal(a.pending[0].setup, undefined)
  a.answer()
  assert.equal((await reopened).items[0].sessionId, 'fixture0')
  await pool.close()
  await pool.close()
  assert.ok(workers.every(worker => !worker.connected))
  await assert.rejects(page(0))
})

test('a private IPC reader rejects task, account, message origin, time and session mismatches', async t => {
  const { pool, workers, page, select } = fixture(t)
  const active = page(0)
  for (const override of [{ taskId: 'different-task' }, { start: 11 }, { end: 60 }]) {
    await assert.rejects(pool.page(account, { ...bound, ...override }, 'fixture0', undefined, new AbortController().signal),
      { status: 403 })
  }
  await assert.rejects(page('OutOfScope'), { status: 403 })
  await assert.rejects(pool.page({ accountRef: 'another' }, bound, 'fixture0', undefined, new AbortController().signal),
    { status: 403 })
  assert.equal(workers.length, 1)
  assert.equal(workers[0].pending.length, 1)
  workers[0].answer({ page: { items: [{ sessionId: 'excluded' }] } })
  await assert.rejects(active, { status: 502 })
  const changed = page(0)
  select({ ...snapshot, databasePath: 'reselected' })
  workers[0].answer()
  await assert.rejects(changed, { status: 409 })
  select(undefined)
  await assert.rejects(page(0), /切换账号/)
})

test('paused jobs cancel pending and active pages, worker exits cannot deliver stale data, and fresh requests recover', async t => {
  const { workers, page } = fixture(t, { workers: 1 })
  const cancel = new AbortController()
  const aborted = Promise.all([0, 1, 2].map(i => assert.rejects(page(i, undefined, cancel.signal), { name: 'AbortError' })))
  cancel.abort()
  await aborted
  assert.equal(workers.length, 1)
  assert.equal(workers[0].connected, false)
  const resumed = page(0, 'stored.0')
  workers[0].answer()
  assert.equal(workers[1].pending[0].cursor, 'stored.0')
  workers[1].answer()
  await resumed
  const disconnected = page(3)
  workers[1].emit('disconnect')
  await assert.rejects(disconnected, { status: 503 })
  const failed = page(4)
  workers[2].answer({ error: '此材料需要重新核对' })
  await assert.rejects(failed, /重新核对/)
})

test('a stuck worker times out, releases the slot, and close rejects all pending requests', async t => {
  const { pool, page, workers } = fixture(t, { timeoutMs: 15, workers: 1 })
  await assert.rejects(page(0), { status: 503 })
  assert.equal(workers[0].connected, false)
  const done = Promise.all([1, 2].map(i => assert.rejects(page(i), { status: 409 })))
  await pool.close()
  await done
  assert.equal(workers.length, 2)
  assert.equal(workers[1].connected, false)
})

test('the production IPC entry ignores unrelated packets and disconnects with its parent', { timeout: 10000 }, async t => {
  // Exercise the entry point without binding any database or requesting user data.
  const child = fork(new URL('../../dist/letter/scan-worker.js', import.meta.url), ['--letter-scan'], {
    execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
  })
  t.after(() => { if (child.exitCode === null) child.kill() })
  const answer = once(child, 'message', { signal: AbortSignal.timeout(8000) })
  child.send({ type: 'unrelated', id: 1 })
  child.send({ type: 'wechat-bot:letter-read', id: 2, sessionId: 'fixture0' })
  const [reply] = await answer
  assert.equal(reply.type, 'wechat-bot:letter-page')
  assert.equal(reply.id, 2)
  assert.ok(reply.error)
  assert.equal(reply.page, undefined)
  const exit = once(child, 'exit')
  child.disconnect()
  assert.equal((await exit)[0], 0)
})
