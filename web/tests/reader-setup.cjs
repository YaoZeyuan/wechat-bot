// Run: node web/tests/reader-setup.cjs
// Real SFC setup + Vue reactivity; all APIs and timers are local fixtures.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { test } = require('node:test')
const ts = require('typescript')
const vue = require('vue')
const compiler = require('vue/compiler-sfc')

const directory = path.resolve(__dirname, '../src')
const component = compiler.parse(fs.readFileSync(path.join(directory, 'ReaderSetup.vue'), 'utf8'))
assert.deepEqual(component.errors, [])
assert.deepEqual(compiler.compileTemplate({
  source: component.descriptor.template.content, filename: 'ReaderSetup.vue', id: 'reader-regression',
  compilerOptions: { expressionPlugins: ['typescript'] },
}).errors, [])
function transpile(source) {
  return ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
}
const loadContext = new Function('require', 'exports', transpile(fs.readFileSync(path.join(directory, 'readerContext.ts'), 'utf8')))
const expose = '\nreturn { discoverAccounts, chooseAccount, stopAndSwitch, readRecent, activeAccount, busy, checked, canBrowse, messages, previewError, accountError, switchTarget, switchError };'
const loadSetup = new Function('require', 'exports', 'defineProps', 'window', transpile(component.descriptor.scriptSetup.content) + expose)
const accountA = { account: 'fixture-a', database_path: 'fixture/account-a', nickname: 'Fixture A', keys_available: true, current_login: true }
const accountB = { account: 'fixture-b', database_path: 'fixture/account-b', nickname: 'Fixture B', keys_available: true, current_login: false }
const listing = selected => ({ selected, items: [accountA, accountB] })
const stopped = { enabled: false, running: false, last_success_at: null, error: null, interval_seconds: 5 }
function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function context(api) {
  const exports = {}
  loadContext(name => {
    if (name === 'vue') return vue
    if (name === './api') return { api }
    throw new Error('Unexpected context dependency: ' + name)
  }, exports)
  return exports
}
async function settle() {
  for (let step = 0; step < 4; step++) {
    await vue.nextTick()
    await new Promise(resolve => setImmediate(resolve))
  }
}

function harness(options = {}) {
  let selected = options.account || accountA
  let unmount = () => {}
  let closed = false
  const calls = { lists: 0, keys: [], status: 0, monitoring: [], selections: [], clears: 0, recent: 0 }
  const api = {
    localReaderAccounts: async () => { calls.lists++; return options.accounts ? options.accounts() : listing(selected) },
    refreshLocalReaderKeys: async force => { calls.keys.push(force); return options.keys ? options.keys(force) : { note: '' } },
    recentReaderMessages: async () => {
      calls.recent++
      return options.recent ? options.recent(selected) : { account: selected.account, database_path: selected.database_path, items: [], warnings: [] }
    },
    readerStatus: async () => { calls.status++; return options.status ? options.status() : stopped },
    setReaderStatus: async enabled => { calls.monitoring.push(enabled); return options.stop ? options.stop(enabled) : stopped },
    selectLocalReaderAccount: async candidate => {
      calls.selections.push(candidate)
      const result = options.select ? await options.select(candidate) : candidate
      selected = result
      return result
    },
  }
  const ctx = context(api)
  if (options.previousAccount) ctx.setReaderAccount(options.previousAccount)
  const scope = vue.effectScope()
  const vm = scope.run(() => loadSetup(name => {
    if (name === 'vue') return { ...vue, onMounted: () => {}, onUnmounted: fn => { unmount = fn } }
    if (name === 'vue-router' || name === './MessageImage.vue' || name === './ConsoleIcon.vue') return {}
    if (name === './api') return { api }
    if (name === './readerContext') return ctx
    if (name === './historyWorkspaceState') return { clearHistoryWorkspace: () => { calls.clears++ } }
    throw new Error('Unexpected setup dependency: ' + name)
  }, {}, () => ({ standalone: !!options.standalone }), {
    setTimeout: fn => { queueMicrotask(fn); return 0 }, setInterval: () => 0, clearInterval: () => {},
  }))
  return { vm, ctx, calls, close() { if (!closed) { unmount(); scope.stop(); closed = true } } }
}

test('opening a cached account and ordinary refresh never request keys or discard its history', async t => {
  const app = harness({ previousAccount: accountA })
  t.after(() => app.close())
  await app.vm.discoverAccounts('auto')
  await app.vm.discoverAccounts()
  assert.equal(app.vm.canBrowse.value, true)
  assert.equal(app.calls.recent, 2)
  assert.equal(app.calls.lists, 2)
  assert.deepEqual(app.calls.keys, [])
  assert.equal(app.calls.clears, 0)
})

test('explicit retry repairs message keys even when the contact key is already usable', async t => {
  let repaired = false
  const app = harness({
    keys: force => { assert.equal(force, false); repaired = true; return { note: '' } },
    recent: selected => {
      if (!repaired) throw new Error('消息分库缺少密钥')
      return { account: selected.account, items: [], warnings: [] }
    },
  })
  t.after(() => app.close())
  await app.vm.discoverAccounts('auto')
  assert.match(app.vm.previewError.value, /消息分库/)
  await app.vm.discoverAccounts(true)
  assert.deepEqual(app.calls.keys, [false])
  assert.equal(app.vm.canBrowse.value, true)
  assert.equal(app.vm.previewError.value, '')
})

test('only the explicit recovery action forces a key refresh', async t => {
  const app = harness()
  t.after(() => app.close())
  await app.vm.discoverAccounts(true, true)
  assert.deepEqual(app.calls.keys, [true])
  assert.equal(app.calls.lists, 2)
  assert.equal(app.vm.canBrowse.value, true)
})

test('switching waits for the stopped reader before saving selection and clearing history', async t => {
  const drained = deferred()
  let reads = 0
  const app = harness({
    status: () => ++reads === 1 ? { ...stopped, enabled: true, running: true } : drained.promise,
    stop: enabled => { assert.equal(enabled, false); return { ...stopped, running: true } },
  })
  t.after(() => app.close())
  await app.vm.discoverAccounts('auto')
  await app.vm.chooseAccount(accountB)
  assert.equal(app.vm.switchTarget.value.account, accountB.account)
  assert.equal(app.calls.selections.length, 0)
  const switching = app.vm.stopAndSwitch()
  await settle()
  assert.equal(app.calls.status, 2)
  assert.deepEqual(app.calls.monitoring, [false])
  assert.equal(app.calls.selections.length, 0)
  assert.equal(app.calls.clears, 0)
  drained.resolve(stopped)
  await switching
  assert.deepEqual(app.calls.selections, [accountB])
  assert.equal(app.calls.clears, 1)
  assert.equal(app.vm.activeAccount.value.account, accountB.account)
  assert.equal(app.ctx.selectedReaderAccount.value.account, accountB.account)
  assert.equal(app.vm.switchTarget.value, null)
  assert.deepEqual(app.calls.monitoring, [false])
})

test('a failed account switch preserves the previous selection and cached workspace', async t => {
  const app = harness({ select: () => { throw new Error('切换被拒绝') } })
  t.after(() => app.close())
  await app.vm.discoverAccounts('auto')
  await app.vm.chooseAccount(accountB)
  assert.equal(app.vm.activeAccount.value.account, accountA.account)
  assert.equal(app.ctx.selectedReaderAccount.value.account, accountA.account)
  assert.equal(app.calls.clears, 0)
  assert.match(app.vm.accountError.value, /切换被拒绝/)
})

test('standalone preview switches accounts without main-service status endpoints', async t => {
  const app = harness({ standalone: true, status: () => { throw new Error('Unavailable in standalone') } })
  t.after(() => app.close())
  await app.vm.discoverAccounts('auto')
  await app.vm.chooseAccount(accountB)
  assert.equal(app.calls.status, 0)
  assert.deepEqual(app.calls.monitoring, [])
  assert.equal(app.vm.activeAccount.value.account, accountB.account)
  assert.equal(app.vm.canBrowse.value, true)
})

test('late message results do not repopulate an unmounted preparation page', async () => {
  const result = deferred()
  const app = harness({ recent: () => result.promise })
  const operation = app.vm.discoverAccounts('auto')
  await settle()
  assert.equal(app.calls.recent, 1)
  app.close()
  result.resolve({ account: accountA.account, items: [{ text: 'late fixture' }], warnings: [] })
  await operation
  assert.equal(app.vm.checked.value, false)
  assert.deepEqual(app.vm.messages.value, [])
})

test('a forced fresh lookup replaces an in-flight lookup for every consumer', async () => {
  const old = deferred(), fresh = deferred()
  let requests = 0
  const ctx = context({ localReaderAccounts: () => ++requests === 1 ? old.promise : fresh.promise })
  const first = ctx.refreshReaderContext()
  assert.equal(ctx.refreshReaderContext(), first)
  const second = ctx.refreshReaderContext(true)
  assert.equal(requests, 2)
  old.resolve(listing(accountA))
  await settle()
  fresh.resolve(listing(accountB))
  const results = await Promise.all([first, second])
  assert.deepEqual(results.map(result => result.selected.account), [accountB.account, accountB.account])
  assert.equal(ctx.selectedReaderAccount.value.account, accountB.account)
})

test('selection invalidates a pending lookup, including its late error', async () => {
  const old = deferred()
  let requests = 0
  const ctx = context({ localReaderAccounts: () => ++requests === 1 ? old.promise : Promise.resolve(listing(accountB)) })
  const first = ctx.refreshReaderContext()
  ctx.setReaderAccount(accountB)
  old.reject(new Error('stale account lookup failed'))
  const result = await first
  assert.equal(result.selected.account, accountB.account)
  assert.equal(ctx.selectedReaderAccount.value.account, accountB.account)
  assert.equal(ctx.readerContextError.value, '')
})
