import test from 'node:test'
import assert from 'node:assert/strict'
import { ReadingPool, RateLimit } from '../../dist/letter/reading-pool.js'

const numbers = count => Array.from({ length: count }, (_, index) => index + 1)
const controller = () => new AbortController()

test('36 fixed-duration turns have 36, 9 or 4 waves at concurrency 1, 4 and 10', async () => {
  for (const limit of [1, 4, 10, 50]) {
    const clock = new Map()
    const deliveries = []
    const pool = new ReadingPool(numbers(36), 0, limit)
    const finished = pool.run(controller().signal, async number => {
      const wait = Promise.withResolvers()
      clock.set(number, wait)
      await wait.promise
      deliveries.push(number)
    }, () => {})
    let elapsed = 0
    while (clock.size) {
      assert.ok(clock.size <= 10)
      elapsed += 120
      const wave = Array.from(clock.values())
      clock.clear()
      for (const turn of wave.reverse()) turn.resolve()
      await new Promise(resolve => setImmediate(resolve))
    }
    await finished
    assert.equal(elapsed, Math.ceil(36 / Math.min(10, limit)) * 120)
    assert.deepEqual(deliveries.sort((a, b) => a - b), numbers(36))
    assert.equal(pool.snapshot().completed, 36)
    assert.equal(pool.snapshot().active, 0)
  }
})

test('a slot is refilled immediately without waiting for its slower neighbours', async () => {
  const gates = numbers(11).map(() => Promise.withResolvers())
  const pool = new ReadingPool(numbers(11), 0)
  const started = []
  const done = pool.run(controller().signal, async n => {
    started.push(n)
    await gates[n - 1].promise
  }, () => {})
  assert.deepEqual(started, numbers(10))
  gates[4].resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(pool.snapshot().completed, 1)
  assert.equal(pool.snapshot().active, 10)
  assert.deepEqual(started, numbers(11))
  gates.forEach(gate => gate.resolve())
  await done
})

test('one burst of host and terminal rate limits honors the longest Retry-After then recovers gradually', async () => {
  let now = 0
  const waits = []
  const pool = new ReadingPool(numbers(52), 0, 10, () => now, async ms => {
    waits.push(ms)
    now += ms
  })
  const tried = new Set()
  const limits = new Set()
  const succeeded = []
  const started = []
  await pool.run(controller().signal, async (batch, _, notify) => {
    started.push([batch, now])
    await Promise.resolve()
    if (batch === 1 && !tried.has(batch)) {
      tried.add(batch)
      notify(4300)
      throw new RateLimit(4300)
    }
    if (batch === 2 && !tried.has(batch)) {
      tried.add(batch)
      throw new RateLimit(7000)
    }
    if (batch === 3 && !tried.has(batch)) { tried.add(batch); notify(200) }
    succeeded.push(batch)
  }, progress => limits.add(progress.limit))
  assert.deepEqual(waits, [7000])
  assert.equal(started.filter(([, at]) => at === 0).length, 10)
  assert.ok(started.slice(10).every(([, at]) => at >= 7000))
  assert.equal(Math.min(...limits), 5)
  assert.ok(limits.has(6) && limits.has(7) && limits.has(8))
  assert.equal(pool.snapshot().limit, 10)
  assert.deepEqual(succeeded.sort((a, b) => a - b), numbers(52))
})

test('each batch has a separate retry budget and does not reread a successful sibling', async () => {
  const attempts = [0,0,0]
  const pool = new ReadingPool([1, 2], 3)
  await assert.rejects(pool.run(controller().signal, async batch => {
    attempts[batch]++
    if (batch === 1) throw new DOMException('slow', 'TimeoutError')
  }, () => {}), /第 1 批/)
  assert.deepEqual(attempts, [0,3,1])
  assert.equal(pool.snapshot().completed, 4)
  assert.equal(pool.snapshot().failed, 1)
})

test('a pause during provider backoff cancels the wait and avoids another call', async () => {
  const stop = controller()
  const pool = new ReadingPool([1,2,3], 0)
  const seen = []
  await assert.rejects(pool.run(stop.signal, async (number, _, slowDown) => {
    seen.push(number)
    slowDown(60_000)
    setImmediate(() => stop.abort())
  }, () => {}), { name: 'AbortError' })
  assert.deepEqual(seen, [1])
  assert.equal(pool.snapshot().active, 0)
})
