import assert from 'node:assert/strict'
import { createCipheriv, createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3-multiple-ciphers'
import { decodeImage, messageImageBatch } from '../../dist/messages/message-image.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mNgAAMAAAwAAWgmWQ0AAAAASUVORK5CYII=', 'base64')

test('only serves recognized complete image buffers', () => {
  assert.deepEqual(decodeImage(PNG), { body: PNG, mediaType: 'image/png' })
  assert.equal(decodeImage(PNG.subarray(0, -2)), undefined)
  assert.equal(decodeImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), undefined)
})

test('decodes an existing V2 image with a supplied local AES and XOR key', () => {
  const aes = Buffer.alloc(16, 7)
  const xor = 0x76
  const prefix = Buffer.from([7, 8, 86, 50, 8, 7, 0, 0, 0, 0, 0, 0, 0, 0, 0])
  const headSize = 22
  const tailSize = 8
  prefix.writeUInt32LE(headSize, 6)
  prefix.writeUInt32LE(tailSize, 10)
  const cipher = createCipheriv('aes-128-ecb', aes, null)
  const encoded = Buffer.concat([
    prefix, cipher.update(PNG.subarray(0, headSize)), cipher.final(),
    PNG.subarray(headSize, -tailSize), PNG.subarray(-tailSize).map(byte => byte ^ xor),
  ])
  assert.equal(decodeImage(encoded), undefined)
  assert.deepEqual(decodeImage(encoded, { aes, xor }), { body: PNG, mediaType: 'image/png' })
})

test('resolves original images for a whole export page with one resource database lease', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wechat-bot-archive-images-'))
  const db = new Database(':memory:')
  try {
    const session = 'archive-test@chatroom'
    const stamp = BigInt(Date.parse('2026-04-01T00:05:00+08:00') / 1000)
    const folder = join(directory, 'msg', 'attach', createHash('md5').update(session).digest('hex'), '2026-04', 'Img')
    await mkdir(folder, { recursive: true })
    const digest = createHash('md5').update(PNG).digest('hex')
    await writeFile(join(folder, `${digest}_h.dat`), PNG)
    db.exec(`CREATE TABLE ChatName2Id (user_name TEXT);
      CREATE TABLE MessageResourceInfo (chat_id, message_local_id, message_create_time, message_local_type, packed_info);`)
    db.prepare('INSERT INTO ChatName2Id VALUES (?)').run(session)
    const resource = Buffer.concat([Buffer.from([18, 34, 10, 32]), Buffer.from(digest)])
    const rows = new Map()
    for (let id = 1n; id <= 405n; id++) {
      db.prepare('INSERT INTO MessageResourceInfo VALUES (1, ?, ?, 3, ?)').run(id, stamp, resource)
      rows.set(`message_0:${id}`, { localId: id, stamp, type: 3 })
    }
    let leases = 0
    const reader = { account: 'fixture', root: join(directory, 'db_storage'), open(path, query) {
      assert.equal(path, 'message/message_resource.db')
      leases++
      return query(db)
    } }
    const image = messageImageBatch(reader, directory, session)(rows)
    assert.deepEqual(image('message_0:1'), { body: PNG, mediaType: 'image/png', status: 'original' })
    assert.equal(image('message_0:405')?.status, 'original')
    assert.equal(leases, 1)
  } finally {
    db.close()
    await rm(directory, { recursive: true, force: true })
  }
})
