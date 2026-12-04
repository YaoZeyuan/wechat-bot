import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import Database from 'better-sqlite3-multiple-ciphers'
import { closeAllMessageConnections, SqlcipherReader } from '../../dist/reader/sqlcipher-reader.js'

test('message shard connections roll back read snapshots, switch accounts, and close when idle', async t => {
  const temp = await realpath(tmpdir())
  const folder = await mkdtemp(join(temp, 'wechat-bot-pool-'))
  assert.match(relative(temp, folder), /^wechat-bot-pool-[a-z0-9]+$/i)
  t.after(async () => {
    closeAllMessageConnections()
    await rm(folder, { recursive: true, force: true })
  })
  const relativeFile = 'message/message_0.db'
  const key = '77'.repeat(32)
  const manifest = join(folder, 'manifest.json')
  await writeFile(manifest, JSON.stringify({ [relativeFile]: { enc_key: key } }))
  await mkdir(join(folder, 'message'))
  const file = join(folder, relativeFile)
  const writer = new Database(file)
  try {
    writer.pragma("cipher = 'sqlcipher'")
    writer.pragma('legacy = 4')
    writer.pragma(`key = "x'${key}'"`)
    writer.exec('CREATE TABLE rows(value TEXT); INSERT INTO rows VALUES (\'fixture\')')
  } finally {
    writer.close()
  }
  const reader = new SqlcipherReader('test-device', folder, manifest)
  const first = reader.open(relativeFile, db => {
    db.exec('BEGIN')
    assert.equal(db.prepare('SELECT count(*) FROM rows').pluck().get(), 1)
    return db
  })
  const next = reader.open(relativeFile, db => {
    assert.equal(db.inTransaction, false)
    assert.equal(db.prepare('SELECT value FROM rows').pluck().get(), 'fixture')
    return db
  })
  assert.equal(next, first)
  const other = new SqlcipherReader('other-identity', folder, manifest).open(relativeFile, db => db)
  assert.notEqual(other, first)
  assert.equal(first.open, false)
  assert.equal(other.open, true)
  await delay(5200)
  assert.equal(other.open, false)
  const reopened = reader.open(relativeFile, db => db)
  assert.equal(reopened.open, true)
  closeAllMessageConnections()
  assert.equal(reopened.open, false)
})
