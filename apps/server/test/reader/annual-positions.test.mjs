import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3-multiple-ciphers'
import { comparePositions, SqlcipherReader } from '../../dist/reader/sqlcipher-reader.js'

const group = 'fixture-annual-position@chatroom'
const table = 'Msg_' + createHash('md5').update(group).digest('hex')
const dates = { startSeconds: 100, endSeconds: 105 }
const ordered = { ...dates, offset: 0, ascending: true, orderByTime: true, quoteBounds: dates }

// Only the empty filenames are on disk. Every message query runs against one
// of these registered in-memory plain SQLite fixtures.
function fixture(t) {
  const folder = mkdtempDisposableSync(join(tmpdir(), 'annual-positions-'))
  const declaration = join(folder.path, 'fixture.json')
  writeFileSync(declaration, JSON.stringify({ 'contact/contact.db': '0'.repeat(64) }))
  mkdirSync(join(folder.path, 'message'))
  const registered = new Map()
  const queries = []
  class FixtureReader extends SqlcipherReader {
    open(name, work) {
      const db = registered.get(name)
      assert.ok(db, '合成分库必须先注册')
      return work({ prepare(sql) {
        queries.push({ name, sql })
        return db.prepare(sql)
      } })
    }
    contacts() { return new Map() }
  }
  const reader = new FixtureReader('fixture-owner', folder.path, declaration)
  t.after(() => {
    for (const db of registered.values()) db.close()
    folder.remove()
  })
  function shard(n, layout = 'normal') {
    const name = 'message/message_' + n + '.db'
    writeFileSync(join(folder.path, name), '')
    const db = new Database(':memory:')
    registered.set(name, db)
    if (layout === 'empty') return
    const sequence = layout === 'legacy' ? 'unused' : 'sort_seq'
    const server = layout === 'no-server' ? 'reserved' : 'server_id'
    db.exec(`CREATE TABLE ${table} (local_id INTEGER PRIMARY KEY, ${sequence} INTEGER, create_time INTEGER,
      ${server} INTEGER, local_type INTEGER, message_content TEXT)`)
    const insert = db.prepare(`INSERT INTO ${table} VALUES(?,?,?,?,?,?)`)
    return (id, stamp, seq, serverId, text = '合成消息-' + id, type = 1) =>
      insert.run(id, seq, stamp, serverId, type, text)
  }
  return { reader, shard, queries }
}

test('annual quote cursors preserve unsigned IDs, first matching shard, duplicate lookup and date bounds', t => {
  const { reader, shard, queries } = fixture(t)
  const a = shard(1)
  const b = shard(10, 'legacy')
  const c = shard(2, 'no-server')
  shard(3, 'empty')
  a(1, 99, 13, 42)
  a(2, 100, 8, 3)
  a(3, 104, 6, 3)
  a(4, 105, 5, 7)
  a(5, 100, 4, -1n)
  a(6, 102, 3, -(1n << 63n))
  a(7, 101, 2, 9_007_199_254_740_993n)
  b(1, 100, 2, 42)
  b(2, 100, 3, 3)
  b(3, 100, 4, -1n)
  c(1, 100, 8, 12)
  const ids = ['42', '18446744073709551615', '3', '9223372036854775808', '9007199254740993',
    '42', '0', '-1', '01', ' 42', '1e2', '18446744073709551616', '7', '12']
  const located = reader.annualQuotePositions(group, dates, ids)
  assert.ok(queries.some(call => /WHERE m\.server_id=\?.*LIMIT 1/.test(call.sql)))
  assert.ok(queries.every(call => !/message_content|compress_content|real_sender_id|Name2Id|local_type|source/i.test(call.sql)))
  const expected = [...new Set(ids)].flatMap(id => {
    const old = reader.localMessageId(group, id, dates)
    if (!old) return []
    const [shard, localId] = old.split(':')
    return reader.history(group, { ...ordered, message: { shard, localId: BigInt(localId) },
      limit: 1, windowProbe: {} }).positions
  })
  assert.deepEqual(located, expected)
  assert.equal(located.length, 5)
  assert.deepEqual(located[0], [100n, 1n, 'message_10', 100n])
  assert.deepEqual(located[1], [4n, 5n, 'message_1', 100n])
  queries.length = 0
  assert.deepEqual(reader.annualQuotePositions(group, dates, ['0', '18446744073709551616', 'bad']), [])
  assert.equal(queries.length, 0)
})

test('annual quote positions run at most 300 IDs per query and drop already matched shards', t => {
  const { reader, shard, queries } = fixture(t)
  const put = shard(0)
  shard(1)
  const ids = Array.from({ length: 601 }, (_, i) => String(i + 1))
  for (const id of ids) put(Number(id), 101, Number(id), BigInt(id))
  const found = reader.annualQuotePositions(group, dates, [...ids, ...ids])
  assert.equal(found.length, 601)
  const lookups = queries.filter(call => /m\.server_id IN /.test(call.sql))
  assert.deepEqual(lookups.map(call => call.sql.match(/IN \(([^)]+)\)/)[1].split(',').length), [300, 300, 1])
  assert.ok(lookups.every(call => call.name === 'message/message_0.db'))
})

test('annual shard iteration visits time-ordered positions only, including layouts without sort_seq', t => {
  const { reader, shard, queries } = fixture(t)
  const a = shard(0)
  const b = shard(1, 'legacy')
  shard(2, 'empty')
  a(1, 99, 9, 21)
  a(7, 100, 8, 22)
  a(8, 100, 7, 23)
  a(9, 100, 7, 24)
  a(10, 104, -45, 25)
  a(11, 105, 1, 26)
  b(7, 100, 17, 27)
  b(8, 101, 5, 28)
  const rows = []
  const scan = name => reader.scanAnnualPositions(group, dates, name, p => rows.push(p))
  assert.equal(scan('message_0.db'), 4)
  assert.equal(scan('message_1.db'), 2)
  assert.equal(scan('message_2.db'), 0)
  assert.deepEqual(rows, [
    [7n, 8n, 'message_0', 100n], [7n, 9n, 'message_0', 100n],
    [8n, 7n, 'message_0', 100n], [-45n, 10n, 'message_0', 104n],
    [100n, 7n, 'message_1', 100n], [101n, 8n, 'message_1', 101n],
  ])
  assert.ok(queries.every(call => !/message_content|compress_content|server_id|Name2Id|local_type|message_source/i.test(call.sql)))
  assert.equal(queries.filter(call => /ORDER BY m\.create_time ASC/.test(call.sql)).length, 2)
  assert.throws(() => scan('message_10.db'), { status: 422 })
  assert.throws(() => scan('message_0'), { status: 422 })
  const baseline = reader.history(group, { ...ordered, limit: 50, windowProbe: {} })
  assert.deepEqual(rows.sort(comparePositions), baseline.positions)
})

test('selected position rendering obeys shard ties, byte pages and originals in unselected shards', t => {
  const { reader, shard, queries } = fixture(t)
  const a = shard(0)
  const b = shard(1)
  const remote = shard(2)
  a(7, 101, 9, 7, '首个同秒消息')
  b(7, 101, 9, 8, '第二个同秒消息')
  a(8, 101, 10, 9, '非导出行')
  b(8, 104, 11, 10, '末尾行')
  const app = xml => `<msg><appmsg><type>57</type>${xml}</appmsg></msg>`
  remote(111, 100, 0, 15, app('<title>跨分库原文</title><refermsg><type>1</type><content>摘要</content></refermsg>'), 49)
  a(9, 102, 1, 11, app('<title>引用</title><refermsg><type>57</type><svrid>15</svrid><displayname>作者</displayname></refermsg>'), 49)
  const all = reader.history(group, { ...ordered, limit: 50 })
  const expected = all.items.filter(item => item.messageId !== 'message_0:8' && item.messageId !== 'message_2:111')
  const selected = all.positions.filter((_, index) => expected.includes(all.items[index]))
  const read = (selectedPositions, extra = {}) => reader.history(group, {
    ...ordered, selectedPositions, limit: selectedPositions.length, ...extra,
  })
  queries.length = 0
  const one = read(selected)
  assert.deepEqual(one.items, expected)
  assert.deepEqual(one.positions, selected)
  assert.equal(one.has_more, false)
  assert.equal(one.items[2].quotes[0].text, '跨分库原文')
  const bodyQueries = queries.filter(call => /m\.local_id IN/.test(call.sql))
  assert.deepEqual(bodyQueries.map(call => call.name), ['message/message_0.db', 'message/message_1.db'])
  assert.ok(queries.some(call => call.name === 'message/message_2.db' && /WHERE m\.server_id=\?/.test(call.sql)))
  const result = []
  while (result.length < selected.length) {
    const page = read(selected.slice(result.length), { pageByteLimit: 1 })
    assert.equal(page.scanned, 1)
    result.push(...page.items)
    assert.equal(page.has_more, result.length < selected.length)
  }
  assert.deepEqual(result, expected)
  assert.equal(read([]).items.length, 0)
  assert.throws(() => read(Array(501).fill(selected[0])), { status: 422 })
  assert.throws(() => read(selected, { offset: 1 }), { status: 422 })
  const changed = structuredClone(selected)
  changed[0][3]++
  assert.throws(() => read(changed), { status: 409 })
})
