import assert from 'node:assert/strict'
import { createCipheriv, createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import Database from 'better-sqlite3-multiple-ciphers'
import { readCachedSticker, readMessageSticker, stickerDigest } from '../../dist/messages/sticker-image.js'

const GIF = Buffer.from('R0lGODlhAQABAIAAAAUEBAAAACwAAAAAAQABAAACAkQBADs=', 'base64')
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+p0GAAAAAASUVORK5CYII=', 'base64')
const DIGEST = createHash('md5').update(GIF).digest('hex')
const ACCOUNT = 'test-fixture-sticker-owner'
const SESSION = 'sticker-test@chatroom'
const XML = `<msg><emoji md5="${DIGEST.toUpperCase()}" cdnurl="https://example.invalid/" aeskey="fixture-does-not-use-this" /></msg>`

async function workspace(t) {
  const temporary = await realpath(tmpdir())
  const folder = await mkdtemp(join(temporary, 'wechat-bot-sticker-'))
  assert.match(relative(temporary, folder), /^wechat-bot-sticker-[a-z0-9]+$/i)
  t.after(() => rm(folder, { force: true, recursive: true }))
  return { folder, source: { account: ACCOUNT, root: join(folder, 'db_storage') }, data: join(folder, 'data') }
}

async function put(path, data) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, data)
}

test('sticker metadata accepts compressed content but rejects unsafe XML and non-MD5 names', () => {
  assert.equal(stickerDigest(XML), DIGEST)
  assert.equal(stickerDigest(zstdCompressSync(Buffer.from('test-sender:\n' + XML))), DIGEST)
  assert.equal(stickerDigest('<msg><emoji md5="../animated.gif" /></msg>'), '')
  assert.equal(stickerDigest('<!DOCTYPE msg [<!ENTITY unsafe "value">]>' + XML), '')
})

test('prefers a verified original GIF and scopes cached stickers to the account', async t => {
  const { source, data, folder } = await workspace(t)
  const root = join(folder, 'business', 'emoticon')
  await put(join(root, 'Persist', DIGEST + '.png'), PNG)
  await put(join(root, 'Thumb', DIGEST + '.thumb.png'), PNG)
  assert.equal(readCachedSticker(source, data, DIGEST).rendition, 'thumbnail')
  await put(join(folder, 'emoticon', 'Persist', DIGEST + '.gif'), GIF)
  const original = readCachedSticker(source, data, DIGEST)
  assert.equal(original.rendition, 'original')
  assert.equal(original.mime, 'image/gif')
  assert.deepEqual(original.body, GIF)
  await put(join(data, ACCOUNT, 'emoticons', DIGEST + '.bin'), GIF)
  const outside = { ...source, root: join(folder, 'another-import') }
  assert.deepEqual(readCachedSticker(outside, data, DIGEST).body, GIF)
  assert.equal(readCachedSticker({ ...outside, account: 'another-user' }, data, DIGEST), undefined)
  assert.equal(readCachedSticker(source, data, '../fixture'), undefined)
})

test('reads a supplied saved AES key only for the selected sticker cache', async t => {
  const { source, data, folder } = await workspace(t)
  const key = Buffer.alloc(16, 0x2d)
  const cipher = createCipheriv('aes-128-cbc', key, key)
  const encrypted = Buffer.concat([cipher.update(GIF), cipher.final()])
  await put(join(folder, 'business', 'emoticon', 'Persist', DIGEST + '.dat'), encrypted)
  await put(join(data, 'emoticon-keys.json'), JSON.stringify({ emoticon_aes_key: key.toString('hex') }))
  assert.equal(readCachedSticker(source, data, DIGEST), undefined)
  await put(join(data, ACCOUNT, 'emoticon-keys.json'), JSON.stringify({ emoticon_aes_key: key.toString('hex') }))
  assert.deepEqual(readCachedSticker(source, data, DIGEST).body, GIF)
})

test('uses the exact 64-bit type 47 message within its conversation', async t => {
  const { source, data } = await workspace(t)
  await put(join(data, ACCOUNT, 'emoticons', DIGEST + '.bin'), GIF)
  const db = new Database(':memory:')
  t.after(() => db.close())
  const identity = 9007199254740993n
  const table = 'Msg_' + createHash('md5').update(SESSION).digest('hex')
  db.exec(`CREATE TABLE "${table}" (local_id INTEGER PRIMARY KEY, local_type INTEGER, compress_content BLOB)`)
  const insert = db.prepare(`INSERT INTO "${table}" VALUES (?, ?, ?)`)
  insert.run(identity, 47, zstdCompressSync(Buffer.from(XML)))
  insert.run(identity + 1n, 1, zstdCompressSync(Buffer.from(XML)))
  source.open = (path, inspect) => {
    assert.equal(path, 'message/message_0.db')
    return inspect(db)
  }
  assert.deepEqual(readMessageSticker(source, data, SESSION, `message_0:${identity}`).body, GIF)
  assert.equal(readMessageSticker(source, data, SESSION, `message_0:${identity + 1n}`), undefined)
  assert.equal(readMessageSticker(source, data, 'different-room', `message_0:${identity}`), undefined)
  assert.equal(readMessageSticker(source, data, SESSION, 'contact/contact:1'), undefined)
})
