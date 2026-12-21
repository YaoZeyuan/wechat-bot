// Run with node --test apps/web/tests/sender-diagnostics.cjs. All API calls use local fixtures.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { test } = require('node:test')
const ts = require('typescript')
const vue = require('vue')
const compiler = require('vue/compiler-sfc')

function page(t, filename, bindings, api, query = {}) {
  const source = fs.readFileSync(path.join(__dirname, '../src', filename), 'utf8')
  const script = compiler.parse(source).descriptor.scriptSetup.content
  const code = ts.transpileModule(script, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const setup = new Function('require', 'exports', 'window', 'document', code + '\nreturn {' + bindings + '}')
  const route = vue.reactive({ query })
  const router = { replace: async location => { route.query = location.query; await vue.nextTick() } }
  const scope = vue.effectScope()
  let mount, unmount, tick
  const dependencies = {
    vue: { ...vue, onMounted: fn => { mount = fn }, onUnmounted: fn => { unmount = fn } },
    'vue-router': { useRoute: () => route, useRouter: () => router }, './api': { api },
  }
  const timers = { setInterval: fn => { tick = fn; return 1 }, clearInterval() {} }
  const vm = scope.run(() => setup(id => dependencies[id], {}, timers, { hidden: false }))
  vm.tick = () => tick()
  t.after(() => { unmount(); scope.stop() })
  mount()
  return vm
}
const settle = () => new Promise(resolve => setImmediate(resolve))
function deferred() {
  let resolve
  const promise = new Promise(yes => { resolve = yes })
  return { promise, resolve }
}
const record = id => ({ id, source: 'manual', created_ms: 1, target: { name: id }, status: 'completed' })
const detail = id => ({ status: 'completed', steps: [id] })

test('a deep link opens the second page and reads steps without a device or health probe', async t => {
  const offsets = [], first = Array.from({ length: 50 }, (_, i) => record('item-' + i))
  const probes = []
  const vm = page(t, 'SenderHistory.vue', 'selected, offset, detail, alert', {
    senderHistory: async offset => { offsets.push(offset); return offset === 0 ? first : [record('older')] },
    senderJob: async id => detail(id),
    devices: async () => { probes.push('devices'); return { devices: [] } },
    senderHealth: async () => { probes.push('health'); return {} },
  }, { job: 'older' })
  await settle()
  assert.deepEqual(offsets, [0, 50])
  assert.equal(vm.offset.value, 50)
  assert.equal(vm.selected.value.id, 'older')
  assert.deepEqual(vm.detail.value.steps, ['older'])
  assert.equal(vm.alert.value, '')
  assert.deepEqual(probes, [])
})

test('a slow detail response cannot replace the newly selected task or its retry target', async t => {
  const firstJob = deferred(), retries = []
  const vm = page(t, 'SenderHistory.vue', 'openRecord, openRetry, retryTarget, detail, selected, retry, alert', {
    senderHistory: async () => ['first', 'second', 'new-retry'].map(record),
    senderJob: async id => id === 'first' ? firstJob.promise : detail(id),
    retrySenderJob: async id => { retries.push(id); return { request_id: 'new-retry' } },
  })
  await settle()
  vm.openRecord(record('second'))
  await settle()
  firstJob.resolve(detail('first'))
  await settle()
  assert.deepEqual(vm.detail.value.steps, ['second'])
  vm.openRetry()
  assert.equal(vm.retryTarget.value.id, 'second')
  assert.deepEqual(retries, [])
  await vm.retry()
  await settle()
  assert.deepEqual(retries, ['second'])
  assert.equal(vm.selected.value.id, 'new-retry')
  assert.match(vm.alert.value, /已创建/)
})

test('model logs load only on expansion or while expanded, and stale logs cannot cross tasks', async t => {
  const rows = ['a', 'b'].map(id => ({ ...record(id), source: 'chat_trial', status: 'running' }))
  const reads = [], steps = [], slow = deferred()
  const vm = page(t, 'SenderHistory.vue', 'setLogsOpen, openRecord, logs, logsOpen, logsBusy', {
    senderHistory: async () => rows,
    senderJob: async id => { steps.push(id); return { ...detail(id), status: 'running' } },
    senderHistoryAi: async id => {
      reads.push(id)
      return reads.length === 2 ? slow.promise : [{ msg: id + '-' + reads.length }]
    },
  })
  await settle()
  vm.tick()
  await settle()
  assert.deepEqual(steps, ['a', 'a'])
  assert.deepEqual(reads, [])
  vm.setLogsOpen(true)
  await settle()
  assert.deepEqual(vm.logs.value, [{ msg: 'a-1' }])
  vm.tick()
  await settle()
  assert.deepEqual(reads, ['a', 'a'])
  vm.setLogsOpen(false)
  vm.tick()
  await settle()
  assert.equal(reads.length, 2)
  assert.equal(steps.length, 4)
  vm.setLogsOpen(true)
  await settle()
  assert.deepEqual(vm.logs.value, [{ msg: 'a-3' }])
  vm.openRecord(rows[1])
  await settle()
  assert.equal(vm.logsOpen.value, false)
  assert.deepEqual(vm.logs.value, [])
  assert.deepEqual(reads, ['a', 'a', 'a'])
  vm.setLogsOpen(true)
  await settle()
  slow.resolve([{ msg: 'late-a' }])
  await settle()
  assert.deepEqual(vm.logs.value, [{ msg: 'b-4' }])
  assert.equal(vm.logsBusy.value, false)
})

test('a canceled QR poll cannot override direct reconnect or trigger a device read', async t => {
  const qr = deferred(), connection = deferred(), calls = []
  const vm = page(t, 'WirelessDebug.vue', 'showQr, changeMethod, method, run, connectAddress, notice, statusLabel', {
    devices: async () => { calls.push('devices'); return { adb: 'adb', devices: [], hint: '' } },
    createWirelessQr: async () => ({ id: 'qr-1', image: 'fixture', expires_in: 120 }),
    pollWirelessQr: async () => qr.promise,
    connectWireless: async address => { calls.push('connect ' + address); return connection.promise },
  })
  await settle()
  const waiting = vm.showQr()
  await settle()
  vm.changeMethod('connect')
  qr.resolve({ status: 'paired', device: null })
  await waiting
  assert.equal(vm.method.value, 'connect')
  assert.equal(vm.notice.value, '')
  assert.deepEqual(calls, ['devices'])
  vm.connectAddress.value = 'fixture:12345'
  const connecting = vm.run('connect')
  await vm.run('connect')
  connection.resolve({ device: null, device_count: 0 })
  await connecting
  await settle()
  assert.deepEqual(calls, ['devices', 'connect fixture:12345', 'devices'])
  assert.match(vm.notice.value, /连接请求/)
})

test('a device refresh error clears the old ready state and a later refresh recovers', async t => {
  let fixture = { adb: 'adb', devices: [{ serial: 'fixture', state: 'device' }] }
  const vm = page(t, 'WirelessDebug.vue', 'checkDevices, statusLabel, ready, deviceError', {
    devices: async () => { if (fixture instanceof Error) throw fixture; return fixture },
  })
  await settle()
  assert.equal(vm.ready.value, 1)
  fixture = new Error('offline')
  await vm.checkDevices()
  assert.equal(vm.ready.value, 0)
  assert.equal(vm.deviceError.value, 'offline')
  assert.equal(vm.statusLabel.value, '设备状态待确认')
  fixture = { adb: 'adb', devices: [{ serial: 'fixture', state: 'unauthorized' }] }
  await vm.checkDevices()
  assert.equal(vm.deviceError.value, '')
  assert.equal(vm.statusLabel.value, '等待手机授权')
})

test('ADB restart requires the confirmation dialog and ignores repeated confirmations in flight', async t => {
  const pending = deferred(), calls = []
  const vm = page(t, 'WirelessDebug.vue', 'restartOpen, restart, notice', {
    devices: async () => { calls.push('devices'); return { adb: 'adb', devices: [] } },
    restartAdb: async () => { calls.push('restart'); return pending.promise },
  })
  await settle()
  await vm.restart()
  assert.deepEqual(calls, ['devices'])
  vm.restartOpen.value = true
  const restarting = vm.restart()
  await vm.restart()
  pending.resolve({ connected: false })
  await restarting
  assert.deepEqual(calls, ['devices', 'restart', 'devices'])
  assert.equal(vm.restartOpen.value, false)
  assert.match(vm.notice.value, /已重启/)
})
