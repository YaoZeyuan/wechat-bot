import { Body, Controller, Get, HttpCode, Inject, Injectable, Optional, Param, Post } from '@nestjs/common'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { access, readFile, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { isIP } from 'node:net'
import { delimiter, isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { serverSettings, type ServerSettings } from '../shared/server-settings.js'
import { ReaderError, record } from '../shared/input.js'
import { RuntimeLogService } from '../observability/runtime-logs.js'

export type AdbResult = { code: number; stdout: string; bytes?: Buffer }
type AdbOptions = { timeoutMs: number; input?: string; binary?: boolean; maxBytes?: number }
export type AdbRunner = (adb: string, args: readonly string[], options: AdbOptions) => Promise<AdbResult>
export type AdbDeviceSession = {
  serial: string
  run(args: readonly string[], options: AdbOptions): Promise<AdbResult>
}
type AdbLocator = (dataDir: string) => Promise<string | null>
type Device = { serial: string; state: string; model: string }
type PairingQr = { id: string; password: string; expires: number }

export const adbRunner = Symbol('adbRunner')
export const adbLocator = Symbol('adbLocator')
const QR_DURATION_SECONDS = 120
const require = createRequire(import.meta.url)

class AdbCommandError extends Error {
  constructor(readonly kind: 'timeout' | 'start' | 'output') {
    super(kind)
  }
}

export const executeAdb: AdbRunner = (adb, args, { timeoutMs, input, binary, maxBytes = 1024 * 1024 }) => new Promise((resolve, reject) => {
  const child = spawn(adb, args, {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const chunks: Buffer[] = []
  let total = 0
  let failure: AdbCommandError | undefined
  const timeout = setTimeout(() => {
    failure = new AdbCommandError('timeout')
    child.kill()
  }, timeoutMs)
  child.stdout.on('data', (chunk: Buffer) => {
    total += chunk.length
    if (total > maxBytes) {
      failure = new AdbCommandError('output')
      child.kill()
      return
    }
    chunks.push(chunk)
  })
  child.stderr.resume()
  child.stdin.on('error', () => undefined)
  child.stdin.end(input)
  child.once('error', () => {
    clearTimeout(timeout)
    reject(new AdbCommandError('start'))
  })
  child.once('close', (code) => {
    clearTimeout(timeout)
    if (failure) {
      reject(failure)
      return
    }
    const output = Buffer.concat(chunks)
    resolve(binary ? { code: code ?? 1, stdout: '', bytes: output } : { code: code ?? 1, stdout: output.toString('utf8') })
  })
})

export const locateAdb: AdbLocator = async (dataDir) => {
  let configured: string | undefined
  try {
    const config = JSON.parse(await readFile(join(dataDir, 'config.json'), 'utf8').then(text => text.replace(/^\uFEFF/, '')))
    if (typeof config.adb_dir === 'string' && isAbsolute(config.adb_dir)) configured = config.adb_dir
  } catch {
    // ADB may still be available to an unconfigured installation via PATH.
  }
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb'
  const override = process.env.WECHAT_BOT_ADB_PATH
  const resources = (process as typeof process & { resourcesPath?: string }).resourcesPath
  const dirs = [
    configured,
    resources ? join(resources, 'tools', 'platform-tools') : undefined,
    process.env.ANDROID_HOME ? join(process.env.ANDROID_HOME, 'platform-tools') : undefined,
    process.env.ANDROID_SDK_ROOT ? join(process.env.ANDROID_SDK_ROOT, 'platform-tools') : undefined,
    ...(process.env.PATH ?? '').split(delimiter).map(entry => entry.trim().replace(/^"|"$/g, '')),
  ]
  const candidates = [
    ...(override && isAbsolute(override) ? [override] : []),
    ...dirs.filter((dir): dir is string => Boolean(dir && isAbsolute(dir))).map(dir => join(dir, exe)),
  ]
  for (const candidate of new Set(candidates)) {
    try {
      await access(candidate, constants.X_OK)
      if ((await stat(candidate)).isFile()) return candidate
    } catch {
      continue
    }
  }
  return null
}

function endpoint(value: unknown) {
  if (typeof value !== 'string' || value.length > 64) throw new ReaderError(422, '请输入手机显示的 IP 地址和端口')
  const raw = value.trim()
  const split = raw.lastIndexOf(':')
  const host = raw.slice(0, split).replace(/^\[|\]$/g, '')
  const digits = raw.slice(split + 1)
  const family = isIP(host)
  const port = Number(digits)
  if (split < 1 || !family || !/^\d{1,5}$/.test(digits) || port < 1 || port > 65535) {
    throw new ReaderError(422, '请输入手机显示的 IP 地址和端口')
  }
  const canonical = family === 6 ? (URL.canParse(`http://[${host}]`) ? new URL(`http://[${host}]`).hostname : `[${host}]`) : host
  return { host: canonical, address: `${canonical}:${port}` }
}

function addressFromBody(value: unknown) {
  if (!record(value)) throw new ReaderError(422, '请输入手机显示的 IP 地址和端口')
  return endpoint(value.address)
}

function parseDevices(output: string): Device[] {
  const rows = output.split(/\r?\n/)
  const start = rows.findIndex(row => row.startsWith('List of devices attached'))
  if (start < 0) return []
  return rows.slice(start + 1).flatMap(line => {
    const [serial, state, ...fields] = line.trim().split(/\s+/)
    if (!serial || !state) return []
    return [{ serial, state, model: fields.find(field => field.startsWith('model:'))?.slice(6) ?? '' }]
  })
}

function parseServices(result: AdbResult) {
  if (result.code !== 0) return []
  return result.stdout.split(/\r?\n/).flatMap(line => {
    const fields = line.trim().split(/\s+/)
    if (fields.length !== 3 || !fields[1]?.startsWith('_adb-tls-')) return []
    try {
      return [{ name: fields[0]!, type: fields[1].replace(/\.$/, ''), ...endpoint(fields[2]) }]
    } catch {
      return []
    }
  })
}

@Injectable()
export class DeviceBridge {
  private busy = false
  private activeQr?: PairingQr

  constructor(
    @Inject(serverSettings) private readonly settings: ServerSettings,
    @Inject(adbRunner) private readonly run: AdbRunner,
    @Inject(adbLocator) private readonly findAdb: AdbLocator,
    @Optional() @Inject(RuntimeLogService) private readonly logs?: RuntimeLogService,
  ) {}

  private async inventory(adb: string) {
    const startedAt = performance.now()
    try {
      const result = await this.run(adb, ['devices', '-l'], { timeoutMs: 6000 })
      if (result.code === 0) return parseDevices(result.stdout)
      this.logs?.lifecycle({ module: '手机连接', event: 'adb_inventory', stage: '设备查询失败', status: 'failed', startedAt })
    } catch (error) {
      this.logs?.lifecycle({ module: '手机连接', event: 'adb_inventory', stage: '设备查询失败', startedAt, error })
    }
    return []
  }

  private async recordWireless<T>(
    operation: 'adb_pair' | 'adb_connect' | 'adb_restart',
    stage: string,
    action: () => Promise<T>,
    count?: (result: T) => number,
  ) {
    const logs = this.logs
    if (!logs) return action()
    return logs.withBusinessTrace(async () => {
      const startedAt = performance.now()
      const input = { module: '手机连接', event: operation, stage, startedAt }
      logs.lifecycle({ ...input, status: 'running' })
      try {
        const result = await action()
        logs.lifecycle({ ...input, status: 'completed', count: count?.(result) })
        return result
      } catch (error) {
        logs.lifecycle({ ...input, status: 'failed', error })
        throw error
      }
    })
  }

  async devices() {
    const adb = await this.findAdb(this.settings.dataDir)
    const devices = adb ? await this.inventory(adb) : []
    return {
      adb, devices, ready: devices.some(device => device.state === 'device'),
      hint: adb ? '' : 'adb 未找到，检查 config.json 的 adb_dir',
    }
  }

  async status() {
    const { devices } = await this.devices()
    return { connected: devices.filter(device => device.state === 'device').length === 1 }
  }

  withReadyDevice<T>(serial: string | undefined, work: (session: AdbDeviceSession) => Promise<T>) {
    return this.exclusive(async () => {
      const adb = await this.adb()
      const ready = (await this.inventory(adb)).filter(device => device.state === 'device')
      const device = serial ? ready.find(item => item.serial === serial) : ready.length === 1 ? ready[0] : undefined
      if (!device) throw new ReaderError(409, serial ? '指定的手机未连接或未授权' : '请连接并授权一台手机')
      return work({
        serial: device.serial,
        run: (args, options) => this.run(adb, ['-s', device.serial, ...args], options),
      })
    })
  }

  private async exclusive<T>(work: () => Promise<T>) {
    if (this.busy) throw new ReaderError(409, '正在执行手机操作，请稍后重试')
    this.busy = true
    try {
      return await work()
    } finally {
      this.busy = false
    }
  }

  private async adb() {
    const path = await this.findAdb(this.settings.dataDir)
    if (!path) throw new ReaderError(503, '找不到 ADB，请检查本机 ADB 路径配置')
    return path
  }

  private async transport(adb: string, address: string, service?: string) {
    const ready = (await this.inventory(adb)).filter(device => device.state === 'device')
    const device = ready.find(item => item.serial === address
      || (service && item.serial === `${service}._adb-tls-connect._tcp`)) ?? null
    return { device, device_count: ready.length }
  }

  private async services(adb: string) {
    const startedAt = performance.now()
    try {
      const result = await this.run(adb, ['mdns', 'services'], { timeoutMs: 2000 })
      if (result.code === 0) return parseServices(result)
      this.logs?.lifecycle({ module: '手机连接', event: 'adb_discovery', stage: '设备发现失败', status: 'failed', startedAt })
    } catch (error) {
      this.logs?.lifecycle({ module: '手机连接', event: 'adb_discovery', stage: '设备发现失败', startedAt, error })
    }
    return []
  }

  private async discover(adb: string, host: string) {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt) await delay(500)
      const matches = (await this.services(adb)).filter(item => item.host === host && item.type === '_adb-tls-connect._tcp')
      if (matches.length !== 1) continue
      const { name, address } = matches[0]!
      const existing = await this.transport(adb, address, name)
      if (existing.device) return existing
      try {
        await this.run(adb, ['connect', address], { timeoutMs: 5000 })
      } catch {
        continue
      }
      const connected = await this.transport(adb, address, name)
      if (connected.device) return connected
    }
    return { device: null, device_count: 0 }
  }

  private async wireless(adb: string, address: ReturnType<typeof endpoint>, pairingCode?: string) {
    const command = pairingCode ? 'pair' : 'connect'
    let response: AdbResult
    try {
      response = await this.run(adb, [command, address.address], {
        timeoutMs: 15_000,
        ...(pairingCode ? { input: pairingCode + '\n' } : {}),
      })
    } catch (error) {
      if (error instanceof AdbCommandError && error.kind === 'timeout') {
        throw new ReaderError(504, 'ADB 操作超时，请确认手机与电脑在同一网络，且端口仍有效')
      }
      throw new ReaderError(503, '无法启动 ADB，请检查 Server 的 ADB 配置')
    }
    const output = response.stdout.toLowerCase()
    const success = pairingCode ? output.includes('successfully paired')
      : output.split(/\r?\n/).some(line => /^(?:already )?connected to /.test(line))
    if (response.code !== 0 || !success) {
      throw new ReaderError(502, pairingCode
        ? '配对失败，请在手机重新打开配对弹窗，核对配对端口和六位配对码'
        : '连接失败，请核对无线调试主页面的连接端口，并确认手机已配对')
    }
    return pairingCode ? this.discover(adb, address.host) : this.transport(adb, address.address)
  }

  pair(body: unknown) {
    const address = addressFromBody(body)
    const code = (body as Record<string, unknown>).code
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) throw new ReaderError(422, '配对码应为六位数字')
    return this.recordWireless('adb_pair', '配对手机',
      () => this.exclusive(async () => this.wireless(await this.adb(), address, code)), result => result.device_count)
  }

  connect(body: unknown) {
    const address = addressFromBody(body)
    return this.recordWireless('adb_connect', '连接手机',
      () => this.exclusive(async () => this.wireless(await this.adb(), address)), result => result.device_count)
  }

  restart() {
    return this.recordWireless('adb_restart', '重启 ADB', () => this.exclusive(async () => {
      const adb = await this.adb()
      try {
        await this.run(adb, ['kill-server'], { timeoutMs: 10_000 })
      } catch {
        throw new ReaderError(503, 'ADB 重启失败（kill-server），请检查本机设备连接')
      }
      try {
        const result = await this.run(adb, ['start-server'], { timeoutMs: 10_000 })
        if (result.code !== 0) throw new Error()
      } catch {
        throw new ReaderError(503, 'ADB 重启失败（start-server），请检查本机设备连接')
      }
      const devices = await this.inventory(adb)
      return { connected: devices.filter(device => device.state === 'device').length === 1 }
    }))
  }

  async qr() {
    const id = 'studio-' + randomBytes(8).toString('hex')
    const password = randomBytes(12).toString('hex')
    const encoder = require('qrcode') as {toString(text: string, options: {type:'svg'; width: number}): Promise<string>}
    const svg = await encoder.toString(`WIFI:T:ADB;S:${id};P:${password};;`, { type: 'svg', width: 256 })
    this.activeQr = { id, password, expires: performance.now() + QR_DURATION_SECONDS * 1000 }
    return { id, image: 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64'), expires_in: QR_DURATION_SECONDS }
  }

  pollQr(id: string) {
    return this.exclusive(async () => {
      const pending = this.activeQr
      if (!pending || pending.id !== id || pending.expires <= performance.now()) {
        throw new ReaderError(410, '二维码已失效，请重新生成')
      }
      const adb = await this.adb()
      const found = (await this.services(adb)).find(item => item.name === id && item.type === '_adb-tls-pairing._tcp')
      if (this.activeQr !== pending || pending.expires <= performance.now()) {
        throw new ReaderError(410, '二维码已失效，请重新生成')
      }
      if (!found) return { status: 'waiting' as const }
      const paired = await this.recordWireless('adb_pair', '扫码配对手机',
        () => this.wireless(adb, found, pending.password), result => result.device_count)
      if (this.activeQr === pending) this.activeQr = undefined
      return { status: 'paired' as const, ...paired }
    })
  }
}

@Controller('api')
export class DeviceController {
  constructor(@Inject(DeviceBridge) private readonly devicesBridge: DeviceBridge) {}

  @Get('devices')
  devices() { return this.devicesBridge.devices() }

  @Get('sender/status')
  status() { return this.devicesBridge.status() }

  @Post('sender/adb/pair')
  @HttpCode(200)
  pair(@Body() body: unknown) { return this.devicesBridge.pair(body) }

  @Post('sender/adb/connect')
  @HttpCode(200)
  connect(@Body() body: unknown) { return this.devicesBridge.connect(body) }

  @Post('sender/adb/restart')
  @HttpCode(200)
  restart() { return this.devicesBridge.restart() }

  @Post('sender/adb/qr')
  @HttpCode(200)
  qr() { return this.devicesBridge.qr() }

  @Post('sender/adb/qr/:id/poll')
  @HttpCode(200)
  pollQr(@Param('id') id: string) { return this.devicesBridge.pollQr(id) }
}
