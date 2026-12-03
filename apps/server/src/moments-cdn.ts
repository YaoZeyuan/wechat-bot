import { createHash, randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request } from 'node:https'
import { isIP } from 'node:net'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ReaderError } from './sqlcipher-reader.js'

const CDN_HOSTS = new Set([
  'mmsns.qpic.cn', 'shmmsns.qpic.cn', 'szmmsns.qpic.cn', 'vweixinthumb.tc.qq.com',
  'wxapp.tc.qq.com', 'vweixinf.tc.qq.com', 'mmbiz.qpic.cn',
])
const MAX_BYTES = 16 * 1024 * 1024
const MAX_PIXELS = 40_000_000
const ISAAC_MASK = (1n << 64n) - 1n
const RETRY_MS = 10_000
const MAX_RETRIES = 3
export const MOMENT_EXPORT_WINDOW = 30

export type CdnDescriptor = { url: string; token?: string; key?: string; index?: string; md5?: string }
export type CachedCdnImage = { path: string; mime: string; digest: string }
type Address = { address: string; family: number }
type HttpResponse = { status: number; location?: string; data?: Buffer }
export type CdnTransport = (
  url: URL, address: Address, signal: AbortSignal,
) => Promise<HttpResponse>

function acceptedUrl(value: string, upgrade: boolean) {
  if (typeof value !== 'string' || value.length > 4096 || /[\\\s\x00-\x1f\x7f-\uffff]/.test(value)) return undefined
  const match = /^(https?):\/\/([^/#?]+)(\/[^#]*)$/i.exec(value)
  if (!match || !CDN_HOSTS.has(match[2].toLowerCase()) || (!upgrade && match[1].toLowerCase() !== 'https')) return undefined
  try {
    return new URL(`https://${match[2].toLowerCase()}${match[3]}`)
  } catch {
    return undefined
  }
}

function urlEncode(entries: Array<[string, string]>) {
  const encode = (value: string) => encodeURIComponent(value).replace(/%20/g, '+').replace(/[!'()*]/g, value =>
    '%' + value.charCodeAt(0).toString(16).toUpperCase(),
  )
  return entries.map(([key, value]) => `${encode(key)}=${encode(value)}`).join('&')
}

export function describeCdnResource(descriptor?: CdnDescriptor) {
  const url = descriptor && acceptedUrl(descriptor.url, true)
  if (!descriptor || !url) return undefined
  const token = descriptor.token || ''
  const index = descriptor.index || '1'
  if (token.length > 2048 || !/^\d{1,4}$/.test(index)) return undefined
  const query = [...url.searchParams.entries()]
  const keyedPath = /^\/mmsns\/[A-Za-z0-9_=-]{20,}\/\d{1,5}$/.test(url.pathname)
  const identity = new URL(url.href)
  const identityQuery = query.filter(([key]) => !keyedPath || !['token', 'idx'].includes(key.toLowerCase()))
  const hasField = (field: string) => query.some(([key]) => key.toLowerCase() === field)
  if (token && !hasField('token')) {
    if (!keyedPath) identityQuery.push(['token', token])
    const credentials: Array<[string, string]> = [['token', token]]
    if (!hasField('idx')) credentials.push(['idx', index])
    url.search = [url.search.slice(1), urlEncode(credentials)].filter(Boolean).join('&')
  }
  identity.search = urlEncode(identityQuery)
  const digest = createHash('sha256').update(identity.href).digest('hex')
  const mayDownload = !descriptor.index || descriptor.index === '0'
    || (Boolean(descriptor.token || hasField('token')) && /^\d{1,20}$/.test(descriptor.key ?? ''))
  return { url, identity: digest, mayDownload }
}

export function publicCdnAddress(address: string) {
  if (isIP(address) === 4) {
    const [a, b, c] = address.split('.').map(Number)
    if ([0, 10, 127].includes(a) || a >= 224 || (a === 100 && b >= 64 && b <= 127)
        || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)) return false
    if ((a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99)))
        || (a === 198 && ([18, 19].includes(b) || b === 51 && c === 100)) || (a === 203 && b === 0 && c === 113)) return false
    return true
  }
  if (isIP(address) !== 6 || address.includes('%')) return false
  const canonical = new URL(`https://[${address}]`).hostname.slice(1, -1)
  const [a, b] = canonical.split(':').map(group => Number.parseInt(group || '0', 16))
  return a >= 0x2000 && a <= 0x3fff && a !== 0x2002 && a !== 0x3fff
    && !(a === 0x2001 && (b <= 0x1ff || b === 0xdb8))
}

const pinnedHTTPS: CdnTransport = (url, pinned, signal) => new Promise((resolve, reject) => {
  const outgoing = request(url, {
    method: 'GET', signal, family: pinned.family, servername: url.hostname, agent: false,
    headers: { Accept: 'image/*', 'Accept-Encoding': 'identity' },
    lookup: (_hostname, _options, respond) => respond(null, pinned.address, pinned.family),
  }, response => {
    const status = response.statusCode ?? 502
    const location = response.headers.location
    if (status !== 200) {
      response.destroy()
      resolve({ status, location })
      return
    }
    const size = response.headers['content-length']
    if ((size != null && (!/^\d+$/.test(size) || Number(size) > MAX_BYTES))
        || (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) {
      response.destroy()
      reject(new ReaderError(502, '腾讯 CDN 返回的图片响应不可用'))
      return
    }
    const chunks: Buffer[] = []
    let received = 0
    response.on('data', (part: Buffer) => {
      received += part.length
      if (received > MAX_BYTES) response.destroy(new ReaderError(502, '图片超过大小限制'))
      else chunks.push(part)
    })
    response.on('error', reject)
    response.on('end', () => {
      if (!received || size !== undefined && received !== Number(size)) reject(new ReaderError(502, '图片传输不完整'))
      else resolve({ status, data: Buffer.concat(chunks, received) })
    })
  })
  outgoing.on('error', reject)
  outgoing.end()
})

const dnsLookup = (host: string) => lookup(host, { all: true, order: 'ipv4first' })
type ResolveAddresses = typeof dnsLookup

function abortable<T>(work: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const stopped = () => reject(signal.reason)
    if (signal.aborted) { stopped(); return }
    signal.addEventListener('abort', stopped, { once: true })
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stopped))
  })
}

export async function getCdnImage(url: URL, signal: AbortSignal, transport = pinnedHTTPS, resolver: ResolveAddresses = dnsLookup) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(18_000)])
  let target: URL | undefined = url
  for (let hop = 0; hop < 4; hop++) {
    target = target && acceptedUrl(target.href, false)
    if (!target) throw new ReaderError(400, '图片地址不属于支持的腾讯 CDN')
    let reply: HttpResponse
    try {
      const addresses = await abortable(resolver(target.hostname), deadline)
      if (!addresses.length || addresses.some(entry => entry.family !== isIP(entry.address) || !publicCdnAddress(entry.address))) {
        throw new ReaderError(502, '腾讯 CDN 解析结果不可用')
      }
      reply = await transport(target, addresses[0], AbortSignal.any([deadline, AbortSignal.timeout(8_000)]))
    } catch (error) {
      if (error instanceof ReaderError) throw error
      if (signal.aborted) throw new ReaderError(499, '图片任务已取消')
      throw new ReaderError(502, '当前无法连接腾讯 CDN，请稍后重试')
    }
    if (reply.status === 200 && reply.data && reply.data.length > 0 && reply.data.length <= MAX_BYTES) return reply.data
    if ([301, 302, 303, 307, 308].includes(reply.status) && reply.location && hop < 3) {
      try {
        const location = reply.location
        if (/^[a-z][a-z0-9+.-]*:/i.test(location)) target = acceptedUrl(location, false)
        else if (location.startsWith('//')) target = acceptedUrl(`https:${location}`, false)
        else target = acceptedUrl(new URL(location, target).href, false)
      } catch { target = undefined }
      continue
    }
    if ([401, 403, 404, 410].includes(reply.status)) throw new ReaderError(404, '腾讯 CDN 上的这张图片已失效或无法访问')
    throw new ReaderError(502, '腾讯 CDN 暂时无法提供这张图片')
  }
  throw new ReaderError(502, '图片的重定向次数过多')
}

// ISAAC-64 media decoding mirrors the current Python reader. The seed is
// already supplied with the recorded rendition, and no URL is synthesized.
function mix(state: bigint[]) {
  for (const [i, shift] of [-9, 9, -23, 15, -14, 20, -17, 14].entries()) {
    const e = (i + 4) % 8, f = (i + 5) % 8, h = (i + 7) % 8
    state[i] = (state[i] - state[e]) & ISAAC_MASK
    const word = shift < 0 ? state[h] >> BigInt(-shift) : state[h] << BigInt(shift)
    state[f] ^= word & ISAAC_MASK
    state[h] = (state[h] + state[i]) & ISAAC_MASK
  }
}

export function decodeCdnMedia(data: Buffer, key?: string) {
  if (!key || !/^\d{1,20}$/.test(key) || BigInt(key) > ISAAC_MASK) {
    throw new ReaderError(502, '动态缺少这张图片所需的媒体信息')
  }
  const memory = Array<bigint>(256).fill(0n)
  memory[0] = BigInt(key)
  const state = Array<bigint>(8).fill(0x9e3779b97f4a7c13n)
  for (let i = 0; i < 4; i++) mix(state)
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < 256; i += 8) {
      for (let j = 0; j < 8; j++) state[j] = (state[j] + memory[i + j]) & ISAAC_MASK
      mix(state)
      for (let j = 0; j < 8; j++) memory[i + j] = state[j]
    }
  }
  const decoded = Buffer.allocUnsafe(data.length)
  const shifts = [21, -5, 12, -33]
  let a = 0n, b = 0n, counter = 0n, offset = 0
  while (offset < data.length) {
    counter++
    b = (b + counter) & ISAAC_MASK
    const block = Array<bigint>(256)
    for (let i = 0; i < 256; i++) {
      const x = memory[i]
      const shift = shifts[i % 4]
      a ^= shift < 0 ? a >> BigInt(-shift) : a << BigInt(shift)
      if (i % 4 === 0) a = ~a
      a = (a + memory[(i + 128) % 256]) & ISAAC_MASK
      const y = (memory[Number((x >> 3n) & 255n)] + a + b) & ISAAC_MASK
      memory[i] = y
      b = (memory[Number((y >> 11n) & 255n)] + x) & ISAAC_MASK
      block[i] = b
    }
    for (let i = 255; i >= 0 && offset < data.length; i--) {
      const word = block[i]
      for (let shift = 56n; shift >= 0n && offset < data.length; shift -= 8n) {
        decoded[offset] = data[offset] ^ Number((word >> shift) & 255n)
        offset++
      }
    }
  }
  return decoded
}

function acceptableDimensions(width: number, height: number) {
  return width > 0 && height > 0 && width * height <= MAX_PIXELS
}

export function cdnRasterMime(data: Buffer) {
  if (data.length < 24 || data.length > MAX_BYTES) return undefined
  if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    if (data.toString('ascii', 12, 16) === 'IHDR' && data.readUInt32BE(8) === 13
        && data.toString('ascii', data.length - 8, data.length - 4) === 'IEND'
        && acceptableDimensions(data.readUInt32BE(16), data.readUInt32BE(20))) return 'image/png'
  } else if (data.readUInt16BE(0) === 0xffd8 && data.readUInt16BE(data.length - 2) === 0xffd9) {
    for (let offset = 2; offset + 8 < data.length;) {
      if (data[offset] !== 255) break
      while (data[offset] === 255) offset++
      const marker = data[offset++]
      if (marker === 218) break
      if (offset + 2 > data.length) break
      const size = data.readUInt16BE(offset)
      if (size < 2 || offset + size > data.length) break
      if ([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(marker) && size >= 8) {
        if (acceptableDimensions(data.readUInt16BE(offset + 5), data.readUInt16BE(offset + 3))) return 'image/jpeg'
        break
      }
      offset += size
    }
  } else if (['GIF87a', 'GIF89a'].includes(data.toString('ascii', 0, 6))) {
    if (data.at(-1) === 0x3b && acceptableDimensions(data.readUInt16LE(6), data.readUInt16LE(8))) return 'image/gif'
  } else if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP'
      && data.readUInt32LE(4) + 8 === data.length) {
    const codec = data.toString('ascii', 12, 16)
    if (codec === 'VP8X' && data.length > 30
        && acceptableDimensions(data.readUIntLE(24, 3) + 1, data.readUIntLE(27, 3) + 1)) return 'image/webp'
    if (codec === 'VP8L' && data.length >= 25 && data[20] === 0x2f) {
      const dimensions = data.readUInt32LE(21)
      if (acceptableDimensions((dimensions & 0x3fff) + 1, ((dimensions >>> 14) & 0x3fff) + 1)) return 'image/webp'
    }
    if (codec === 'VP8 ' && data.length >= 30 && data.subarray(23, 26).equals(Buffer.from([0x9d, 1, 0x2a]))
        && acceptableDimensions(data.readUInt16LE(26) & 0x3fff, data.readUInt16LE(28) & 0x3fff)) return 'image/webp'
  }
  return undefined
}

const verified = new Map<string, string | undefined>()
const flights = new Map<string, Promise<CachedCdnImage>>()

function stableCacheDir(root: string, ...segments: string[]) {
  let path = resolve(root)
  for (const segment of segments) {
    const next = join(path, segment)
    mkdirSync(next, { mode: 0o700, recursive: true })
    if (!lstatSync(next).isDirectory() || realpathSync(next) !== next) throw new ReaderError(500, '本机图片缓存目录不可用')
    path = next
  }
  return path
}

function publishFile(directory: string, name: string, data: Buffer | string) {
  const temp = join(directory, `${name}.${randomUUID()}.tmp`)
  try {
    writeFileSync(temp, data, { mode: 0o600, flag: 'wx' })
    renameSync(temp, join(directory, name))
  } finally {
    rmSync(temp, { force: true })
  }
}

export class MomentsCdnCache {
  readonly #directory?: string
  readonly #root: string
  constructor(dataDir: string, readonly accountRef: string, private readonly download = getCdnImage) {
    this.#root = resolve(dataDir)
    if (/^[a-f0-9]{24}$/.test(accountRef)) this.#directory = join(this.#root, 'wechat-cdn-images', accountRef)
  }

  byDigest(input: string) {
    if (!this.#directory || !/^[a-f0-9]{32}$/i.test(input)) return undefined
    const digest = input.toLowerCase()
    const path = join(this.#directory, 'blobs', `${digest}.img`)
    try {
      const metadata = statSync(path, { bigint: true })
      if (!metadata.isFile() || !metadata.size || metadata.size > MAX_BYTES || realpathSync(path) !== path) return undefined
      const key = `${path}\0${metadata.dev}\0${metadata.ino}\0${metadata.size}\0${metadata.mtimeNs}\0${metadata.ctimeNs}`
      if (!verified.has(key)) {
        const data = readFileSync(path)
        const mime = createHash('md5').update(data).digest('hex') === digest ? cdnRasterMime(data) : undefined
        verified.set(key, mime)
        if (verified.size > 2048) verified.delete(verified.keys().next().value!)
      }
      const mime = verified.get(key)
      return mime ? { path, mime, digest } : undefined
    } catch {
      return undefined
    }
  }

  find(descriptor?: CdnDescriptor, thumbnail = false) {
    const resource = describeCdnResource(descriptor)
    if (!this.#directory || !resource) return this.byDigest(descriptor?.md5 || '')
    const pointer = join(this.#directory, thumbnail ? 'thumb' : 'image', `${resource.identity}.ref`)
    try {
      if (realpathSync(pointer) === pointer && statSync(pointer).size === 32) {
        const image = this.byDigest(readFileSync(pointer, 'ascii'))
        if (image) return image
      }
    } catch {
      // Old archives may have imported a blob without the URL pointer.
    }
    return this.byDigest(descriptor?.md5 || '')
  }

  async downloadImage(descriptor?: CdnDescriptor, thumbnail = false, signal = new AbortController().signal) {
    const resource = describeCdnResource(descriptor)
    if (!resource || !this.#directory) throw new ReaderError(404, '这条动态没有受支持的图片地址')
    const existing = this.find(descriptor, thumbnail)
    if (existing) return existing
    if (!resource.mayDownload) throw new ReaderError(404, '动态缺少这张图片所需的媒体信息')
    const key = `${this.#directory}\0${thumbnail}\0${resource.identity}`
    const active = flights.get(key)
    if (active) return abortable(active, signal)
    const operation = (async () => {
      let data = await this.download(resource.url, signal)
      if (signal.aborted) throw new ReaderError(499, '图片任务已取消')
      let mime = cdnRasterMime(data)
      if (!mime) {
        data = decodeCdnMedia(data, descriptor?.key)
        mime = cdnRasterMime(data)
      }
      if (!mime) throw new ReaderError(502, '腾讯 CDN 返回的数据无法解码为图片')
      const digest = createHash('md5').update(data).digest('hex')
      const relative = ['wechat-cdn-images', this.accountRef]
      const blobs = stableCacheDir(this.#root, ...relative, 'blobs')
      const indexes = stableCacheDir(this.#root, ...relative, thumbnail ? 'thumb' : 'image')
      if (!this.byDigest(digest)) publishFile(blobs, `${digest}.img`, data)
      publishFile(indexes, `${resource.identity}.ref`, digest)
      return { path: join(blobs, `${digest}.img`), digest, mime }
    })().finally(() => flights.delete(key))
    flights.set(key, operation)
    return operation
  }
}

let previewDownloads = 0

export async function downloadMomentPreview(cache: MomentsCdnCache, descriptor: CdnDescriptor, thumbnail: boolean, signal: AbortSignal) {
  const cached = cache.find(descriptor, thumbnail)
  if (cached) return cached
  const waitUntil = performance.now() + 3_000
  while (previewDownloads >= 3) {
    if (performance.now() >= waitUntil) throw new ReaderError(503, '正在读取其他图片，请稍后重试')
    try { await delay(100, undefined, { signal }) } catch { throw new ReaderError(499, '图片任务已取消') }
  }
  previewDownloads++
  try {
    return await cache.downloadImage(descriptor, thumbnail, signal)
  } finally {
    previewDownloads--
  }
}

export type QueueOutcome<T extends object, R> = { task: T; result?: R; failed: boolean; reused?: boolean }

export async function processMomentImageQueue<T extends object, R>(
  initial: readonly T[],
  execute: (task: T) => Promise<{ result: R; reused?: boolean }>,
  onChange: (outcome?: QueueOutcome<T, R>, retrying?: number) => void,
  options: { concurrency?: number; retryDelay?: number; retries?: number; signal?: AbortSignal } = {},
) {
  const { retryDelay = RETRY_MS, retries = MAX_RETRIES, signal } = options
  const concurrency = Math.max(1, Math.min(MOMENT_EXPORT_WINDOW, options.concurrency ?? MOMENT_EXPORT_WINDOW))
  type Attempt = { task: T; retries: number; deadline: number }
  const waiting: Attempt[] = []
  const running = new Map<Attempt, Promise<{ attempt: Attempt; result?: R; reused?: boolean; failed: boolean }>>()
  let nextIndex = 0
  let retrying = 0
  while (nextIndex < initial.length || waiting.length || running.size) {
    signal?.throwIfAborted()
    while (running.size < concurrency) {
      const attempt = waiting[0]?.deadline <= performance.now()
        ? waiting.shift() : nextIndex < initial.length ? { task: initial[nextIndex++], retries: 0, deadline: 0 } : undefined
      if (!attempt) break
      running.set(attempt, Promise.resolve().then(() => execute(attempt.task)).then(
        success => ({ attempt, ...success, failed: false }),
        () => ({ attempt, failed: true }),
      ))
    }
    const later = waiting[0]
    const results = [...running.values()]
    const timer = later && running.size < concurrency ? new AbortController() : undefined
    try {
      const current = Promise.race([
        ...results,
        ...(later && timer ? [delay(Math.max(1, later.deadline - performance.now()), undefined, {
          signal: signal ? AbortSignal.any([signal, timer.signal]) : timer.signal,
        })] : []),
      ])
      const result = await (signal ? abortable(current, signal) : current)
      if (!result) continue
      running.delete(result.attempt)
      const attempt = result.attempt
      if (result.failed && attempt.retries < retries) {
        if (attempt.retries === 0) retrying++
        waiting.push({ ...attempt, retries: attempt.retries + 1, deadline: performance.now() + retryDelay })
        onChange(undefined, retrying)
        continue
      }
      if (attempt.retries > 0) retrying--
      onChange({ task: attempt.task, result: result.result, failed: result.failed, reused: result.reused }, retrying)
    } finally {
      timer?.abort()
    }
  }
}
