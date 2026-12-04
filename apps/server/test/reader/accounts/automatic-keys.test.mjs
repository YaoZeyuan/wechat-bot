import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import Database from 'better-sqlite3-multiple-ciphers'
import { ReaderState } from '../../../dist/reader/reader-state.js'
import { closeAllMessageConnections } from '../../../dist/reader/sqlcipher-reader.js'

test('automatic discovery reuses verified local keys, coalesces refreshes and keeps new shards', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'wechat-bot-auto-keys-'))
  const directory = join(folder, 'collection')
  const root = join(directory, 'wxid_fixture_1234', 'db_storage')
  const dataDir = join(folder, 'data')
  const previous = process.env.WECHAT_DATA_DIR
  process.env.WECHAT_DATA_DIR = directory
  let state
  t.after(async () => {
    await state?.onApplicationShutdown()
    closeAllMessageConnections()
    if (previous === undefined) delete process.env.WECHAT_DATA_DIR
    else process.env.WECHAT_DATA_DIR = previous
    await rm(folder, { recursive: true, force: true })
  })
  const keys = {}
  async function database(relative, sql, byte = 27) {
    const filename = join(root, relative)
    await mkdir(dirname(filename), { recursive: true })
    const db = new Database(filename)
    const key = byte.toString(16).padStart(2, '0').repeat(32)
    try {
      db.pragma("cipher='sqlcipher'")
      db.pragma('legacy=4')
      db.pragma(`key="x'${key}'"`)
      db.exec(sql)
    } finally { db.close() }
    keys[relative] = { enc_key: key }
  }
  await database('contact/contact.db', "CREATE TABLE contact(username TEXT,nick_name TEXT,remark TEXT); INSERT INTO contact VALUES ('wxid_fixture','合成账号','');")
  await database('session/session.db', 'CREATE TABLE SessionTable(username TEXT,last_timestamp INTEGER,sort_timestamp INTEGER)')
  await database('message/message_0.db', 'CREATE TABLE Name2Id(user_name TEXT)', 28)
  const legacy = join(dataDir, 'wxid_fixture', 'database-keys.json')
  await mkdir(dirname(legacy), { recursive: true })
  await writeFile(legacy, JSON.stringify(keys))
  state = new ReaderState({ dataDir, port: 0 })
  const result = state.list()
  assert.equal(result.items.length, 1)
  assert.equal(result.selected.account, 'wxid_fixture')
  assert.equal(result.selected.keys_available, true)
  assert.equal(state.selected(), state.selected())
  const first = state.refreshKeys()
  assert.equal(first, state.refreshKeys())
  const refreshed = await first
  assert.equal(refreshed.checked_databases, 3)
  assert.equal(refreshed.scanned, false)
  assert.equal(refreshed.recovered_databases, 0)
  assert.equal(refreshed.accounts[0].missing_databases, 0)
  assert.ok(!JSON.stringify(refreshed).includes(keys['contact/contact.db'].enc_key))
  await database('message/message_10.db', 'CREATE TABLE Name2Id(user_name TEXT)', 29)
  await writeFile(legacy, JSON.stringify(keys))
  const updated = await state.refreshKeys()
  assert.equal(updated.checked_databases, 4)
  assert.equal(updated.scanned, false)
  assert.equal(updated.accounts[0].missing_databases, 0)
  const stored = JSON.parse(await readFile(join(dataDir, 'reader-accounts.json')))
  const imported = JSON.parse(await readFile(join(dataDir, 'reader-keys', stored.accounts[0].manifestFile)))
  assert.ok(imported['message/message_10.db'])
  await state.onApplicationShutdown()
  state = new ReaderState({ dataDir, port: 0 })
  assert.equal(state.list().selected.account_ref, result.selected.account_ref)
  await state.refreshAccounts()
  assert.equal(state.list().selected.account_ref, result.selected.account_ref)
  assert.equal(state.list().selected.current_login, false)
})

test('multiple uninitialized accounts stay selectable and persist across a restart', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'wechat-bot-auto-select-'))
  const previous = process.env.WECHAT_DATA_DIR
  process.env.WECHAT_DATA_DIR = folder
  let state
  t.after(async () => {
    await state?.onApplicationShutdown()
    closeAllMessageConnections()
    if (previous === undefined) delete process.env.WECHAT_DATA_DIR
    else process.env.WECHAT_DATA_DIR = previous
    await rm(folder, { recursive: true, force: true })
  })
  for (const account of ['wxid_one', 'wxid_two']) {
    const path = join(folder, account, 'db_storage', 'contact', 'contact.db')
    await mkdir(dirname(path), { recursive: true })
    const db = new Database(path)
    try {
      db.pragma("cipher='sqlcipher'")
      db.pragma('legacy=4')
      db.pragma(`key="x'${'5e'.repeat(32)}'"`)
      db.exec('CREATE TABLE contact(username TEXT)')
    } finally { db.close() }
  }
  const dataDir = join(folder, 'app-data')
  state = new ReaderState({ dataDir, port: 0 })
  const initial = state.list()
  assert.equal(initial.items.length, 2)
  assert.equal(initial.selected, null)
  const selected = state.select(initial.items[1])
  assert.equal(selected.keys_available, false)
  const refreshed = await state.refreshAccounts()
  assert.equal(refreshed.selected.account_ref, selected.account_ref)
  assert.equal(refreshed.cached, false)
  assert.equal(refreshed.items.every(account => !account.keys_available), true)
  state = new ReaderState({ dataDir, port: 0 })
  assert.equal(state.list().selected.account_ref, selected.account_ref)
  const other = initial.items.find(item => item.account_ref !== selected.account_ref)
  assert.throws(() => state.select(other, true), { status: 409 })
  await rm(join(folder, selected.account, 'db_storage', 'contact', 'contact.db'))
  const afterRemoval = state.list(true)
  assert.equal(afterRemoval.selected.account_ref, selected.account_ref)
  assert.equal(afterRemoval.selected.keys_available, false)
  assert.deepEqual(afterRemoval.items.filter(item => item.account_ref !== selected.account_ref).map(item => item.account), [other.account])
})
