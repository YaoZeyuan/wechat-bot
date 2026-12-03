import { Inject, Injectable } from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { extname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { DeviceBridge, type AdbDeviceSession } from './device-bridge.js'
import { ReaderError, record } from './sqlcipher-reader.js'

type Mention = { group_nickname: string; username: string; remark?: string | null }
type TextDelivery = { type: 'text'; text: string; mentions?: Mention[]; mention_position?: 'start' | 'end' }
type AssetDelivery = { type: 'image' | 'file'; path: string; filename: string }
type Target = { kind: 'contact' | 'group' | 'file_helper'; name: string; originalName?: string }
export type AndroidDelivery = {
  target: Target
  serial?: string
  mode: 'send' | 'dry_run'
  maxChars?: number
  messages: (TextDelivery | AssetDelivery)[]
}
export type AndroidDeliveryResult = { ok: boolean; uncertain: boolean; sent: number; error?: string }
type Progress = (message: string) => void
type BridgeResult = Record<string, unknown> & { ok: boolean; uncertain?: boolean }

const MAX_ASSET_BYTES = 20 * 1024 * 1024
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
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

function shellArguments(args: readonly string[]) {
  return args.map(value => "'" + value.replaceAll("'", "'\"'\"'") + "'").join(' ')
}

function normalizeText(value: string) {
  return value.replace(/\r\n?/g, '\n').replace(/\p{Cc}/gu, char => char === '\n' || char === '\t' ? char : '')
}

function talkToBridge(port: number, payload: Record<string, unknown>, canSend: boolean, progress: Progress) {
  return new Promise<BridgeResult>((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port })
    let input = ''
    let dispatched = false
    const timeout = setTimeout(() => fail(), 80_000)
    const fail = () => {
      clearTimeout(timeout)
      socket.destroy()
      reject(new DeliveryError('手机 Sender 无障碍通道未返回可确认的响应', canSend && dispatched))
    }
    const complete = (result: BridgeResult) => {
      clearTimeout(timeout)
      socket.destroy()
      resolve(result)
    }
    socket.setEncoding('utf8')
    socket.setTimeout(3000)
    socket.once('connect', () => {
      dispatched = true
      socket.setTimeout(payload.action === 'status' ? 3000 : 25_000)
      socket.write(JSON.stringify(payload) + '\n')
    })
    socket.on('data', (chunk: string) => {
      input += chunk
      for (;;) {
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
            progress(result.progress)
            socket.write('ack\n')
            continue
          }
          if (typeof result.ok !== 'boolean') {
            fail()
            return
          }
          complete({ ...result, ok: result.ok, uncertain: result.uncertain === true })
          return
        } catch {
          fail()
          return
        }
      }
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
      throw new DeliveryError(note, canSend && result.uncertain === true)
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
    progress('手机已息屏，正在唤醒')
    await shell(device, ['input', 'keyevent', 'KEYCODE_WAKEUP'])
  }
  const active = await currentWindow(device)
  if (active?.package !== WECHAT_PACKAGE) {
    progress('正在打开手机微信')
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

async function sendText(device: AdbDeviceSession, target: Target, task: TextDelivery, dryRun: boolean, progress: Progress) {
  try {
    await bridgeCall(device, 'prepare', {
      target: target.name, group: target.kind === 'group', original_name: target.originalName ?? '',
    }, progress)
  } catch (error) {
    await bridgeCall(device, 'restore_chat_home', {}, progress).catch(() => undefined)
    throw error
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
  let shareStarted = false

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
    progress('已校验手机端附件，正在准备微信分享')
    const intent = await shell(device, ['am', 'start', '-W', '--user', user, '-n', SHARE_PAGE,
      '-a', 'android.intent.action.SEND', '-t', mime, '--grant-read-uri-permission', '-d', uri,
      '--eu', 'android.intent.extra.STREAM', uri], 10_000)
    if (intent.code !== 0 || /Error:|Exception/.test(intent.stdout)) throw new DeliveryError('Android 无法打开微信分享页面')
    shareStarted = true
    const deadline = performance.now() + 90_000
    while (performance.now() < deadline) {
      const foreground = await currentWindow(device)
      if (foreground?.package === WECHAT_PACKAGE && foreground.user === user
        && (await bridgeCall(device, 'share_status', {}, progress)).ready === true) {
        await bridgeCall(device, 'share', {
          target: target.name, group: target.kind === 'group', kind: task.type, filename: task.filename, dry_run: dryRun,
        }, progress, !dryRun)
        return
      }
      await delay(1000)
    }
    throw new DeliveryError('等待微信分享页面超时，附件未发送')
  } finally {
    if (shareStarted) {
      await returnFromShare(device, user).catch(() => progress('微信分享页面未能自动退出，请在手机上返回'))
    }
    try {
      const cleaned = await shell(device, uri ? content('delete', uri) : content('delete', collection, ...condition))
      if (cleaned.code !== 0) throw new Error()
      if (remote) await shell(device, ['rmdir', remote.slice(0, remote.lastIndexOf('/'))])
    } catch {
      progress('手机上的临时分享附件未能清理')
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
      const text = normalizeText(message.text)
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

@Injectable()
export class AndroidSender {
  constructor(@Inject(DeviceBridge) private readonly devices: DeviceBridge) {}

  screen(serial?: string): Promise<Buffer> {
    return this.devices.withReadyDevice(serial, async device => {
      const shot = await device.run(['exec-out', 'screencap', '-p'], {
        timeoutMs: 10_000, binary: true, maxBytes: MAX_ASSET_BYTES,
      }).catch(() => null)
      if (!shot || shot.code !== 0 || !shot.bytes?.subarray(0, PNG.length).equals(PNG)) {
        throw new ReaderError(502, '无法读取手机屏幕截图')
      }
      return shot.bytes
    })
  }

  async send(job: AndroidDelivery, progress: Progress = () => undefined): Promise<AndroidDeliveryResult> {
    const messages = await validateMessages(job)
    const dryRun = job.mode === 'dry_run'
    return this.devices.withReadyDevice(job.serial, async device => {
      let sent = 0
      try {
        await prepareDevice(device, progress)
        for (const message of messages) {
          if (message.type === 'text') {
            await sendText(device, job.target, message, dryRun, progress)
          } else {
            await shareAsset(device, job.target, message, dryRun, progress)
          }
          sent++
          progress(dryRun ? '演练步骤已完成' : '手机已确认发送')
        }
        return { ok: true, uncertain: false, sent }
      } catch (error) {
        return error instanceof DeliveryError
          ? { ok: false, uncertain: error.uncertain, sent, error: error.message }
          : { ok: false, uncertain: false, sent, error: '手机操作失败，请检查设备连接与微信状态' }
      }
    })
  }
}
