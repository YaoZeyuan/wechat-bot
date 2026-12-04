import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { BusinessLogReader } from '../../dist/observability/business-log-reader.js'

test('reads the legacy business-log index and follows byte offsets across UTF-8 pages', async t => {
  const parent = await realpath(tmpdir())
  const root = await mkdtemp(join(parent, 'wechat-business-test-'))
  assert.match(relative(parent, root), /^wechat-business-test-[a-z0-9]+$/i)
  t.after(() => rm(root, { recursive: true, force: true }))
  const index = new DatabaseSync(join(root, 'index.sqlite'))
  index.exec(`CREATE TABLE events (seq INTEGER PRIMARY KEY,id TEXT,run_id TEXT,operation_id TEXT,
      operation TEXT,phase TEXT,timestamp TEXT,http_request_id TEXT,error_type TEXT,duration_ms REAL,size INTEGER);
    CREATE TABLE parts (event_seq INTEGER,ordinal INTEGER,segment TEXT,position INTEGER,size INTEGER)`)
  const data = Buffer.from('{"line":"一二三"}\n')
  const event = 'b-' + 'a'.repeat(32)
  const run = 'b'.repeat(32)
  const trace = 'c'.repeat(32)
  const filename = '2026-12-04.1.log'
  index.prepare('INSERT INTO events VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(1, event, run, 'd'.repeat(32), 'history.query', 'request', '2026-12-04T00:00:00Z', trace, null, 10, data.length)
  index.prepare('INSERT INTO parts VALUES (?,?,?,?,?)').run(1, 0, filename, 0, data.length)
  index.close()
  await writeFile(join(root, filename), data)
  const reader = new BusinessLogReader(root)
  assert.equal(reader.list({ limit: 50, reference: trace }).items[0].id, event)
  assert.equal(reader.list({ limit: 50, module: 'elsewhere' }).items.length, 0)
  const first = await reader.payload(event, 0, 10)
  assert.notEqual(first.next_offset, null)
  const rest = await reader.payload(event, first.next_offset, 262144)
  assert.equal(rest.next_offset, null)
  assert.equal(first.text + rest.text, data.toString('utf8'))
  await assert.rejects(reader.payload(event, first.next_offset + 1, 262144), { status: 422 })
})
