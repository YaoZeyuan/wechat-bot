import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createAutomationDatabase, inheritedSettings } from '../../dist/automation/automation-config.js'
import { startServer } from '../../dist/main.js'

test('a fresh automation database keeps rules separate from group enrollment across restarts', t => {
  const folder = mkdtempDisposableSync(join(tmpdir(), 'automation-db-'))
  t.after(() => folder.remove())
  const group = '1234567890@chatroom'
  createAutomationDatabase(folder.path)(db => {
    assert.equal(inheritedSettings(db, group, 'activity_stats').enabled, false)
    db.prepare('INSERT INTO rules VALUES (?, ?, ?)').run(group, '测试', JSON.stringify({ enabled: true, handler: 'open_baidu' }))
    db.prepare('INSERT INTO plugin_defaults VALUES (?, ?)').run('activity_stats', JSON.stringify({ enabled: true }))
    db.prepare('INSERT INTO group_plugin_settings VALUES (?, ?, ?)').run(group, 'activity_stats', JSON.stringify({ enabled: false }))
  })
  createAutomationDatabase(folder.path)(db => {
    assert.deepEqual(db.prepare('SELECT * FROM monitored_groups').all(), [])
    assert.equal(db.prepare('SELECT keyword FROM rules WHERE group_id=?').get(group).keyword, '测试')
    assert.equal(inheritedSettings(db, group, 'activity_stats').enabled, false)
    assert.equal(inheritedSettings(db, 'other@chatroom', 'activity_stats').enabled, true)
  })
})

test('automation settings persist models, robot identity, rules and per-group overrides', async t => {
  const folder = mkdtempDisposableSync(join(tmpdir(), 'automation-http-'))
  let app
  t.after(async () => {
    await app?.close()
    folder.remove()
  })
  app = await startServer({ dataDir: folder.path, port: 0 })
  const base = `http://127.0.0.1:${app.getHttpServer().address().port}/api`
  const group = '1234567890@chatroom'
  const query = new URLSearchParams({ group_id: group, keyword: '测试' })
  const groupPath = '/reader/monitored-groups/' + encodeURIComponent(group)
  const request = async (path, method = 'GET', body, status = 200) => {
    const result = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const json = await result.json()
    assert.equal(result.status, status, JSON.stringify(json))
    return json
  }
  const initial = await request('/config')
  assert.equal(initial.dry_run, true)
  assert.equal((await request('/config', 'PATCH', { default_target: '普通目标' })).config.default_target, '普通目标')
  assert.equal((await request('/config')).default_target, '普通目标')
  await request('/config', 'PATCH', { step_delay: 'abc' }, 422)

  const ai = await request('/reader/global-ai')
  assert.equal(ai.has_api_key, false)
  const dummyKey = 'fixture-test-key'
  const savedModel = { provider: 'compatible', model: 'fixture-model', base_url: 'https://fixture.invalid/v1',
    summary_prompt: '请整理', timeout_seconds: 10, thinking: null, api_key: dummyKey }
  const updated = await request('/reader/global-ai', 'PUT', savedModel)
  assert.equal(updated.has_api_key, true)
  assert.equal('api_key' in updated, false)
  const later = await request('/reader/global-ai', 'PUT', { ...savedModel, model: 'fixture-model-2', api_key: '' })
  assert.equal(later.has_api_key, true)
  await request('/reader/global-ai', 'PUT', { ...savedModel, base_url: 'http://fixture.invalid/' }, 422)
  assert.equal((await request('/reader/trial-ai')).has_api_key, false)
  const trial = await request('/reader/trial-ai', 'PUT', { ...savedModel, model: 'trial', thinking: 'enabled' })
  assert.equal(trial.thinking, null)
  assert.equal('api_key' in trial, false)
  assert.deepEqual(await request('/reader/trial-ai'), trial)
  assert.deepEqual(await request('/reader/global-ai'), later)
  const database = createAutomationDatabase(folder.path)
  database(db => {
    const row = db.prepare("SELECT settings FROM model_connections WHERE purpose='default'").get()
    assert.equal(JSON.parse(row.settings).api_key, dummyKey)
  })
  assert.equal((await request('/reader/robot-account')).wxid, '')
  assert.equal((await request('/reader/robot-account', 'PUT', { wxid: ' fixture-robot ' })).wxid, 'fixture-robot')
  assert.equal((await request('/reader/robot-account')).wxid, 'fixture-robot')

  assert.deepEqual(await request('/reader/monitored-groups'), [])
  await request('/reader/monitored-groups', 'PUT', { group_id: group, name: '示例群', enabled: true })
  assert.equal((await request('/reader/monitored-groups'))[0].name, '示例群')
  const defaultIntro = { enabled: true, global_enabled: true, assistant_name: '助手', intro_reply: '初始介绍' }
  await request('/reader/plugins/self_intro', 'PUT', defaultIntro)
  const selfIntro = async () => (await request(groupPath + '/plugins')).find(plugin => plugin.id === 'self_intro')
  assert.equal((await selfIntro()).intro_reply, '初始介绍')
  await request(groupPath + '/plugins/self_intro', 'PUT', { enabled: true, assistant_name: '@助手', intro_reply: '错误' }, 422)
  await request(groupPath + '/plugins/self_intro', 'PUT', { enabled: true })
  await request('/reader/plugins/self_intro', 'PUT', { ...defaultIntro, intro_reply: '更新的默认介绍' })
  assert.equal((await selfIntro()).intro_reply, '更新的默认介绍')
  await request(groupPath + '/plugins/self_intro', 'PUT', { enabled: true, assistant_name: '群助手', intro_reply: '群介绍' })
  await request('/reader/plugins/self_intro', 'PUT', defaultIntro)
  assert.equal((await selfIntro()).intro_reply, '群介绍')

  const routes = await request(groupPath + '/plugins/ai_chat/routes')
  assert.equal(routes.length, 2)
  assert.equal(routes[0].has_api_key, false)
  const first = routes[0]
  assert.equal((await request(groupPath + '/plugins/ai_chat/routes/' + first.id, 'PUT', {
    base_url: first.base_url, model: first.model, prefixes: ['新触发词'], strip_prefixes: [],
    timeout_seconds: first.timeout_seconds,
  }))[0].prefixes[0], '新触发词')

  const rule = { group_id: group, keyword: '测试', handler: 'open_baidu', enabled: true, url: null }
  await request('/reader/rules', 'PUT', rule)
  assert.deepEqual((await request('/reader/rules')).items, [rule])
  assert.equal((await request('/reader/rules/preview', 'POST', { rule, text: ' 测试 ' })).matched, true)
  await request('/reader/rules', 'DELETE', undefined, 422)
  await request('/reader/rules?' + query, 'DELETE')
  assert.deepEqual((await request('/reader/rules')).items, [])
  await request('/reader/rules', 'PUT', rule)
  database(db => {
    const insert = db.prepare('INSERT INTO reader_cursors VALUES (?, ?)')
    insert.run('account1:' + group, 'first')
    insert.run('account2:' + group, 'second')
    insert.run('account1:other@chatroom', 'other')
  })
  await request(groupPath, 'DELETE')
  assert.deepEqual((await request('/reader/rules')).items, [])
  assert.deepEqual(await request('/reader/monitored-groups'), [])
  database(db => {
    const cursors = db.prepare('SELECT message_id FROM reader_cursors').all()
    assert.deepEqual(cursors.map(row => row.message_id), ['other'])
  })
  await request('/reader/monitored-groups', 'PUT', { group_id: group, name: '示例群', enabled: true })
  assert.equal((await selfIntro()).intro_reply, '初始介绍')
  assert.deepEqual(await request(groupPath + '/plugins/ai_chat/routes'), routes)
})
