// node --test apps/web/tests/sender-console.cjs. All files, jobs and device state are fixtures.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const ts = require('typescript')
const vue = require('vue')
const { parse } = require('vue/compiler-sfc')

const read = file => fs.readFileSync(path.join(__dirname, '../src', file), 'utf8')
const js = source => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
const bindings = 'kind, selected, phoneName, body, files, members, mentionedIds, position, dryRun, canSubmit, status, jobId, error, choose, loadMembers, pickFiles, send'
const setup = new Function('require', 'exports', 'window', 'document', 'crypto',
  js(parse(read('App.vue')).descriptor.scriptSetup.content) + '\nreturn {' + bindings + '}')
const loadDraft = new Function('exports', js(read('senderDraft.ts')))
const completed = { status: 'completed', steps: ['fixture finished'], items: ['checked'] }
const group = { id: 'fixture-group', name: '测试组' }
const member = { id: 'fixture-member', name: '列表显示名', group_nickname: '群内昵称', original_name: '原昵称', remark: '备注' }
const settle = () => new Promise(resolve => setImmediate(resolve))
function deferred() {
  let resolve
  const promise = new Promise(yes => { resolve = yes })
  return { promise, resolve }
}
function session(options = {}) {
  const draft = {}
  loadDraft(draft)
  const selectedReaderAccount = vue.ref('fixture-account-a')
  const jobs = [], uploads = []
  let serial = 0
  const api = {
    senderStatus: async () => ({ connected: options.online === true }),
    senderProgress: async () => ({ steps: [] }),
    conversations: async () => ({ items: [group], has_more: false }),
    groupMembers: async () => [member],
    uploadSenderAsset: async (id, file) => { uploads.push(file.name); await options.upload?.() },
    submitSenderJob: async request => { jobs.push(request); return options.result ?? completed },
    senderJob: async () => { throw Error('fixture job status unavailable') },
    ...options.api,
  }
  function mount() {
    const scope = vue.effectScope()
    let init, cleanup, guard
    const dependencies = {
      vue: { ...vue, onMounted: callback => { init = callback }, onUnmounted: callback => { cleanup = callback } },
      'vue-router': { onBeforeRouteLeave: callback => { guard = callback } },
      './api': { api }, './readerContext': { selectedReaderAccount, readerIdentity: value => value }, './senderDraft': draft,
      './SenderOptions.vue': {},
    }
    const timers = { setTimeout: callback => setImmediate(callback), setInterval: () => 1, clearInterval() {} }
    const vm = scope.run(() => setup(id => dependencies[id], {}, timers, { hidden: false }, { randomUUID: () => 'fixture-' + ++serial }))
    init()
    vm.leave = path => { guard({ path }); cleanup(); scope.stop() }
    return vm
  }
  return { mount, jobs, uploads, selectedReaderAccount }
}
function file(vm, name, size = 17) {
  vm.pickFiles({ target: { files: [{ name, size }], value: '' } })
}
async function prepare(vm) {
  vm.kind.value = 'group'
  vm.choose(group)
  vm.phoneName.value = '手机备注'
  await vm.loadMembers()
  vm.mentionedIds.value = [member.id]
  vm.position.value = 'start'
  vm.dryRun.value = true
  vm.body.value = '待发送的正文'
  file(vm, 'fixture.pdf')
}

test('离线允许起草和校验附件，挂载与点击均不提交任务', async () => {
  const app = session()
  const vm = app.mount()
  await settle()
  assert.equal(vm.dryRun.value, false)
  vm.body.value = '草稿'
  file(vm, 'empty.pdf', 0)
  file(vm, 'too-big.jpg', 21 * 1024 * 1024)
  file(vm, 'unsupported.exe')
  assert.equal(vm.files.value.length, 0)
  file(vm, 'ok.png')
  assert.equal(vm.canSubmit.value, false)
  await vm.send()
  assert.deepEqual(app.uploads, [])
  assert.deepEqual(app.jobs, [])
  vm.leave('/')
})

test('离线草稿经设备连接页返回，保留同账号目标、正文、附件、@与演练模式', async () => {
  const app = session()
  const editor = app.mount()
  await prepare(editor)
  editor.leave('/wireless-debug')
  const back = app.mount()
  await settle()
  assert.equal(back.kind.value, 'group')
  assert.equal(back.selected.value.id, group.id)
  assert.equal(back.phoneName.value, '手机备注')
  assert.equal(back.body.value, '待发送的正文')
  assert.equal(back.files.value[0].name, 'fixture.pdf')
  assert.deepEqual(back.mentionedIds.value, [member.id])
  assert.equal(back.position.value, 'start')
  assert.equal(back.dryRun.value, true)
  assert.deepEqual(app.jobs, [])
  back.leave('/')
})

test('设备连接期间切换账号后无上一账号的目标、正文、附件或成员', async () => {
  const app = session()
  const editor = app.mount()
  await prepare(editor)
  editor.leave('/wireless-debug')
  app.selectedReaderAccount.value = 'fixture-account-b'
  const back = app.mount()
  assert.equal(back.kind.value, 'file_helper')
  assert.equal(back.body.value, '')
  assert.equal(back.selected.value, undefined)
  assert.deepEqual(back.files.value, [])
  assert.deepEqual(back.mentionedIds.value, [])
  back.leave('/')
})

test('多次点击仅提交一次，上传期间锁定消息顺序、@昵称和模式', async () => {
  const hold = deferred()
  const app = session({ online: true, upload: () => hold.promise })
  const vm = app.mount()
  await prepare(vm)
  const sending = vm.send()
  await vm.send()
  vm.body.value = '上传期间的改动'
  vm.dryRun.value = false
  hold.resolve()
  await sending
  assert.deepEqual(app.uploads, ['fixture.pdf'])
  assert.equal(app.jobs.length, 1)
  const job = app.jobs[0]
  assert.equal(job.mode, 'dry_run')
  assert.deepEqual(job.target, { kind: 'group', name: '手机备注', id: group.id })
  assert.deepEqual(job.messages, [
    { type: 'file', asset_id: 'fixture-1' },
    { type: 'text', text: '待发送的正文', mentions: [{ username: '原昵称', group_nickname: '群内昵称', remark: '备注' }], mention_position: 'start' },
  ])
  assert.equal(vm.status.value, 'completed')
  vm.leave('/')
})

test('群成员加载途中更改目标会丢弃过期响应', async () => {
  const hold = deferred()
  const app = session({ api: { groupMembers: () => hold.promise } })
  const vm = app.mount()
  vm.kind.value = 'group'
  vm.choose(group)
  const request = vm.loadMembers()
  vm.choose({ id: 'other-group', name: '另一个群' })
  hold.resolve([member])
  await request
  assert.deepEqual(vm.members.value, [])
  assert.deepEqual(vm.mentionedIds.value, [])
  vm.leave('/')
})

test('提交后状态查询失败保留任务 ID，不会自动重发', async () => {
  const app = session({ online: true, result: { status: 'queued', steps: [], items: [] } })
  const vm = app.mount()
  await settle()
  vm.body.value = 'fixture'
  await vm.send()
  assert.equal(app.jobs.length, 1)
  assert.equal(vm.jobId.value, app.jobs[0].request_id)
  assert.equal(vm.status.value, 'unknown')
  assert.match(vm.error.value, /unavailable/)
  vm.leave('/')
})
