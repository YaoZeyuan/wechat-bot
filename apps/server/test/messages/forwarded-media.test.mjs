import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3-multiple-ciphers'
import { decodeMessage } from '../../dist/messages/message-content.js'
import { exportForwardedMedia, ForwardedImageController, linkForwardedMedia } from '../../dist/messages/forwarded-media.js'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mNgAAMAAAwAAWgmWQ0AAAAASUVORK5CYII=', 'base64')
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')
const accountRef = 'a'.repeat(24)
const session = 'test-room@chatroom'
const hash = createHash('md5').update(session).digest('hex')
const serverId = '9223372036854775806'
const packed = token => Buffer.concat([Buffer.from([8, 2, 16, 87, 74, 18, 10, 16]), Buffer.from(token)])
const outer = 'abcdef0123456789'
const inner = '0123456789abcdef'
const photo = id => '<dataitem datatype="2" dataid="' + id + '"><datadesc>[图片]</datadesc></dataitem>'
const record = content => '<recordinfo><datalist>' + content + '</datalist></recordinfo>'
const wrap = entries => '<msg><appmsg><type>19</type><recorditem>' + record(entries) + '</recorditem></appmsg></msg>'
const text = '<dataitem datatype="1"><datadesc>开场白</datadesc></dataitem>'
const nested = '<dataitem datatype="17"><recordxml>' + record(text + photo('inner')) +
  '</recordxml><fromnewmsgid>' + serverId + '</fromnewmsgid></dataitem>'
const xml = wrap(nested + photo('outer') + photo('missing'))
const stamp = Date.parse('2026-12-01T00:01:00+08:00')

test('转发照片未缓存时，原消息和文件标识须同时匹配才可补图', async t => {
  const staging = mkdtempDisposableSync(join(tmpdir(), 'wechat-bot-original-photo-'))
  const db = new Database(':memory:')
  t.after(() => { db.close(); staging.remove() })
  const fileId = 'ab'.repeat(97)
  const digest = createHash('md5').update(png).digest('hex')
  const from = id => '<dataitem datatype="2"><group><fileid>' + id + '</fileid></group>'
    + '<fromnewmsgid>' + serverId + '</fromnewmsgid></dataitem>'
  const message = { timestampMs: stamp, ...decodeMessage(wrap(from(fileId) + from('cd'.repeat(97))), null, 49n, null) }
  db.exec('CREATE TABLE Msg_' + hash + ' (local_id INTEGER PRIMARY KEY, local_type INTEGER, create_time INTEGER, message_content TEXT)')
  db.prepare('INSERT INTO Msg_' + hash + ' VALUES (1,3,?,?)').run(stamp / 1000 + 1,
    '<msg><img cdnmidimgurl="' + fileId + '" md5="' + digest + '"/></msg>')
  const folder = join(staging.path, 'msg', 'attach', hash, '2026-12', 'Img')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, digest + '_h.dat'), png)
  const reader = {
    root: staging.path, account: 'fixture', accountRef,
    open(name, query) { assert.equal(name, 'message/message_0.db'); return query(db) },
    localMessageId(room, id) {
      assert.equal(room, session)
      assert.equal(id, serverId)
      return 'message_0:1'
    },
  }
  const missing = await exportForwardedMedia(reader, message, async (kind, body) => {
    assert.deepEqual(body, png)
    return 'resource/' + kind + '/photo.png'
  }, staging.path, session, undefined)
  assert.equal(missing, 1)
  assert.equal(message.forwarded[0].image_url, 'resource/img/photo.png')
  assert.equal(message.forwarded[1].image_url, undefined)
  assert.ok(!JSON.stringify(message).includes(fileId))
})

test('文章封面只取同一会话且原文地址一致的分享，嵌套复用，缺少封面不计入缺图', async t => {
  const staging = mkdtempDisposableSync(join(tmpdir(), 'wechat-bot-article-'))
  const db = new Database(':memory:')
  t.after(() => { db.close(); staging.remove() })
  db.exec('CREATE TABLE Msg_' + hash + ' (local_id INTEGER PRIMARY KEY, local_type INTEGER, create_time INTEGER, message_content TEXT)')
  const insert = db.prepare('INSERT INTO Msg_' + hash + ' VALUES (?,49,?,?)')
  const url = 'https://mp.weixin.qq.com/s/reading'
  const link = destination => `<dataitem datatype="5"><datatitle>读书分享</datatitle><streamweburl>${destination}</streamweburl>
    <fromnewmsgid>${serverId}</fromnewmsgid></dataitem>`
  const entries = link(url) + '<dataitem datatype="17"><recordxml>' + record(link(url)) + '</recordxml></dataitem>' + link(url + '2')
  insert.run(1, stamp / 1000, 'sender:\n<msg><appmsg><type>5</type><url>' + url + '</url></appmsg></msg>')
  insert.run(2, stamp / 1000, wrap(entries))
  const folder = join(staging.path, 'cache', '2026-12', 'Message', hash, 'Thumb')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, '1_' + stamp / 1000 + '_thumb.jpg'), png)
  let lookups = 0
  const reader = {
    root: staging.path, account: 'fixture', accountRef,
    open(name, query) { assert.equal(name, 'message/message_0.db'); return query(db) },
    localMessageId(room, id) {
      assert.equal(room, session)
      assert.equal(id, serverId)
      lookups++
      return 'message_0:1'
    },
  }
  const message = { timestampMs: stamp, ...decodeMessage(wrap(entries), null, 49n, null) }
  const query = { account_ref: accountRef, session_id: session, message_id: 'message_0:2' }
  linkForwardedMedia(message.forwarded, new URLSearchParams(query))
  const [first, inner, wrong] = message.forwarded
  const controller = new ForwardedImageController({ selected: () => reader }, { dataDir: staging.path })
  const preview = entry => {
    let result
    const params = new URL(entry.cover_url, 'http://localhost').searchParams
    controller.image(Object.fromEntries(params), { set() { return this }, send(body) { result = body } })
    return result
  }
  assert.equal(first.image_url, undefined)
  assert.match(inner.forwarded[0].cover_url, /item=1\.0$/)
  assert.deepEqual(preview(first), png)
  assert.deepEqual(preview(inner.forwarded[0]), png)
  assert.throws(() => preview(wrong), { status: 404 })
  lookups = 0
  const missing = await exportForwardedMedia(reader, message, async (kind, body) => {
    assert.equal(kind, 'img')
    assert.deepEqual(body, png)
    return 'resource/img/cover.png'
  }, staging.path, session, undefined)
  assert.equal(lookups, 1)
  assert.equal(missing, 0)
  assert.equal(first.cover_url, 'resource/img/cover.png')
  assert.equal(inner.forwarded[0].cover_url, first.cover_url)
  assert.equal(wrong.cover_url, undefined)
  assert.doesNotMatch(JSON.stringify(message), /\/api\/|9223372036854775806/)
})

test('转发详情与离线导出按原序号选图，子记录按原消息定位，禁止错图和路径穿越', async t => {
  const staging = mkdtempDisposableSync(join(tmpdir(), 'wechat-bot-forwarded-'))
  const db = new Database(':memory:')
  t.after(() => { db.close(); staging.remove() })
  db.exec('CREATE TABLE Msg_' + hash + ' (local_id INTEGER PRIMARY KEY, local_type INTEGER, create_time INTEGER, message_content TEXT, packed_info_data BLOB)')
  const insert = db.prepare('INSERT INTO Msg_' + hash + ' VALUES (?,49,?,?,?)')
  insert.run(1, stamp / 1000, wrap(text + photo('inner')), packed(inner))
  insert.run(2, stamp / 1000, 'sender:\n' + xml, packed(outer))
  function save(token, file, data) {
    const folder = join(staging.path, 'msg', 'attach', hash, '2026-12', 'Rec', token, 'Img')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, file), data)
  }
  save(inner, '1_t', gif)
  save(outer, '1', png)
  save(outer, '1_t', gif)
  const reader = {
    root: staging.path, account: 'fixture', accountRef,
    open(name, query) { assert.equal(name, 'message/message_0.db'); return query(db) },
    localMessageId(room, id) {
      assert.equal(room, session)
      assert.equal(id, serverId)
      return 'message_0:1'
    },
  }
  const controller = new ForwardedImageController({ selected(ref) {
    if (ref !== accountRef) throw Object.assign(new Error('account changed'), { status: 409 })
    return reader
  } }, { dataDir: staging.path })
  const query = { account_ref: accountRef, session_id: session, message_id: 'message_0:2' }
  const preview = args => {
    let result
    controller.image(args, { set() { return this }, send(body) { result = body } })
    return result
  }
  const message = { timestampMs: stamp, ...decodeMessage(xml, null, 49n, null) }
  linkForwardedMedia(message.forwarded, new URLSearchParams(query))
  const get = entry => preview(Object.fromEntries(new URL(entry.image_url, 'http://localhost').searchParams))
  assert.deepEqual(get(message.forwarded[1]), png)
  assert.deepEqual(get(message.forwarded[0].forwarded[1]), gif)
  assert.throws(() => preview({ ...query, item: '2' }), { status: 404 })
  assert.throws(() => preview({ ...query, item: '0.0' }), { status: 404 })
  assert.throws(() => preview({ ...query, item: '../1' }), { status: 422 })
  assert.throws(() => preview({ ...query, account_ref: 'b'.repeat(24), item: '1' }), { status: 409 })
  const added = []
  const missing = await exportForwardedMedia(reader, message, async (folder, body, mime) => {
    added.push(body)
    return 'resource/' + folder + '/' + mime.split('/')[1]
  }, staging.path, session, packed(outer))
  assert.equal(missing, 1)
  assert.deepEqual(added, [gif, png])
  assert.equal(message.forwarded[0].forwarded[1].image_url, 'resource/img/gif')
  assert.equal(message.forwarded[1].image_url, 'resource/img/png')
  assert.doesNotMatch(JSON.stringify(message), /\/api\/|abcdef0123456789|9223372036854775806/)
  db.prepare('UPDATE Msg_' + hash + ' SET message_content=? WHERE local_id=1').run(wrap(text + photo('unrelated')))
  assert.throws(() => preview({ ...query, item: '0.1' }), { status: 404 })
})
