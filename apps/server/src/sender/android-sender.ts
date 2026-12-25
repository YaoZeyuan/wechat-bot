import { Inject, Injectable } from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { extname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { DeviceBridge, type AdbDeviceSession } from './device-bridge.js'
import { ReaderError, record } from '../shared/input.js'
import { normalizeSenderText, senderTextParts } from './sender-text.js'
import type { SenderTextSend } from './sender-job-types.js'

type Mention = { group_nickname: string; username: string; remark?: string | null }
type TextDelivery = { type: 'text'; text: string; mentions?: Mention[]; mention_position?: 'start' | 'end' }
type AssetDelivery = { type: 'image' | 'file'; path: string; filename: string }
type Target = { kind: 'contact' | 'group' | 'file_helper'; name: string; originalName?: string }
export type AndroidDelivery = {
  target: Target
  serial?: string
  mode: 'send' | 'dry_run'
  maxChars?: number
  captureScreens?: boolean
  messages: (TextDelivery | AssetDelivery)[]
}
export type AndroidDeliveryResult = { ok: boolean; uncertain: boolean; sent: number; error?: string }
type Progress = (message: string, capture?: { image?: Buffer; textSend?: SenderTextSend }) => void | Promise<void>
type BridgeResult = Record<string, unknown> & { ok: boolean; uncertain?: boolean }

const MAX_ASSET_BYTES = 20 * 1024 * 1024
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const SENDER_PACKAGE = 'local.wechatsender'
const TALKBACK_PACKAGE = 'com.google.android.marvin.talkback'
const TALKBACK_SERVICE = TALKBACK_PACKAGE + '/.TalkBackService'
const TALKBACK_LONG_NAME = TALKBACK_PACKAGE + '/' + TALKBACK_PACKAGE + '.TalkBackService'
const WECHAT_PACKAGE = 'com.tencent.mm'
const LAUNCHER = 'com.tencent.mm/.ui.LauncherUI'
const SHARE_PAGE = 'com.tencent.mm/.ui.tools.ShareImgUI'
const SHARE_WINDOWS = new Set(['MvvmContactListUI', 'SelectConversationUI', 'SendAppMessageWrapperUI',
  'ShareImgUI', 'ConvBoxTransmitUI', 'HalfScreenTransparentActivity'])
const ATTACHMENT_MIME = new Map([
  ['.txt', 'text/plain'], ['.html', 'text/html'], ['.htm', 'text/html'],
  ['.pdf', 'application/pdf'], ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
])

class DeliveryError extends Error {
  constructor(message: string, readonly uncertain = false) {
    super(message)
  }
}

// The bridge sets uncertain=true before pressing Send. Only an explicit false
// with a known picker failure permits a second selection, never a second send.
class ShareSelectionError extends DeliveryError {}
const SHARE_SELECTION_ERRORS = new Set([
  '控件无法点击', // Legacy APKs didn't include the name of the control.
  '分享会话匹配数为 0，请确认手机备注唯一且可搜索',
  '分享折叠入口无法点击', '分享搜索入口无法点击',
  '分享最近聊天会话无法点击', '分享折叠列表会话无法点击', '分享搜索结果会话无法点击',
])

function shellArguments(args: readonly string[]) {
  return args.map(value => "'" + value.replaceAll("'", "'\"'\"'") + "'").join(' ')
}

function talkToBridge(port: number, payload: Record<string, unknown>, canSend: boolean, progress: Progress) {
  return new Promise<BridgeResult>((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port })
    let input = ''
    let dispatched = false
    let processing = false
    let settled = false
    const timeout = setTimeout(() => fail(), 80_000)
    const fail = () => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      socket.destroy()
      reject(new DeliveryError('手机 Sender 无障碍通道未返回可确认的响应', canSend && dispatched))
    }
    const complete = (result: BridgeResult) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      socket.destroy()
      resolve(result)
    }
    socket.setEncoding('utf8')
    socket.setTimeout(3000)
    socket.once('connect', () => {
      dispatched = true
      socket.setTimeout(payload.action === 'status' ? 3000 : payload.action === 'share' ? 40_000 : 25_000)
      socket.write(JSON.stringify(payload) + '\n')
    })
    const consume = async () => {
      while (!settled) {
        const end = input.indexOf('\n')
        if (end < 0) {
          if (Buffer.byteLength(input) >= 16_384) fail()
          return
        }
        const line = input.slice(0, end)
        input = input.slice(end + 1)
        if (Buffer.byteLength(line) >= 16_384) {
          fail()
          return
        }
        try {
          const result: unknown = JSON.parse(line)
          if (!record(result)) {
            fail()
            return
          }
          if (typeof result.progress === 'string') {
            await progress(result.progress)
            if (!settled) socket.write('ack\n')
            continue
          }
          if (typeof result.ok !== 'boolean') {
            fail()
            return
          }
          complete({ ...result, ok: result.ok, uncertain: typeof result.uncertain === 'boolean' ? result.uncertain : undefined })
          return
        } catch {
          fail()
          return
        }
      }
    }
    socket.on('data', (chunk: string) => {
      if (settled) return
      input += chunk
      if (Buffer.byteLength(input) > 64 * 1024) {
        fail()
        return
      }
      if (processing) return
      processing = true
      void consume().catch(fail).finally(() => { processing = false })
    })
    socket.once('timeout', fail)
    socket.once('error', fail)
    socket.once('end', fail)
  })
}

async function bridgeCall(device: AdbDeviceSession, action: string, fields: Record<string, unknown>, progress: Progress,
  canSend = false) {
  let port = 0
  try {
    const forward = await device.run(['forward', 'tcp:0', 'localabstract:wechat_sender'], { timeoutMs: 6000 })
    const choice = forward.stdout.trim()
    if (forward.code !== 0 || !/^\d{1,5}$/.test(choice) || Number(choice) < 1 || Number(choice) > 65_535) {
      throw new DeliveryError('无法建立本机到手机 Sender 的通道')
    }
    port = Number(choice)
    const result = await talkToBridge(port, { action, ...fields }, canSend, progress)
    if (!result.ok) {
      const note = typeof result.error === 'string' ? result.error : '手机 Sender 拒绝了操作'
      if (action === 'share' && fields.group === true && result.uncertain === false && SHARE_SELECTION_ERRORS.has(note)) {
        throw new ShareSelectionError(note)
      }
      throw new DeliveryError(note, canSend && result.uncertain !== false)
    }
    return result
  } catch (error) {
    if (error instanceof DeliveryError) throw error
    throw new DeliveryError('无法访问手机 Sender，请确认手机无障碍服务已开启')
  } finally {
    if (port) {
      await device.run(['forward', '--remove', `tcp:${port}`], { timeoutMs: 5000 }).catch(() => undefined)
    }
  }
}

function shell(device: AdbDeviceSession, args: readonly string[], timeoutMs = 6000) {
  return device.run(['shell', shellArguments(args)], { timeoutMs })
}

async function currentWindow(device: AdbDeviceSession) {
  const result = await shell(device, ['dumpsys', 'window'])
  const match = /mCurrentFocus=Window\{[^\r\n]*\bu(\d+) ([\w.]+)\/([^}\s]+)/.exec(result.stdout)
  return match ? { user: match[1]!, package: match[2]!, activity: match[3]! } : null
}

async function prepareDevice(device: AdbDeviceSession, progress: Progress) {
  const power = await shell(device, ['dumpsys', 'power'])
  if (!/\bmWakefulness=Awake\b/.test(power.stdout)) {
    await progress('手机已息屏，正在唤醒')
    await shell(device, ['input', 'keyevent', 'KEYCODE_WAKEUP'])
  }
  if (!await talkBackRunning(device)) {
    throw new DeliveryError('请先在手机开启 TalkBack，或在「发送记录 → 发送环境诊断」点击「唤醒手机并启用 TalkBack」')
  }
  const active = await currentWindow(device)
  if (active?.package !== WECHAT_PACKAGE) {
    await progress('正在打开手机微信')
    await shell(device, ['am', 'start', '-W', '-n', LAUNCHER], 12_000)
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await delay(500)
    if ((await currentWindow(device))?.package !== WECHAT_PACKAGE) continue
    const status = await bridgeCall(device, 'status', {}, progress).catch(() => null)
    if (typeof status?.nodes === 'number' && status.nodes > 0) return
  }
  throw new DeliveryError('请解锁手机，开启 WeChat Sender 无障碍服务，确认微信已打开')
}

// Older APKs append the visible conversation header and accessibility labels to errors.
// Only copy known reasons and numeric counts into the task history.
function prepareFailure(error: unknown) {
  const message = error instanceof DeliveryError ? error.message : ''
  return /^会话校验失败，标题匹配数 \d+，可编辑控件数 \d+/.exec(message)?.[0]
    ?? /^(?:搜索页本地群聊|目标会话|首页搜索入口|搜索输入框)匹配数为 \d+/.exec(message)?.[0]
    ?? /^(?:首页会话|折叠会话|首页折叠入口|首页搜索入口|搜索结果|控件)(?:控件)?(?:无法点击|已失效)/.exec(message)?.[0]
    ?? /^(?:无障碍未读到前台微信控件|无法返回聊天首页|无法确认聊天首页|无法退出折叠列表|首页有多个同名会话|折叠列表有多个同名会话|输入框文本未通过校验|无法写入文本)/.exec(message)?.[0]
    ?? /^(?:手机 Sender 无障碍通道未返回可确认的响应|无法建立本机到手机 Sender 的通道|无法访问手机 Sender|手机无障碍服务尚未连接)/.exec(message)?.[0]
    ?? '会话定位失败'
}

async function diagnostic(progress: Progress, message: string) {
  try { await progress(message) }
  catch { /* A diagnostic failure must not mask the delivery result or prevent cleanup. */ }
}

async function sendText(device: AdbDeviceSession, target: Target, task: TextDelivery, dryRun: boolean, progress: Progress) {
  const prepare = () => bridgeCall(device, 'prepare', {
    target: target.name, group: target.kind === 'group', original_name: target.originalName ?? '',
  }, progress)
  try {
    await prepare().catch(async error => {
      // Older APKs can see the folded list and the chat input in the same animation frame.
      if (target.kind !== 'group' || !(error instanceof DeliveryError)
          || !/^会话校验失败，标题匹配数 [01]，可编辑控件数 1(?:，|$)/.test(error.message)) throw error
      await diagnostic(progress, '群聊输入框已出现，等待微信更新群标题后重新核对')
      await delay(650)
      await prepare()
    })
  } catch (error) {
    const fallback = !task.mentions?.length && error instanceof DeliveryError
    const reason = prepareFailure(error)
    await diagnostic(progress, reason + (fallback ? '，将改用微信分享' : '，正在返回微信首页'))
    await bridgeCall(device, 'restore_chat_home', {}, progress).catch(() => undefined)
    if (!fallback) throw new DeliveryError(reason, error instanceof DeliveryError && error.uncertain)
    await prepareDevice(device, progress)
    return shareText(device, target, task.text, dryRun, progress)
  }
  const mentions = task.mentions ?? []
  const fields = mentions.length ? {
    mentions, mention_position: task.mention_position ?? 'end', mention_progress: true,
  } : {}
  await bridgeCall(device, mentions.length ? 'mention_text' : 'text', {
    target: target.name, text: task.text, dry_run: dryRun, ...fields,
  }, progress, !dryRun)
}

async function returnFromShare(device: AdbDeviceSession, user: string) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const active = await currentWindow(device)
    if (active?.package !== WECHAT_PACKAGE || active.user !== user || !SHARE_WINDOWS.has(active.activity.split('.').at(-1)!)) return
    if (attempt === 4) {
      await shell(device, ['am', 'start', '-W', '--user', user, '-n', LAUNCHER], 10_000)
      return
    }
    await shell(device, ['input', 'keyevent', 'KEYCODE_BACK'])
    await delay(400)
  }
}

async function waitForShare(device: AdbDeviceSession, user: string, progress: Progress) {
  const deadline = performance.now() + 90_000
  let prompted = false
  let wokeAfterShare = false
  while (performance.now() < deadline) {
    if (!wokeAfterShare) {
      const power = await shell(device, ['dumpsys', 'power'])
      if (power.code === 0 && /\bmWakefulness=/.test(power.stdout) && !/\bmWakefulness=Awake\b/.test(power.stdout)) {
        await progress('等待分享页面时手机已息屏，正在重新唤醒')
        await shell(device, ['input', 'keyevent', 'KEYCODE_WAKEUP'])
        wokeAfterShare = true
      }
    }
    const active = await currentWindow(device)
    if (active?.package === WECHAT_PACKAGE && active.user === user
      && (await bridgeCall(device, 'share_status', {}, progress)).ready === true) return
    if (!prompted && active?.activity.includes('XSpaceResolveActivity')) {
      await progress('检测到双开微信，请在手机上选择原先处于前台的微信实例')
      prompted = true
    }
    await delay(1000)
  }
  throw new DeliveryError('等待微信分享页面超时，未发送消息')
}

async function completeShare(device: AdbDeviceSession, user: string, target: Target, dryRun: boolean, progress: Progress,
  content: { kind: 'text'; text: string } | { kind: 'image' | 'file'; filename: string }) {
  try {
    await waitForShare(device, user, progress)
    await bridgeCall(device, 'share', {
      target: target.name, group: target.kind === 'group', ...content, dry_run: dryRun,
    }, progress, !dryRun).catch(async error => {
      await diagnostic(progress, '微信分享未获得成功回执，正在退出分享页')
      throw error
    })
  } finally {
    await returnFromShare(device, user).catch(() => diagnostic(progress, '微信分享页面未能自动退出，请在手机上返回'))
  }
}

async function shareText(device: AdbDeviceSession, target: Target, text: string, dryRun: boolean, progress: Progress) {
  const window = await currentWindow(device)
  if (window?.package !== WECHAT_PACKAGE) throw new DeliveryError('请先将目标微信打开到前台')
  const user = window.user
  const openPicker = async () => {
    const intent = await shell(device, ['am', 'start', '-W', '--user', user, '-n', SHARE_PAGE,
      '-a', 'android.intent.action.SEND', '-t', 'text/plain', '--es', 'android.intent.extra.TEXT', text], 10_000)
    if (intent.code !== 0 || /Error:|Exception/.test(intent.stdout)) throw new DeliveryError('Android 无法打开微信分享页面')
    await completeShare(device, user, target, dryRun, progress, { kind: 'text', text })
  }
  try {
    await openPicker()
  } catch (error) {
    if (!(error instanceof ShareSelectionError)) throw error
    await delay(650)
    const active = await currentWindow(device)
    if (active?.package !== WECHAT_PACKAGE || active.user !== user || SHARE_WINDOWS.has(active.activity.split('.').at(-1)!)) throw error
    await diagnostic(progress, '分享选群失败，手机确认未点击发送，重新打开分享页核对一次')
    await openPicker()
  }
}

async function shareAsset(device: AdbDeviceSession, target: Target, task: AssetDelivery, dryRun: boolean, progress: Progress) {
  const mime = ATTACHMENT_MIME.get(extname(task.filename).toLowerCase())!
  const active = await currentWindow(device)
  if (active?.package !== WECHAT_PACKAGE) throw new DeliveryError('请先将目标微信打开到前台')
  const user = active.user
  const collection = 'content://media/external/downloads'
  const directory = `Download/WeChatSender-${randomUUID().replaceAll('-', '')}/`
  const condition = ['--where', `relative_path='${directory}'`]
  const content = (action: string, uri: string, ...args: string[]) => ['content', action, '--user', user, '--uri', uri, ...args]
  const local = await readFile(task.path)
  let uri: string | undefined
  let remote: string | undefined

  try {
    const inserted = await shell(device, content('insert', collection, '--bind', `_display_name:s:${task.filename}`,
      '--bind', `mime_type:s:${mime}`, '--bind', `relative_path:s:${directory}`))
    if (inserted.code !== 0) throw new DeliveryError('Android 无法创建本次分享附件')
    const query = await shell(device, content('query', collection, '--projection', '_id:_data', ...condition))
    const rows = [...query.stdout.matchAll(/_id=(\d+), _data=(\/storage\/emulated\/\d+\/Download\/[^\r\n]+)/g)]
    if (query.code !== 0 || rows.length !== 1 || !rows[0]![2]!.endsWith(`/${directory}${task.filename}`)) {
      throw new DeliveryError('Android 未返回可核对的附件共享路径')
    }
    remote = rows[0]![2]!
    if (remote.split('/').some(component => component === '..')) throw new DeliveryError('Android 附件共享路径无效')
    uri = `${collection}/${rows[0]![1]}`
    if ((await shell(device, ['mkdir', '-p', remote.slice(0, remote.lastIndexOf('/'))])).code !== 0) {
      throw new DeliveryError('Android 无法创建临时附件目录')
    }
    if ((await device.run(['push', task.path, remote], { timeoutMs: 30_000 })).code !== 0) {
      throw new DeliveryError('发送到手机的附件复制失败')
    }
    const copied = await device.run(['exec-out', shellArguments(content('read', uri))], {
      timeoutMs: 30_000, binary: true, maxBytes: MAX_ASSET_BYTES,
    })
    if (copied.code !== 0 || !copied.bytes?.equals(local)) throw new DeliveryError('手机临时附件未通过内容校验')
    await progress('已校验手机端附件，正在准备微信分享')
    const intent = await shell(device, ['am', 'start', '-W', '--user', user, '-n', SHARE_PAGE,
      '-a', 'android.intent.action.SEND', '-t', mime, '--grant-read-uri-permission', '-d', uri,
      '--eu', 'android.intent.extra.STREAM', uri], 10_000)
    if (intent.code !== 0 || /Error:|Exception/.test(intent.stdout)) throw new DeliveryError('Android 无法打开微信分享页面')
    await completeShare(device, user, target, dryRun, progress, { kind: task.type, filename: task.filename })
  } finally {
    try {
      const cleaned = await shell(device, uri ? content('delete', uri) : content('delete', collection, ...condition))
      if (cleaned.code !== 0) throw new Error()
      if (remote) await shell(device, ['rmdir', remote.slice(0, remote.lastIndexOf('/'))])
    } catch {
      await diagnostic(progress, '手机上的临时分享附件未能清理')
    }
  }
}

async function validateMessages(job: AndroidDelivery) {
  if (!job.target?.name?.trim() || !job.messages?.length) throw new ReaderError(422, '请填写接收方和要发送的内容')
  if (job.mode !== 'send' && job.mode !== 'dry_run') throw new ReaderError(422, '请指定发送或演练模式')
  const limit = job.maxChars ?? 1800
  const normalized = []
  for (const message of job.messages) {
    if (message.type === 'text') {
      const text = normalizeSenderText(message.text)
      if (!text.trim() || Array.from(text).length > limit) throw new ReaderError(422, `文字不能为空，且最多 ${limit} 字`)
      if (message.mentions?.length && job.target.kind !== 'group') throw new ReaderError(422, '@成员仅支持群聊')
      normalized.push({ ...message, text })
    } else {
      const mime = ATTACHMENT_MIME.get(extname(message.filename).toLowerCase())
      const mediaMatches = mime && (message.type === 'image' ? mime.startsWith('image/') : !mime.startsWith('image/'))
      if (/[\\/\x00-\x1f]/.test(message.filename) || !mediaMatches) throw new ReaderError(422, '附件名称或媒体类型不受支持')
      try {
        const file = await stat(message.path)
        if (!file.isFile() || file.size < 1 || file.size > MAX_ASSET_BYTES) throw new Error()
      } catch {
        throw new ReaderError(422, '附件不存在或大小不符合要求')
      }
      normalized.push(message)
    }
  }
  return normalized
}

async function readScreen(device: AdbDeviceSession, timeoutMs: number) {
  const shot = await device.run(['exec-out', 'screencap', '-p'], { timeoutMs, binary: true, maxBytes: MAX_ASSET_BYTES })
  if (shot.code !== 0 || !shot.bytes?.subarray(0, PNG.length).equals(PNG)) {
    throw new ReaderError(502, '无法读取手机屏幕截图')
  }
  return shot.bytes
}

async function wakeScreen(device: AdbDeviceSession) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const power = await shell(device, ['dumpsys', 'power'], 5000)
    if (power.code === 0 && /\bmWakefulness=Awake\b/.test(power.stdout)) {
      await shell(device, ['wm', 'dismiss-keyguard'], 5000)
      return
    }
    if (attempt === 2) break
    await shell(device, ['input', 'keyevent', 'KEYCODE_WAKEUP'], 5000)
    await delay(500)
  }
  throw new ReaderError(502, '手机屏幕未能唤醒，请检查手机连接后重试')
}

function talkBackRunning(device: AdbDeviceSession) {
  return shell(device, ['dumpsys', 'accessibility'], 4000).then(result => {
    if (result.code !== 0) throw new ReaderError(502, '无法读取手机无障碍服务')
    return /Service\[label=TalkBack,/.test(result.stdout)
  })
}

async function enableTalkBack(device: AdbDeviceSession) {
  if (await talkBackRunning(device)) return
  const installed = await shell(device, ['pm', 'path', TALKBACK_PACKAGE], 5000)
  if (installed.code !== 0 || !/^package:/m.test(installed.stdout)) {
    throw new ReaderError(409, '手机未安装 TalkBack，请在手机设置中确认')
  }
  const read = await shell(device, ['settings', 'get', 'secure', 'enabled_accessibility_services'], 5000)
  if (read.code !== 0 || read.stdout.trim().length > 4096) throw new ReaderError(502, '无法读取已启用的手机无障碍服务')
  const setting = read.stdout.trim()
  const enabled = setting && setting !== 'null' ? setting.split(':') : []
  if (!enabled.includes(TALKBACK_SERVICE) && !enabled.includes(TALKBACK_LONG_NAME)) {
    const write = await shell(device, ['settings', 'put', 'secure', 'enabled_accessibility_services',
      [...enabled, TALKBACK_SERVICE].join(':')], 5000)
    if (write.code !== 0) throw new ReaderError(502, '无法启用 TalkBack，请在手机无障碍设置中启用')
  }
  const deadline = performance.now() + 15_000
  while (performance.now() < deadline) {
    if (await talkBackRunning(device)) return
    await delay(500)
  }
  throw new ReaderError(502, 'TalkBack 尚未运行，请在手机无障碍设置中确认')
}

type HealthCheck = { status: 'ready' | 'unknown' | 'failed'; detail: string }

function readiness(ready: boolean, problem: string): HealthCheck {
  return ready ? { status: 'ready', detail: '' } : { status: 'failed', detail: problem }
}

async function inspectDevice(device: AdbDeviceSession) {
  async function check(work: () => Promise<HealthCheck>): Promise<HealthCheck> {
    try { return await work() }
    catch { return { status: 'unknown', detail: '诊断命令未成功返回' } }
  }
  const [sender, screen, talkback, bridge, wechat] = await Promise.all([
    check(async () => {
      const result = await shell(device, ['pm', 'path', SENDER_PACKAGE], 4000)
      return readiness(result.code === 0 && /^package:/m.test(result.stdout), '未找到 Android Sender 应用')
    }),
    check(async () => {
      const result = await shell(device, ['dumpsys', 'power'], 4000)
      if (result.code !== 0 || !/\bmWakefulness=/.test(result.stdout)) throw new Error()
      return readiness(/\bmWakefulness=Awake\b/.test(result.stdout), '手机屏幕未亮起')
    }),
    check(async () => {
      return readiness(await talkBackRunning(device), '未检测到运行中的 TalkBack')
    }),
    check(async () => {
      const result = await bridgeCall(device, 'status', {}, () => undefined).catch(() => null)
      return readiness(Boolean(result), 'Android Sender 无障碍通道不可用')
    }),
    check(async () => {
      const focused = await currentWindow(device)
      return readiness(focused?.package === WECHAT_PACKAGE, '微信未在手机前台')
    }),
  ])
  return { sender, screen, talkback, bridge, wechat }
}

@Injectable()
export class AndroidSender {
  constructor(@Inject(DeviceBridge) private readonly devices: DeviceBridge) {}

  screen(serial?: string): Promise<Buffer> {
    return this.devices.withReadyDevice(serial, device => readScreen(device, 10_000).catch(() => {
      throw new ReaderError(502, '无法读取手机屏幕截图')
    }))
  }

  health() { return this.devices.withReadyDevice(undefined, inspectDevice) }

  async prepare() {
    return this.devices.withReadyDevice(undefined, async device => {
      await wakeScreen(device)
      await enableTalkBack(device)
      return { ready: true }
    })
  }

  async send(job: AndroidDelivery, progress: Progress = () => undefined): Promise<AndroidDeliveryResult> {
    const messages = await validateMessages(job)
    const dryRun = job.mode === 'dry_run'
    return this.devices.withReadyDevice(job.serial, async device => {
      let sent = 0
      let sentPart = false
      const report: Progress = async (message, capture) => {
        const image = job.captureScreens ? await readScreen(device, 3000).catch(() => undefined) : undefined
        await progress(message, { ...capture, image })
      }
      try {
        await prepareDevice(device, report)
        for (const [index, message] of messages.entries()) {
          sentPart = false
          if (message.type === 'text') {
            const parts = senderTextParts(message.text)
            const mentionIndex = message.mention_position === 'start' ? 0 : parts.length - 1
            for (const [partIndex, text] of parts.entries()) {
              if (parts.length > 1) await report('发送文字第 ' + (partIndex + 1) + '/' + parts.length + ' 段')
              const start = Date.now()
              await sendText(device, job.target, { ...message, text, mentions: partIndex === mentionIndex ? message.mentions : undefined }, dryRun, report)
              sentPart = !dryRun
              await report(dryRun ? '演练步骤已完成' : '手机已确认发送',
                dryRun ? undefined : { textSend: [index, start, Date.now(), text] })
            }
          } else {
            await shareAsset(device, job.target, message, dryRun, report)
            await report(dryRun ? '演练步骤已完成' : '手机已确认发送')
          }
          sent++
        }
        return { ok: true, uncertain: false, sent }
      } catch (error) {
        return error instanceof DeliveryError
          ? { ok: false, uncertain: error.uncertain || sentPart, sent, error: error.message }
          : { ok: false, uncertain: sentPart, sent, error: '手机操作失败，请检查设备连接与微信状态' }
      }
    })
  }
}
