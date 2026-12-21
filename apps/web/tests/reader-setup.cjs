// Run: node apps/web/tests/reader-setup.cjs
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
const messageTypes = {}
new Function('exports', transpile(fs.readFileSync(path.join(directory, 'messageTypes.ts'), 'utf8')))(messageTypes)
const expose = '\nreturn { discoverAccounts, chooseAccount, stopAndSwitch, checkAccount, readRecent, recentMessageAuthor, activeAccount, busy, checked, canBrowse, messages, previewRows, previewChecked, previewError, readinessError, accountError, switchTarget, switchError };'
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
  const calls = { lists: 0, scans: 0, checks: 0, keys: [], status: 0, monitoring: [], selections: [], clears: 0, recent: 0 }
  const api = {
    localReaderAccounts: async () => { calls.lists++; return options.accounts ? options.accounts() : listing(selected) },
    refreshLocalReaderAccounts: async () => { calls.scans++; return options.scan ? options.scan() : listing(selected) },
    checkLocalReaderAccount: async () => {
      calls.checks++
      return options.check ? options.check(selected) : { account: selected.account, database_path: selected.database_path, readable: true, warnings: [] }
    },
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
    if (['vue-router', './MessageImage.vue', './MessageEmoji.vue', './MessageRedPacket.vue', './MessageChannelPost.vue', './MessageDetailCard.vue', './MessageActivityCard.vue', './MessageProfileCard.vue', './MessageSummaryText.vue', './ConsoleIcon.vue', './TroubleshootingLink.vue'].includes(name)) return {}
    if (name === './api') return { api, requestIdOf: cause => cause?.requestId }
    if (name === './readerContext') return ctx
    if (name === './messageTypes') return messageTypes
    if (name === './historyWorkspaceState') return { clearHistoryWorkspace: () => { calls.clears++ } }
    throw new Error('Unexpected setup dependency: ' + name)
  }, {}, () => ({ standalone: !!options.standalone }), {
    setTimeout: fn => { queueMicrotask(fn); return 0 }, setInterval: () => 0, clearInterval: () => {},
  }))
  return { vm, ctx, calls, close() { if (!closed) { unmount(); scope.stop(); closed = true } } }
}

test('recent message preview distinguishes system notices from missing ordinary senders', t => {
  const app = harness()
  t.after(() => app.close())
  assert.equal(app.vm.recentMessageAuthor({ sender: '', message_label: '拍一拍' }), '系统消息')
  assert.equal(app.vm.recentMessageAuthor({ sender: 'member', message_label: '系统消息' }), '系统消息')
  assert.equal(app.vm.recentMessageAuthor({ sender: '', text: '拍一拍' }), '未知发送者')
  assert.equal(app.vm.recentMessageAuthor({ sender: 'member' }), 'member')
  assert.equal(app.vm.recentMessageAuthor({ sender: 'member', message_label: '拍一拍', kind: 'emoji', is_system_notice: false }), 'member')
  assert.equal(app.vm.recentMessageAuthor({ sender: 'member', message_label: '系统消息', kind: 'emoji' }), 'member')
  assert.equal(app.vm.recentMessageAuthor({ sender: 'member', message_label: '系统消息', type_code: 47 }), 'member')
  assert.equal(app.vm.recentMessageAuthor({ sender: 'member', is_system_notice: true }), '系统消息')
})

test('the recent preview resolves ID-only senders in either reader entry without guessing nicknames', t => {
  for (const standalone of [true, false]) {
    const app = harness({ standalone })
    t.after(() => app.close())
    app.vm.activeAccount.value = { ...accountA, wechat_id: 'fixture-alias', nickname: '同名用户' }
    app.vm.messages.value = [
      { sender: accountA.account, kind: 'image' }, { sender: 'fixture-alias', kind: 'emoji' },
      { sender: '同名用户', kind: 'text' }, { sender: 'other', direction: 'out' },
      { sender: accountA.account, is_system_notice: true },
    ]
    assert.deepEqual(app.vm.previewRows.value.map(row => row.direction), ['out', 'out', 'in', 'out', 'out'])
    assert.deepEqual(app.vm.previewRows.value.map(app.vm.recentMessageAuthor), ['我', '我', '同名用户', '我', '系统消息'])
  }
})

test('opening a cached account uses cheap GET and checks only the current account', async t => {
  const app = harness({ previousAccount: accountA })
  t.after(() => app.close())
  await app.vm.discoverAccounts('auto')
  await app.vm.discoverAccounts()
  assert.equal(app.vm.canBrowse.value, true)
  assert.equal(app.calls.recent, 0)
  assert.equal(app.calls.checks, 2)
  assert.equal(app.calls.lists, 2)
  assert.equal(app.calls.scans, 0)
  assert.deepEqual(app.calls.keys, [])
  assert.equal(app.calls.clears, 0)
})

test('explicit retry prepares keys without scanning the account list or querying recent messages', async t => {
  let repaired = false
  const app = harness({
    keys: force => { assert.equal(force, false); repaired = true; return { note: '' } },
    check: selected => {
      if (!repaired) throw new Error('会话索引缺少密钥')
      return { account: selected.account, database_path: selected.database_path, readable: true, warnings: [] }
    },
  })
  t.after(() => app.close())
  await app.vm.discoverAccounts('auto')
  assert.match(app.vm.readinessError.value, /会话索引/)
  assert.deepEqual(app.calls.keys, [])
  await app.vm.discoverAccounts(true)
  assert.deepEqual(app.calls.keys, [false])
  assert.equal(app.vm.canBrowse.value, true)
  assert.equal(app.vm.readinessError.value, '')
  assert.equal(app.calls.scans, 0)
  assert.equal(app.calls.recent, 0)
})

test('only the explicit recovery action forces a key refresh', async t => {
  const app = harness()
  t.after(() => app.close())
  await app.vm.discoverAccounts(true, true)
  assert.deepEqual(app.calls.keys, [true])
  assert.equal(app.calls.lists, 2)
  assert.equal(app.vm.canBrowse.value, true)
  assert.equal(app.calls.scans, 0)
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
  assert.equal(app.calls.recent, 0)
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
  await app.vm.discoverAccounts('auto')
  const operation = app.vm.readRecent(app.vm.activeAccount.value)
  await settle()
  assert.equal(app.calls.recent, 1)
  app.close()
  result.resolve({ account: accountA.account, items: [{ text: 'late fixture' }], warnings: [] })
  await operation
  assert.equal(app.vm.previewChecked.value, false)
  assert.deepEqual(app.vm.messages.value, [])
})

test('a stale missing-key flag does not trigger a scan when the selected databases are readable', async t => {
  const app = harness({ account: { ...accountA, keys_available: false } })
  t.after(() => app.close())
  await app.vm.discoverAccounts('auto')
  assert.equal(app.vm.canBrowse.value, true)
  assert.equal(app.vm.activeAccount.value.keys_available, true)
  assert.equal(app.ctx.selectedReaderAccount.value.keys_available, true)
  assert.equal(app.calls.checks, 1)
  assert.equal(app.calls.scans, 0)
  assert.deepEqual(app.calls.keys, [])
})

test('missing keys leave an explicit recovery action without automatic process scanning', async t => {
  const app = harness({ account: { ...accountA, keys_available: false }, check: () => { throw new Error('缺少密钥') } })
  t.after(() => app.close())
  await app.vm.discoverAccounts('auto')
  assert.equal(app.vm.canBrowse.value, false)
  assert.match(app.vm.readinessError.value, /缺少密钥/)
  assert.equal(app.calls.checks, 1)
  assert.deepEqual(app.calls.keys, [])
})

test('only an explicit list refresh discovers accounts and does not prepare keys', async t => {
  const app = harness()
  t.after(() => app.close())
  await app.vm.discoverAccounts('auto')
  await app.vm.discoverAccounts(false, false, true)
  assert.equal(app.calls.scans, 1)
  assert.equal(app.calls.lists, 1)
  assert.equal(app.calls.checks, 2)
  assert.equal(app.calls.recent, 0)
  assert.deepEqual(app.calls.keys, [])
})

test('a failed explicit scan keeps the displayed list and selected account', async t => {
  const app = harness({ scan: () => { throw new Error('目录暂不可访问') } })
  t.after(() => app.close())
  await app.vm.discoverAccounts('auto')
  await app.vm.discoverAccounts(false, false, true)
  assert.equal(app.vm.activeAccount.value.account, accountA.account)
  assert.equal(app.ctx.selectedReaderAccount.value.account, accountA.account)
  assert.match(app.vm.accountError.value, /目录暂不可访问/)
  assert.equal(app.vm.canBrowse.value, true)
})

test('recent messages are opt-in and their failure does not erase basic readability', async t => {
  const app = harness({ recent: () => { throw new Error('消息分库暂不可读') } })
  t.after(() => app.close())
  await app.vm.discoverAccounts('auto')
  assert.equal(app.calls.recent, 0)
  await app.vm.readRecent(app.vm.activeAccount.value)
  assert.equal(app.calls.recent, 1)
  assert.equal(app.vm.canBrowse.value, true)
  assert.match(app.vm.previewError.value, /消息分库/)
  assert.equal(app.vm.previewChecked.value, false)
})

test('standalone recent preview remains available when the session index is missing', async t => {
  const app = harness({ standalone: true, check: () => { throw new Error('会话索引不可读') } })
  t.after(() => app.close())
  await app.vm.discoverAccounts('auto')
  assert.equal(app.vm.canBrowse.value, false)
  await app.vm.readRecent(app.vm.activeAccount.value)
  assert.equal(app.calls.recent, 1)
  assert.equal(app.vm.previewChecked.value, true)
  assert.equal(app.vm.canBrowse.value, false)
  assert.match(app.vm.readinessError.value, /会话索引/)
})

test('a changed server selection cannot mark the old account readable', async t => {
  const app = harness({ check: () => ({ account: accountB.account, database_path: accountB.database_path, readable: true, warnings: [] }) })
  t.after(() => app.close())
  await app.vm.discoverAccounts('auto')
  assert.equal(app.vm.canBrowse.value, false)
  assert.match(app.vm.readinessError.value, /其他页面变更/)
})

test('entering setup refreshes the server selection even when the header has a cached account', async t => {
  const app = harness({ account: accountB })
  t.after(() => app.close())
  await app.ctx.refreshReaderContext()
  app.ctx.setReaderAccount(accountA)
  await app.vm.discoverAccounts('auto')
  assert.equal(app.vm.activeAccount.value.account, accountB.account)
  assert.equal(app.ctx.selectedReaderAccount.value.account, accountB.account)
  assert.equal(app.vm.canBrowse.value, true)
  assert.equal(app.calls.scans, 0)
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

test('an explicit scan supersedes a cached GET and ordinary refresh joins that scan', async () => {
  const old = deferred(), scan = deferred()
  let gets = 0, scans = 0
  const ctx = context({
    localReaderAccounts: () => { gets++; return old.promise },
    refreshLocalReaderAccounts: () => { scans++; return scan.promise },
  })
  const first = ctx.refreshReaderContext()
  const refreshed = ctx.scanLocalAccounts()
  assert.equal(ctx.refreshReaderContext(true), refreshed)
  assert.equal(ctx.scanLocalAccounts(), refreshed)
  old.resolve(listing(accountA))
  await settle()
  scan.resolve(listing(accountB))
  assert.deepEqual((await Promise.all([first, refreshed])).map(result => result.selected.account), [accountB.account, accountB.account])
  assert.equal(gets, 1)
  assert.equal(scans, 1)
})

test('cached metadata is reused and selecting another account preserves the known list', async () => {
  let gets = 0
  const ctx = context({ localReaderAccounts: async () => { gets++; return listing(accountA) } })
  await ctx.refreshReaderContext()
  ctx.setReaderAccount({ ...accountB, nickname: 'Updated B' })
  const result = await ctx.refreshReaderContext()
  assert.equal(gets, 1)
  assert.equal(result.items.length, 2)
  assert.equal(result.selected.account, accountB.account)
  assert.equal(result.items.find(item => item.account === accountB.account).nickname, 'Updated B')
})

test('the next fresh GET retries after a failed lookup instead of serving a stale success', async () => {
  let gets = 0
  const ctx = context({ localReaderAccounts: async () => {
    gets++
    if (gets === 2) throw new Error('temporary failure')
    return listing(gets === 1 ? accountA : accountB)
  } })
  await ctx.refreshReaderContext()
  await assert.rejects(ctx.refreshReaderContext(true), /temporary failure/)
  assert.equal(ctx.selectedReaderAccount.value.account, accountA.account)
  const current = await ctx.refreshReaderContext()
  assert.equal(current.selected.account, accountB.account)
  assert.equal(ctx.readerContextError.value, '')
  assert.equal(gets, 3)
})
