import assert from 'node:assert/strict'
import { setImmediate as turn } from 'node:timers/promises'
import test from 'node:test'
import Database from 'better-sqlite3-multiple-ciphers'
import { clipSqlField, traceSqlDatabase, withSqlReadTrace } from '../../dist/observability/sql-trace.js'

function fixture(t) {
  const database = new Database(':memory:')
  t.after(() => database.close())
  return database
}

test('read traces retain raw templates, native statement chaining and typed binding and result fragments', t => {
  const db = fixture(t)
  const events = []
  const source = 'message/message_2.db'
  const sql = '/* 合成读取 */\nSELECT @number AS number, @bytes AS bytes, @label AS label'
  const number = 9007199254740993n
  const bytes = Buffer.from([0, 255, 7])
  const label = '合成文本📖'
  assert.equal(traceSqlDatabase(db, source), db)
  const row = withSqlReadTrace(event => events.push(event), () => {
    const read = traceSqlDatabase(db, source)
    const statement = read.prepare(sql)
    assert.equal(statement.safeIntegers(true), statement)
    const args = { number, bytes, label }
    assert.equal(statement.bind(args), statement)
    args.label = '参数对象后续变化'
    args.bytes.fill(1)
    return statement.get()
  })
  assert.equal(row.number, number)
  assert.deepEqual(row.bytes, Buffer.from([0, 255, 7]))
  assert.equal(row.label, label)
  const expected = {
    number: { type: 'BigInt', value: '9007199254740993' },
    bytes: { type: 'BLOB', encoding: 'base64', data: 'AP8H' }, label,
  }
  assert.deepEqual(events[0], { phase: 'request', sequence: 1, database: source, sql, bindings: JSON.stringify([expected]) })
  assert.equal(events[1].phase, 'result')
  assert.equal(events[1].sequence, 1)
  assert.equal(events[1].rows, 1)
  assert.deepEqual(JSON.parse(events[1].result), expected)
  assert.ok(events[1].durationMs >= 0)
})

test('tracing ignores non-business statements and the native methods execute normally', t => {
  const db = fixture(t)
  db.exec('CREATE TABLE words (key TEXT); INSERT INTO words VALUES (\'alpha\')')
  const events = []
  const reads = withSqlReadTrace(event => events.push(event), () => {
    const read = traceSqlDatabase(db, 'contact/contact.db')
    const metadata = read.prepare('PRAGMA table_info("words")').all()
    assert.equal(metadata[0].name, 'key')
    assert.equal(read.prepare('PRAGMA user_version').pluck().get(), 0)
    assert.equal(read.prepare('SELECT user_version FROM pragma_user_version').pluck().get(), 0)
    read.prepare("WITH label(x) AS (VALUES ('beta')) INSERT INTO words SELECT x FROM label RETURNING key").get()
    assert.equal(read.exec('BEGIN'), read)
    const selected = read.prepare('WITH labels(x) AS (SELECT key FROM words) SELECT x FROM labels ORDER BY x').pluck().all()
    read.exec('ROLLBACK')
    return selected
  })
  assert.deepEqual(reads, ['alpha', 'beta'])
  assert.deepEqual(events.filter(event => event.phase === 'request').map(event => event.sql), [
    'PRAGMA table_info("words")', 'WITH labels(x) AS (SELECT key FROM words) SELECT x FROM labels ORDER BY x',
  ])
  assert.deepEqual(events.filter(event => event.phase === 'result').map(event => event.rows), [1, 2])
})

test('iterator results count only consumed rows and report early stops or errors once', t => {
  const db = fixture(t)
  db.exec('CREATE TABLE messages (n INTEGER); INSERT INTO messages VALUES (1), (2), (3)')
  const failure = new Error('合成读取中断')
  db.function('checked', n => {
    if (n === 2) throw failure
    return n
  })
  const events = []
  withSqlReadTrace(event => events.push(event), () => {
    const read = traceSqlDatabase(db, 'message/message_0.db')
    const source = read.prepare('SELECT n FROM messages').pluck()
    for (const row of source.iterate()) {
      assert.equal(row, 1)
      break
    }
    assert.equal(source.busy, false)
    assert.deepEqual([...source.iterate()], [1, 2, 3])
    assert.throws(() => [...read.prepare('SELECT checked(n) FROM messages').pluck().iterate()], error => error === failure)
    assert.throws(() => read.prepare('SELECT ?').get(), { name: 'RangeError' })
  })
  const ends = events.filter(event => event.phase !== 'request')
  assert.deepEqual(ends.map(({ phase, sequence, rows, partial, result }) => [phase, sequence, rows, partial, result]), [
    ['result', 1, 1, true, '[1]'],
    ['result', 2, 3, undefined, '[1,2,3]'],
    ['error', 3, 1, true, '[1]'],
    ['error', 4, undefined, undefined, undefined],
  ])
  assert.equal(ends[3].errorCode, 'RangeError')
  assert.ok(ends.every(event => event.durationMs >= 0))
})

test('every long field uses Unicode code points and retains precisely the requested head and tail', t => {
  const db = fixture(t)
  const chars = 'A🧪'.repeat(800) + '中间待省略'.repeat(1000) + 'Z🧭'.repeat(300)
  const points = [...chars]
  assert.equal(clipSqlField('🧪'.repeat(2000)), '🧪'.repeat(2000))
  assert.equal(clipSqlField(chars), points.slice(0, 1500).join('') + '.....' + points.slice(-495).join(''))
  const sql = 'SELECT ? AS body /*' + chars + '*/'
  const events = []
  const result = withSqlReadTrace(event => events.push(event), () =>
    traceSqlDatabase(db, 'fixture.db').prepare(sql).get(chars))
  assert.equal(result.body, chars)
  assert.equal(events[0].sql, clipSqlField(sql))
  assert.equal(events[0].bindings, clipSqlField(JSON.stringify([chars])))
  assert.equal(events[1].result, clipSqlField(JSON.stringify(result)))
  for (const value of [events[0].sql, events[0].bindings, events[1].result]) assert.equal([...value].length, 2000)
})

test('long position streams retain the original numeric head and tail including interrupted and mixed pages', t => {
  const db = fixture(t)
  const events = []
  const sql = `WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i < 5000)
    SELECT i AS local_id, CASE WHEN i=4999 THEN '末尾' ELSE i+20 END AS sort_seq FROM seq`
  withSqlReadTrace(value => events.push(value), () => {
    const read = traceSqlDatabase(db, 'message/message_0.db')
    for (const limit of [3355, 5000]) {
      const rows = []
      for (const row of read.prepare(sql).safeIntegers().iterate()) {
        rows.push({ ...row })
        row.local_id = -1n
        if (limit < 5000 && rows.length === limit) break
      }
      const serialized = JSON.stringify(rows, (_, value) =>
        typeof value === 'bigint' ? { type: 'BigInt', value: String(value) } : value)
      assert.equal(events.at(-1).result, clipSqlField(serialized))
      assert.equal(events.at(-1).rows, limit)
    }
  })
})

test('async scopes have independent sequence numbers and logging failures leave SQL untouched', async t => {
  const db = fixture(t)
  let escaped
  const runs = await Promise.all(['first', 'second'].map(name => {
    const events = []
    return withSqlReadTrace(event => events.push(event), async () => {
      await turn()
      const read = traceSqlDatabase(db, name)
      const query = read.prepare('SELECT ? AS value').pluck()
      assert.equal(query.get(name), name)
      if (name === 'first') escaped = query
      await turn()
      assert.equal(query.get(name + '!'), name + '!')
      return events
    })
  }))
  assert.deepEqual(runs.map(events => events.map(event => event.sequence)), [[1, 1, 2, 2], [1, 1, 2, 2]])
  assert.equal(escaped.get('outside'), 'outside')
  assert.equal(runs[0].length, 4)
  assert.equal(withSqlReadTrace(() => { throw new Error('记录端不可用') }, () =>
    traceSqlDatabase(db, 'fixture.db').prepare('SELECT 42').pluck().get()), 42)
})
