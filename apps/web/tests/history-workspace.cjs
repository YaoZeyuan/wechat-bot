// Run with: node apps/web/tests/history-workspace.cjs
// Exercises the real setup script with Vue reactivity and an entirely local API fixture.
// No browser storage, WeChat process, database, network or sending interface is used.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { test, beforeEach } = require('node:test')
const ts = require('typescript')
const vue = require('vue')
const compiler = require('vue/compiler-sfc')

const sourceDirectory = path.resolve(__dirname, '../src')
const component = compiler.parse(fs.readFileSync(path.join(sourceDirectory, 'ChatHistory.vue'), 'utf8'))
assert.deepEqual(component.errors, [])
const template = compiler.compileTemplate({ source: component.descriptor.template.content, filename: 'ChatHistory.vue', id: 'history-regression' })
assert.deepEqual(template.errors, [])

function transpile(source) {
  return ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
}

const cache = {}
const messageTypes = {}
new Function('exports', transpile(fs.readFileSync(path.join(sourceDirectory, 'messageTypes.ts'), 'utf8')))(messageTypes)
new Function('exports', transpile(fs.readFileSync(path.join(sourceDirectory, 'historyWorkspaceState.ts'), 'utf8')))(cache)
const expose = '\nreturn { initialize, chooseConversation, applySearch, configureRobot, loadConversations, loadFolder, folder, backToList, openConversation, retryMessages, messageAuthor, activeAccount, selected, messages, query, kind, restoredHistory, accountError, listError, messageError, errorRequests, conversations, moreMessages, moreConversations, ordered, timeline, timelineList, onTimelineMediaLoad, onTimelineScroll, onTimelineWheel };'
const createSetup = new Function('require', 'exports', 'requestAnimationFrame', transpile(component.descriptor.scriptSetup.content) + expose)
const createContext = new Function('require', 'exports', transpile(fs.readFileSync(path.join(sourceDirectory, 'readerContext.ts'), 'utf8')))

const accountA = { account: 'fixture-a', database_path: 'fixture/account-a', keys_available: true, nickname: 'Fixture A' }
const accountB = { account: 'fixture-b', database_path: 'fixture/account-b', keys_available: true, nickname: 'Fixture B' }
class ApiRequestError extends Error {}
const groups = [
  { id: 'group-a', name: 'Group A', kind: 'group', timestamp_ms: 1 },
  { id: 'group-b', name: 'Group B', kind: 'group', timestamp_ms: 2 },
]
function message(id) { return { messageId: id, text: 'Synthetic fixture', kind: 'text', direction: 'in', timestampMs: 1, sender: { username: 'fixture' }, type_code: 1 } }
function page(items, has_more = false, account_ref = 'fixture-account-reference') { return { items, has_more, account_ref } }

function timelineFixture(app, defaultHeight = () => 100, clientHeight = 400) {
  let scrollTop = 0
  const sizes = new Map()
  const scrolls = []
  function rows() {
    let nextTop = 0
    return app.vm.ordered.value.map(({ messageId }, index) => {
      const top = nextTop
      nextTop += sizes.get(messageId) ?? defaultHeight(messageId)
      return { messageId, index, top, bottom: nextTop }
    })
  }
  const viewport = {
    clientHeight,
    clientTop: 0,
    get scrollHeight() { return rows().at(-1)?.bottom ?? 0 },
    get scrollTop() { return scrollTop },
    set scrollTop(value) { scrollTop = Math.max(0, Math.min(value, this.scrollHeight - clientHeight)) },
    getBoundingClientRect() { return { top: 0 } },
    querySelectorAll(selector) {
      assert.equal(selector, '[data-message-id]')
      const overscan = 400
      return rows()
        .filter(row => row.bottom > scrollTop - overscan && row.top < scrollTop + clientHeight + overscan)
        .map(row => ({
          dataset: { messageId: row.messageId, messageIndex: String(row.index) },
          getBoundingClientRect: () => ({ top: row.top - scrollTop, bottom: row.bottom - scrollTop }),
        }))
    },
  }
  app.vm.timeline.value = vue.markRaw({
    querySelector(selector) {
      assert.equal(selector, '.arco-list-content.arco-list-virtual')
      return viewport
    },
  })
  app.vm.timelineList.value = vue.markRaw({
    scrollIntoView({ key, align }) {
      scrolls.push({ key, align })
      const row = rows().find(item => item.messageId === key)
      assert.ok(row, `virtual list tried to scroll to unknown key ${key}`)
      viewport.scrollTop = row.top
    },
  })
  return {
    viewport,
    scrolls,
    setHeight: (key, height) => sizes.set(key, height),
    rowTop: index => rows()[index].top,
    firstVisible() {
      const row = rows().find(item => item.bottom > scrollTop && item.top < scrollTop + clientHeight)
      return row && { messageId: row.messageId, offset: row.top - scrollTop }
    },
  }
}

function harness(options = {}) {
  const route = vue.reactive({ path: '/history', query: options.query || {}, fullPath: '/history' })
  const calls = { accounts: 0, messages: [], messagePages: [], saves: [], pushes: [], lists: [] }
  let onUnmount
  let closed = false
  const account = options.account || accountA
  const api = {
    localReaderAccounts: async () => { calls.accounts++; return { selected: account, items: [account] } },
    conversations: async (q, kind, offset, accountRef, view) => {
      calls.lists.push({ q, kind, offset, accountRef, view })
      return options.conversations ? options.conversations(q, kind, offset, view) : page(groups)
    },
    conversationDetails: async id => {
      if (options.hidden === id) throw Object.assign(new ApiRequestError('Hidden'), { status: 404 })
      return { ...groups.find(group => group.id === id), id }
    },
    conversationMessages: async (id, offset, query, limit) => {
      calls.messages.push({ id, offset }); calls.messagePages.push({ query, limit })
      return options.messages ? options.messages(id, offset, query, limit) : page([message(id + '-1')])
    },
    monitoredGroups: async () => options.configuredGroups || [],
    saveMonitoredGroup: async value => { calls.saves.push(value); return value },
  }
  const ctx = {}
  createContext(name => name === 'vue' ? vue : { api }, ctx)
  if (options.previousAccount) ctx.setReaderAccount(options.previousAccount)
  function assign(target) {
    route.path = target.path
    route.query = { ...(target.query || {}) }
    route.fullPath = target.path + '?' + new URLSearchParams(Object.entries(route.query).filter(([, value]) => value !== undefined)).toString()
  }
  assign(route)
  const history = [{ path: route.path, query: { ...route.query } }]
  const router = {
    push: async target => { calls.pushes.push(target); history.push(target); assign(target) },
    replace: async target => { history[history.length - 1] = target; assign(target) },
    back: async () => { if (history.length > 1) { history.pop(); assign(history[history.length - 1]) } },
  }
  const scope = vue.effectScope()
  const vm = scope.run(() => createSetup(name => {
    if (name === 'vue') return { ...vue, onMounted: () => {}, onBeforeUnmount: fn => { onUnmount = fn } }
    if (name === 'vue-router') return { useRoute: () => route, useRouter: () => router }
    if (name === './api') return { api, ApiRequestError, requestIdOf: cause => cause?.requestId }
    if (name === './historyWorkspaceState') return cache
    if (name === './readerContext') return ctx
    if (name === './messageTypes') return messageTypes
    if (['@arco-design/web-vue', './HistoryMessageBody.vue', './WorkspaceAvatar.vue', './WorkspaceExport.vue', './WorkspaceCsvExport.vue', './TroubleshootingLink.vue'].includes(name)) return {}
    throw new Error('Unexpected setup dependency: ' + name)
  }, {}, setImmediate))
  return {
    vm, calls, route, router, ctx,
    close() { if (!closed) { onUnmount(); scope.stop(); closed = true } },
  }
}

async function settle() {
  for (let step = 0; step < 8; step++) {
    await vue.nextTick()
    await new Promise(resolve => setImmediate(resolve))
  }
}

beforeEach(() => cache.clearHistoryWorkspace())

test('history and recent summary text identify unknown type codes once and retain known labels and body text', async () => {
  const types = {}
  new Function('exports', transpile(fs.readFileSync(path.join(sourceDirectory, 'messageTypes.ts'), 'utf8')))(types)
  function compile(name, dependencies) {
    const filename = path.join(sourceDirectory, name + '.vue')
    const { descriptor } = compiler.parse(fs.readFileSync(filename, 'utf8'), { filename })
    const script = compiler.compileScript(descriptor, { id: 'summary-regression', inlineTemplate: true })
    const compiled = {}
    new Function('require', 'exports', transpile(script.content))(key => {
      if (key === 'vue') return vue
      if (Object.hasOwn(dependencies, key)) return dependencies[key]
      throw new Error('Unexpected summary dependency: ' + key)
    }, compiled)
    return compiled
  }
  const emoji = compile('TextWithEmoji', { './api': { readerImageUrl: url => url } })
  const compiled = compile('MessageSummaryText', { './messageTypes': types, './TextWithEmoji.vue': emoji })
  const { renderToString } = require('vue/server-renderer')
  const packed = subtype => 49 + subtype * 2 ** 32
  const cases = [
    [{ type_code: 9999 }, '[其他消息 · 类型 ID 9999]'],
    [{ type_code: 9999, message_label: '其他消息 · 类型 ID 9999' }, '[其他消息 · 类型 ID 9999]'],
    [{ type_code: -11 }, '[其他消息 · 类型 ID -11]'],
    [{ type_code: 49, message_label: '链接或文件' }, '[其他消息 · 类型 ID 49]'],
    [{ type_code: packed(888), text: '缓存正文' }, '[其他消息 · 类型 ID 49 / 888] 缓存正文'],
    [{ type_code: 49, message_label: '其他消息 · 类型 ID 49 / 888' }, '[其他消息 · 类型 ID 49 / 888]'],
    [{ type_code: packed(6), text: 'notes.pdf' }, '[文件] notes.pdf'],
    [{ type_code: 3 }, '[图片]'],
    [{ type_code: 1, text: '普通文字', kind: 'text' }, '普通文字'],
    [{ type_code: 49, text: '应用文字', message_label: '' }, '应用文字'],
  ]
  for (const [fields, expected] of cases) {
    const message = { kind: 'other', text: '', ...fields }
    const html = await renderToString(vue.h(compiled.default, { message }))
    assert.equal(html.replace(/<[^>]+>/g, ''), expected)
  }
})

test('pat notices display as system events without guessing an actor from the body or private conversation', t => {
  const app = harness()
  t.after(() => app.close())
  const notice = { ...message('pat'), kind: 'other', message_label: '拍一拍',
    text: '"小明" 拍了拍 "阿青"', sender: { username: null, display_name: null } }
  assert.equal(app.vm.messageAuthor(notice), '系统消息')
  app.vm.selected.value = { id: 'friend', name: '私聊联系人', kind: 'private' }
  assert.equal(app.vm.messageAuthor(notice), '系统消息')
  assert.equal(app.vm.messageAuthor({ ...notice, direction: 'out', sender: { username: 'self', display_name: '自己' } }), '系统消息')
  assert.equal(app.vm.messageAuthor({ ...notice, message_label: '系统消息' }), '系统消息')
})

test('ordinary sender fallbacks are unchanged even when the text mentions a pat', t => {
  const app = harness()
  t.after(() => app.close())
  const ordinary = { ...message('ordinary'), text: '[拍一拍] 小明拍了拍阿青', sender: { username: null, display_name: null } }
  assert.equal(app.vm.messageAuthor(ordinary), '未知发送者')
  assert.equal(app.vm.messageAuthor({ ...ordinary, direction: 'out' }), '我')
  assert.equal(app.vm.messageAuthor({ ...ordinary, sender: { username: 'friend', display_name: '阿青' } }), '阿青')
  app.vm.selected.value = { id: 'friend', name: '私聊联系人', kind: 'private' }
  assert.equal(app.vm.messageAuthor(ordinary), '私聊联系人')
})

test('chat history displays compatible emoji for known legacy nickname characters', t => {
  const app = harness()
  t.after(() => app.close())
  const name = '铃铃\uE307\uE03E\uE999'
  const sender = { username: 'friend', display_name: name }
  const item = { ...message('nickname'), sender }
  assert.equal(app.vm.messageAuthor(item), '铃铃🌴🎵\uE999')
  assert.equal(item.sender.display_name, name)
  app.vm.selected.value = { id: 'friend', name, kind: 'private' }
  assert.equal(app.vm.messageAuthor({ ...item, sender: { username: 'friend' } }), '铃铃🌴🎵\uE999')
})

test('history resolves sender identity for older rows missing a direction', t => {
  const app = harness()
  t.after(() => app.close())
  app.vm.activeAccount.value = accountA
  app.vm.messages.value = [
    { ...message('1'), direction: undefined, sender: { username: accountA.account } },
    { ...message('2'), direction: undefined, sender: { username: 'member-only-id' } },
  ]
  assert.deepEqual(app.vm.ordered.value.map(row => row.direction), ['in', 'out'])
  assert.deepEqual(app.vm.ordered.value.map(app.vm.messageAuthor), ['member-only-id', '我'])
})

test('emoji captions cannot impersonate system notices, and explicit notice flags take precedence', t => {
  const app = harness()
  t.after(() => app.close())
  const emoji = { ...message('emoji'), kind: 'emoji', type_code: 47,
    sender: { username: 'friend', display_name: '阿青' }, message_label: '拍一拍', is_system_notice: false }
  assert.equal(app.vm.messageAuthor(emoji), '阿青')
  assert.equal(app.vm.messageAuthor({ ...emoji, message_label: '系统消息' }), '阿青')
  assert.equal(app.vm.messageAuthor({ ...emoji, is_system_notice: undefined }), '阿青')
  assert.equal(app.vm.messageAuthor({ ...emoji, kind: 'other', is_system_notice: undefined }), '阿青')
  assert.equal(app.vm.messageAuthor({ ...message('notice'), message_label: null, is_system_notice: true }), '系统消息')
})

test('opening history synchronizes the header selection with the account actually read', async t => {
  const app = harness({ account: accountB, previousAccount: accountA })
  t.after(() => app.close())
  await app.vm.initialize(); await settle()
  assert.equal(app.vm.activeAccount.value.account, accountB.account)
  assert.equal(app.ctx.selectedReaderAccount.value.account, accountB.account)
})

test('deep links restore the conversation and filters; browser back follows the selected conversation', async t => {
  const app = harness({ query: { session: 'group-a', q: 'Group', kind: 'group' } })
  t.after(() => app.close())
  await app.vm.initialize(); await settle()
  assert.equal(app.vm.selected.value.id, 'group-a')
  assert.equal(app.vm.query.value, 'Group')
  assert.equal(app.vm.kind.value, 'group')
  await app.vm.chooseConversation(groups[1]); await settle()
  assert.equal(app.route.query.session, 'group-b')
  assert.equal(app.route.query.q, 'Group')
  await app.router.back(); await settle()
  assert.equal(app.vm.selected.value.id, 'group-a')
  assert.deepEqual(app.vm.messages.value.map(item => item.messageId), ['group-a-1'])
  app.vm.query.value = 'B'
  await app.vm.applySearch(); await settle()
  assert.equal(app.route.query.q, 'B')
  assert.equal(app.calls.lists.at(-1).q, 'B')
  assert.equal(app.calls.lists.at(-1).view, undefined)
})

const folded = { id: '@placeholder_foldgroup', name: '折叠的聊天', kind: 'private', folder: 'folded', timestamp_ms: 3 }

test('desktop entries open account-scoped folders and preserve the page through detail and return navigation', async t => {
  const account = { ...accountA, account_ref: 'fixture-account-reference' }
  const app = harness({ account, conversations: (_, __, offset, view) => {
    if (view === 'desktop') return page([folded])
    if (offset === 0) return page([groups[0]], true)
    return page(groups)
  } })
  t.after(() => app.close())
  await app.vm.initialize(); await settle()
  assert.equal(app.calls.lists[0].view, 'desktop')
  await app.vm.chooseConversation(folded); await settle()
  assert.equal(app.route.query.folder, 'folded')
  assert.equal(app.route.query.session, undefined)
  assert.equal(app.calls.messages.length, 0)
  assert.deepEqual(app.calls.lists[1], { q: '', kind: 'all', offset: 0, accountRef: account.account_ref, view: 'folded' })
  assert.equal(app.vm.folder.value.more, true)
  await app.vm.loadFolder('folded', true)
  assert.equal(app.calls.lists[2].offset, 1)
  assert.deepEqual(app.vm.folder.value.items, groups)
  assert.equal(app.vm.folder.value.more, false)
  await app.vm.chooseConversation(groups[1], 'folded'); await settle()
  assert.equal(app.route.query.folder, 'folded')
  assert.equal(app.vm.selected.value.id, groups[1].id)
  assert.deepEqual(app.calls.messages, [{ id: groups[1].id, offset: 0 }])
  await app.vm.backToList(); await settle()
  assert.equal(app.vm.selected.value, undefined)
  assert.deepEqual(app.vm.folder.value.items, groups)
  assert.equal(app.calls.lists.length, 3)
  await app.vm.backToList(); await settle()
  assert.equal(app.vm.folder.value, undefined)
  assert.equal(app.route.query.folder, undefined)
  assert.deepEqual(app.vm.conversations.value, [folded])
})

test('a stale folded list cannot replace a newly opened one, and failed pages are retryable', async t => {
  let finishFirst, attempts = 0
  const app = harness({ conversations: (_, __, offset, view) => {
    if (view === 'desktop') return page([folded, ...groups])
    if (!finishFirst) return new Promise(resolve => { finishFirst = resolve })
    if (offset === 0) return page([groups[1]], true)
    if (!attempts++) throw Object.assign(new Error('Fixture failure'), { requestId: 'abc' })
    return page([])
  } })
  t.after(() => app.close())
  await app.vm.initialize(); await settle()
  await app.vm.chooseConversation(folded); await settle()
  await app.vm.chooseConversation(groups[0]); await settle()
  await app.vm.chooseConversation(folded); await settle()
  finishFirst(page(groups)); await settle()
  assert.deepEqual(app.vm.folder.value.items, [groups[1]])
  await app.vm.loadFolder('folded', true)
  assert.equal(app.vm.folder.value.requestId, 'abc')
  assert.equal(app.vm.folder.value.error, 'Fixture failure')
  assert.equal(app.vm.folder.value.offset, 1)
  await app.vm.loadFolder('folded', true)
  assert.equal(app.vm.folder.value.error, undefined)
  assert.equal(app.vm.folder.value.more, false)
  await app.vm.chooseConversation(groups[1], 'folded'); await settle()
  await app.router.back(); await settle()
  assert.equal(app.vm.folder.value.view, 'folded')
  assert.equal(app.vm.selected.value, undefined)
  await app.vm.chooseConversation(groups[0]); await settle()
  assert.equal(app.vm.folder.value, undefined)
  assert.equal(app.vm.selected.value.id, groups[0].id)
})

test('obsolete feed shortcuts and hidden direct links return to the desktop without loading messages', async () => {
  for (const query of [{ folder: 'official', session: 'gh_author' }, { folder: 'service', session: 'city-service' }, { session: 'city-service' }]) {
    cache.clearHistoryWorkspace()
    const app = harness({ query, hidden: 'city-service' })
    await app.vm.initialize(); await settle()
    assert.equal(app.route.query.folder, undefined)
    assert.equal(app.route.query.session, undefined)
    assert.deepEqual(app.calls.lists.map(item => item.view), ['desktop'])
    assert.deepEqual(app.calls.messages, [])
    assert.equal(app.vm.selected.value, undefined)
    app.close()
  }
})

test('folder deep links and workspace restoration honor the account boundary and reject unknown views', async t => {
  const first = harness({ query: { folder: 'folded', session: groups[0].id } })
  await first.vm.initialize(); await settle()
  assert.equal(first.vm.folder.value.view, 'folded')
  assert.equal(first.vm.selected.value.id, groups[0].id)
  first.close()
  const same = harness()
  await same.vm.initialize(); await settle()
  assert.equal(same.route.query.folder, 'folded')
  assert.deepEqual(same.vm.folder.value.items, groups)
  assert.equal(same.vm.selected.value.id, groups[0].id)
  assert.equal(same.calls.lists.length, 0)
  same.close()
  const other = harness({ account: accountB, query: { folder: 'constructor' } })
  t.after(() => other.close())
  await other.vm.initialize(); await settle()
  assert.equal(other.vm.folder.value, undefined)
  assert.equal(other.vm.selected.value, undefined)
  assert.deepEqual(other.calls.lists.map(item => item.view), ['desktop'])
})

test('adding a group saves it paused and carries the return URL; existing paused groups are not rewritten', async t => {
  const app = harness({ query: { session: 'group-a', q: 'Group', kind: 'group' } })
  t.after(() => app.close())
  await app.vm.initialize(); await settle()
  await app.vm.configureRobot(); await settle()
  assert.deepEqual(app.calls.saves, [{ group_id: 'group-a', name: 'Group A', enabled: false }])
  assert.equal(app.route.path, '/group')
  assert.match(app.route.query.returnTo, /session=group-a/)
  assert.match(app.route.query.returnTo, /q=Group/)
  app.close()
  cache.clearHistoryWorkspace()
  const existing = harness({ query: { session: 'group-a' }, configuredGroups: [{ group_id: 'group-a', name: 'Group A', enabled: false }] })
  t.after(() => existing.close())
  await existing.vm.initialize(); await settle()
  await existing.vm.configureRobot(); await settle()
  assert.equal(existing.calls.saves.length, 0)
  assert.equal(existing.route.path, '/group')
})

test('return navigation restores messages only after checking the account; switching accounts discards the old workspace', async t => {
  const first = harness({ query: { session: 'group-a', q: 'Group', kind: 'group' } })
  await first.vm.initialize(); await settle(); first.close()
  const restored = harness()
  t.after(() => restored.close())
  await restored.vm.initialize(); await settle()
  assert.equal(restored.calls.accounts, 1)
  assert.equal(restored.vm.restoredHistory.value, true)
  assert.equal(restored.route.query.session, 'group-a')
  assert.equal(restored.route.query.q, 'Group')
  assert.deepEqual(restored.vm.messages.value.map(item => item.messageId), ['group-a-1'])
  restored.close()
  const changed = harness({ account: accountB })
  t.after(() => changed.close())
  await changed.vm.initialize(); await settle()
  assert.equal(changed.vm.selected.value, undefined)
  assert.equal(changed.vm.messages.value.length, 0)
})

test('the account switch invalidator also clears memory when switching back to the same account', async t => {
  const first = harness({ query: { session: 'group-a' } })
  await first.vm.initialize(); await settle(); first.close()
  cache.clearHistoryWorkspace()
  const next = harness()
  t.after(() => next.close())
  await next.vm.initialize(); await settle()
  assert.equal(next.vm.selected.value, undefined)
  assert.equal(next.vm.messages.value.length, 0)
})

test('a slow old conversation request cannot overwrite the newly selected conversation', async t => {
  let resolveOld
  const old = new Promise(resolve => { resolveOld = resolve })
  const app = harness({ messages: id => id === 'group-a' ? old : page([message('new-b')]) })
  t.after(() => app.close())
  await app.vm.initialize(); await settle()
  await app.vm.chooseConversation(groups[0]); await settle()
  await app.vm.chooseConversation(groups[1]); await settle()
  resolveOld(page([message('stale-a')]))
  await settle()
  assert.equal(app.vm.selected.value.id, 'group-b')
  assert.deepEqual(app.vm.messages.value.map(item => item.messageId), ['new-b'])
})

test('conversation and message failures have working retries', async t => {
  let listAttempts = 0
  let messageAttempts = 0
  const requestId = 'a'.repeat(32)
  const app = harness({
    query: { session: 'group-a' },
    conversations: () => { if (++listAttempts === 1) throw new Error('Fixture list unavailable'); return page(groups) },
    messages: () => {
      if (++messageAttempts === 1) throw Object.assign(new Error('逐库密钥清单缺少 message/message_10.db'), { requestId })
      return page([message('recovered')])
    },
  })
  t.after(() => app.close())
  await app.vm.initialize(); await settle()
  assert.match(app.vm.listError.value, /Fixture list unavailable/)
  assert.match(app.vm.messageError.value, /message_10\.db/)
  assert.equal(app.vm.errorRequests.value.message, requestId)
  await app.vm.loadConversations()
  app.vm.retryMessages(); await settle()
  assert.equal(app.vm.listError.value, '')
  assert.equal(app.vm.messageError.value, '')
  assert.equal(app.vm.conversations.value.length, 2)
  assert.deepEqual(app.vm.messages.value.map(item => item.messageId), ['recovered'])
})

test('message paging resumes at the retained offset after returning from another page', async t => {
  const messages = (_id, offset) => offset === 0 ? page([message('m3'), message('m2')], true) : page([message('m1')])
  const first = harness({ query: { session: 'group-a' }, messages })
  await first.vm.initialize(); await settle(); first.close()
  const restored = harness({ messages })
  t.after(() => restored.close())
  await restored.vm.initialize(); await settle()
  assert.equal(restored.vm.moreMessages.value, true)
  await restored.vm.openConversation(restored.vm.selected.value, true); await settle()
  assert.deepEqual(restored.calls.messages, [{ id: 'group-a', offset: 2 }])
  assert.deepEqual(restored.vm.ordered.value.map(item => item.messageId), ['m1', 'm2', 'm3'])
  assert.equal(restored.vm.moreMessages.value, false)
})

test('a different backend account reference clears messages instead of mixing records', async t => {
  let reads = 0
  const app = harness({ query: { session: 'group-a' }, messages: () => page([message('fixture')], false, ++reads === 1 ? 'account-a-ref' : 'account-b-ref') })
  t.after(() => app.close())
  await app.vm.initialize(); await settle()
  await app.vm.openConversation(app.vm.selected.value); await settle()
  assert.match(app.vm.accountError.value, /账号已切换/)
  assert.equal(app.vm.messages.value.length, 0)
  assert.equal(app.vm.conversations.value.length, 0)
})

test('late images follow the latest messages after open or refresh, but stop when the user reads upward', async t => {
  const app = harness({ query: { session: 'group-a' } })
  t.after(() => app.close())
  const timeline = timelineFixture(app, () => 1000)
  const { viewport } = timeline
  await app.vm.initialize(); await settle()
  assert.equal(viewport.scrollTop, 600)
  assert.deepEqual(timeline.scrolls, [{ key: 'group-a-1', align: 'bottom' }])
  timeline.setHeight('group-a-1', 1400)
  await app.vm.onTimelineMediaLoad()
  assert.equal(viewport.scrollTop, 1000, 'image layout growth should keep the latest message visible')

  timeline.setHeight('group-a-1', 1800)
  const pendingLoad = app.vm.onTimelineMediaLoad()
  app.vm.onTimelineWheel({ deltaY: -120 })
  viewport.scrollTop = 700
  app.vm.onTimelineScroll()
  await pendingLoad
  assert.equal(viewport.scrollTop, 700, 'upward intent must beat a queued media-load adjustment')
  timeline.setHeight('group-a-1', 2000)
  await app.vm.onTimelineMediaLoad()
  assert.equal(viewport.scrollTop, 700)

  await app.vm.openConversation(app.vm.selected.value); await settle()
  assert.equal(viewport.scrollTop, 1600)
  timeline.setHeight('group-a-1', 2300)
  await app.vm.onTimelineMediaLoad()
  assert.equal(viewport.scrollTop, 1900, 'an explicit refresh should follow the latest messages again')
})

test('older-message paging and restored reading positions are not pulled to the bottom by image loads', async t => {
  const app = harness({ query: { session: 'group-a' }, messages: (_id, offset) => {
    if (offset === 0) return page([message('m3'), message('m2')], true)
    return page([message('m1')])
  } })
  t.after(() => app.close())
  const timeline = timelineFixture(app, id => id === 'm1' ? 400 : 500)
  await app.vm.initialize(); await settle()
  timeline.viewport.scrollTop = 100
  const anchor = { messageId: 'm2', offset: -100 }
  assert.deepEqual(timeline.firstVisible(), anchor)
  await app.vm.openConversation(app.vm.selected.value, true); await settle()
  assert.deepEqual(timeline.firstVisible(), anchor, 'prepending keeps the same visible message and offset')
  assert.deepEqual(timeline.scrolls.at(-1), { key: 'm2', align: 'top' })
  timeline.setHeight('m3', 700)
  await app.vm.onTimelineMediaLoad()
  assert.deepEqual(timeline.firstVisible(), anchor)
  app.close()

  const restored = harness()
  t.after(() => restored.close())
  // The new mount has a different estimate for the message before the anchor.
  const restoredTimeline = timelineFixture(restored, id => id === 'm1' ? 650 : 500)
  await restored.vm.initialize(); await settle()
  assert.equal(restoredTimeline.viewport.scrollTop, 750)
  assert.deepEqual(restoredTimeline.scrolls, [{ key: 'm2', align: 'top' }])
  assert.deepEqual(restoredTimeline.firstVisible(), anchor)
  restoredTimeline.setHeight('m3', 1100)
  await restored.vm.onTimelineMediaLoad()
  assert.deepEqual(restoredTimeline.firstVisible(), anchor, 'restored history stays on the same message after image growth')
})

test('200-row pages prefetch below 50 remaining rows and preserve scrolling during the request', async t => {
  const account = { ...accountA, account_ref: 'a'.repeat(24) }
  const rows = (newest, count) => Array.from({ length: count }, (_, index) => message(String(newest - index)))
  let resolveOlder
  const app = harness({ account, query: { session: 'group-a' }, messages: (_id, offset, query, limit) => {
    assert.equal(limit, 200)
    if (offset === 0) return { ...page(rows(450, 200), true), next_cursor: 'older-251' }
    if (offset === 200) {
      assert.equal(query.cursor, 'older-251')
      return new Promise(resolve => { resolveOlder = resolve })
    }
    assert.equal(offset, 400)
    assert.equal(query.cursor, 'older-51')
    return page(rows(50, 50))
  } })
  t.after(() => app.close())
  // Deliberately uneven rows, and only rows in the rendered window have DOM nodes.
  const timeline = timelineFixture(app, id => 25 + Number(id) % 4 * 60)
  const { viewport } = timeline
  await app.vm.initialize(); await settle()
  assert.equal(app.calls.messages.length, 1, 'opening must not prefetch')
  viewport.scrollTop = timeline.rowTop(50)
  app.vm.onTimelineScroll()
  await settle()
  assert.equal(app.calls.messages.length, 1, 'exactly 50 rows above the viewport does not prefetch')
  viewport.scrollTop -= 2
  app.vm.onTimelineScroll()
  await settle()
  assert.equal(app.calls.messages.length, 2)
  app.vm.onTimelineWheel({ deltaY: -100 })
  viewport.scrollTop = 111
  app.vm.onTimelineScroll()
  await settle()
  assert.equal(app.calls.messages.length, 2, 'in-flight scrolling cannot duplicate the request')
  const anchor = timeline.firstVisible()
  assert.deepEqual(anchor, { messageId: '251', offset: -111 })
  resolveOlder({ ...page(rows(250, 200), true), next_cursor: 'older-51' })
  await settle()
  assert.deepEqual(timeline.scrolls.at(-1), { key: anchor.messageId, align: 'top' })
  assert.deepEqual(timeline.firstVisible(), anchor, 'anchor uses the final reading position before prepending')
  app.vm.onTimelineScroll()
  await settle()
  assert.equal(app.calls.messages.length, 2, 'the programmatic anchor adjustment cannot prefetch again')
  await app.vm.openConversation(app.vm.selected.value, true); await settle()
  assert.equal(app.vm.messages.value.length, 450)
  assert.equal(new Set(app.vm.messages.value.map(row => row.messageId)).size, 450)
  assert.deepEqual(app.vm.ordered.value.map(row => Number(row.messageId)), Array.from({ length: 450 }, (_, index) => index + 1))
  assert.equal(app.vm.moreMessages.value, false)
  assert.deepEqual(app.calls.messagePages.map(row => row.limit), [200, 200, 200])
})

test('an old prefetch response cannot append after switching conversations', async t => {
  let resolveOlder
  const app = harness({ query: { session: 'group-a' }, messages: (id, offset) => {
    if (id === 'group-b') return page([message('group-b-only')])
    if (offset === 0) return page([message('a2'), message('a1')], true)
    return new Promise(resolve => { resolveOlder = resolve })
  } })
  t.after(() => app.close())
  timelineFixture(app)
  await app.vm.initialize(); await settle()
  app.vm.onTimelineWheel({ deltaY: -100 })
  assert.equal(app.calls.messages.length, 2)
  await app.vm.chooseConversation(groups[1]); await settle()
  resolveOlder(page([message('old-a')]))
  await settle()
  assert.deepEqual(app.vm.messages.value.map(row => row.messageId), ['group-b-only'])
})
