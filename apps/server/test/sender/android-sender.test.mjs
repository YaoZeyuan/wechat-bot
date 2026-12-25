import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { AndroidSender } from '../../dist/sender/android-sender.js'

const target = { kind: 'group', name: '样例群', originalName: '原始群名' }
const focused = activity => `mCurrentFocus=Window{123 u0 com.tencent.mm/${activity}}`
const ok = (stdout = '') => ({ code: 0, stdout })
const png = Buffer.from('89504e470d0a1a0a0000', 'hex')

async function fixture(t, response, extraCommands = async () => undefined) {
  const actions = []
  const commands = []
  const acknowledgements = []
  const server = createServer(socket => {
    socket.setEncoding('utf8')
    let input = ''
    let awaitingAck
    socket.on('data', chunk => {
      input += chunk
      const end = input.indexOf('\n')
      if (end < 0) return
      const line = input.slice(0, end)
      input = input.slice(end + 1)
      if (awaitingAck) {
        acknowledgements.push(line)
        socket.end(JSON.stringify(awaitingAck) + '\n')
        return
      }
      const request = JSON.parse(line)
      actions.push(request)
      const result = response(request)
      if (!result) {
        socket.end()
      } else if (result.progress) {
        awaitingAck = result.response
        socket.write(JSON.stringify({progress:result.progress}) + '\n')
      } else {
        socket.end(JSON.stringify(result) + '\n')
      }
    })
  })
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const { port } = server.address()
  const run = async (args, options) => {
    commands.push([args, options])
    const overridden = await extraCommands(args, options)
    if (overridden) return overridden
    if (args[0] === 'forward') return args[1] === 'tcp:0' ? ok(String(port)) : ok()
    if (args[0] === 'exec-out' && args[1] === 'screencap') return {...ok(),bytes:png}
    if (args[0] === 'shell' && args[1] === "'dumpsys' 'power'") return ok('mWakefulness=Awake')
    if (args[0] === 'shell' && args[1] === "'dumpsys' 'accessibility'") return ok('Service[label=TalkBack, id=fixture]')
    if (args[0] === 'shell' && args[1] === "'dumpsys' 'window'") return ok(focused('.ui.LauncherUI'))
    assert.fail('unexpected ADB command')
  }
  const sender = new AndroidSender({ withReadyDevice: async (_serial, work) => work({ serial:'fixture-device', run }) })
  return { sender, actions, commands, acknowledgements }
}

test('runs a dry-run message with mentions through the APK protocol and releases all forwards', async t => {
  const {sender,actions,commands,acknowledgements} = await fixture(t, request => {
    if (request.action === 'status') return {ok:true,nodes:5}
    if (request.action === 'mention_text') return {progress:'已选中样例成员',response:{ok:true}}
    return {ok:true}
  })
  const progress = []
  assert.deepEqual(await sender.screen(), png)
  const mentions = [{group_nickname:'成员',username:'fixture-member'}]
  const delivered = await sender.send({
    target, mode:'dry_run',
    messages:[{type:'text',text:'一\r\n二\x00',mentions,mention_position:'start'}],
  }, step => progress.push(step))
  assert.deepEqual(delivered,{ok:true,uncertain:false,sent:1})
  assert.deepEqual(actions.map(row => row.action), ['status','prepare','mention_text'])
  assert.deepEqual(actions[1],{action:'prepare',target:target.name,group:true,original_name:target.originalName})
  assert.deepEqual(actions[2],{
    action:'mention_text',target:target.name,text:'一\n二',dry_run:true,
    mentions,mention_position:'start',mention_progress:true,
  })
  assert.deepEqual(acknowledgements,['ack'])
  assert.ok(progress.includes('已选中样例成员'))
  assert.equal(commands.filter(([args]) => args[1] === '--remove').length, 3)
})

test('marks a missing acknowledgment after a send request as uncertain and does not retry', async t => {
  const {sender,actions} = await fixture(t, request => {
    if (request.action === 'status') return {ok:true,nodes:4}
    if (request.action === 'text') return undefined
    return {ok:true}
  })
  const delivered = await sender.send({target,mode:'send',messages:[
    {type:'text',text:'内容一'},
    {type:'text',text:'不得继续'},
  ]})
  assert.equal(delivered.ok,false)
  assert.equal(delivered.uncertain,true)
  assert.equal(delivered.sent,0)
  assert.deepEqual(actions.map(row => row.action), ['status','prepare','text'])
})

test('captures the exact phone step before acknowledging the bridge and retains normalized send windows', async t => {
  const { sender, acknowledgements } = await fixture(t, request => {
    if (request.action === 'status') return { ok: true, nodes: 4 }
    if (request.action === 'text') return { progress: '表单已填写', response: { ok: true } }
    return { ok: true }
  })
  const records = []
  const done = await sender.send({
    target, mode: 'send', captureScreens: true, messages: [{ type: 'text', text: '合成测试\u0000' }],
  }, async (message, detail) => {
    records.push([message, detail])
    if (message === '表单已填写') assert.equal(acknowledgements.length, 0)
  })
  assert.equal(done.sent, 1)
  assert.deepEqual(acknowledgements, ['ack'])
  assert.deepEqual(records[0][1].image, png)
  const [index, start, end, text] = records[1][1].textSend
  assert.equal(index, 0)
  assert.ok(start <= end)
  assert.equal(text, '合成测试')
})

test('reads Android dependency status without waking the phone or enabling services', async t => {
  const { sender, actions, commands } = await fixture(t, () => ({ ok: true, nodes: 4 }), async args => {
    if (args[1] === "'pm' 'path' 'local.wechatsender'") return ok('package:/test.apk')
    if (args[1] === "'dumpsys' 'accessibility'") return ok('Service[label=TalkBack, id=fixture]')
  })
  const health = await sender.health()
  assert.deepEqual(Object.fromEntries(Object.entries(health).map(([name, state]) => [name, state.status])),
    { sender: 'ready', screen: 'ready', talkback: 'ready', bridge: 'ready', wechat: 'ready' })
  assert.deepEqual(actions.map(action => action.action), ['status'])
  assert.equal(commands.some(([args]) => /'input'|'settings'|'am'/.test(args[1] || '')), false)
})

test('requires TalkBack before accessing the Sender for a send job', async t => {
  const { sender, actions, commands } = await fixture(t, () => ({ ok: true, nodes: 4 }), async args => {
    if (args[1] === "'dumpsys' 'accessibility'") return ok('')
  })
  const result = await sender.send({ target, mode: 'send', messages: [{ type: 'text', text: '样例' }] })
  assert.deepEqual(result, {
    ok: false, uncertain: false, sent: 0, error: '请先在手机开启 TalkBack，或在「发送记录 → 发送环境诊断」点击「唤醒手机并启用 TalkBack」',
  })
  assert.deepEqual(actions, [])
  assert.equal(commands.some(([args]) => /'settings'|'am'/.test(args[1] || '')), false)
})

test('prepares an authorized phone only on explicit action and preserves its other accessibility services', async t => {
  const otherService = 'local.wechatsender/.Bridge:local.fixture/.Accessibility'
  const talkback = 'com.google.android.marvin.talkback/.TalkBackService'
  let awake = false
  let enabled = false
  const { sender, actions, commands } = await fixture(t, () => ({ ok: true }), async args => {
    switch (args[1]) {
      case "'dumpsys' 'power'":
        return ok(awake ? 'mWakefulness=Awake' : 'mWakefulness=Asleep')
      case "'input' 'keyevent' 'KEYCODE_WAKEUP'":
        awake = true
        return ok()
      case "'wm' 'dismiss-keyguard'":
        assert.equal(awake, true)
        return ok()
      case "'dumpsys' 'accessibility'":
        return ok(enabled ? 'Service[label=TalkBack, id=fixture]' : '')
      case "'pm' 'path' 'com.google.android.marvin.talkback'":
        return ok('package:/test-talkback.apk')
      case "'settings' 'get' 'secure' 'enabled_accessibility_services'":
        return ok(otherService)
      case "'settings' 'put' 'secure' 'enabled_accessibility_services' '" + otherService + ':' + talkback + "'":
        enabled = true
        return ok()
    }
  })
  assert.deepEqual(await sender.prepare(), { ready: true })
  assert.deepEqual(await sender.prepare(), { ready: true })
  assert.equal(commands.filter(([args]) => args[1]?.startsWith("'settings' 'put'")).length, 1)
  assert.deepEqual(actions, [])
})

test('uses plain-text sharing after a safe prepare failure only', async t => {
  const { sender, actions } = await fixture(t, request => {
    if (request.action === 'status') return { ok: true, nodes: 4 }
    if (request.action === 'prepare') return { ok: false, error: '会话定位失败' }
    if (request.action === 'share_status') return { ok: true, ready: true }
    return { ok: true }
  }, async args => {
    if (args[0] === 'shell' && args[1].startsWith("'am' 'start'")) return ok()
  })
  const result = await sender.send({
    target, mode: 'dry_run', messages: [{ type: 'text', text: '备用分享文本' }],
  })
  assert.equal(result.ok, true)
  assert.deepEqual(actions.map(request => request.action), [
    'status', 'prepare', 'restore_chat_home', 'status', 'share_status', 'share',
  ])
  assert.deepEqual(actions.at(-1), {
    action: 'share', target: target.name, group: true, kind: 'text', text: '备用分享文本', dry_run: true,
  })
  actions.length = 0
  const mentioned = await sender.send({
    target, mode: 'dry_run', messages: [{ type: 'text', text: '需提及', mentions: [{ group_nickname: '示例', username: 'fixture' }] }],
  })
  assert.equal(mentioned.ok, false)
  assert.deepEqual(actions.map(request => request.action), ['status', 'prepare', 'restore_chat_home'])
})

test('rechecks a folded chat with a visible input before touching the message, then submits once', async t => {
  let prepared = false
  const { sender, actions } = await fixture(t, request => {
    if (request.action === 'status') return { ok: true, nodes: 202 }
    if (request.action === 'prepare' && !prepared) {
      prepared = true
      return { ok: false, error: '会话校验失败，标题匹配数 0，可编辑控件数 1，页面控件：折叠的聊天' }
    }
    return { ok: true }
  })
  const result = await sender.send({ target, mode: 'send', messages: [{ type: 'text', text: '测试' }] })
  assert.equal(result.ok, true)
  assert.deepEqual(actions.map(r => r.action), ['status', 'prepare', 'prepare', 'text'])
  assert.deepEqual(actions[1], actions[2])
  assert.equal(actions[3].dry_run, false)
})

test('only reopens a stale group picker once and only with an explicit pre-send failure', async t => {
  for (const [failure, expected, completed] of [
    [{ error: '控件无法点击', uncertain: false }, 2, true],
    [{ error: '分享搜索结果会话无法点击', uncertain: false }, 2, true],
    [{ error: '分享会话匹配数为 0，请确认手机备注唯一且可搜索', uncertain: false }, 2, false],
    [{ error: '控件无法点击', uncertain: true }, 1, false],
    [{ error: '控件无法点击' }, 1, false],
    [{ error: '分享发送按钮无法点击', uncertain: false }, 1, false],
    [{ error: '分享演练取消按钮无法点击', uncertain: false }, 1, false],
    [{ error: '分享会话匹配数为 2，请确认手机备注唯一且可搜索', uncertain: false }, 1, false],
    [{ error: '分享确认页未核对到唯一收件人', uncertain: false }, 1, false],
  ]) {
    let attempts = 0
    const { sender, actions } = await fixture(t, request => {
      if (request.action === 'status') return { ok: true, nodes: 202 }
      if (request.action === 'prepare') return { ok: false, error: '会话定位失败' }
      if (request.action === 'share_status') return { ok: true, ready: true }
      if (request.action === 'share') {
        attempts++
        return attempts === 2 && completed ? { ok: true } : { ok: false, ...failure }
      }
      return { ok: true }
    }, async args => {
      if (args[1].startsWith("'am' 'start'")) return ok()
    })
    const result = await sender.send({ target, mode: 'send', messages: [{ type: 'text', text: '测试' }] })
    assert.equal(result.ok, completed)
    assert.equal(attempts, expected)
    if (expected === 2) assert.deepEqual(...actions.filter(r => r.action === 'share'))
    assert.equal(result.uncertain, failure.uncertain !== false)
  }
})

test('never reopens a stale picker when the foreground WeChat profile changes', async t => {
  let switched = false
  const { sender, actions } = await fixture(t, request => {
    if (request.action === 'status') return { ok: true, nodes: 200 }
    if (request.action === 'prepare') return { ok: false, error: '会话定位失败' }
    if (request.action === 'share_status') return { ok: true, ready: true }
    if (request.action === 'share') {
      switched = true
      return { ok: false, error: '控件无法点击', uncertain: false }
    }
    return { ok: true }
  }, async args => {
    if (args[1].startsWith("'am' 'start'")) return ok()
    if (switched && args[1] === "'dumpsys' 'window'") return ok(focused('.ui.LauncherUI').replace('u0 ', 'u999 '))
  })
  const result = await sender.send({ target, mode: 'dry_run', messages: [{ type: 'text', text: '测试' }] })
  assert.equal(result.ok, false)
  const requests = actions.filter(item => item.action === 'share')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].dry_run, true)
})

test('captures the chat and share failures before either screen is dismissed, omitting private labels', async t => {
  const trace = []
  let sharing = false
  const { sender, actions } = await fixture(t, request => {
    if (request.action === 'status') return { ok: true, nodes: 4 }
    if (request.action === 'prepare') return {
      ok: false, error: '会话校验失败，标题匹配数 0，可编辑控件数 1，页面控件：顶部候选节点：私人信息',
    }
    if (request.action === 'restore_chat_home') trace.push('restore')
    if (request.action === 'share_status') return { ok: true, ready: true }
    if (request.action === 'share') return { ok: false, error: '分享搜索结果无法点击' }
    return { ok: true }
  }, async args => {
    if (args[1] === 'screencap') trace.push(sharing ? 'share screenshot' : 'chat screenshot')
    if (args[1].startsWith("'am' 'start'")) {
      sharing = true
      return ok()
    }
    if (args[1] === "'dumpsys' 'window'" && sharing) return ok(focused('.ui.transmit.SelectConversationUI'))
    if (args[1] === "'input' 'keyevent' 'KEYCODE_BACK'") {
      trace.push('back')
      sharing = false
      return ok()
    }
  })
  const steps = []
  const delivered = await sender.send({
    target, mode: 'dry_run', captureScreens: true, messages: [{ type: 'text', text: '测试' }],
  }, (message, detail) => steps.push([message, detail.image]))
  assert.deepEqual(trace, ['chat screenshot', 'chat screenshot', 'restore', 'share screenshot', 'back'])
  assert.deepEqual(steps, [
    ['群聊输入框已出现，等待微信更新群标题后重新核对', png],
    ['会话校验失败，标题匹配数 0，可编辑控件数 1，将改用微信分享', png],
    ['微信分享未获得成功回执，正在退出分享页', png],
  ])
  assert.deepEqual(delivered, { ok: false, uncertain: false, sent: 0, error: '分享搜索结果无法点击' })
  assert.equal(actions.filter(request => request.action === 'share').length, 1)
})

test('diagnostic failures never replace an uncertain share result or trigger a second attempt', async t => {
  const { sender, actions, commands } = await fixture(t, request => {
    if (request.action === 'status') return { ok: true, nodes: 4 }
    if (request.action === 'prepare') return { ok: false, error: '私人信息' }
    if (request.action === 'share_status') return { ok: true, ready: true }
    if (request.action === 'share') return { ok: false, uncertain: true, error: '已点击分享发送，但未核对到消息' }
    return { ok: true }
  }, async args => {
    if (args[1].startsWith("'am' 'start'")) return ok()
  })
  const steps = []
  const delivered = await sender.send({
    target, mode: 'send', messages: [{ type: 'text', text: '测试' }, { type: 'text', text: '停止' }],
  }, async message => {
    steps.push(message)
    throw new Error('诊断记录失败')
  })
  assert.deepEqual(steps, ['会话定位失败，将改用微信分享', '微信分享未获得成功回执，正在退出分享页'])
  assert.deepEqual(delivered, { ok: false, uncertain: true, sent: 0, error: '已点击分享发送，但未核对到消息' })
  assert.deepEqual(actions.map(request => request.action), [
    'status', 'prepare', 'restore_chat_home', 'status', 'share_status', 'share',
  ])
  assert.equal(actions.at(-1).dry_run, false)
  assert.equal(commands.some(([args]) => args[1] === 'screencap'), false)
})

test('verifies the exact attachment bytes before asking the APK to share and cleans up', async t => {
  const temp = await realpath(tmpdir())
  const work = await mkdtemp(join(temp, 'wechat-bot-android-fixture-'))
  assert.equal(dirname(await realpath(work)),temp)
  assert.match(basename(work),/^wechat-bot-android-fixture-/)
  t.after(() => rm(work,{recursive:true,force:true}))
  await mkdir(join(work,'assets'))
  const filename = "样例 O'Brien.html"
  const path = join(work,'assets',filename)
  const body = Buffer.from('<article>验证附件</article>','utf8')
  await writeFile(path,body)
  let directory
  let copyingChecked = false
  const {sender,actions,commands} = await fixture(t, request => {
    if (request.action === 'status') return {ok:true,nodes:4}
    if (request.action === 'share_status') return {ok:true,ready:true}
    if (request.action === 'share') assert.equal(copyingChecked,true)
    return {ok:true}
  }, async (args, options) => {
    const command = args[1] ?? ''
    if (command.includes("'content' 'insert'")) {
      assert.ok(command.includes("O'\"'\"'Brien.html"))
      directory = /relative_path:s:(Download\/WeChatSender-[0-9a-f]+\/)/.exec(command)?.[1]
      assert.ok(directory)
      return ok()
    }
    if (command.includes("'content' 'query'")) return ok(`Row: 0 _id=33, _data=/storage/emulated/0/${directory}${filename}`)
    if (args[0] === 'push') {
      assert.deepEqual(args,['push',path,`/storage/emulated/0/${directory}${filename}`])
      return ok()
    }
    if (args[0] === 'exec-out' && command.includes("'content' 'read'")) {
      assert.equal(options.binary,true)
      copyingChecked = true
      return {...ok(),bytes:body}
    }
    if (args[0] === 'shell' && !command.includes("'dumpsys'")) return ok()
  })
  const delivered = await sender.send({target,mode:'dry_run',messages:[{type:'file',path,filename}]})
  assert.deepEqual(delivered,{ok:true,uncertain:false,sent:1})
  assert.deepEqual(actions.map(row => row.action), ['status','share_status','share'])
  assert.equal(actions[2].dry_run,true)
  assert.ok(commands.some(([args]) => args[1]?.includes("'content' 'delete'")))
})
