// Run: node apps/web/tests/global-settings.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const vue = require('vue')
const { renderToString } = require('vue/server-renderer')
const { parse } = require('vue/compiler-sfc')

function mountSetup(file, bindings, api, props = {}) {
  const source = fs.readFileSync(path.join(__dirname, '../src', file), 'utf8')
  const { scriptSetup } = parse(source).descriptor
  const script = ts.transpileModule(scriptSetup.content, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const route = vue.reactive({ query: {} })
  const dialogs = []
  const hooks = {}
  const modules = {
    vue: { ...vue, onMounted() {}, onUnmounted() {} },
    './api': { api },
    './GlobalAiConfig.vue': {},
    '@arco-design/web-vue/es/icon': {},
    '@arco-design/web-vue': { Modal: { confirm: dialog => dialogs.push(dialog) }, Message: { info() {} } },
    'vue-router': {
      useRoute: () => route, useRouter: () => ({}),
      onBeforeRouteLeave: fn => { hooks.leave = fn }, onBeforeRouteUpdate: fn => { hooks.update = fn },
    },
  }
  const scope = vue.effectScope()
  const run = new Function('require', 'exports', 'defineProps', 'defineEmits',
    script + '\nreturn {' + bindings.join(',') + '}')
  const vm = scope.run(() => run(id => {
    assert.ok(id in modules, 'Unexpected dependency ' + id)
    return modules[id]
  }, {}, () => props, () => () => {}))
  return { vm, route, dialogs, hooks, stop: () => scope.stop() }
}

for (const trial of [false, true]) {
  test((trial ? 'trial' : 'global') + ' model edits preserve the key and a failed save retains the draft', async t => {
    let stored = { model: 'model-a', has_api_key: true, api_key: 'fixture-original' }
    const writes = []
    const api = {
      [trial ? 'trialAi' : 'globalAi']: async () => ({ ...stored }),
      [trial ? 'saveTrialAi' : 'saveGlobalAi']: async fields => {
        writes.push(fields)
        if (writes.length === 1) throw new Error('fixture write error')
        stored = { ...stored, ...fields, api_key: fields.api_key || stored.api_key }
        return { ...stored }
      },
    }
    const { vm, stop } = mountSetup('GlobalAiConfig.vue',
      ['load', 'save', 'dirty', 'settings', 'showKey', 'apiKey', 'error', 'saved'], api, { trial })
    t.after(stop)
    await vm.load()
    assert.equal(vm.showKey.value, false)
    assert.equal(vm.dirty.value, false)
    vm.settings.value.model = 'model-b'
    await vm.save()
    assert.equal(vm.dirty.value, true)
    assert.equal(vm.settings.value.model, 'model-b')
    assert.match(vm.error.value, /fixture write error/)
    await vm.save()
    assert.equal(writes[1].api_key, '')
    assert.equal(stored.api_key, 'fixture-original')
    assert.equal(vm.dirty.value, false)
    vm.apiKey.value = 'fixture-new'
    await vm.save()
    assert.equal(stored.api_key, 'fixture-new')
    assert.equal(vm.saved.value, true)
  })
}

test('a new model connection can save other settings before the model and key have been chosen', async t => {
  let stored = { provider: 'compatible', model: '', api_key: '', has_api_key: false,
    base_url: 'https://example.invalid', thinking: null, timeout_seconds: 60, summary_prompt: '合成提示词' }
  const { vm, stop } = mountSetup('GlobalAiConfig.vue',
    ['load', 'save', 'dirty', 'settings', 'showKey', 'apiKey', 'error', 'saved', 'loading', 'saving'], {
      globalAi: async () => ({ ...stored }),
      saveGlobalAi: async fields => { stored = { ...stored, ...fields }; return { ...stored } },
    })
  t.after(stop)
  await vm.load()
  vm.settings.value.timeout_seconds = 0.5
  const source = fs.readFileSync(path.join(__dirname, '../src/GlobalAiConfig.vue'), 'utf8')
  const app = vue.createSSRApp({ setup: () => ({ ...vm, trial: false }),
    render: vue.compile(parse(source).descriptor.template.content) })
  app.component('a-button', { render: () => vue.h('button') })
  app.component('TroubleshootingLink', { render: () => vue.h('a') })
  const inputs = (await renderToString(app)).match(/<input\b[^>]*>/g)
  assert.equal(inputs.length, 4)
  const modelInput = inputs.find(input => input.includes('maxlength="256"'))
  const keyInput = inputs.find(input => input.includes('type="password"'))
  assert.ok(modelInput && keyInput)
  assert.doesNotMatch(modelInput, /\brequired\b/)
  assert.doesNotMatch(keyInput, /\brequired\b/)
  assert.match(inputs.find(input => input.includes('type="number"')), /step="any"/)
  await vm.save()
  assert.equal(stored.model, '')
  assert.equal(stored.api_key, '')
  assert.equal(stored.timeout_seconds, 0.5)
  assert.equal(vm.saved.value, true)
})

test('catalog search and canceled navigation preserve both plugin and model drafts; failed saves can be retried', async t => {
  const plugins = ['chat_trial', 'chat_summary'].map(id => ({
    id, name: id, description: '', capability: '', global_enabled: true, default_enabled: true,
  }))
  let reads = 0
  let rejectSave
  const api = {
    pluginCatalog: async () => { reads++; return plugins },
    savePluginDefaults: () => new Promise((_, reject) => { rejectSave = reject }),
  }
  const { vm, hooks, dialogs, stop } = mountSetup('PluginCatalog.vue',
    ['load', 'active', 'draft', 'dirty', 'filtered', 'search', 'save', 'saved', 'saveError', 'modelDirty'], api)
  t.after(stop)
  await vm.load()
  vm.draft.value.global_enabled = false
  vm.search.value = 'summary'
  assert.equal(vm.filtered.value.length, 1)
  assert.equal(vm.active.value.id, 'chat_trial')
  await vm.load()
  assert.equal(reads, 1)
  const guard = hooks.update({ query: { plugin: 'chat_summary' } }, { query: {} })
  dialogs.shift().onCancel()
  assert.equal(await guard, false)
  const pending = vm.save()
  assert.equal(await hooks.leave(), false)
  rejectSave(new Error('fixture write error'))
  await pending
  assert.equal(vm.dirty.value, true)
  assert.match(vm.saveError.value, /fixture write error/)
  api.savePluginDefaults = async (id, fields) => ({ ...plugins[0], global_enabled: fields.global_enabled })
  await vm.save()
  assert.equal(vm.dirty.value, false)
  assert.equal(vm.saved.value, true)
  assert.equal(await hooks.leave(), true)
  vm.modelDirty.value = true
  const leaving = hooks.leave()
  dialogs.shift().onOk()
  assert.equal(await leaving, true)
})

test('a delayed catalog refresh cannot replace plugin defaults or unmount a newly edited trial connection', async t => {
  const plugin = { id: 'chat_trial', global_enabled: true }
  const api = { pluginCatalog: async () => [plugin] }
  const { vm, stop } = mountSetup('PluginCatalog.vue', ['load', 'active', 'draft', 'modelDirty'], api)
  t.after(stop)
  await vm.load()
  let finishRead
  api.pluginCatalog = () => new Promise(resolve => { finishRead = resolve })

  const defaultsRefresh = vm.load()
  vm.draft.value.global_enabled = false
  finishRead([{ ...plugin }])
  await defaultsRefresh
  assert.equal(vm.draft.value.global_enabled, false)

  vm.draft.value.global_enabled = true
  const connectionRefresh = vm.load()
  vm.modelDirty.value = true
  finishRead([{ id: 'chat_summary' }, { ...plugin }])
  await connectionRefresh
  assert.equal(vm.active.value.id, 'chat_trial')
  assert.equal(vm.modelDirty.value, true)
})

test('slower contact lookups cannot replace newer results or erase the selected robot identity', async t => {
  const pending = new Map()
  const api = {
    robotAccount: async () => ({ wxid: 'fixture-robot' }),
    robotContacts: q => new Promise((resolve, reject) => pending.set(q, { resolve, reject })),
    saveRobotAccount: async wxid => ({ wxid }),
  }
  const { vm, stop } = mountSetup('RobotAccount.vue',
    ['load', 'search', 'contacts', 'searchError', 'wxid', 'save', 'dirty'], api)
  t.after(stop)
  await vm.load()
  const robot = { id: 'fixture-robot', nickname: '机器人', remark: '' }
  pending.get(robot.id).resolve([robot])
  await vue.nextTick()
  const earlier = vm.search('earlier')
  const latest = vm.search('latest')
  const other = { id: 'fixture-member', remark: '测试号', nickname: '' }
  pending.get('latest').resolve([other])
  await latest
  pending.get('earlier').reject(new Error('stale fixture response'))
  await earlier
  assert.equal(vm.searchError.value, '')
  assert.deepEqual(vm.contacts.value, [robot, other])
  vm.wxid.value = other.id
  assert.equal(vm.dirty.value, true)
  await vm.save()
  assert.equal(vm.dirty.value, false)
})
