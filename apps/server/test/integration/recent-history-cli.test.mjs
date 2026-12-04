import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3-multiple-ciphers'
import { verifyRecentHistory } from '../../dist/reader/recent-history-cli.js'
import { verificationRoute } from '../../dist/reader/recent-history-routes.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mNgAAMAAAwAAWgmWQ0AAAAASUVORK5CYII=', 'base64')

test('verification routes expose account preparation and recent media without business actions', () => {
  for (const [method, path] of [
    ['HEAD', '/history-check'], ['GET', '/assets/recent.js'], ['GET', '/api/reader/recent/emoji'],
    ['GET', '/api/reader/text-emoji/%E5%BE%AE%E7%AC%91.png'], ['GET', '/api/reader/history/avatar'],
    ['POST', '/api/reader/local-keys/refresh'], ['PUT', '/api/reader/local-account'],
  ]) assert.equal(verificationRoute(method, path), true, method + ' ' + path)
  for (const [method, path] of [
    ['POST', '/api/send'], ['POST', '/api/reader/mock/messages'], ['GET', '/api/reader/history/export'],
    ['PUT', '/api/reader/monitoring'], ['POST', '/api/reader/exports/chat'], ['POST', '/mcp'],
  ]) assert.equal(verificationRoute(method, path), false, method + ' ' + path)
})

test('recent history verification saves the exact image and leaves conflicting files in place', async t => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'wechat-bot-recent-verify-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const db = new Database(':memory:')
  t.after(() => db.close())
  const session = 'fixture-image@chatroom'
  const hash = createHash('md5').update(session).digest('hex')
  const digest = createHash('md5').update(PNG).digest('hex')
  const stamp = Date.parse('2026-04-01T00:05:00+08:00') / 1000
  const file = join(directory, 'msg', 'attach', hash, '2026-04', 'Img', digest + '_h.dat')
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, PNG)
  db.exec(`CREATE TABLE "Msg_${hash}" (local_id INTEGER PRIMARY KEY, local_type INTEGER, create_time INTEGER, message_content TEXT)`)
  db.prepare(`INSERT INTO "Msg_${hash}" VALUES (1, 3, ?, ?)`).run(stamp, '<img md5="' + digest + '" />')
  const reader = {
    account: 'fixture', accountRef: 'a'.repeat(24), root: join(directory, 'db_storage'),
    recent(limit) {
      assert.equal(limit, 3)
      return { items: [{ type_code: 3, session_id: session, source_message_id: 'message_0:1' }], warnings: [] }
    },
    open(path, work) { assert.equal(path, 'message/message_0.db'); return work(db) },
  }
  const output = join(directory, 'images')
  const run = () => verifyRecentHistory(reader, directory, 3, output)
  const { image } = run().items[0]
  assert.equal(image.status, 'original')
  assert.equal(image.bytes, PNG.length)
  assert.deepEqual(await readFile(image.file), PNG)
  assert.equal(run().items[0].image.file, image.file)
  await writeFile(image.file, 'fixture existing content')
  assert.throws(run, /同名文件/)
  assert.equal(await readFile(image.file, 'utf8'), 'fixture existing content')
})
