import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { startServer } from '../../dist/main.js'

test('legacy sending log and total routes read the original text log without altering it', async t => {
  const prefix = fileURLToPath(new URL('../../../../debug/legacy-logs-fixture-', import.meta.url))
  mkdirSync(dirname(prefix), { recursive: true })
  const folder = mkdtempDisposableSync(prefix)
  let app
  t.after(async () => {
    await app?.close()
    folder.remove()
  })
  app = await startServer({ dataDir: folder.path, port: 0 })
  const base = `http://127.0.0.1:${app.getHttpServer().address().port}/api`
  const get = async (path, status = 200) => {
    const result = await fetch(base + path)
    assert.equal(result.status, status)
    return result.json()
  }
  assert.deepEqual(await get('/logs'), { items: [] })
  const empty = await get('/stats')
  assert.match(empty.today, /^\d{4}-\d{2}-\d{2}$/)
  assert.deepEqual(empty, { today: empty.today, total: 0, ok: 0, dry_run: 0 })
  assert.equal(existsSync(join(folder.path, 'bot.db')), false)
  await get('/logs?limit=1.1', 422)

  writeFileSync(join(folder.path, 'config.json'), JSON.stringify({ database: 'previous/text-sends.db' }))
  mkdirSync(join(folder.path, 'previous'))
  const target = join(folder.path, 'previous', 'text-sends.db')
  const db = new DatabaseSync(target)
  try {
    assert.deepEqual(await get('/logs'), { items: [] })
    db.exec(`CREATE TABLE send_log (id INTEGER PRIMARY KEY, target TEXT NOT NULL, text TEXT NOT NULL, ok INTEGER NOT NULL,
      message TEXT NOT NULL, dry_run INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)`)
    const insert = db.prepare('INSERT INTO send_log VALUES (?, ?, ?, ?, ?, ?, ?)')
    db.exec('BEGIN')
    for (let index = 1; index <= 201; index++) {
      insert.run(index, '历史收件人', '历史示例', 1, '历史结果', 0, '2001-01-01T08:15:00+08:00')
    }
    insert.run(202, '收件人甲', '合成文本', 0, '失败', 0, empty.today + 'T08:16:00+08:00')
    insert.run(203, '收件人乙', '合成演练', 1, '演练完成', 1, empty.today + 'T08:17:00+08:00')
    db.exec('COMMIT')
  } finally {
    db.close()
  }
  const original = readFileSync(target)
  const latest = await get('/logs?limit=2')
  assert.deepEqual(latest.items[0], { id: 203, target: '收件人乙', text: '合成演练', ok: 1, message: '演练完成',
    dry_run: 1, created_at: empty.today + 'T08:17:00+08:00' })
  assert.deepEqual(latest.items.map(row => row.id), [203, 202])
  assert.equal((await get('/logs')).items.length, 30)
  assert.equal((await get('/logs?limit=-2')).items.length, 1)
  assert.equal((await get('/logs?limit=500')).items.length, 200)
  assert.deepEqual(await get('/stats'), { today: empty.today, total: 2, ok: 1, dry_run: 1 })
  assert.deepEqual(readFileSync(target), original)
})
