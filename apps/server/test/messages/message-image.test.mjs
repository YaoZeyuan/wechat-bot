import assert from 'node:assert/strict'
import { createCipheriv, createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3-multiple-ciphers'
import { deriveImageKeys } from '../../dist/messages/image-keys.js'
import { decodeImage, messageImageBatch, readMessageImage } from '../../dist/messages/message-image.js'
import { rasterDimensions } from '../../dist/messages/raster-dimensions.js'
import { decodeWxgfImage } from '../../dist/messages/wxgf-image.js'
import { describeCdnResource } from '../../dist/moments/moments-cdn.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mNgAAMAAAwAAWgmWQ0AAAAASUVORK5CYII=', 'base64')

test('only serves recognized complete image buffers', () => {
  assert.deepEqual(decodeImage(PNG), { body: PNG, mediaType: 'image/png' })
  assert.equal(decodeImage(PNG.subarray(0, -2)), undefined)
  assert.equal(decodeImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), undefined)
})

function encodeV2(aes, xor) {
  const prefix = Buffer.from([7, 8, 86, 50, 8, 7, 0, 0, 0, 0, 0, 0, 0, 0, 0])
  const headSize = 22
  const tailSize = 8
  prefix.writeUInt32LE(headSize, 6)
  prefix.writeUInt32LE(tailSize, 10)
  const cipher = createCipheriv('aes-128-ecb', aes, null)
  return Buffer.concat([
    prefix, cipher.update(PNG.subarray(0, headSize)), cipher.final(),
    PNG.subarray(headSize, -tailSize), PNG.subarray(-tailSize).map(byte => byte ^ xor),
  ])
}

test('decodes an existing V2 image with a supplied local AES and XOR key', () => {
  const aes = Buffer.alloc(16, 7)
  const xor = 0x76
  const encoded = encodeV2(aes, xor)
  assert.equal(decodeImage(encoded), undefined)
  assert.deepEqual(decodeImage(encoded, { aes, xor }), { body: PNG, mediaType: 'image/png' })
})

test('the chat image endpoint reader prefers a decryptable original to a plain preview', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wechat-bot-chat-image-'))
  const db = new Database(':memory:')
  const previousEnvironment = { APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA }
  try {
    process.env.APPDATA = join(directory, 'profile')
    delete process.env.LOCALAPPDATA
    const account = 'fixture'
    const code = 2345
    const { image_aes_key: aes, image_xor_key: xor } = deriveImageKeys(code, account)
    const kvcomm = join(process.env.APPDATA, 'Tencent', 'xwechat', 'kvcomm')
    await mkdir(kvcomm, { recursive: true })
    await writeFile(join(kvcomm, `key_${code}_fixture.statistic`), '')
    const session = 'fixture@chatroom'
    const hash = createHash('md5').update(session).digest('hex')
    const digest = createHash('md5').update(PNG).digest('hex')
    const folder = join(directory, 'msg', 'attach', hash, '2026-04', 'Img')
    await mkdir(folder, { recursive: true })
    const original = join(folder, `${digest}_h.dat`)
    const preview = join(folder, `${digest}.dat`)
    await writeFile(original, encodeV2(Buffer.from(aes, 'ascii'), xor))
    await writeFile(preview, PNG)
    await writeFile(join(folder, `${digest}_t.dat`), PNG)

    const stamp = Date.parse('2026-04-01T00:05:00+08:00') / 1000
    db.exec(`CREATE TABLE Msg_${hash} (local_id INTEGER, local_type INTEGER, create_time INTEGER, message_content TEXT)`)
    db.prepare(`INSERT INTO Msg_${hash} VALUES (1, 3, ?, ?)`).run(stamp, `<img md5="${digest}"/>`)
    const reader = { account, root: join(directory, 'db_storage'), ownerUsername: () => account, open(path, query) {
      assert.equal(path, 'message/message_0.db')
      return query(db)
    } }
    const read = () => readMessageImage(reader, join(directory, 'data'), session, 'message_0:1', 3)
    assert.deepEqual(read(), { body: PNG, mediaType: 'image/png', status: 'original' })
    await rm(original)
    assert.equal(read()?.status, 'preview')
    await rm(preview)
    assert.equal(read()?.status, 'thumbnail')
  } finally {
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    db.close()
    await rm(directory, { recursive: true, force: true })
  }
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

async function putImage(path, data = PNG) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, data)
}

test('restores local video, webpage, and larger Bubble preview candidates', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wechat-bot-archive-previews-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const session = 'local-previews@chatroom'
  const hash = createHash('md5').update(session).digest('hex')
  const digest = createHash('md5').update(PNG).digest('hex')
  const stamp = BigInt(Date.parse('2026-04-01T00:05:00+08:00') / 1000)
  const attach = join(directory, 'msg', 'attach', hash, '2026-04', 'Img')
  await putImage(join(directory, 'msg', 'video', '202604', digest + '_thumb.jpg'))
  await putImage(join(attach, '2_' + stamp + '_t.dat'))
  await putImage(join(directory, 'cache', '2026-04', 'Message', hash, 'Thumb', '4_' + stamp + '_thumb.jpg'))
  await putImage(join(attach, digest + '_t.dat'))
  // Only the size metadata is relevant to which of the existing copies wins.
  const larger = Buffer.from(PNG)
  larger.writeUInt32BE(20, 16)
  larger.writeUInt32BE(10, 20)
  await putImage(join(directory, 'cache', '2026-04', 'Message', hash, 'Bubble', digest + '_b.dat'), larger)
  const read = messageImageBatch({ account: 'fixture', root: join(directory, 'db_storage'), open() { throw Error('no index') } }, directory, session)(new Map([
    ['message_0:1', { localId: 1n, stamp, type: 43, content: '<msg><videomsg><md5>' + digest + '</md5></videomsg></msg>' }],
    ['message_0:2', { localId: 2n, stamp, type: 49, content: '<msg><appmsg><type>5</type></appmsg></msg>' }],
    ['message_0:3', { localId: 3n, stamp, type: 3, content: '<img md5="' + digest + '" />' }],
    ['message_0:4', { localId: 4n, stamp, type: 49, content: '<appmsg><type>5</type><url>https://mp.weixin.qq.com/s/test</url></appmsg>' }],
  ]))
  assert.deepEqual(read('message_0:1'), { body: PNG, mediaType: 'image/png', status: 'thumbnail' })
  assert.deepEqual(read('message_0:2'), { body: PNG, mediaType: 'image/png', status: 'thumbnail' })
  assert.deepEqual(read('message_0:3'), { body: larger, mediaType: 'image/png', status: 'preview' })
  assert.deepEqual(read('message_0:4'), { body: PNG, mediaType: 'image/png', status: 'thumbnail' })
})

test('HTML batch reuses validated CDN cache by original message URL or digest, isolated by account', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wechat-bot-archive-cdn-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const accountRef = '1'.repeat(24)
  const cache = join(directory, 'wechat-cdn-images', accountRef)
  const digest = createHash('md5').update(PNG).digest('hex')
  const url = 'https://mmbiz.qpic.cn/fixture?mode=1'
  const resource = describeCdnResource({ url })
  await putImage(join(cache, 'blobs', digest + '.img'))
  await putImage(join(cache, 'thumb', resource.identity + '.ref'), digest)
  const stamp = BigInt(Date.parse('2026-04-01T00:05:00+08:00') / 1000)
  const fixture = { account: 'fixture', root: join(directory, 'db_storage'), open() { throw Error('no index') } }
  const rows = new Map([
    ['message_0:1', { localId: 1n, stamp, type: 3, content: '<img cdnthumbmd5="' + digest + '" />' }],
    ['message_0:2', { localId: 2n, stamp, type: 49, content: '<appmsg><thumburl>' + url + '</thumburl></appmsg>' }],
  ])
  const readFor = ref => messageImageBatch({ ...fixture, accountRef: ref }, directory, 'fixtures@chatroom')(rows)
  assert.deepEqual(readFor(accountRef)('message_0:1')?.body, PNG)
  assert.deepEqual(readFor(accountRef)('message_0:2')?.body, PNG)
  assert.equal(readFor('2'.repeat(24))('message_0:2'), undefined)
})

const HEVC = Buffer.from(
  'AAAAAUABDAH//wFgAAADAJAAAAMAAAMAHpWYCQAAAAFCAQEBYAAAAwCQAAADAAADAB6gUghZZWa5MrwFoCAAAAMAIAAAAwAhAAAAAUQBwXPQiQAAASgBrxOA9SSj/+SVH/2F54eu576BYppw',
  'base64',
)

function wxgf(width, height, hevc = HEVC) {
  const header = Buffer.alloc(19)
  header.write('wxgf')
  header[4] = 19
  header.writeUInt16BE(2, 5)
  header.writeUInt16BE(width, 7)
  header.writeUInt16BE(height, 9)
  return Buffer.concat([header, hevc])
}

test('validates WXGF still-image dimensions and partitions before invoking the decoder', () => {
  const rejected = () => assert.fail('invalid WXGF must not invoke the decoder')
  for (const data of [wxgf(0, 31), wxgf(16000, 16000), wxgf(40, 31, Buffer.concat([HEVC, HEVC]))]) {
    // Production decoders throw on failure. Count calls separately because the adapter catches those errors.
    let called = 0
    assert.equal(decodeWxgfImage(data, () => { called++; return rejected() }), undefined)
    assert.equal(called, 0)
  }
  const sample = wxgf(41, 31)
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  assert.deepEqual(decodeWxgfImage(sample, (frame, width, height) => {
    assert.deepEqual(frame, HEVC.subarray(1))
    assert.deepEqual([width, height], [41, 31])
    return jpeg
  }), jpeg)
  assert.deepEqual(decodeWxgfImage(sample, rejected), jpeg)
})

const hasDecoder = process.platform === 'win32' && process.arch === 'x64' || !!process.env.WECHAT_BOT_FFMPEG
test('converts a real WXGF frame to JPEG with the installed FFmpeg', { skip: !hasDecoder }, () => {
  const sample = wxgf(40, 31)
  const image = decodeImage(sample)
  assert.equal(image?.mediaType, 'image/jpeg')
  assert.ok(image?.body.length > 128)
  assert.deepEqual(rasterDimensions(image.body, image.mediaType), [40, 31])
})
