import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3-multiple-ciphers'
import { startServer } from '../../dist/main.js'
import { RuntimeLogService } from '../../dist/observability/runtime-logs.js'

test('Node plugin preview follows the workbench REST contract and protects attachment scope', async t => {
  const prefix = fileURLToPath(new URL('../../../../debug/plugin-http-fixture-', import.meta.url))
  mkdirSync(dirname(prefix), { recursive: true })
  const folder = mkdtempDisposableSync(prefix)
  let app
  t.after(async () => {
    await app?.close()
    folder.remove()
  })
  const source = join(folder.path, 'db_storage')
  const profile = join(folder.path, 'app-data')
  const keys = join(folder.path, 'keys.json')
  const id = 'fixture-owner'
  const group = '1234567890@chatroom'
  const key = '12'.repeat(32)
  const manifest = {}
  for (const [filename, schema] of [
    ['contact/contact.db', `CREATE TABLE contact (username TEXT, nick_name TEXT);
      INSERT INTO contact VALUES ('fixture-owner', '演示账号')`],
    ['session/session.db', 'CREATE TABLE SessionTable (username TEXT)'],
  ]) {
    const path = join(source, filename)
    mkdirSync(dirname(path), { recursive: true })
    const db = new Database(path)
    try {
      db.pragma("cipher = 'sqlcipher'")
      db.pragma('legacy = 4')
      db.pragma(`key = "x'${key}'"`)
      db.exec(schema)
    } finally {
      db.close()
    }
    manifest[filename] = { enc_key: key }
  }
  writeFileSync(keys, JSON.stringify(manifest))
  app = await startServer({ dataDir: profile, port: 0 })
  const base = `http://127.0.0.1:${app.getHttpServer().address().port}`
  const request = (path, method, data) => fetch(base + '/api/reader/' + path, {
    method, headers: { 'Content-Type': 'application/json' },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  })
  const selected = await request('local-account', 'PUT',
    { account: id, database_path: source, key_manifest_path: keys })
  const selection = await selected.json()
  assert.equal(selected.status, 200, JSON.stringify(selection))
  const account = selection.account_ref
  const listingQuery = new URLSearchParams({ account_ref: account, group_id: group })

  const initial = await request(`user-plugins?${listingQuery}`, 'GET')
  assert.equal(initial.status, 200)
  const plugins = await initial.json()
  assert.equal(plugins.items.find(row => row.id === 'example_receipt').runtime, 'node')
  assert.deepEqual(plugins.issues, [])

  const privateSetting = 'plugin-settings-secret-synthetic'
  const saved = await request(`user-plugins/example_receipt?${listingQuery}`, 'PUT',
    { enabled: true, settings: { heading: '安装版回执', private_setting: privateSetting } })
  assert.equal(saved.status, 200)
  assert.ok((await saved.json()).enabled)

  const previewPath = `user-plugins/example_receipt/preview?group_id=${encodeURIComponent(group)}`
  const preview = { account_ref: account, text: '生成回执', preview_id: randomUUID() }
  const response = await request(previewPath, 'POST', preview)
  const result = await response.json()
  assert.equal(response.status, 200, JSON.stringify(result))
  assert.deepEqual(result.operations.map(task => task.type), ['text', 'file'])
  assert.equal(result.operations[0].text, '安装版回执已生成。')
  const replay = await request(previewPath, 'POST', preview)
  assert.deepEqual(await replay.json(), result)

  const resource = `user-plugins/preview-runs/${result.run_id}/`
  const filePath = result.operations[1].attachment.path.split('/').map(encodeURIComponent).join('/')
  const file = await request(`${resource}${filePath}?account_ref=${account}`, 'GET')
  assert.equal(file.status, 200)
  assert.match(file.headers.get('content-disposition') ?? '', /^attachment;/)
  assert.match(await file.text(), /^安装版回执/)
  assert.equal((await request(`${resource}result.json?account_ref=${account}`, 'GET')).status, 404)
  assert.equal((await request(`${resource}${filePath}?account_ref=${'0'.repeat(24)}`, 'GET')).status, 409)

  const trace = response.headers.get('x-trace-id')
  const logs = `${base}/api/runtime-logs`
  const logResponse = await fetch(`${logs}?source=business&trace_id=${trace}`)
  assert.equal(logResponse.status, 200)
  const { items } = await logResponse.json()
  assert.equal(items.length, 2)
  const requestEvent = items.find(item => item.event === 'user_plugin.preview.request')
  const resultEvent = items.find(item => item.event === 'user_plugin.preview.result')
  assert.equal(requestEvent.job_id, result.run_id)
  assert.equal(resultEvent.job_id, result.run_id)
  const payload = async event => (await (await fetch(`${logs}/${event.id}/payload`)).json()).text
  const input = await payload(requestEvent)
  assert.match(input, /模拟消息\n生成回执/)
  const output = await payload(resultEvent)
  assert.match(output, /安装版回执已生成。/)
  assert.match(output, /生成 2 项操作/)
  for (const text of [input, output]) {
    assert.ok(!text.includes(result.operations[1].attachment.path))
    assert.ok(!text.includes(privateSetting))
  }
  await app.get(RuntimeLogService).writer.close()
  const persisted = readFileSync(join(profile, 'logs', 'server.log'), 'utf8')
  assert.match(persisted, /user_plugin\.preview/)
  assert.doesNotMatch(persisted, /安装版回执|生成回执|plugin-settings-secret-synthetic/)
})
