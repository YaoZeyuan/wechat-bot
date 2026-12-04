import { Controller, Get, Inject, Query, Res } from '@nestjs/common'
import { DOMParser } from '@xmldom/xmldom'
import type { Response } from 'express'
import { createDecipheriv, createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { cdnRasterMime } from '../moments/moments-cdn.js'
import { ReaderState } from '../reader/reader-state.js'
import { serverSettings, type ServerSettings } from '../shared/server-settings.js'
import type { SqlcipherReader } from '../reader/sqlcipher-reader.js'
import { boundedText, ReaderError, record } from '../shared/input.js'

const MAX_STICKER_BYTES = 16 * 1024 * 1024
const MAX_XML_BYTES = 1024 * 1024
const ZSTD_HEADER = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const MD5 = /^[a-f0-9]{32}$/i
type Rendition = 'original' | 'thumbnail'
type StickerImage = { body: Buffer; mime: string; rendition: Rendition }
type StickerSource = Pick<SqlcipherReader, 'account' | 'root'>

function checksum(data: Buffer | string) {
  return createHash('md5').update(data).digest('hex')
}

export function stickerDigest(raw: unknown) {
  if ((typeof raw !== 'string' && !Buffer.isBuffer(raw)) || raw.length > MAX_XML_BYTES) return ''
  try {
    const text = typeof raw === 'string' ? raw : (raw.subarray(0, 4).equals(ZSTD_HEADER)
      ? zstdDecompressSync(raw, { maxOutputLength: MAX_XML_BYTES }) : raw).toString('utf8')
    const offset = text.indexOf('<')
    if (offset < 0) return ''
    const xml = text.slice(offset).replace(/^(<msg>\s*)<\?xml\s+[^?]*\?>/, '$1')
    if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) return ''
    const root = new DOMParser({ errorHandler: () => { throw new Error() } }).parseFromString(xml, 'application/xml').documentElement
    const emoji = root.tagName === 'emoji' ? root : root.getElementsByTagName('emoji')[0]
    const digest = emoji?.getAttribute('md5')?.toLowerCase()
    return digest && MD5.test(digest) ? digest : ''
  } catch {
    return ''
  }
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
  const account = /^(?!\.{1,2}$)[\w.-]{1,150}$/.test(source.account) ? source.account : ''
  const store = account ? join(dataDir, account) : ''
  const cached = store && readBounded(join(store, 'emoticons', digest + '.bin'), MAX_STICKER_BYTES)
  const fromCache = cached && decode(cached, digest, 'original')
  if (fromCache) return fromCache

  const root = basename(source.root).toLowerCase() === 'db_storage' ? dirname(source.root) : source.root
  let key: Buffer | undefined
  let checked = false
  const extensions = ['', '.gif', '.png', '.webp', '.jpg', '.jpeg', '.dat']
  for (const [folder, rendition] of [['Persist', 'original'], ['Thumb', 'thumbnail']] as const) {
    for (const base of [join(root, 'business', 'emoticon'), join(root, 'emoticon')]) {
      for (const suffix of rendition === 'original' ? [''] : ['', '.thumb']) {
        for (const extension of extensions) {
          const body = readBounded(join(base, folder, digest + suffix + extension), MAX_STICKER_BYTES)
          if (!body) continue
          const decoded = decode(body, digest, rendition)
          if (decoded) return decoded
          if (!checked) {
            key = store ? localKey(store) : undefined
            checked = true
          }
          const plaintext = decrypt(body, key)
          const decrypted = plaintext && decode(plaintext, digest, rendition)
          if (decrypted) return decrypted
        }
      }
    }
  }
}

export function readMessageSticker(source: SqlcipherReader, dataDir: string, session: string, message: string) {
  const match = /^(message_\d{1,10}):(\d{1,19})$/.exec(message)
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
  return readCachedSticker(source, dataDir, stickerDigest(row.message_content) || stickerDigest(row.compress_content))
}

@Controller('api/reader/recent')
export class StickerImageController {
  constructor(
    @Inject(ReaderState) private readonly state: ReaderState,
    @Inject(serverSettings) private readonly settings: ServerSettings,
  ) {}

  @Get('emoji')
  emoji(@Query() query: Record<string, unknown>, @Res() response: Response) {
    const account = boundedText(query.account_ref, '账号引用', 24)
    const session = boundedText(query.session_id, '会话 ID', 256)
    const message = boundedText(query.message_id, '消息 ID', 64)
    const source = this.state.selected(account)
    const image = readMessageSticker(source, this.settings.dataDir, session, message)
    if (!image) throw new ReaderError(404, '本机没有可读取的表情缓存')
    response.set({
      'Content-Type': image.mime, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'X-Image-Quality': image.rendition,
    }).send(image.body)
  }
}
