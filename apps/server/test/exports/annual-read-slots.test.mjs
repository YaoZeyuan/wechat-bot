import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { maxAnnualReadProcesses, reserveAnnualReadSlots } from '../../dist/exports/annual-read-slots.js'

test('annual preview and export share ten slots and immediately split available capacity', async t => {
  assert.equal(maxAnnualReadProcesses, 10)
  const signal = new AbortController().signal
  const first = await reserveAnnualReadSlots(8, signal)
  t.after(first.release)
  const second = await reserveAnnualReadSlots(5, signal)
  t.after(second.release)
  assert.equal(first.size, 8)
  assert.equal(second.size, 2)
  let allocated = false
  const waiting = reserveAnnualReadSlots(10, signal).then(slot => { allocated = true; return slot })
  await setImmediate()
  assert.equal(allocated, false)
  first.release()
  const third = await waiting
  try {
    assert.equal(third.size, 8)
    first.release()
    const cancel = new AbortController()
    const aborted = reserveAnnualReadSlots(1, cancel.signal)
    cancel.abort()
    await assert.rejects(aborted, { name: 'AbortError' })
  } finally {
    third.release()
  }
})
