import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { startServer } from '../../dist/main.js'

test('automation settings retain the old SQLite schema, group inheritance and local contract', async t => {
  const prefix = fileURLToPath(new URL('../../../../debug/automation-http-fixture-', import.meta.url))
  mkdirSync(dirname(prefix), { recursive: true })
  const folder = mkdtempDisposableSync(prefix)
  mkdirSync(join(folder.path, 'local-data'))
  writeFileSync(join(folder.path, 'local-data', 'group-plugins.json'), JSON.stringify({
    _robot_wxid: 'fixture-legacy-owner',
  }))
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
  const db = new DatabaseSync(join(folder.path, 'automation.db'))
  try {
    const row = db.prepare("SELECT settings FROM model_connections WHERE purpose='default'").get()
    assert.equal(JSON.parse(row.settings).api_key, dummyKey)
  } finally {
    db.close()
  }
  assert.equal((await request('/reader/robot-account')).wxid, 'fixture-legacy-owner')
  const [backup] = readdirSync(join(folder.path, 'config-backups'))
  assert.match(backup, /^before-workspace_config_v1-/)
  assert.ok(readdirSync(join(folder.path, 'config-backups', backup)).includes('automation.db'))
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
  await request(groupPath, 'DELETE')
  assert.deepEqual((await request('/reader/rules')).items, [])
  assert.deepEqual(await request('/reader/monitored-groups'), [])
})
