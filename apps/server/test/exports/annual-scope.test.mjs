import assert from 'node:assert/strict'
import test from 'node:test'
import { annualExportScope } from '../../dist/exports/chat-exports.js'

test('annual export scope uses Beijing calendar boundaries and freezes the live cutoff', () => {
  const now = Date.parse('2026-12-26T08:12:34.123+08:00')
  assert.deepEqual(annualExportScope({ year: 2026 }, now), {
    bounds: { start: Date.parse('2026-01-01T00:00:00+08:00'), end: Date.parse('2026-12-26T08:12:35+08:00') },
    scope: '北京时间 2026-01-01 至 2026-12-26',
  })
  assert.deepEqual(annualExportScope({ year: 2024 }, now), {
    bounds: { start: Date.parse('2024-01-01T00:00:00+08:00'), end: Date.parse('2025-01-01T00:00:00+08:00') },
    scope: '北京时间 2024-01-01 至 2024-12-31',
  })
  assert.match(annualExportScope({}, Date.parse('2027-01-01T00:00:00+08:00')).scope, /2027-01-01/)
  assert.throws(() => annualExportScope({ year: 2027 }, now), /年份/)
  assert.throws(() => annualExportScope({ range: 'all' }, now), /范围/)
})

test('last365 covers today and the preceding 364 Beijing calendar days', () => {
  const now = Date.parse('2024-03-01T00:05:00.020+08:00')
  const { bounds, scope } = annualExportScope({ range: 'last365' }, now)
  assert.equal(bounds.start, Date.parse('2023-03-03T00:00:00+08:00'))
  assert.equal(bounds.end, Date.parse('2024-03-01T00:05:01+08:00'))
  assert.equal(scope, '北京时间 2023-03-03 至 2024-03-01')
})
