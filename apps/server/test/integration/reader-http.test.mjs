import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, relative, join, sep } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'
import { Worker } from 'node:worker_threads'
import { inflateRawSync, zstdCompressSync } from 'node:zlib'
import Database from 'better-sqlite3-multiple-ciphers'
import { startServer } from '../../dist/main.js'
import { ReaderState } from '../../dist/reader/reader-state.js'

const syntheticKey = '41'.repeat(32)
const group = 'test-room@chatroom'
const longText = '第一条' + '中'.repeat(96) + '🙂尾'
const owner = 'fixture-owner'
const msgTable = `Msg_${createHash('md5').update(group).digest('hex')}`
const foldedTable = `Msg_${createHash('md5').update('old@chatroom').digest('hex')}`
const secondGroup = 'other-contacts@chatroom'
const secondTable = `Msg_${createHash('md5').update(secondGroup).digest('hex')}`
const contextGroup = 'context@chatroom'
const contextTable = `Msg_${createHash('md5').update(contextGroup).digest('hex')}`
const insightGroup = 'insights@chatroom'
const insightTable = `Msg_${createHash('md5').update(insightGroup).digest('hex')}`
const serviceTable = `Msg_${createHash('md5').update('city-service').digest('hex')}`
const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+p0GAAAAAASUVORK5CYII=', 'base64')
const pictureHash = createHash('md5').update(picture).digest('hex')

function archiveEntries(file) {
  const end = file.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  let central = file.readUInt32LE(end + 16)
  const files = new Map()
  for (let index = 0; index < file.readUInt16LE(end + 10); index++) {
    const method = file.readUInt16LE(central + 10)
    const bytes = file.readUInt32LE(central + 20)
    const nameLength = file.readUInt16LE(central + 28)
    const name = file.toString('utf8', central + 46, central + 46 + nameLength)
    const local = file.readUInt32LE(central + 42)
    const start = local + 30 + file.readUInt16LE(local + 26) + file.readUInt16LE(local + 28)
    const contents = file.subarray(start, start + bytes)
    files.set(name, (method === 8 ? inflateRawSync(contents) : contents).toString('utf8'))
    central += 46 + nameLength + file.readUInt16LE(central + 30) + file.readUInt16LE(central + 32)
  }
  return files
}

function fixtureMoment(when, body, user = owner) {
  const stamp = Math.round(Date.parse(`${when}+08:00`) / 1000)
  return `<SnsDataItem><TimelineObject><username>${user}</username><createTime>${stamp}</createTime>${body}</TimelineObject></SnsDataItem>`
}

async function buildFixture(parent) {
  const root = join(parent, 'db_storage')
  const manifest = new Map()
  for (const [filename, setup] of [
    ['contact/contact.db', db => {
      db.exec(`CREATE TABLE contact (id INTEGER PRIMARY KEY, username TEXT, nick_name TEXT, remark TEXT, alias TEXT, local_type INTEGER);
        INSERT INTO contact VALUES (1, 'fixture-owner', '本机账号', '', '', 1), (2, 'fixture-member', '成员', '备注', '', 1),
        (3, '${group}', '测试群', '', '', 1), (4, 'other-contacts@chatroom', '未建会话群', '', '', 1);
        CREATE TABLE chat_room (id INTEGER PRIMARY KEY, username TEXT);
        INSERT INTO chat_room VALUES (1, '${group}');
        CREATE TABLE chatroom_member (room_id INTEGER, member_id INTEGER);
        INSERT INTO chatroom_member VALUES (1, 1), (1, 2);
        ALTER TABLE contact ADD COLUMN flag INTEGER DEFAULT 3;
        UPDATE contact SET flag = 2051 WHERE username = 'fixture-member';
        INSERT INTO contact (username, nick_name, flag) VALUES
          ('old@chatroom', '折叠群', 268435458), ('gh_author', '读书会', 2051),
          ('city-service', '市民服务', 3), ('gh_bank', '银行', 3), ('gh_3dfda90e39d6', '微信支付', 3);
        CREATE TABLE biz_info (username TEXT, type INTEGER);
        INSERT INTO biz_info VALUES ('gh_author', 0), ('city-service', 1), ('gh_bank', 1), ('gh_3dfda90e39d6', 1);`)
    }],
    ['session/session.db', db => {
      db.exec(`CREATE TABLE SessionTable (username TEXT, last_timestamp INTEGER, sort_timestamp INTEGER);
        INSERT INTO SessionTable VALUES ('${group}', 1710000003, 1710000003);
        ALTER TABLE SessionTable ADD COLUMN is_hidden INTEGER DEFAULT 0;
        ALTER TABLE SessionTable ADD COLUMN summary TEXT;
        ALTER TABLE SessionTable ADD COLUMN last_sender_display_name TEXT;
        INSERT INTO SessionTable VALUES
          ('fixture-member', 5, 5, 0, '旧消息', ''),
          ('old@chatroom', 1710000001, 9, 0, '周五见', '小林'),
          ('@placeholder_foldgroup', 1710000001, 0, 0, '群消息', ''),
          ('brandsessionholder', 1710000004, 1, 0, '读书会：新书', ''),
          ('brandservicesessionholder', 1710000006, 2, 0, '市民服务：办事指引', ''),
          ('gh_author', 4, 4, 0, '本地旧文', ''),
          ('city-service', 1710000002, 0, 0, '办事指引', ''),
          ('gh_bank', 8, 9999, 0, '通知', ''),
          ('gh_3dfda90e39d6', 6, 7, 0, '付款', ''),
          ('hidden', 1710000005, 1710000005, 1, '已隐藏', '');`)
    }],
    ...[0, 1].map(index => [`message/biz_message_${index}.db`, db => {
      db.exec(`CREATE TABLE ${serviceTable} (local_id INTEGER PRIMARY KEY, sort_seq INTEGER, create_time INTEGER,
        local_type INTEGER, message_content TEXT);
        INSERT INTO ${serviceTable} VALUES (1, 10, 1710000002, 21474836529,
          '<msg><appmsg><type>5</type><mmreader><category>
            <item><title>头条${index}</title><url>https://mp.weixin.qq.com/s/a</url></item>
            <item><title>次条</title><url>https://mp.weixin.qq.com/s/b</url></item>
          </category></mmreader></appmsg></msg>');`)
    }]),
    ['message/message_0.db', db => {
      db.exec(`CREATE TABLE Name2Id (user_name TEXT);
        INSERT INTO Name2Id VALUES ('fixture-owner'), ('fixture-member'), ('${group}');
        CREATE TABLE ${msgTable} (local_id INTEGER PRIMARY KEY, sort_seq INTEGER, create_time INTEGER,
          local_type INTEGER, message_content TEXT, real_sender_id INTEGER);`)
      const row = db.prepare(`INSERT INTO ${msgTable} VALUES (?, ?, ?, 1, ?, ?)`)
      row.run(9007199254740997n, 9007199254740998n, 1710000003, '第三条', 1)
      row.run(2, 3, 1710000002, 'fixture-member:\n第二条', 2)
      db.exec(`CREATE TABLE ${foldedTable} (local_id INTEGER PRIMARY KEY, create_time INTEGER,
        local_type INTEGER, message_content TEXT, real_sender_id INTEGER);
        INSERT INTO ${foldedTable} VALUES (1, 1710000001, 1, '并行导出样本', 1);`)
      db.exec(`CREATE TABLE ${contextTable} (local_id INTEGER PRIMARY KEY, create_time INTEGER, local_type INTEGER, message_content TEXT);
        INSERT INTO ${contextTable} VALUES (1, 100, 1, '甲'), (2, 100, 1, '${longText}'), (3, 100, 1, '丁'), (4, 101, 1, '提问之后');`)
      db.exec(`CREATE TABLE ${insightTable} (local_id INTEGER PRIMARY KEY, create_time INTEGER,
        local_type INTEGER, message_content TEXT, real_sender_id INTEGER, source TEXT);
        INSERT INTO ${insightTable} VALUES (1, 101, 1, '普通发言「小林加入群聊」', 1, ''),
        (3, 103, 10000, '测试员甲邀请小林加入群聊。', 3, ''),
        (4, 104, 21474836529, '<msg><appmsg><type>5</type><title>报名网页</title><url>https://example.invalid/events</url></appmsg></msg>', 2, '');`)
      db.prepare(`INSERT INTO ${insightTable} VALUES (2, 102, 1, ?, 2, ?)`).run(
        zstdCompressSync(Buffer.from('字'.repeat(260) + '报名')), '<msgsource><atuserlist>fixture-owner</atuserlist></msgsource>',
      )
    }],
    ['message/message_1.db', db => {
      db.exec(`CREATE TABLE Name2Id (user_name TEXT);
        INSERT INTO Name2Id VALUES ('fixture-member'), ('${group}');
        CREATE TABLE ${msgTable} (local_id INTEGER PRIMARY KEY, create_time INTEGER,
          local_type INTEGER, message_content TEXT, real_sender_id INTEGER);
        INSERT INTO ${msgTable} VALUES (1, 1, 1, '${longText}', 1);`)
      db.exec(`CREATE TABLE ${secondTable} (local_id INTEGER PRIMARY KEY, create_time INTEGER,
        local_type INTEGER, message_content TEXT, real_sender_id INTEGER)`)
      const insert = db.prepare(`INSERT INTO ${secondTable} VALUES (?, ?, 1, ?, 1)`)
      for (const size of [99, 100, 101]) insert.run(size - 98, size, '字'.repeat(size))
      db.exec(`CREATE TABLE ${contextTable} (local_id INTEGER PRIMARY KEY, create_time INTEGER, local_type INTEGER, message_content TEXT);
        INSERT INTO ${contextTable} VALUES (1, 100, 1, '乙'), (2, 100, 1, '丙'), (3, 100, 1, '戊');`)
      db.exec(`CREATE TABLE ${insightTable} (local_id INTEGER PRIMARY KEY, create_time INTEGER,
        local_type INTEGER, message_content TEXT, real_sender_id INTEGER);
        INSERT INTO ${insightTable} VALUES (1, 103, 49, '<msg><appmsg><type>62</type><title>小林拍了拍小夏</title></appmsg></msg>', 2);`)
    }],
    ['sns/sns.db', db => {
      db.exec('CREATE TABLE SnsTimeLine (tid INTEGER PRIMARY KEY, user_name TEXT, content BLOB); CREATE TABLE SnsIgnoredDataItem (tid INTEGER)')
      const insert = db.prepare('INSERT INTO SnsTimeLine VALUES (?, ?, ?)')
      insert.run(-2, owner, fixtureMoment('2026-03-05T12:00:00', `
        <contentDesc>本机查看</contentDesc><location poiName="示例位置"/>
        <ContentObject><type>1</type><mediaList><media><type>2</type><url md5="${pictureHash}">https://example.invalid/media</url>
        </media></mediaList></ContentObject>`)
        + '<LocalExtraInfo><likelist><likeuser><username>fixture-member</username></likeuser></likelist>'
        + '<commentlist><comment><username>fixture-member</username><content>评论</content></comment></commentlist></LocalExtraInfo>')
      insert.run(31, owner, Buffer.from(fixtureMoment('2026-03-02T12:00:00', '<contentDesc>旧记录</contentDesc>')))
      insert.run(40, owner, fixtureMoment('2026-03-04T12:00:00', '<contentDesc>屏蔽记录</contentDesc>'))
      insert.run(41, 'other', fixtureMoment('2026-03-04T12:00:00', '<contentDesc>其他账号</contentDesc>', 'other'))
      db.exec('INSERT INTO SnsIgnoredDataItem VALUES (40)')
    }],
  ]) {
    const path = join(root, filename)
    await mkdir(dirname(path), { recursive: true })
    const db = new Database(path)
    try {
      db.pragma("cipher = 'sqlcipher'")
      db.pragma('legacy = 4')
      db.pragma(`key = "x'${syntheticKey}'"`)
      setup(db)
    } finally {
      db.close()
    }
    manifest.set(filename, { enc_key: syntheticKey })
  }
  const manifestPath = join(parent, 'input-keys.json')
  await writeFile(manifestPath, JSON.stringify(Object.fromEntries(manifest)))
  const picturePath = join(parent, 'cache', '2026-03', 'Sns', 'Img', pictureHash.slice(0, 2), pictureHash.slice(2))
  await mkdir(dirname(picturePath), { recursive: true })
  await writeFile(picturePath, picture)
  return { manifestPath, root }
}

async function boot(directory, webDist, attempt = 0) {
  const app = await startServer({ dataDir: directory, port: 0, webDist })
  const { port, address } = app.getHttpServer().address()
  assert.equal(address, '127.0.0.1')
  const base = `http://127.0.0.1:${port}`
  try {
    await fetch(base + '/api/health')
  } catch (error) {
    await app.close()
    if (error.cause?.message === 'bad port' && attempt < 4) return boot(directory, webDist, attempt + 1)
    throw error
  }
  return { app, base }
}

function rpc(base, method, params = {}, headers = {}) {
  return fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
}

function explicitHost(target, host) {
  return new Promise((resolve, reject) => {
    const probe = request(target, { headers: { Host: host } }, response => {
      response.resume()
      resolve(response.statusCode)
    })
    probe.on('error', reject)
    probe.end()
  })
}

function runMomentWorker(workerData) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../../dist/exports/moments-export-worker.js', import.meta.url), { workerData })
    worker.on('message', event => {
      if (event.type === 'error') reject(new Error(event.message))
      if (event.type === 'complete') resolve(event)
    })
    worker.on('error', reject)
    worker.on('exit', code => { if (code) reject(new Error(`worker exited with code ${code}`)) })
  })
}

test('reads a local encrypted fixture and keeps the existing MCP contract over loopback', async t => {
  const temp = await realpath(tmpdir())
  const workspace = await mkdtemp(join(temp, 'wechat-bot-reader-'))
  assert.match(relative(temp, workspace), /^wechat-bot-reader-[a-z0-9]+$/i)
  assert.ok(!relative(temp, workspace).includes(sep))
  const webDist = join(workspace, 'web')
  await mkdir(webDist)
  await writeFile(join(webDist, 'index.html'), '<!doctype html><title>workspace fixture</title>')
  const data = join(workspace, 'data')
  const previousWechatDirectory = process.env.WECHAT_DATA_DIR
  process.env.WECHAT_DATA_DIR = join(workspace, 'empty-wechat-data')
  process.env.WECHAT_BOT_DATA_DIR = data
  let instance
  t.after(async () => {
    await instance?.app.close()
    delete process.env.WECHAT_BOT_DATA_DIR
    if (previousWechatDirectory === undefined) delete process.env.WECHAT_DATA_DIR
    else process.env.WECHAT_DATA_DIR = previousWechatDirectory
    await rm(workspace, { recursive: true, force: true })
  })
  const fixture = await buildFixture(workspace)
  instance = await boot(data, webDist)
  let base = instance.base
  assert.match(await (await fetch(`${base}/history?type=group`)).text(), /workspace fixture/)
  const location = await (await fetch(`${base}/api/workspace/location`)).json()
  assert.equal(location.server_path, fileURLToPath(new URL('../../dist/main.js', import.meta.url)))
  assert.equal(location.repository_path, dirname(dirname(location.server_path)))
  assert.equal(location.data_path, data)
  assert.equal((await fetch(`${base}/api/nonexistent`)).status, 404)
  assert.equal((await fetch(`${base}/mcp`)).status, 405)
  assert.equal(await explicitHost(`${base}/api/health`, 'outside.invalid'), 403)
  assert.equal((await rpc(base, 'ping', {}, { Origin: 'https://outside.invalid' })).status, 403)
  assert.equal((await rpc(base, 'ping', {}, { 'MCP-Protocol-Version': 'other' })).status, 400)
  assert.equal((await fetch(`${base}/mcp`, { method: 'POST', body: '{}' })).status, 415)
  assert.equal((await fetch(`${base}/mcp`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '0'.repeat(2 * 1024 * 1024 + 1),
  })).status, 413)
  const initial = await (await fetch(`${base}/api/reader/local-accounts`)).json()
  assert.deepEqual(initial.items, [])
  assert.equal(initial.key_import_supported, true)
  assert.equal((await fetch(`${base}/api/reader/local-account/check`)).status, 422)
  const selectedResponse = await fetch(`${base}/api/reader/local-account`, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ account: owner, database_path: fixture.root, key_manifest_path: fixture.manifestPath }),
  })
  const selected = await selectedResponse.json()
  assert.equal(selectedResponse.status, 200, JSON.stringify(selected))
  assert.equal(selected.keys_available, true)
  assert.equal(selected.nickname, '本机账号')
  assert.equal('key_manifest_path' in selected, false)
  await rm(fixture.manifestPath)
  await instance.app.close()
  instance = await boot(data, webDist)
  base = instance.base
  assert.equal((await (await fetch(`${base}/api/reader/local-accounts`)).json()).selected.account_ref, selected.account_ref)
  assert.equal((await fetch(`${base}/api/reader/local-account/check`)).status, 200)
  const keyRefresh = await fetch(`${base}/api/reader/local-keys/refresh`, { method: 'POST' })
  const keyState = await keyRefresh.json()
  assert.equal(keyRefresh.status, 200, JSON.stringify(keyState))
  assert.equal(keyState.scanned, false)
  assert.equal(keyState.accounts[0].missing_databases, 0)
  assert.equal(keyState.accounts[0].current_login, false)
  assert.equal((await fetch(`${base}/api/reader/local-keys/refresh?force=invalid`, { method: 'POST' })).status, 422)
  const groups = await (await fetch(`${base}/api/reader/history/conversations?kind=group&q=测试`)).json()
  assert.deepEqual(groups.items.map(row => row.id), [group])
  await t.test('account folders and members are omitted before pagination, search and contact filtering', async () => {
    const list = async view => (await fetch(`${base}/api/reader/history/conversations?view=${view}`)).json()
    const first = await list('desktop&limit=3')
    assert.equal(first.has_more, true)
    assert.equal(first.items[0].pinned, true)
    assert.deepEqual(first.items.map(x => x.name), ['备注', '测试群', '折叠的聊天'])
    assert.equal(first.items[2].summary, '群消息')
    const next = await list('desktop&offset=3')
    assert.equal(next.has_more, false)
    assert.deepEqual(next.items.map(x => x.name), ['微信支付'])
    assert.deepEqual((await list('folded')).items.map(x => x.summary), ['小林：周五见'])
    const history = base + '/api/reader/history'
    for (const view of ['official', 'service', 'other']) {
      assert.equal((await fetch(history + '/conversations?view=' + view)).status, 422)
    }
    const excluded = ['city-service', 'gh_author', 'gh_bank', 'brandsessionholder', 'brandservicesessionholder']
    for (const id of excluded) {
      assert.equal((await fetch(history + '/details?session_id=' + id)).status, 404)
      const matches = await (await fetch(history + '/conversations?q=' + id)).json()
      assert.deepEqual(matches.items, [])
    }
    const privatePage = await (await fetch(history + '/conversations?kind=private')).json()
    assert.ok(privatePage.items.some(item => item.id === 'fixture-member'))
    assert.equal(privatePage.items.some(item => excluded.includes(item.id)), false)
    const named = await (await fetch(history + '/conversations?kind=private&q=市民服务')).json()
    assert.deepEqual(named.items, [])
  })
  await t.test('business messages retain their shard cursors for direct history reads', async () => {
    const url = `${base}/api/reader/history/messages?account_ref=${selected.account_ref}&session_id=city-service&limit=1`
    const newest = await (await fetch(url)).json()
    assert.deepEqual(newest.items[0].articles.map(x => x.title), ['头条1', '次条'])
    const older = await (await fetch(url + '&cursor=' + newest.next_cursor)).json()
    assert.equal(older.items[0].messageId, 'biz_message_0:1')
    assert.equal(older.next_cursor, null)
  })
  const contactGroups = await (await fetch(`${base}/api/reader/groups?q=${encodeURIComponent('未建会话')}`)).json()
  assert.deepEqual(contactGroups.items.map(row => row.sessionId), ['other-contacts@chatroom'])
  const recent = await (await fetch(`${base}/api/reader/recent?limit=2`)).json()
  assert.deepEqual(recent.items.map(row => row.text), ['第三条', '第二条'])
  const direct = await fetch(`${base}/api/reader/history/export?${new URLSearchParams({
    session_id: group, start: '2024-03-10', end: '2024-03-10',
  })}`)
  assert.equal(direct.status, 200)
  assert.match(await direct.text(), /2024-03-10 至 2024-03-10 · 2 条[\s\S]*第二条[\s\S]*第三条/)
  const sessionMessageResponse = await fetch(`${base}/api/reader/history/messages?${new URLSearchParams({
    account_ref: selected.account_ref, session_id: group,
  })}`)
  assert.equal(sessionMessageResponse.status, 200)
  const messageTrace = sessionMessageResponse.headers.get('x-trace-id')
  const rejectedHistory = await fetch(`${base}/api/reader/history/messages?${new URLSearchParams({
    account_ref: selected.account_ref, session_id: group, cursor: 'invalid-cursor',
  })}`)
  assert.equal(rejectedHistory.status, 422)
  const failureTrace = rejectedHistory.headers.get('x-trace-id')
  assert.notEqual(failureTrace, messageTrace)
  const members = await (await fetch(`${base}/api/reader/monitored-groups/${encodeURIComponent(group)}/members`)).json()
  assert.deepEqual(new Set(members.map(row => row.id)), new Set([owner, 'fixture-member']))
  for (const protocolVersion of ['2025-11-25', '2025-06-18', '2025-03-26']) {
    const initialize = await (await rpc(base, 'initialize', { protocolVersion })).json()
    assert.equal(initialize.result.protocolVersion, protocolVersion)
  }
  const list = await (await rpc(base, 'tools/list')).json()
  assert.deepEqual(list.result.tools.map(tool => tool.name), [
    'query_group_history', 'query_group_member_history', 'query_group_message', 'query_group_context',
    'find_group_members', 'search_group_messages', 'summarize_group_messages',
    'currentUser', 'list_my_conversations', 'submit_queries', 'get_query_progress', 'get_query_result',
  ])
  for (const tool of list.result.tools.slice(0, 2)) {
    assert.equal(tool.inputSchema.properties.preview_chars.default, 100)
    assert.equal(tool.inputSchema.properties.full_text.default, false)
    assert.ok(tool.outputSchema.properties.items.items.required.includes('text_truncated'))
  }
  assert.deepEqual(list.result.tools[2].inputSchema.required, ['account_ref', 'group_id', 'message_id'])
  assert.deepEqual(list.result.tools[2].outputSchema.required, ['account_ref', 'item'])
  const query = { account_ref: selected.account_ref, group_id: group, limit: 1 }
  const local = async (name, args = {}) => (await (await rpc(base, 'tools/call', { name, arguments: args })).json()).result
  const profile = (await local('currentUser')).structuredContent
  assert.deepEqual(profile, { account_ref: selected.account_ref, nickname: selected.nickname })
  assert.equal((await local('currentUser', { account_ref: selected.account_ref })).isError, true)
  assert.equal((await local('list_my_conversations', { account_ref: 'f'.repeat(24) })).isError, true)
  const listMine = (await local('list_my_conversations', { account_ref: profile.account_ref })).structuredContent
  assert.ok(listMine.items.some(row => row.id === group))
  await t.test('offline MCP queries use the selected local account for group history and batch results', async () => {
    const account_ref = profile.account_ref
    const other = 'f'.repeat(24)
    const request = {
      account_ref, request_id: 'offline-messages',
      queries: [{ id: 'own', session_id: group, start_ms: 1710000001000, end_ms: 1710000004000 }],
    }
    for (const [name, input] of [['query_group_history', query], ['submit_queries', request]]) {
      const blocked = await local(name, { ...input, account_ref: other })
      assert.equal(blocked.isError, true)
      assert.match(blocked.content[0].text, /^409 /)
    }
    const submitted = await local('submit_queries', request)
    assert.ok(!submitted.isError, JSON.stringify(submitted))
    const batch = { account_ref, batch_id: submitted.structuredContent.batch_id }
    assert.match(batch.batch_id, /^[a-f0-9]{32}$/)
    const deadline = Date.now() + 15000
    let progress
    do {
      const state = await local('get_query_progress', batch)
      assert.ok(!state.isError, JSON.stringify(state))
      progress = state.structuredContent.progress
      if (!progress.queued && !progress.running) break
      await wait(40)
    } while (Date.now() < deadline)
    assert.equal(progress.succeeded, 1, JSON.stringify(progress))
    for (const name of ['get_query_progress', 'get_query_result']) {
      const blocked = await local(name, { ...batch, account_ref: other })
      assert.equal(blocked.isError, true)
      assert.match(blocked.content[0].text, /^409 /)
    }
    const result = await local('get_query_result', { ...batch, query_id: 'own' })
    assert.ok(!result.isError, JSON.stringify(result))
    const [own] = result.structuredContent.results
    assert.equal(own.total, 1)
    assert.deepEqual(own.items.map(item => item.text), ['第三条'])
  })
  const firstResponse = await rpc(base, 'tools/call', { name: 'query_group_history', arguments: query })
  const first = (await firstResponse.json()).result.structuredContent
  assert.equal(first.items[0].messageId, 'message_0:9007199254740997')
  assert.equal(first.items[0].direction, 'out')
  assert.equal(first.has_more, true)
  const next = (await (await rpc(base, 'tools/call', {
    name: 'query_group_history', arguments: { ...query, cursor: first.next_cursor },
  })).json()).result.structuredContent
  assert.equal(next.items[0].text, '第二条')
  const member = (await (await rpc(base, 'tools/call', {
    name: 'query_group_member_history', arguments: { ...query, member_id: 'fixture-member', limit: 50 },
  })).json()).result.structuredContent
  assert.deepEqual(member.items.map(row => row.text), ['第二条', longText.slice(0, -1)])
  assert.deepEqual(member.items.map(row => row.text_truncated), [false, true])
  await t.test('finds group members and searches decoded text and system notices with scoped cursors', async () => {
    const call = async (name, args) => (await (await rpc(base, 'tools/call', { name, arguments: args })).json()).result
    const scope = { account_ref: selected.account_ref, group_id: insightGroup }
    const found = (await call('find_group_members', { ...scope, group_id: group, query: '成员' })).structuredContent
    assert.deepEqual(found.items, [{ id: 'fixture-member', name: '成员', group_nickname: '' }])
    assert.equal(found.complete, true)
    const missingRoster = (await call('find_group_members', { ...scope, query: '小林' })).structuredContent
    assert.deepEqual([missingRoster.items, missingRoster.complete], [[], false])
    const filters = { ...scope, kinds: ['system'], keywords: ['小林'], order: 'oldest', limit: 1 }
    const first = (await call('search_group_messages', filters)).structuredContent
    assert.deepEqual(first.items.map(row => row.messageId), ['message_1:1'])
    assert.match(first.items[0].text, /拍了拍/)
    assert.equal(first.coverage.complete, false)
    assert.equal(first.coverage.stop_reason, 'page_limit')
    const next = (await call('search_group_messages', { ...filters, cursor: first.next_cursor })).structuredContent
    assert.deepEqual(next.items.map(row => row.messageId), ['message_0:3'])
    assert.equal(next.items[0].is_system_notice, true)
    const end = (await call('search_group_messages', { ...filters, cursor: next.next_cursor })).structuredContent
    assert.deepEqual(end.items, [])
    assert.equal(end.next_cursor, null)
    assert.equal(end.coverage.complete, true)
    const wrong = await call('search_group_messages', { ...filters, cursor: first.next_cursor, kinds: ['text'] })
    assert.match(wrong.content[0].text, /^409 /)
    const text = (await call('search_group_messages', { ...scope, sender: 'fixture-member',
      mentioned: owner, keywords: ['报名'], kinds: ['text'] })).structuredContent
    assert.equal(text.items[0].messageId, 'message_0:2')
    assert.ok(text.items[0].text.endsWith('报名'))
    assert.equal(text.items[0].text_truncated, true)
  })
  await t.test('counts all matches independently of the number of returned groups', async () => {
    const query = async extra => (await (await rpc(base, 'tools/call', {
      name: 'summarize_group_messages', arguments: { account_ref: selected.account_ref, group_id: insightGroup, ...extra },
    })).json()).result.structuredContent
    const total = await query({})
    assert.equal(total.total_matches, 5)
    assert.equal(total.coverage.complete, true)
    assert.equal(total.groups, undefined)
    const grouped = await query({ group_by: 'kind', limit: 1 })
    assert.equal(grouped.total_matches, 5)
    assert.equal(grouped.coverage.complete, true)
    assert.equal(grouped.has_more, true)
    assert.deepEqual(grouped.groups, [{ key: 'system', label: 'system', count: 2 }])
    const views = await query({ group_by: 'sender', kinds: ['link'], keywords: ['报名'], estimate_chars: true })
    assert.deepEqual(views.groups, [{ key: 'fixture-member', label: '成员', count: 1 }])
    assert.equal(views.total_matches, 1)
    assert.equal(views.estimate_sample_count, 1)
    assert.ok(views.estimated_body_chars > 0)
  })
  await t.test('MCP previews count Unicode code points and keep cursors independent of preview length', async () => {
    const call = async (name, args) => (await (await rpc(base, 'tools/call', { name, arguments: args })).json()).result
    const history = async options => (await call('query_group_history', { ...query, ...options })).structuredContent
    const short = await history({ preview_chars: 1 })
    assert.equal(short.items[0].text, '第')
    assert.equal(short.items[0].text_truncated, true)
    assert.equal(short.next_cursor, first.next_cursor)
    assert.deepEqual(await history({ full_text: true }), first)
    const older = await history({ cursor: short.next_cursor, full_text: true })
    assert.deepEqual(older, next)
    const oldest = await history({ cursor: older.next_cursor })
    assert.deepEqual(oldest.items[0], member.items[1])
    assert.equal(oldest.has_more, false)
    assert.equal(oldest.next_cursor, null)
    const full = (await call('query_group_member_history', {
      ...query, member_id: 'fixture-member', limit: 50, full_text: true,
    })).structuredContent
    assert.equal(full.items[1].text, longText)
    assert.equal(full.items[1].text_truncated, false)
    assert.deepEqual((await history({ cursor: older.next_cursor, preview_chars: 101 })).items[0], full.items[1])
    const direct = await (await fetch(`${base}/api/reader/history/messages?${new URLSearchParams({
      account_ref: selected.account_ref, session_id: group,
    })}`)).json()
    assert.equal(direct.items.at(-1).text, longText)
    assert.equal('text_truncated' in direct.items.at(-1), false)
  })
  await t.test('both MCP history tools preview the 99/100/101 boundary in the same order', async () => {
    for (const name of ['query_group_history', 'query_group_member_history']) {
      const queryPage = async options => {
        const args = { account_ref: selected.account_ref, group_id: secondGroup, ...options }
        if (name === 'query_group_member_history') args.member_id = 'fixture-member'
        return (await (await rpc(base, 'tools/call', { name, arguments: args })).json()).result.structuredContent
      }
      const original = await queryPage({})
      assert.deepEqual(original.items.map(row => row.text.length), [100, 100, 99])
      assert.deepEqual(original.items.map(row => row.text_truncated), [true, false, false])
      for (const [options, sizes] of [[{ preview_chars: 40 }, [40, 40, 40]], [{ full_text: true }, [101, 100, 99]]]) {
        const changed = await queryPage(options)
        assert.deepEqual(changed.items.map(row => row.messageId), original.items.map(row => row.messageId))
        assert.deepEqual(changed.items.map(row => row.text.length), sizes)
        assert.deepEqual(changed.items.map(row => row.text_truncated), sizes.map(size => size === 40))
        const one = await queryPage({ limit: 1, ...options })
        assert.equal(one.next_cursor, (await queryPage({ limit: 1 })).next_cursor)
      }
    }
  })
  await t.test('MCP expands a single message only within the selected account, group and shard', async () => {
    const scope = { account_ref: selected.account_ref, group_id: group }
    const call = async args => (await (await rpc(base, 'tools/call', {
      name: 'query_group_message', arguments: { ...scope, ...args },
    })).json()).result
    for (const item of [first.items[0], next.items[0], member.items[1]]) {
      const result = await call({ message_id: item.messageId })
      assert.deepEqual(result.structuredContent, {
        account_ref: selected.account_ref,
        item: { ...item, text: item.text_truncated ? longText : item.text, text_truncated: false },
      })
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent)
    }
    const message_id = first.items[0].messageId
    const duplicate = await call({ group_id: secondGroup, message_id: member.items[1].messageId })
    assert.equal(duplicate.structuredContent.item.text, '字'.repeat(99))
    for (const args of [{ group_id: secondGroup, message_id }, { message_id: 'message_1:2' }]) {
      assert.match((await call(args)).content[0].text, /^404 当前群未找到这条消息/)
    }
    assert.match((await call({ account_ref: 'f'.repeat(24), message_id })).content[0].text, /^409/)
    for (const args of [{}, { message_id, limit: 1 }, { message_id, group_id: 'fixture-member' },
      { message_id: '../message_0:1' }, { message_id: 'message_0:9223372036854775808' }]) {
      assert.match((await call(args)).content[0].text, /^422/)
    }
  })
  await t.test('MCP locates the quote by its group and orders same-second context across shards', async () => {
    const scope = { account_ref: selected.account_ref, group_id: contextGroup, message_id: 'message_0:2', end_ms: 101000 }
    const call = async options => (await (await rpc(base, 'tools/call', {
      name: 'query_group_context', arguments: { ...scope, ...options },
    })).json()).result
    const result = await call({})
    const { item, before, after } = result.structuredContent
    assert.equal(item.text, longText)
    assert.equal(item.text_truncated, false)
    assert.deepEqual(before.map(row => row.text), ['甲', '乙'])
    assert.deepEqual(after.map(row => row.text), ['丙', '丁', '戊'])
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent)
    const adjacent = (await call({ message_id: 'message_1:2', before: 1, after: 1 })).structuredContent
    assert.equal(adjacent.before[0].messageId, scope.message_id)
    assert.equal(adjacent.before[0].text_truncated, true)
    assert.deepEqual(adjacent.after.map(row => row.text), ['丁'])
    const oldest = (await call({ before: 100, after: 0 })).structuredContent
    assert.deepEqual(oldest.after, [])
    assert.deepEqual(oldest.before, before)
    for (const args of [{ before: 91 }, { before: -1 }, { after: 11 }, { after: null }, { end_ms: null }]) {
      assert.match((await call(args)).content[0].text, /^422/)
    }
    assert.match((await call({ account_ref: 'f'.repeat(24) })).content[0].text, /^409/)
    assert.match((await call({ group_id: secondGroup, message_id: 'message_0:4' })).content[0].text, /^404/)
    assert.match((await call({ end_ms: 100000 })).content[0].text, /^404/)
  })
  await t.test('both MCP history tools reject invalid preview options', async () => {
    for (const name of ['query_group_history', 'query_group_member_history']) {
      const args = name === 'query_group_history' ? query : { ...query, member_id: owner }
      for (const options of [{ preview_chars: 0 }, { preview_chars: 1.5 }, { preview_chars: null },
        { full_text: 'true' }, { full_text: true, preview_chars: 10 }]) {
        const { result } = await (await rpc(base, 'tools/call', { name, arguments: { ...args, ...options } })).json()
        assert.equal(result.isError, true)
        assert.match(result.content[0].text, /^422/)
        if (options.full_text === true) assert.match(result.content[0].text, /full_text.*preview_chars/)
      }
    }
  })
  const wrongCursorResponse = await rpc(base, 'tools/call', {
    name: 'query_group_history', arguments: { ...query, cursor: first.next_cursor, start_ms: 1 },
  })
  const wrongCursor = (await wrongCursorResponse.json()).result
  assert.equal(wrongCursor.isError, true)
  assert.match(wrongCursor.content[0].text, /^409/)
  const logs = `${base}/api/runtime-logs`
  const toolTrace = async response => (await (await fetch(
    `${logs}?source=business&trace_id=${response.headers.get('x-trace-id')}`
  )).json()).items
  const toolLogs = await toolTrace(firstResponse)
  assert.equal(toolLogs.filter(item => item.event.startsWith('mcp.query_group_history.')).length, 2)
  const queryLog = toolLogs.find(item => item.event === 'sql.query.request')
  assert.ok(queryLog)
  const sqlPayload = await (await fetch(`${logs}/${queryLog.id}/payload`)).json()
  assert.match(sqlPayload.text, /SELECT[\s\S]*FROM[\s\S]*参数/)
  assert.ok(!sqlPayload.text.includes(first.items[0].text))
  const resultLog = toolLogs.find(item => item.event === 'mcp.query_group_history.result')
  const logDetail = await (await fetch(`${logs}/${resultLog.id}`)).json()
  assert.equal(logDetail.repository_path, location.repository_path)
  const toolOutput = (await (await fetch(`${logs}/${resultLog.id}/payload`)).json()).text
  assert.equal(toolOutput, '返回条数\n1\n\n还有下一页\n是')
  assert.ok(!toolOutput.includes(first.items[0].text))
  const errorLog = (await toolTrace(wrongCursorResponse)).find(item => item.event === 'mcp.query_group_history.error')
  assert.equal(errorLog.failed, true)
  assert.equal(errorLog.http_status, 409)
  const days = new URLSearchParams({ account_ref: selected.account_ref, limit: '1', date: '2026-03-04' })
  const momentsResponse = await fetch(`${base}/api/reader/moments?${days}`)
  const moments = await momentsResponse.json()
  assert.equal(momentsResponse.status, 200, JSON.stringify(moments))
  assert.deepEqual(moments.items.map(item => item.id), ['-2'])
  assert.equal(moments.items[0].location, '示例位置')
  assert.deepEqual(moments.items[0].likes, ['备注'])
  assert.equal(moments.items[0].comments[0].author, '备注')
  const image = await fetch(`${base}${moments.items[0].media[0].url}`)
  assert.equal(image.headers.get('content-type'), 'image/png')
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), picture)
  days.set('cursor', moments.next_cursor)
  const momentsOlder = await (await fetch(`${base}/api/reader/moments?${days}`)).json()
  assert.deepEqual(momentsOlder.items.map(item => item.id), ['31'])
  assert.equal(momentsOlder.next_cursor, null)
  const credentials = instance.app.get(ReaderState).workerCredentials(selected.account_ref)
  const archiveInput = { ...credentials, dataDir: data, title: '测试朋友圈', scope: '全部记录' }
  const markdown = join(workspace, 'archive.md')
  const markdownResult = await runMomentWorker({
    ...archiveInput, scratch: join(workspace, 'md-scratch'), target: markdown, format: 'markdown',
  })
  assert.equal(markdownResult.count, 2)
  assert.match(await readFile(markdown, 'utf8'), /# 2026-03[\s\S]*本机查看[\s\S]*\[图片\][\s\S]*旧记录/)
  const scratch = join(workspace, 'archive-scratch')
  const zip = join(workspace, 'archive.zip')
  const zipResult = await runMomentWorker({ ...archiveInput, scratch, target: zip, format: 'html' })
  assert.equal(zipResult.count, 2)
  assert.equal(zipResult.missing_media, 0)
  const rawZip = await readFile(zip)
  assert.equal(rawZip.subarray(0, 4).toString('hex'), '504b0304')
  assert.match(rawZip.toString('latin1'), /moments-2026-001\.html/)
  const total = await readFile(join(scratch, 'total.html'), 'utf8')
  assert.match(total, /id="months"/)
  assert.match(total, /resource\/img\/[a-f0-9]{32}\.png/)
  assert.doesNotThrow(() => new Script(/<script>([\s\S]*?)<\/script>/.exec(total)[1]))
  const endpoint = base + '/api/reader/exports'
  const traceId = selectedResponse.headers.get('x-trace-id')
  assert.match(traceId, /^[a-f0-9]{32}$/)
  const events = await (await fetch(`${base}/api/runtime-logs?trace_id=${traceId}`)).json()
  const requestLog = events.items.find(item => item.event === 'http_request')
  assert.equal(requestLog.http_status, 200)
  assert.ok(requestLog.total_during_ms >= 0)

  async function exportAndDownload(kind, format, extension, scope = { range: 'all' }) {
    const response = await fetch(`${endpoint}/${kind}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account_ref: selected.account_ref, session_id: group, format, ...scope }),
    })
    let task = await response.json()
    assert.equal(response.status, 202, JSON.stringify(task))
    assert.equal(task.status, 'queued')
    const deadline = Date.now() + 8000
    do {
      await wait(30)
      task = await (await fetch(`${endpoint}/chat/${task.id}?account_ref=${selected.account_ref}`)).json()
    } while (['running', 'queued'].includes(task.status) && Date.now() < deadline)
    assert.equal(task.status, 'completed', JSON.stringify(task))
    const file = await fetch(`${endpoint}/chat/${task.id}/${extension}?account_ref=${selected.account_ref}`)
    assert.equal(file.status, 200)
    assert.match(file.headers.get('content-disposition'), /filename\*=UTF-8''/)
    return { file, task }
  }

  await t.test('V3 ranks and exports the selected local account even when desktop WeChat is offline', async annual => {
    const account_ref = selected.account_ref
    const otherAccount = 'f'.repeat(24)
    const post = (path, body, signal) => fetch(endpoint + path, {
      signal,
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account_ref, ...body }),
    })
    const queryAccount = '?account_ref=' + account_ref
    const settle = async (url, message, progress = () => {}) => {
      const stop = AbortSignal.timeout(15000)
      while (!stop.aborted) {
        const response = await fetch(endpoint + url + queryAccount, { signal: stop })
        const state = await response.json()
        progress(state)
        if (state.status === 'completed') return state
        assert.ok(['queued', 'running'].includes(state.status), message + ' ' + JSON.stringify(state))
        await wait(40)
      }
      assert.fail(message + ' took too long')
    }
    assert.equal((await post('/annual/preview', { account_ref: otherAccount, year: 2024 })).status, 409)
    const [previewResponse, resumedResponse] = await Promise.all([
      post('/annual/preview', { year: 2024 }),
      post('/annual/preview', { year: 2024 }),
    ])
    assert.equal(previewResponse.status, 202)
    const { id } = await previewResponse.json()
    assert.equal(resumedResponse.status, 202)
    assert.equal((await resumedResponse.json()).id, id)
    const preview = await settle('/annual/preview/' + id, 'Annual rank')
    assert.equal(preview.checked, preview.total)
    assert.equal(preview.session_total >= preview.sessions.length, true)
    assert.ok(preview.sessions.some(item => item.id === group && item.count > 0))
    assert.ok(preview.sessions.every((item, index, arr) => index === 0 || item.count <= arr[index - 1].count))
    const businessUrl = `${instance.base}/api/runtime-logs?source=business&event=sql.query`
    const rankSql = (await (await fetch(businessUrl + '&reference=' + id)).json()).items
    assert.ok(rankSql.some(event => event.event === 'sql.query.request' && event.job_id === id))
    assert.ok(rankSql.some(event => event.event === 'sql.query.result' && event.job_id === id))
    const mismatch = await post('/annual', { account_ref: otherAccount, preview_id: id, session_ids: [group] })
    assert.equal(mismatch.status, 409)
    const invalid = await post('/annual', { preview_id: id, session_ids: ['unlisted@chatroom'] })
    assert.equal(invalid.status, 409)
    const started = performance.now()
    const submit = await post('/annual', { preview_id: id, session_ids: [group] }, AbortSignal.timeout(5000))
    assert.equal(submit.status, 202)
    const queued = await submit.json()
    annual.diagnostic(`POST /annual accepted in ${(performance.now() - started).toFixed(1)} ms with desktop WeChat offline`)
    assert.equal(queued.status, 'queued')
    const task = await settle('/chat/' + queued.id, 'Annual export')
    assert.equal(task.kind, 'annual')
    assert.equal(task.format, 'folder')
    assert.equal(Object.hasOwn(task, 'path'), false)
    assert.equal(task.total_sessions, 1)
    assert.equal(task.processed_sessions, 1)
    assert.equal(task.count, 2)
    assert.equal(task.total_count, 2)
    assert.equal(task.annual_progress, undefined)
    const sqlEvents = (await (await fetch(businessUrl + '&reference=' + task.id)).json()).items
    const sqlResult = sqlEvents.find(item => item.event === 'sql.query.result')
    assert.ok(sqlResult?.operation_id)
    const pairedSql = (await (await fetch(businessUrl + '&reference=' + task.id + '&operation_id=' + sqlResult.operation_id)).json()).items
    assert.deepEqual(pairedSql.map(item => item.event).sort(), ['sql.query.request', 'sql.query.result'])
    const requestSql = pairedSql.find(item => item.event === 'sql.query.request')
    const requestDetail = await (await fetch(`${instance.base}/api/runtime-logs/${requestSql.id}/payload`)).json()
    assert.match(requestDetail.text, /\nSQL\n[\s\S]*?(?:SELECT|PRAGMA)\b/)
    assert.match(requestDetail.text, /绑定参数\n\[/)
    const rawSql = await (await fetch(`${instance.base}/api/runtime-logs/${sqlResult.id}/payload`)).json()
    assert.match(rawSql.text, /原始返回\n/)
    const logUrl = `${instance.base}/api/runtime-logs?reference=${task.id}`
    const logDeadline = Date.now() + 7000
    let annualSteps
    do {
      const logs = await (await fetch(logUrl)).json()
      annualSteps = logs.items
      if (annualSteps.some(item => item.stage === '发布导出文件')) break
      await wait(100)
    } while (Date.now() < logDeadline)
    for (const [stage, count] of [['圈定年度导出范围', 1], ['统计待导出消息数', 2],
      ['读取与解码年度消息', 2], ['格式化并写入年度 TXT', 2]]) {
      const step = annualSteps.find(item => item.stage === stage)
      assert.ok(step, stage)
      assert.equal(step.count, count)
      assert.equal(step.business_status, 'completed')
      assert.equal(step.trace_id, task.request_id)
      assert.ok(Number.isFinite(step.step_during_ms) && step.step_during_ms >= 0)
      assert.ok(step.total_during_ms >= step.step_during_ms)
    }
    const strategy = annualSteps.find(item => item.event === 'annual_read_strategy')
    assert.equal(strategy?.trace_id, task.request_id)
    assert.deepEqual(strategy?.annual_read, {
      sessions: 1, exact_sessions: 1, coarse_sessions: 0, mixed_sessions: 0,
      spans: 1, coarseClusters: 0, batches: 1, scanned: 2, written: 2,
    })
    const activity = annualSteps.filter(item => item.event === 'annual_export_progress')
    for (const stage of ['等待可用的读取进程', '启动年度读取进程', '查询本人发言',
      '定位对话窗口', '统计范围内的消息条数', '读取消息并写入年度 TXT', '整理年度导出文件']) {
      assert.ok(activity.some(item => item.stage === stage && item.business_status === 'running'), stage)
    }
    const windows = activity.find(item => item.stage === '定位对话窗口')
    assert.equal(windows?.count, 0)
    assert.equal(windows?.total_count, 1)
    assert.equal((await fetch(endpoint + '/chat/' + task.id + '/zip' + queryAccount)).status, 404)
    assert.equal((await fetch(endpoint + '/chat/' + task.id + '/folder' + queryAccount)).status, 403)
    const jobFolder = join(data, 'exports', task.created_at.slice(0, 10).replaceAll('-', '') + '-' + task.id)
    assert.deepEqual(await readdir(jobFolder), ['wechat-annual'])
    const folder = join(jobFolder, 'wechat-annual')
    const files = await readdir(folder)
    assert.equal(files.length, 2)
    const text = files.find(name => name !== '导出索引.txt')
    assert.match(text, /^C[\da-f]{14}-群聊-.*\.txt$/)
    assert.match(await readFile(join(folder, text), 'utf8'), /第二条[\s\S]*第三条/)
    const annualIndex = await readFile(join(folder, '导出索引.txt'), 'utf8')
    assert.ok(annualIndex.includes(text))
    assert.match(annualIndex, /以每条本人发言为锚点/)

    const otherRange = await post('/annual', { preview_id: id, session_ids: [group], year: 2023 })
    assert.equal(otherRange.status, 202)
    const older = await settle('/chat/' + (await otherRange.json()).id, 'Annual export in a different range')
    assert.equal(older.scope, '北京时间 2023-01-01 至 2023-12-31')
    assert.equal(older.count, 0)
    const olderFolder = join(data, 'exports', older.created_at.slice(0, 10).replaceAll('-', '') + '-' + older.id, 'wechat-annual')
    assert.deepEqual(await readdir(olderFolder), ['导出索引.txt'])
    const olderIndex = await readFile(join(olderFolder, '导出索引.txt'), 'utf8')
    assert.match(olderIndex, /会话排序范围[^\n]*2024-01-01 至 2024-12-31/)
    assert.match(olderIndex, /所选时段没有可确认的本人发言/)

    const multiple = await post('/annual', { preview_id: id, session_ids: [group, 'old@chatroom'] })
    assert.equal(multiple.status, 202)
    const parallelStates = []
    const parallel = await settle('/chat/' + (await multiple.json()).id, 'Parallel annual export', state => parallelStates.push(state))
    assert.equal(parallel.count, 3)
    assert.equal(parallel.total_count, 3)
    assert.equal(parallel.total_sessions, 2)
    assert.equal(parallel.processed_sessions, 2)
    assert.ok(parallelStates.some(state => state.annual_progress?.active_sessions === 2))
    assert.ok(parallelStates.every((state, i) => i === 0 || state.count >= parallelStates[i - 1].count))
    const parallelFolder = join(data, 'exports', parallel.created_at.slice(0, 10).replaceAll('-', '') + '-' + parallel.id, 'wechat-annual')
    const parallelNames = await readdir(parallelFolder)
    assert.equal(parallelNames.length, 3)
    const foldedFile = parallelNames.find(name => name.endsWith('-折叠群.txt'))
    assert.ok(foldedFile)
    assert.match(await readFile(join(parallelFolder, foldedFile), 'utf8'), /并行导出样本/)
  })

  const textExport = await exportAndDownload('chat', 'txt', 'txt')
  assert.equal(textExport.task.count, 3)
  assert.equal(textExport.task.total_count, 3)
  assert.match(await textExport.file.text(), /第一条[\s\S]*第二条[\s\S]*第三条/)
  const zipExport = await exportAndDownload('chat', 'html', 'zip')
  const chatZip = Buffer.from(await zipExport.file.arrayBuffer())
  assert.equal(chatZip.subarray(0, 4).toString('hex'), '504b0304')
  const chapters = archiveEntries(chatZip)
  assert.match(chapters.get('index.html'), /0001\.html#latest.*直达最新消息/)
  assert.match(chapters.get('index.html'), /1970-01-01","0002\.html"/)
  assert.match(chapters.get('0001.html'), /href="0002\.html">上一卷/)
  assert.match(chapters.get('0002.html'), /href="0001\.html">下一卷/)
  const momentExport = await exportAndDownload('moments', 'markdown', 'md')
  assert.equal(momentExport.task.count, 2)
  assert.equal(momentExport.task.download_name, '本机账号-朋友圈记录-2026-03-02~2026-03-05-共2条.md')
  assert.equal(decodeURIComponent(momentExport.file.headers.get('content-disposition').split("''")[1]), momentExport.task.download_name)
  assert.match(await momentExport.file.text(), /# 2026-03/)
  const momentArchive = await exportAndDownload('moments', 'html', 'zip', { range: 'custom', start: '2026-02-28', end: '2026-03-03' })
  assert.equal(momentArchive.task.download_name, '本机账号-朋友圈记录-2026-02-28~2026-03-03-共1条.zip')
  assert.equal(decodeURIComponent(momentArchive.file.headers.get('content-disposition').split("''")[1]), momentArchive.task.download_name)
  assert.equal(Buffer.from(await momentArchive.file.arrayBuffer()).subarray(0, 4).toString('hex'), '504b0304')
  const rosterScope = new URLSearchParams({ account_ref: selected.account_ref })
  const submitRoster = groupId => fetch(endpoint + '/roster', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account_ref: selected.account_ref, ...(groupId ? { group_id: groupId } : {}) }),
  })
  const savedRosters = []
  for (const groupId of [undefined, group]) {
    const response = await submitRoster(groupId)
    const job = await response.json()
    assert.equal(response.status, 201, JSON.stringify(job))
    assert.equal(job.status, 'completed')
    assert.equal(job.kind, 'roster')
    assert.equal(job.count, groupId ? 2 : 1)
    assert.match(job.download_name, groupId ? /测试群.*成员导出-共2人.*\.csv$/ : /联系人-共1人.*\.csv$/)
    const file = await fetch(`${endpoint}/chat/${job.id}/csv?${rosterScope}`)
    assert.equal(file.status, 200)
    const browserScope = new URLSearchParams(rosterScope)
    if (groupId) browserScope.set('group_id', groupId)
    const browserExport = await fetch(`${endpoint}/${groupId ? 'group-members' : 'contacts'}?${browserScope}`)
    assert.equal(browserExport.status, 200)
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), Buffer.from(await browserExport.arrayBuffer()))
    assert.equal((await fetch(`${endpoint}/chat/${job.id}/txt?${rosterScope}`)).status, 404)
    const otherAccount = new URLSearchParams({ account_ref: 'f'.repeat(24) })
    assert.equal((await fetch(`${endpoint}/chat/${job.id}/csv?${otherAccount}`)).status, 409)
    savedRosters.push(job.id)
  }
  assert.equal((await submitRoster('not-a-group')).status, 422)
  await instance.app.close()
  instance = await boot(data, webDist)
  const restoredExports = await (await fetch(`${instance.base}/api/reader/exports/chat?${rosterScope}`)).json()
  for (const id of savedRosters) assert.ok(restoredExports.some(job => job.id === id && job.status === 'completed'))
  assert.equal(restoredExports.find(job => job.id === momentExport.task.id)?.download_name, momentExport.task.download_name)
  const historyLogs = await (await fetch(`${instance.base}/api/runtime-logs?trace_id=${messageTrace}`)).json()
  assert.deepEqual(historyLogs.items.filter(item => item.step).map(item => item.step).sort(),
    ['account_source', 'media', 'message_query', 'sender_profiles', 'shard_query_decode'])
  assert.ok(historyLogs.items.filter(item => item.step).every(item => item.total_during_ms >= item.step_during_ms))
  const failureLogs = await (await fetch(`${instance.base}/api/runtime-logs?trace_id=${failureTrace}`)).json()
  const queryFailure = failureLogs.items.find(item => item.step === 'message_query')
  assert.equal(queryFailure.business_status, 'failed')
  assert.equal(queryFailure.error_type, 'ReaderError')
  assert.equal(failureLogs.items.find(item => item.event === 'http_error').http_status, 422)
  assert.equal(failureLogs.items.find(item => item.event === 'http_request').http_status, 422)
  const momentsLogs = await (await fetch(`${instance.base}/api/runtime-logs?trace_id=${momentsResponse.headers.get('x-trace-id')}`)).json()
  assert.ok(momentsLogs.items.some(item => item.step === 'moments_query' && item.count === 1))
  assert.ok(momentsLogs.items.some(item => item.step === 'moments_render' && item.count === 1))
  const exportLogs = await (await fetch(`${instance.base}/api/runtime-logs?reference=${textExport.task.id}`)).json()
  assert.deepEqual(exportLogs.items.filter(item => item.event === 'export_job').map(item => item.business_status), ['completed', 'running', 'queued'])
  assert.ok(exportLogs.items.every(item => item.trace_id === textExport.task.request_id))
  const exportSteps = exportLogs.items.filter(item => item.event === 'export_step')
  assert.ok(exportSteps.some(item => item.stage === '查询与解码消息批次' && item.count === 3))
  assert.ok(exportSteps.some(item => item.stage === '合并文本文件'))
  assert.ok(exportSteps.some(item => item.stage === '发布导出文件'))
  assert.ok(exportSteps.every(item => item.step_during_ms >= 0 && item.total_during_ms >= item.step_during_ms))
  const archiveLogs = await (await fetch(`${instance.base}/api/runtime-logs?reference=${zipExport.task.id}`)).json()
  assert.ok(archiveLogs.items.some(item => item.stage === '压缩 HTML 归档' && item.trace_id === zipExport.task.request_id))
})
