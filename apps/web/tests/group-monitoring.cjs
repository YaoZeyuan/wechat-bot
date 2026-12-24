// Run: node apps/web/tests/group-monitoring.cjs
// Executes the real Vue setup scripts with local API, dialog, router and timer
// fixtures. No backend, browser storage, WeChat process or device is accessed.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { test } = require('node:test')
const ts = require('typescript')
const vue = require('vue')
const compiler = require('vue/compiler-sfc')

function setupFactory(file, exports) {
  const component = compiler.parse(fs.readFileSync(path.resolve(__dirname, '../src', file), 'utf8'))
  assert.deepEqual(component.errors, [])
  assert.deepEqual(compiler.compileTemplate({ source: component.descriptor.template.content,
    filename: file, id: 'group-regression', compilerOptions: { expressionPlugins: ['typescript'] } }).errors, [])
  const script = ts.transpileModule(component.descriptor.scriptSetup.content,
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  return new Function('require', 'exports', 'defineProps', 'withDefaults', 'defineEmits', 'window', 'document',
    script + '\nreturn {' + exports.join(',') + '};')
}
const monitorSetup = setupFactory('GroupMonitoring.vue', ['refresh', 'changeMonitoring', 'interval', 'intervalDirty',
  'confirmedInterval', 'status', 'state', 'busy', 'allowLeave', 'beforeUnload'])
const groupSetup = setupFactory('ReaderRules.vue', ['toggleGroup', 'notice', 'monitored', 'monitoring', 'plugins', 'togglePlugin'])
const stopped = { enabled: false, running: false, error: null, last_success_at: null, interval_seconds: 5 }
function deferred() {
  let resolve
  const promise = new Promise(yes => { resolve = yes })
  return { promise, resolve }
}
async function settle() {
  for (let step = 0; step < 4; step++) { await vue.nextTick(); await new Promise(resolve => setImmediate(resolve)) }
}
function harness(factory, options = {}) {
  const hooks = { leave: [], update: [], unmount: [] }
  const dialogs = [], notices = [], calls = []
  let backend = { ...stopped }
  const api = {
    readerStatus: async () => options.read ? options.read() : { ...backend },
    senderStatus: async () => ({ connected: false }),
    setReaderStatus: async (enabled, interval_seconds) => {
      calls.push({ enabled, interval_seconds })
      if (options.save) return options.save(enabled, interval_seconds)
      backend = { ...backend, enabled, last_success_at: null,
        interval_seconds: interval_seconds ?? backend.interval_seconds }
      return { ...backend }
    },
    monitoredGroups: async () => [{ group_id: 'fixture-group', name: 'Fixture group', enabled: false }],
    groupPlugins: async () => options.plugins ?? [],
    saveGroupPlugin: async (group, id, enabled) => {
      calls.push({ group, id, enabled })
      return { ...options.plugins.find(plugin => plugin.id === id), enabled }
    },
    saveMonitoredGroup: async group => ({ ...group }),
  }
  const scope = vue.effectScope()
  const vm = scope.run(() => factory(name => {
    if (name === 'vue') return { ...vue, onMounted: () => {}, onUnmounted: fn => hooks.unmount.push(fn) }
    if (name === 'vue-router') return {
      useRoute: () => vue.reactive({ path: '/group', query: { group: 'fixture-group' } }),
      onBeforeRouteLeave: fn => hooks.leave.push(fn), onBeforeRouteUpdate: fn => hooks.update.push(fn),
    }
    if (name === './api') return { api }
    if (name === '@arco-design/web-vue') return { Modal: { confirm: value => dialogs.push(value) }, Message: { info: value => notices.push(value) } }
    if (name.endsWith('.vue')) return {}
    throw new Error('Unexpected setup dependency: ' + name)
  }, {}, () => ({ controls: true, enabledCount: 1, ...options.props }), (props, defaults) => ({ ...defaults, ...props }), () => () => {},
  { setInterval: () => 0, clearInterval: () => {}, addEventListener: () => {}, removeEventListener: () => {} },
  { hidden: false, addEventListener: () => {}, removeEventListener: () => {} }))
  return { vm, hooks, dialogs, notices, calls, close() { hooks.unmount.forEach(fn => fn()); scope.stop() } }
}

test('failed status polling and recovery preserve the unsaved interval against an independent confirmed baseline', async t => {
  let reading = { ...stopped }
  const app = harness(monitorSetup, { read: () => { if (reading instanceof Error) throw reading; return reading } })
  t.after(() => app.close())
  await app.vm.refresh()
  app.vm.interval.value = 17
  reading = new Error('fixture offline')
  await app.vm.refresh()
  assert.equal(app.vm.status.value, undefined)
  assert.equal(app.vm.state.value.label, '状态暂不可确认')
  assert.equal(app.vm.intervalDirty.value, true)
  assert.equal(app.vm.confirmedInterval.value, 5)
  reading = { ...stopped, interval_seconds: 8 }
  await app.vm.refresh()
  assert.equal(app.vm.interval.value, 17)
  assert.equal(app.vm.confirmedInterval.value, 8)
  assert.equal(app.vm.intervalDirty.value, true)
})

test('starting and stopping monitoring preserve an edited interval; saving it clears the dirty state', async t => {
  const app = harness(monitorSetup)
  t.after(() => app.close())
  await app.vm.refresh()
  app.vm.interval.value = 12
  await app.vm.changeMonitoring()
  assert.equal(app.vm.state.value.label, '等待本次读取')
  assert.equal(app.vm.interval.value, 12)
  assert.equal(app.vm.intervalDirty.value, true)
  await app.vm.changeMonitoring()
  assert.equal(app.vm.state.value.label, '监听已停止')
  assert.equal(app.vm.interval.value, 12)
  await app.vm.changeMonitoring(true)
  assert.deepEqual(app.calls, [
    { enabled: true, interval_seconds: undefined }, { enabled: false, interval_seconds: undefined },
    { enabled: false, interval_seconds: 12 },
  ])
  assert.equal(app.vm.confirmedInterval.value, 12)
  assert.equal(app.vm.intervalDirty.value, false)
})

test('unsaved interval guards route leave, in-place route changes and refresh; discard permits navigation', async t => {
  const app = harness(monitorSetup)
  t.after(() => app.close())
  await app.vm.refresh()
  assert.equal(await app.hooks.leave[0](), true)
  app.vm.interval.value = 11
  const cancelled = app.hooks.leave[0]()
  app.dialogs.shift().onCancel()
  assert.equal(await cancelled, false)
  assert.equal(app.vm.interval.value, 11)
  let prevented = false
  const event = { preventDefault: () => { prevented = true }, returnValue: undefined }
  app.vm.beforeUnload(event)
  assert.equal(prevented, true)
  assert.equal(event.returnValue, '')
  const discarded = app.hooks.update[0]()
  app.dialogs.shift().onOk()
  assert.equal(await discarded, true)
})

test('a pending submission blocks navigation until the response confirms the saved interval', async t => {
  const pending = deferred()
  const app = harness(monitorSetup, { save: () => pending.promise })
  t.after(() => app.close())
  await app.vm.refresh()
  app.vm.interval.value = 9
  const saving = app.vm.changeMonitoring(true)
  assert.equal(await app.hooks.leave[0](), false)
  assert.match(app.notices[0], /正在提交/)
  let prevented = false
  app.vm.beforeUnload({ preventDefault: () => { prevented = true } })
  assert.equal(prevented, true)
  pending.resolve({ ...stopped, interval_seconds: 9 })
  await saving
  assert.equal(app.vm.busy.value, false)
  assert.equal(await app.hooks.leave[0](), true)
  assert.equal(app.vm.intervalDirty.value, false)
})

test('monitoring status distinguishes stopped, stopping, waiting, healthy and failed reads', async t => {
  let reading = { ...stopped }
  const app = harness(monitorSetup, { read: () => reading })
  t.after(() => app.close())
  const cases = [
    [stopped, '监听已停止'], [{ ...stopped, running: true }, '正在停止'],
    [{ ...stopped, enabled: true }, '等待本次读取'],
    [{ ...stopped, enabled: true, last_success_at: '2026-12-01T00:00:00Z' }, '最近读取正常'],
    [{ ...stopped, enabled: true, error: 'fixture failed' }, '读取异常'],
  ]
  for (const [value, label] of cases) { reading = value; await app.vm.refresh(); assert.equal(app.vm.state.value.label, label) }
})

test('enabling a group reports enabled, stopped and unknown global monitoring without equating unknown with stopped', async t => {
  for (const [status, expected] of [
    [{ ...stopped, enabled: true }, /将参与全局监听/], [stopped, /尚未启动/], [undefined, /状态暂不可确认/],
  ]) {
    const app = harness(groupSetup)
    t.after(() => app.close())
    await settle()
    app.vm.monitoring.value = status
    await app.vm.toggleGroup()
    assert.match(app.vm.notice.value, expected)
    assert.equal(app.vm.monitored.value[0].enabled, true)
    await app.vm.toggleGroup()
    assert.match(app.vm.notice.value, /本群已暂停/)
  }
})

test('a configured dialogue plugin can be enabled for just the selected group', async t => {
  const plugin = { id: 'agent_dialogue', name: '自由对话', enabled: false, global_enabled: true }
  const app = harness(groupSetup, { plugins: [plugin] })
  t.after(() => app.close())
  await settle()
  assert.deepEqual(app.vm.plugins.value, [plugin])
  await app.vm.togglePlugin(plugin, true)
  assert.deepEqual(app.calls, [{ group: 'fixture-group', id: plugin.id, enabled: true }])
  assert.equal(app.vm.plugins.value[0].enabled, true)
  assert.equal(app.vm.monitored.value[0].enabled, false)
})
