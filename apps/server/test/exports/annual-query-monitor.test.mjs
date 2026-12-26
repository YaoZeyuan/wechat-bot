import assert from 'node:assert/strict'
import { test } from 'node:test'
import { annualSlowReadMs, monitorAnnualQueries } from '../../dist/exports/annual-query-monitor.js'

test('a slow window lookup is reported once, then records the actual return and keeps its sequence', () => {
  const events = []
  let now = 0
  const monitor = monitorAnnualQueries(2, event => events.push(event), () => now)
  monitor.observe(1, { phase: 'start', operation: 'owner_page', limit: 1000 })
  monitor.observe(1, { phase: 'end', operation: 'owner_page', durationMs: 20, rows: 4, failed: false })
  monitor.observe(1, { phase: 'start', operation: 'window_neighbors', limit: 30 }, { checked: 1, total: 4 })
  now = annualSlowReadMs - 1
  assert.equal(monitor.sample(), true)
  assert.deepEqual(events, [])
  now++
  monitor.sample()
  now += 120_000
  monitor.sample()
  assert.equal(events.length, 1)
  assert.deepEqual(events[0], {
    type: 'annual_query_log', status: 'running', durationMs: annualSlowReadMs, count: 1, total: 4,
    query: { operation: 'window_neighbors', session_index: 2, session_total: 2, query_index: 2, limit: 30, ranges: undefined },
  })
  monitor.observe(1, { phase: 'end', operation: 'window_neighbors', durationMs: now + 2, rows: 26, failed: false })
  assert.equal(monitor.sample(), false)
  assert.deepEqual(events[1], {
    ...events[0], status: 'completed', durationMs: now + 2, query: { ...events[0].query, rows: 26 },
  })
})

test('fast failures and slow returns remain distinguishable for concurrent sessions', () => {
  const events = []
  const monitor = monitorAnnualQueries(2, event => events.push(event), () => 0)
  monitor.observe(0, { phase: 'start', operation: 'window_count', ranges: 10 })
  monitor.observe(1, { phase: 'start', operation: 'window_page', limit: 1000 })
  monitor.observe(1, { phase: 'end', operation: 'window_page', durationMs: 400, failed: true })
  monitor.observe(0, { phase: 'end', operation: 'window_count', durationMs: annualSlowReadMs + 100, rows: 450, failed: false })
  assert.deepEqual(events.map(event => [event.query.session_index, event.status, event.query.rows]), [
    [2, 'failed', undefined], [1, 'completed', 450],
  ])
})

test('simultaneous queries in one group keep separate start and completion events', () => {
  const events = []
  let now = 0
  const monitor = monitorAnnualQueries(1, event => events.push(event), () => now)
  const start = { phase: 'start', operation: 'window_neighbors', limit: 30 }
  monitor.observe(0, start, { checked: 0, total: 80 }, 'windows-1')
  monitor.observe(0, start, { checked: 5, total: 80 }, 'windows-10')
  now = annualSlowReadMs
  monitor.sample()
  for (const [lane, rows] of [['windows-10', 8], ['windows-1', 30]]) {
    monitor.observe(0, { phase: 'end', operation: 'window_neighbors', durationMs: now, rows }, undefined, lane)
  }
  assert.equal(monitor.sample(), false)
  assert.deepEqual(events.map(event => [event.status, event.query.query_index, event.count, event.query.rows]), [
    ['running', 1, 0, undefined], ['running', 2, 5, undefined], ['completed', 2, 5, 8], ['completed', 1, 0, 30],
  ])
})
