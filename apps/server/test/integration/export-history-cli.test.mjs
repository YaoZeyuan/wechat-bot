import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import Database from 'better-sqlite3-multiple-ciphers'
import { exportGroupText } from '../../dist/exports/export-history-cli.js'
import { ReaderState } from '../../dist/reader/reader-state.js'
import { closeAllMessageConnections } from '../../dist/reader/sqlcipher-reader.js'

const run = promisify(execFile)
const group = '9000@chatroom'
const key = 'db'.repeat(32)
const textCli = fileURLToPath(new URL('../../dist/exports/export-history-cli.js', import.meta.url))
const trialCli = fileURLToPath(new URL('../../dist/reports/trial-preview-cli.js', import.meta.url))

function fixture(t) {
  const prefix = fileURLToPath(new URL('../../../../debug/export-history-fixture-', import.meta.url))
  mkdirSync(dirname(prefix), { recursive: true })
  const folder = mkdtempDisposableSync(prefix)
  t.after(() => {
    closeAllMessageConnections()
    folder.remove()
  })
  return folder.path
}

function messageFixture(path, account, dataDir) {
  const table = 'Msg_' + createHash('md5').update(group).digest('hex')
  const keys = {}
  const commands = {
    'contact/contact.db': `CREATE TABLE contact (id INTEGER PRIMARY KEY, username TEXT, nick_name TEXT, remark TEXT);
      INSERT INTO contact VALUES (1, '${account}', '测试用户', ''), (2, 'sample-member', '群成员', ''),
      (3, '${group}', '重名群', ''), (4, '9001@chatroom', '重名群', '');`,
    'session/session.db': `CREATE TABLE SessionTable (username TEXT, last_timestamp INTEGER);
      INSERT INTO SessionTable VALUES ('${group}', 1710000253);`,
    'message/message_0.db': `CREATE TABLE Name2Id (user_name TEXT);
      INSERT INTO Name2Id VALUES ('${account}'), ('sample-member');
      CREATE TABLE ${table} (local_id INTEGER PRIMARY KEY, sort_seq INTEGER, create_time INTEGER,
        local_type INTEGER, message_content TEXT, real_sender_id INTEGER, source TEXT);
      WITH RECURSIVE messages(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM messages WHERE i<253)
        INSERT INTO ${table} SELECT i, i, 1710000000+i, CASE WHEN i=253 THEN 3 ELSE 1 END,
          'sample-member:' || char(10) || '测试文本 ' || i, 2, NULL FROM messages;`,
  }
  for (const [filename, setup] of Object.entries(commands)) {
    const database = join(path, filename)
    mkdirSync(dirname(database), { recursive: true })
    const db = new Database(database)
    try {
      db.pragma("cipher = 'sqlcipher'")
      db.pragma('legacy = 4')
      db.pragma(`key = "x'${key}'"`)
      db.exec(setup)
    } finally {
      db.close()
    }
    keys[filename] = { enc_key: key }
  }
  const manifest = join(dirname(path), 'keys.json')
  writeFileSync(manifest, JSON.stringify(keys))
  const state = new ReaderState({ dataDir, port: 0 })
  state.select({ account, database_path: path, key_manifest_path: manifest })
}

test('JSONL command matches an exact group, pages text in descending order and opens a registered offline snapshot', async t => {
  const root = fixture(t)
  const dataDir = join(root, 'data')
  const path = join(root, 'live', 'db_storage')
  const account = 'fixture-owner'
  messageFixture(path, account, dataDir)
  closeAllMessageConnections()
  const profileFile = join(dataDir, 'reader-accounts.json')
  const profile = readFileSync(profileFile)
  const options = { cwd: dirname(textCli), env: { ...process.env, WECHAT_BOT_DATA_DIR: dataDir, INIT_CWD: root } }
  await assert.rejects(run(process.execPath, [textCli, '--group', '重名群', '--output', 'ambiguous.jsonl'], options),
    { stderr: /未找到唯一/ })
  const standard = await run(process.execPath, [textCli, '--group', group, '--output', 'selected.jsonl'], options)
  assert.match(standard.stdout, /252 条/)
  const output = readFileSync(join(root, 'selected.jsonl'), 'utf8')
  const records = output.trimEnd().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(records.map(record => record.text), Array.from({ length: 252 }, (_, index) => '测试文本 ' + (252 - index)))
  assert.ok(records.every(record => record.kind === 'text'))
  cpSync(path, join(root, 'snapshot', 'db_storage'), { recursive: true })
  await run(process.execPath, [textCli, '--snapshot', 'snapshot', '--account', account,
    '--group', group, '--output', 'snapshot.jsonl'], options)
  assert.equal(readFileSync(join(root, 'snapshot.jsonl'), 'utf8'), output)
  assert.deepEqual(readFileSync(profileFile), profile)
  await assert.rejects(run(process.execPath, [textCli, '--group', group, '--output', 'selected.jsonl'], options),
    { stderr: /输出文件已存在/ })
  assert.equal(readFileSync(join(root, 'selected.jsonl'), 'utf8'), output)
})

test('a concurrent output reservation and an empty export leave no partial results', t => {
  const root = fixture(t)
  const output = join(root, 'held.jsonl')
  const reader = {
    contactGroups: () => ({ items: [{ displayName: '示例群', sessionId: group }] }),
    history() {
      writeFileSync(output, '另一个任务的内容')
      return { items: [{ kind: 'text', text: '当前任务的内容' }], has_more: false }
    },
  }
  assert.throws(() => exportGroupText(reader, '示例群', output), /输出文件已存在/)
  assert.equal(readFileSync(output, 'utf8'), '另一个任务的内容')
  assert.throws(() => exportGroupText({ ...reader, history: () => ({ items: [{ kind: 'image' }], has_more: false }) },
    '示例群', join(root, 'empty.jsonl')), /未找到该群的文本消息/)
  assert.deepEqual(readdirSync(root), ['held.jsonl'])
})

test('trial preview command renders an offline sample and validates the legacy flags', async t => {
  const root = fixture(t)
  const options = { env: { ...process.env, WECHAT_BOT_DATA_DIR: root } }
  const result = await run(process.execPath, [trialCli, '--sample'], options)
  assert.match(result.stdout, /index\.html/)
  const html = readFileSync(join(root, 'chat-trial-preview', 'index.html'), 'utf8')
  assert.match(html, /示例法官|示例书记官/)
  assert.match(html, /李四/)
  const outcome = JSON.parse(readFileSync(join(root, 'chat-trial-preview', 'index.json'), 'utf8'))
  assert.equal(outcome.complete, true)
  assert.equal(outcome.warnings.length, 1)
  await assert.rejects(run(process.execPath, [trialCli, '--sample', '--group', group], options), { stderr: /只能选择一个/ })
  await assert.rejects(run(process.execPath, [trialCli, '--sample', '--hours', '99'], options), { stderr: /1 到 24/ })
})
