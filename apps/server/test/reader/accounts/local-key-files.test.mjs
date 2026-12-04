import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import Database from 'better-sqlite3-multiple-ciphers'
import {
  collectDatabasePages, discoverLocalAccounts, findKeyManifest, loadExistingPageKeys, savePageKeys, storagePath, verifyKey,
} from '../../../dist/reader/accounts/local-key-files.js'

function folder(t) {
  const result = mkdtempDisposableSync(join(tmpdir(), 'wechat-local-key-files-'))
  t.after(() => result.remove())
  return result.path
}

function touch(filename, contents = '') {
  mkdirSync(dirname(filename), { recursive: true })
  writeFileSync(filename, contents)
}

function encryptedFile(filename, key) {
  mkdirSync(dirname(filename), { recursive: true })
  const db = new Database(filename)
  try {
    db.pragma("cipher = 'sqlcipher'")
    db.pragma('legacy = 4')
    db.pragma(`key = "x'${key.toString('hex')}'"`)
    db.exec('CREATE TABLE fixture (name TEXT); INSERT INTO fixture VALUES (\'record\')')
  } finally { db.close() }
}

test('account discovery supports custom data roots, remembered offline names, and client config roots', t => {
  const path = folder(t)
  const collection = join(path, 'collection')
  const first = join(collection, 'wxid_person_ab12', 'db_storage')
  const second = join(collection, 'friend', 'db_storage')
  touch(join(first, 'contact', 'contact.db'))
  touch(join(second, 'message', 'message_10.db'))
  touch(join(collection, 'irrelevant', 'file.txt'))
  assert.deepEqual(new Set(discoverLocalAccounts({ directory: collection }).map(item => item.account)), new Set(['wxid_person', 'friend']))
  assert.equal(storagePath(dirname(first)), first)
  assert.deepEqual(discoverLocalAccounts({ directory: first, remembered: [{ account: 'custom-alias', database_path: first }] }),
    [{ account: 'custom-alias', database_path: first }])

  const old = process.env.WECHAT_DATA_DIR
  delete process.env.WECHAT_DATA_DIR
  t.after(() => { if (old !== undefined) process.env.WECHAT_DATA_DIR = old })
  const appData = join(path, 'AppData')
  touch(join(appData, 'Tencent', 'xwechat', 'config', 'storage.ini'), `\uFEFF"${collection}"\nignored`)
  const defaults = discoverLocalAccounts({ home: join(path, 'Home'), appData })
  assert.equal(defaults.length, 2)
})

test('existing per-account manifests are verified against the actual SQLCipher first page', t => {
  const path = folder(t)
  const data = join(path, 'local-data')
  const root = join(path, 'source', 'db_storage')
  const key = Buffer.alloc(32, 0x45)
  encryptedFile(join(root, 'contact', 'contact.db'), key)
  touch(join(root, 'plain.db'), Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(4096)]))
  touch(join(root, 'truncated.db'), 'short')
  const account = { account: 'fixture', database_path: root }
  const pages = collectDatabasePages([account])
  assert.equal(pages.length, 1)
  assert.equal(pages[0].relative, 'contact/contact.db')
  assert.equal(verifyKey(key, pages[0].page), true)
  assert.equal(verifyKey(Buffer.alloc(32), pages[0].page), false)
  assert.equal(verifyKey(key, pages[0].page.subarray(0, 128)), false)
  touch(join(data, 'all_keys.json'), JSON.stringify({ 'db_storage\\contact\\contact.db': key.toString('hex') }))
  assert.equal(findKeyManifest(data, account.account), join(data, 'all_keys.json'))
  assert.equal(findKeyManifest(data, account.account, false), undefined)
  assert.deepEqual(loadExistingPageKeys(pages, data).get(0), key)
  touch(join(data, account.account, 'database-keys.json'), JSON.stringify({ 'contact/contact.db': { enc_key: key.toString('hex'), salt: '00'.repeat(16) } }))
  assert.equal(loadExistingPageKeys(pages, data).size, 0)
  savePageKeys(pages, new Map([[0, key]]), data)
  assert.deepEqual(loadExistingPageKeys(pages, data).get(0), key)
  assert.equal(findKeyManifest(data, account.account), join(data, account.account, 'database-keys.json'))
  assert.throws(() => findKeyManifest(data, '../elsewhere'), /账号 ID 无效/)
  assert.throws(() => savePageKeys(pages, new Map([[0, Buffer.alloc(32)]]), data), /未经数据库页校验/)
})

test('atomic account manifests retain old entries and reject conflicts and directory junctions', t => {
  const path = folder(t)
  const key = Buffer.alloc(32, 0x23)
  const alternate = Buffer.alloc(32, 0x24)
  const first = { account: 'fixture', database_path: join(path, 'one') }
  const second = { account: 'fixture', database_path: join(path, 'two') }
  encryptedFile(join(first.database_path, 'contact', 'contact.db'), key)
  encryptedFile(join(second.database_path, 'contact', 'contact.db'), alternate)
  const pages = collectDatabasePages([first, second])
  const data = join(path, 'data')
  touch(join(data, 'fixture', 'all_keys.json'), JSON.stringify({
    _note: 'saved metadata', 'message/message_9.db': { enc_key: key.toString('hex') },
  }))
  savePageKeys([pages[0]], new Map([[0, key]]), data)
  const manifest = JSON.parse(readFileSync(join(data, 'fixture', 'database-keys.json'), 'utf8'))
  assert.equal(manifest._note, 'saved metadata')
  assert.equal(manifest['message/message_9.db'].enc_key, key.toString('hex'))
  assert.equal(manifest['contact/contact.db'].enc_key, key.toString('hex'))
  assert.throws(() => savePageKeys(pages, new Map([[0, key], [1, alternate]]), data), /多份数据库使用了不同密钥/)

  const outside = join(path, 'outside')
  const linked = join(path, 'linked-data')
  mkdirSync(outside)
  mkdirSync(linked)
  symlinkSync(outside, join(linked, 'fixture'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => savePageKeys([pages[0]], new Map([[0, key]]), linked), /密钥文件路径/)
})
