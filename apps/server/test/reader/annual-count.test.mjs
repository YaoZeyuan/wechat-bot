import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3-multiple-ciphers'
import { SqlcipherReader } from '../../dist/reader/sqlcipher-reader.js'

const group = 'fixture-count@chatroom'
const memberId = 'fixture-owner'
const dates = { startSeconds: 100, endSeconds: 103 }
const tie = shard => [100n, 7n, 'message_' + shard, 100n]
const floor = stamp => [-(1n << 63n), -(1n << 63n), '', BigInt(stamp)]

// Synthetic, in-memory SQLite shards. The empty filenames are used for
// inventory only. Reject any body or contact reads on the window count path.
function fixture(t) {
  const folder = mkdtempDisposableSync(join(tmpdir(), 'annual-count-'))
  const declaration = join(folder.path, 'fixture.json')
  writeFileSync(declaration, JSON.stringify({ 'contact/contact.db': '0'.repeat(64) }))
  mkdirSync(join(folder.path, 'message'))
  const registered = new Map()
  let countQueries
  class MemoryReader extends SqlcipherReader {
    open(name, work) {
      const db = registered.get(name)
      assert.ok(db, '只读合成消息分库')
      if (!countQueries) return work(db)
      return work({ prepare(sql) {
        assert.doesNotMatch(sql, /message_content|compress_content|source|real_sender_id|Name2Id|local_type/i)
        if (/SELECT count\(\*\)/i.test(sql)) countQueries.push(sql)
        return db.prepare(sql)
      } })
    }
  }
  const reader = new MemoryReader(memberId, folder.path, declaration)
  t.after(() => {
    for (const db of registered.values()) db.close()
    folder.remove()
  })
  const table = 'Msg_' + createHash('md5').update(group).digest('hex')
  function shard(n, ordered = true) {
    const path = 'message/message_' + n + '.db'
    writeFileSync(join(folder.path, path), '')
    const db = new Database(':memory:')
    registered.set(path, db)
    db.exec(`CREATE TABLE Name2Id (user_name TEXT);
      INSERT INTO Name2Id VALUES ('${memberId}'),('guest');
      CREATE TABLE ${table} (
        local_id INTEGER PRIMARY KEY, ${ordered ? 'sort_seq' : 'old_ordering'} INTEGER, create_time INTEGER,
        local_type INTEGER, real_sender_id INTEGER, message_content TEXT
      )`)
    const insert = db.prepare(`INSERT INTO ${table} VALUES (?,?,?,?,?,?)`)
    return (id, seq, stamp, type = 1, sender = 1) => insert.run(id, seq, stamp, type, sender, '合成文本')
  }
  const old = shard(0, false)
  const a = shard(1)
  const b = shard(10)
  const c = shard(2)
  old(7, 555, 100)
  old(8, 444, 101)
  a(5, 1000, 99)
  a(6, -1, 100)
  a(7, 100, 100)
  a(9, 1, 101, 10000)
  a(10, 4, 102)
  b(7, 100, 100, 3, 2)
  c(7, 100, 100)
  c(8, 100, 100)
  c(12, -1, 103)
  return {
    reader,
    measure(range) {
      countQueries = []
      try {
        const total = reader.historyCount(group, range)
        assert.equal(countQueries.length, registered.size)
        return total
      } finally { countQueries = undefined }
    },
  }
}

test('historyCount uses the rendering cursor bounds including same-second ties on different shards', t => {
  const { reader, measure } = fixture(t)
  const page = reader.history(group, {
    ...dates, ascending: true, orderByTime: true, offset: 0, limit: 100, windowProbe: {},
  })
  const positions = page.positions
  assert.deepEqual(page.items.map(row => row.messageId), [
    'message_1:6', 'message_0:7', 'message_1:7', 'message_10:7', 'message_2:7', 'message_2:8',
    'message_1:9', 'message_0:8', 'message_1:10',
  ])
  assert.equal(measure(dates), 9)
  assert.equal(measure({}), 11)
  assert.equal(measure({ ...dates, positions: { start: tie(1), end: tie(10) } }), 2)
  for (const [i, start] of positions.entries()) {
    for (const [j, end] of positions.entries()) {
      const range = { ...dates, positions: { start, end } }
      const seen = reader.history(group, {
        ...range, ascending: true, orderByTime: true, offset: 0, limit: 100, windowProbe: {},
      })
      const count = measure(range)
      assert.equal(count, Math.max(j - i + 1, 0), '闭区间对应消息数')
      assert.equal(count, seen.items.length)
    }
  }
})

test('annual time floors include all shards at the first second and intersect half-open dates', t => {
  const { reader, measure } = fixture(t)
  const positions = { start: floor(100), end: [4n, 10n, 'message_1', 102n] }
  assert.equal(measure({ positions }), 9)
  assert.equal(measure({ positions, startSeconds: 101, endSeconds: 102 }), 2)
  assert.equal(measure({ positions, startSeconds: 102, endSeconds: 102 }), 0)
  assert.equal(measure({ positions: { start: floor(100), end: tie(0) } }), 2)
  assert.equal(measure({ positions: { start: floor(101), end: tie(0) } }), 0)
  // The legacy sender-count query continues to count only user messages.
  assert.equal(reader.historyCount(group, { ...dates, memberId }), 7)
  assert.equal(reader.historyCount(group, { memberId, positions: { start: tie(1), end: tie(10) } }), 1)
  assert.throws(() => reader.historyCount(group, { positions: { start: [1n, 1n, 'message_1'], end: tie(2) } }),
    { status: 422 })
})

test('batch counting reuses the same range boundaries, including empty ranges and same-second ties', t => {
  const { reader } = fixture(t)
  const ranges = [
    { start: floor(100), end: tie(0) },
    { start: tie(1), end: tie(10) },
    { start: tie(2), end: tie(0) },
    { start: floor(101), end: [4n, 10n, 'message_1', 102n] },
  ]
  assert.deepEqual(reader.historyCountRanges(group, dates, ranges), [2, 2, 0, 3])
  assert.deepEqual(reader.historyCountRanges(group, dates, []), [])
})

test('byte-limited pages keep the unread cursor even when all rows in a page are filtered out', t => {
  const { reader } = fixture(t)
  const include = position => position[1] >= 8n
  const limits = { ...dates, ascending: true, orderByTime: true, offset: 0, limit: 100 }
  const all = reader.history(group, limits)
  const expected = all.items.filter((_item, i) => include(all.positions[i])).map(item => item.messageId)
  const actual = []
  let after
  let scanned = 0
  let whollyExcluded = false
  for (let pageNo = 0; ; pageNo++) {
    assert.ok(pageNo < all.items.length)
    const page = reader.history(group, { ...limits, after, pageByteLimit: 24, acceptPosition: include })
    assert.ok(page.scanned > 0 && page.scanned <= 2)
    assert.equal(page.scanOffsets.length, page.items.length)
    whollyExcluded ||= !page.items.length
    scanned += page.scanned
    actual.push(...page.items.map(item => item.messageId))
    if (!page.has_more) break
    after = page.scanLast
    assert.ok(after)
  }
  assert.equal(scanned, all.items.length)
  assert.ok(whollyExcluded)
  assert.deepEqual(actual, expected)
})
