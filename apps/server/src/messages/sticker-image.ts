import { Controller, Get, Inject, Query, Res } from '@nestjs/common'
import { DOMParser } from '@xmldom/xmldom'
import type { Response } from 'express'
import { createDecipheriv, createHash, randomUUID } from 'node:crypto'
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { cdnRasterMime } from '../moments/moments-cdn.js'
import { ReaderState } from '../reader/reader-state.js'
import { serverSettings, type ServerSettings } from '../shared/server-settings.js'
import type { SqlcipherReader } from '../reader/sqlcipher-reader.js'
import { boundedText, ReaderError, record } from '../shared/input.js'
import { requestPublicCdn } from '../shared/media-cdn.js'
import { candidateImageCodes } from './image-keys.js'

const MAX_STICKER_BYTES = 16 * 1024 * 1024
const MAX_XML_BYTES = 1024 * 1024
const ZSTD_HEADER = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const MD5 = /^[a-f0-9]{32}$/i
const FAILURE_BACKOFF_MS = 30_000
type Rendition = 'original' | 'thumbnail'
type StickerImage = { body: Buffer; mime: string; rendition: Rendition }
type StickerSource = Pick<SqlcipherReader, 'account' | 'root'> & Partial<Pick<SqlcipherReader, 'ownerUsername'>>
type StickerDescriptor = { digest: string; cdnUrl: string; encryptedUrl: string; key?: Buffer }
const downloads = new Map<string, Promise<StickerImage | undefined>>()
const failedDownloads = new Map<string, number>()

function checksum(data: Buffer | string) {
  return createHash('md5').update(data).digest('hex')
}

function stickerDescriptor(raw: unknown): StickerDescriptor | undefined {
  if ((typeof raw !== 'string' && !Buffer.isBuffer(raw)) || raw.length > MAX_XML_BYTES) return undefined
  try {
    const text = typeof raw === 'string' ? raw : (raw.subarray(0, 4).equals(ZSTD_HEADER)
      ? zstdDecompressSync(raw, { maxOutputLength: MAX_XML_BYTES }) : raw).toString('utf8')
    const offset = text.indexOf('<')
    if (offset < 0) return undefined
    const xml = text.slice(offset).replace(/^(<msg>\s*)<\?xml\s+[^?]*\?>/, '$1')
    if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) return undefined
    const root = new DOMParser({ errorHandler: () => { throw new Error() } }).parseFromString(xml, 'application/xml').documentElement
    const emoji = root.tagName === 'emoji' ? root : root.getElementsByTagName('emoji')[0]
    if (!emoji) return undefined
    const digest = emoji.getAttribute('md5')?.toLowerCase()
    if (!digest || !MD5.test(digest)) return undefined
    const key = emoji.getAttribute('aeskey') ?? ''
    return {
      digest, cdnUrl: emoji.getAttribute('cdnurl') ?? '', encryptedUrl: emoji.getAttribute('encrypturl') ?? '',
      key: MD5.test(key) ? Buffer.from(key, 'hex') : undefined,
    }
  } catch {
    return undefined
  }
}

export function stickerDigest(raw: unknown) {
  return stickerDescriptor(raw)?.digest ?? ''
}

function readBounded(path: string, limit: number) {
  let fd: number | undefined
  try {
    if (realpathSync(path) !== path) return undefined
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const file = fstatSync(fd, { bigint: true })
    if (!file.isFile() || file.size <= 0n || file.size > BigInt(limit)) return undefined
    const bytes = Buffer.allocUnsafe(Number(file.size))
    let offset = 0
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (!count) return undefined
      offset += count
    }
    const final = statSync(path, { bigint: true })
    if (final.size === file.size && final.mtimeNs === file.mtimeNs && final.ctimeNs === file.ctimeNs
        && final.dev === file.dev && final.ino === file.ino
        && realpathSync(path) === path) return bytes
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function localKey(store: string) {
  const file = readBounded(join(store, 'emoticon-keys.json'), 4096)
  if (!file) return undefined
  try {
    const value: unknown = JSON.parse(file.toString('utf8').replace(/^\uFEFF/, ''))
    const key = record(value) ? value.emoticon_aes_key : undefined
    if (typeof key === 'string' && MD5.test(key)) return Buffer.from(key, 'hex')
  } catch {
    return undefined
  }
}

function stickerCacheDir(source: StickerSource, dataDir: string) {
  return /^(?!\.{1,2}$)[\w.-]{1,150}$/.test(source.account) ? join(resolve(dataDir), source.account) : ''
}

function cacheStickerFile(store: string, directory: string, name: string, body: Buffer | string) {
  if (!store) return
  let temporary: string | undefined
  try {
    mkdirSync(dirname(store), { recursive: true })
    for (const path of new Set([store, directory])) {
      if (!statSync(path, { throwIfNoEntry: false })) mkdirSync(path, { mode: 0o700 })
      if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) return
    }
    temporary = join(directory, randomUUID() + '.tmp')
    writeFileSync(temporary, body, { flag: 'wx', mode: 0o600 })
    renameSync(temporary, join(directory, name))
    temporary = undefined
  } catch {
    // A failed optional cache write must not hide a readable image.
  } finally {
    if (temporary) {
      try { rmSync(temporary, { force: true }) } catch { /* best effort */ }
    }
  }
}

function decode(body: Buffer, digest: string, rendition: Rendition): StickerImage | undefined {
  const bmp = body.length >= 26 && body.toString('ascii', 0, 2) === 'BM'
    && body.readUInt32LE(2) === body.length
  const mime = cdnRasterMime(body) || (bmp ? 'image/bmp' : '')
  return mime && (rendition === 'thumbnail' || checksum(body) === digest) ? { body, mime, rendition } : undefined
}

function decrypt(body: Buffer, key?: Buffer) {
  if (!key || body.length % 16 !== 0) return undefined
  try {
    const decipher = createDecipheriv('aes-128-cbc', key, key)
    return Buffer.concat([decipher.update(body), decipher.final()])
  } catch {
    return undefined
  }
}

export function readCachedSticker(source: StickerSource, dataDir: string, input: string): StickerImage | undefined {
  if (!MD5.test(input)) return undefined
  const digest = input.toLowerCase()
  const store = stickerCacheDir(source, dataDir)
  const cached = store && readBounded(join(store, 'emoticons', digest + '.bin'), MAX_STICKER_BYTES)
  const fromCache = cached && decode(cached, digest, 'original')
  if (fromCache) return fromCache

  const root = basename(source.root).toLowerCase() === 'db_storage' ? dirname(source.root) : source.root
  let key: Buffer | undefined
  let checked = false
  let thumbnail: StickerImage | undefined
  const encrypted: Array<{ body: Buffer; rendition: Rendition }> = []
  const original = (image: StickerImage) => {
    cacheStickerFile(store, join(store, 'emoticons'), digest + '.bin', image.body)
    return image
  }
  const extensions = ['', '.gif', '.png', '.webp', '.jpg', '.jpeg', '.dat']
  for (const [folder, rendition] of [['Persist', 'original'], ['Thumb', 'thumbnail']] as const) {
    for (const base of [join(root, 'business', 'emoticon'), join(root, 'emoticon')]) {
      for (const suffix of rendition === 'original' ? [''] : ['', '.thumb']) {
        for (const extension of extensions) {
          const body = readBounded(join(base, folder, digest + suffix + extension), MAX_STICKER_BYTES)
          if (!body) continue
          const decoded = decode(body, digest, rendition)
          if (decoded) {
            if (rendition === 'original') return original(decoded)
            thumbnail ??= decoded
            continue
          }
          if (body.length % 16 || cdnRasterMime(body)) continue
          if (!checked) {
            key = store ? localKey(store) : undefined
            checked = true
          }
          const plaintext = decrypt(body, key)
          const decrypted = plaintext && decode(plaintext, digest, rendition)
          if (decrypted) {
            if (rendition === 'original') return original(decrypted)
            thumbnail ??= decrypted
          } else {
            encrypted.push({ body, rendition })
          }
        }
      }
    }
  }
  if (!encrypted.length) return thumbnail
  const codes = candidateImageCodes()
  if (!codes.length) return thumbnail
  let owner = source.account
  try { owner = source.ownerUsername?.() || owner } catch { /* use the account ID */ }
  for (const code of codes) {
    const candidate = createHash('md5').update(code + owner + 'EMOTICON', 'utf8').digest()
    for (const file of encrypted) {
      const plaintext = decrypt(file.body, candidate)
      const image = plaintext && decode(plaintext, digest, file.rendition)
      if (!image) continue
      if (file.rendition === 'original') {
        cacheStickerFile(store, store, 'emoticon-keys.json', JSON.stringify({ emoticon_aes_key: candidate.toString('hex') }))
        return original(image)
      }
      thumbnail ??= image
    }
  }
  return thumbnail
}

function messageStickerDescriptor(source: SqlcipherReader, session: string, message: string) {
  const match = /^((?:biz_)?message_\d{1,10}):(\d{1,19})$/.exec(message)
  if (!match || BigInt(match[2]) > (1n << 63n) - 1n) return undefined
  const table = 'Msg_' + checksum(session)
  const row = source.open(`message/${match[1]}.db`, db => {
    const columns = new Set(db.prepare<[], { name: string }>(`PRAGMA table_info("${table}")`).all().map(column => column.name))
    if (!columns.has('local_type') || !columns.has('local_id')) return undefined
    const raw = ['message_content', 'compress_content'].map(column => columns.has(column) ? column : `NULL AS ${column}`)
    return db.prepare<[bigint], { message_content?: unknown; compress_content?: unknown }>(`
      SELECT ${raw.join(',')} FROM "${table}" WHERE local_id=? AND (local_type & 4294967295)=47 LIMIT 1`)
      .get(BigInt(match[2]))
  })
  if (!row) return undefined
  const plain = stickerDescriptor(row.message_content)
  const compressed = stickerDescriptor(row.compress_content)
  if (!plain || compressed?.digest !== plain.digest) return plain ?? compressed
  return {
    ...plain, cdnUrl: plain.cdnUrl || compressed.cdnUrl,
    encryptedUrl: plain.encryptedUrl || compressed.encryptedUrl, key: plain.key ?? compressed.key,
  }
}

export function readMessageSticker(source: SqlcipherReader, dataDir: string, session: string, message: string) {
  const descriptor = messageStickerDescriptor(source, session, message)
  return descriptor && readCachedSticker(source, dataDir, descriptor.digest)
}

function stickerCdnUrl(input: string) {
  if (input.length > 8192 || /[\\\s\x00-\x1f\x7f-\uffff]/.test(input)
      || !/^https?:\/\/[a-z0-9.-]+(?::\d+)?(?:[/?]|$)/i.test(input)) return undefined
  try {
    const url = new URL(input)
    if (url.username || url.password || url.port || url.hash) return undefined
    if (['vweixinf.tc.qq.com', 'wxapp.tc.qq.com', 'qpic.cn'].includes(url.hostname)
        || /^(?:[a-z0-9-]+\.)+qpic\.cn$/.test(url.hostname)) return url
  } catch {
    return undefined
  }
}

async function downloadSticker(url: URL) {
  // Preserve a recorded HTTP-only Tencent endpoint. Redirects are not followed.
  const reply = await requestPublicCdn(url, AbortSignal.timeout(10_000))
  return reply.status === 200 ? reply.data : undefined
}

export async function previewMessageSticker(source: SqlcipherReader, dataDir: string, session: string, message: string,
  download = downloadSticker): Promise<StickerImage | undefined> {
  const descriptor = messageStickerDescriptor(source, session, message)
  if (!descriptor) return undefined
  const { digest, key } = descriptor
  const cached = readCachedSticker(source, dataDir, digest)
  if (cached?.rendition === 'original') return cached
  const urls = [...new Set([descriptor.cdnUrl, descriptor.encryptedUrl])].map(stickerCdnUrl)
    .filter((url): url is URL => url !== undefined)
  if (!urls.length) return cached

  const store = stickerCacheDir(source, dataDir)
  const identity = JSON.stringify([source.root, store, digest])
  const existing = downloads.get(identity)
  if (existing) return await existing ?? cached
  if ((failedDownloads.get(identity) ?? -Infinity) + FAILURE_BACKOFF_MS > performance.now()) return cached

  const fetchOriginal = async () => {
    for (const url of urls) {
      try {
        const body = await download(url)
        if (!body || !body.length || body.length > MAX_STICKER_BYTES) continue
        const direct = decode(body, digest, 'original')
        const plaintext = direct ? undefined : decrypt(body, key)
        const original = direct ?? (plaintext && decode(plaintext, digest, 'original'))
        if (!original) continue
        cacheStickerFile(store, join(store, 'emoticons'), digest + '.bin', original.body)
        failedDownloads.delete(identity)
        return original
      } catch {
        // Network errors can contain token-bearing URLs. Return the local fallback.
      }
    }
    failedDownloads.set(identity, performance.now())
    if (failedDownloads.size > 512) failedDownloads.delete(failedDownloads.keys().next().value!)
    return undefined
  }
  const operation = fetchOriginal().finally(() => downloads.delete(identity))
  downloads.set(identity, operation)
  return await operation ?? cached
}

@Controller('api/reader/recent')
export class StickerImageController {
  constructor(
    @Inject(ReaderState) private readonly state: ReaderState,
    @Inject(serverSettings) private readonly settings: ServerSettings,
  ) {}

  @Get('emoji')
  async emoji(@Query() query: Record<string, unknown>, @Res() response: Response) {
    const account = boundedText(query.account_ref, '账号引用', 24)
    const session = boundedText(query.session_id, '会话 ID', 256)
    const message = boundedText(query.message_id, '消息 ID', 64)
    const source = this.state.selected(account)
    const image = await previewMessageSticker(source, this.settings.dataDir, session, message)
    this.state.selected(account)
    if (!image) throw new ReaderError(404, '本机没有可读取的表情缓存')
    response.set({
      'Content-Type': image.mime, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'X-Image-Quality': image.rendition,
    }).send(image.body)
  }
}
