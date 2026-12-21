import { Controller, Get, Inject, Query, Res } from '@nestjs/common'
import { createDecipheriv, createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, parse, relative, sep } from 'node:path'
import { Buffer } from 'node:buffer'
import { zstdDecompressSync } from 'node:zlib'
import type { Response } from 'express'
import { ReaderState } from '../reader/reader-state.js'
import { serverSettings, type ServerSettings } from '../shared/server-settings.js'
import type { SqlcipherReader } from '../reader/sqlcipher-reader.js'
import { ReaderError, record } from '../shared/input.js'
import { MomentsCdnCache } from '../moments/moments-cdn.js'
import { ensureImageKeys } from './image-keys.js'
import { decodeMessage } from './message-content.js'
import { rasterDimensions } from './raster-dimensions.js'
import { decodeWxgfImage } from './wxgf-image.js'

const IMAGE_LIMIT = 64 * 1024 * 1024
const V1 = Buffer.from([7, 8, 86, 49, 8, 7])
const V2 = Buffer.from([7, 8, 86, 50, 8, 7])
const PNG_START = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const PNG_END = Buffer.from([73, 69, 78, 68, 174, 66, 96, 130])
const zstdStart = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
type ImageKeys = { aes?: Buffer; xor?: number }
type Quality = 'original' | 'preview' | 'thumbnail'
type ImageFile = { body: Buffer; mediaType: string; status: Quality }
type Row = Record<string, unknown>
type MediaRow = { localId: bigint; type: number; stamp: bigint; content: unknown; alternate?: unknown; packed: unknown }
const FILE_MONTH = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit' })

export function localImageDescriptor(accountRef: string, sessionId: string, messageId: string, typeCode: number) {
  if ((typeCode >>> 0) !== 3) return undefined
  const query = new URLSearchParams({ account_ref: accountRef, session_id: sessionId, message_id: messageId })
  return { status: 'local', url: '/api/reader/recent/image?' + query.toString() }
}

function imageType(data: Buffer) {
  if (data.subarray(0, 3).equals(Buffer.from([255, 216, 255])) && data.subarray(-64).includes(Buffer.from([255, 217]))) return 'image/jpeg'
  if (data.subarray(0, 8).equals(PNG_START) && data.subarray(-8).equals(PNG_END)) return 'image/png'
  if (/^GIF8[79]a$/.test(data.toString('ascii', 0, 6)) && data.at(-1) === 59) return 'image/gif'
  if (data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP'
      && data.readUInt32LE(4) + 8 === data.length) return 'image/webp'
  if (data.length >= 26 && data.toString('ascii', 0, 2) === 'BM' && data.readUInt32LE(2) === data.length) return 'image/bmp'
  return ''
}

function xor(data: Buffer, key: number) {
  return Buffer.from(data.map(byte => byte ^ key))
}

export function decodeImage(data: Buffer, keys: ImageKeys = {}) {
  const image = decodedImage(data)
  if (image || data.toString('ascii', 0, 4) === 'wxgf') return image
  const header = data.subarray(0, 6)
  if (header.equals(V1) || header.equals(V2)) {
    if (data.length < 15) return undefined
    const aesSize = data.readUInt32LE(6)
    const xorSize = data.readUInt32LE(10)
    const middle = 15 + 16 * (Math.floor(aesSize / 16) + 1)
    const tail = data.length - xorSize
    const key = header.equals(V1) ? Buffer.from('cfcd208495d565ef') : keys.aes
    if (middle > tail || key?.length !== 16 || (xorSize && keys.xor === undefined)) return undefined
    try {
      const decipher = createDecipheriv('aes-128-ecb', key, null)
      const head = Buffer.concat([decipher.update(data.subarray(15, middle)), decipher.final()])
      if (head.length !== aesSize) return undefined
      data = Buffer.concat([head, data.subarray(middle, tail), xorSize ? xor(data.subarray(tail), keys.xor!) : Buffer.alloc(0)])
    } catch {
      return undefined
    }
  } else if (keys.xor !== undefined) {
    data = xor(data, keys.xor)
  }
  return decodedImage(data)
}

function decodedImage(data: Buffer) {
  const mediaType = imageType(data)
  if (mediaType) return { body: data, mediaType }
  const jpeg = decodeWxgfImage(data)
  if (jpeg) return { body: jpeg, mediaType: 'image/jpeg' }
}

function readableFile(root: string, path: string, max: number) {
  try {
    const canonical = realpathSync(path)
    const child = relative(root, canonical)
    if (isAbsolute(child) || child === '..' || child.startsWith('..' + sep)) return undefined
    const file = statSync(canonical)
    if (file.isFile() && file.size > 0 && file.size <= max) return readFileSync(canonical)
  } catch {
    return undefined
  }
}

function imageKeys(dataDir: string, account: string): ImageKeys {
  const file = /^(?!\.{1,2}$)[\w.-]{1,150}$/.test(account) ? join(dataDir, account, 'image-keys.json') : undefined
  try {
    const data = (file && readableFile(dataDir, file, 32 * 1024)) || readableFile(dataDir, join(dataDir, 'image-keys.json'), 32 * 1024)
    if (!data) return {}
    const parsed: unknown = JSON.parse(data.toString('utf8').replace(/^\uFEFF/, ''))
    if (!record(parsed)) return {}
    const aes = parsed.image_aes_key
    const x = typeof parsed.image_xor_key === 'string' || typeof parsed.image_xor_key === 'number' ? String(parsed.image_xor_key).trim() : ''
    const number = /^\d{1,3}$/.test(x) ? Number(x) : /^(?:0x)?[0-9a-f]{1,2}$/i.test(x) ? Number.parseInt(x, 16) : -1
    return {
      aes: typeof aes === 'string' && /^[a-f0-9]{32}$/i.test(aes) ? Buffer.from(aes, 'hex')
        : typeof aes === 'string' && /^[\x20-\x7e]{16}$/.test(aes) ? Buffer.from(aes, 'ascii') : undefined,
      xor: number >= 0 && number <= 255 ? number : undefined,
    }
  } catch {
    return {}
  }
}

function derivedImageKeys(reader: SqlcipherReader, dataDir: string) {
  const keys = ensureImageKeys(reader, dataDir, (sample, candidate) => !!decodeImage(sample, {
    aes: Buffer.from(candidate.image_aes_key, 'ascii'), xor: candidate.image_xor_key,
  }))
  return { ...(keys.image_aes_key ? { aes: Buffer.from(keys.image_aes_key, keys.image_aes_key.length === 32 ? 'hex' : 'ascii') } : {}),
    ...(keys.image_xor_key !== undefined ? { xor: keys.image_xor_key } : {}) }
}

function mediaXml(raw: unknown) {
  let text = typeof raw === 'string' ? raw.slice(0, 1024 * 1024) : ''
  if (Buffer.isBuffer(raw) && raw.length <= 1024 * 1024) {
    try {
      text = (raw.subarray(0, 4).equals(zstdStart) ? zstdDecompressSync(raw, { maxOutputLength: 1024 * 1024 }) : raw).toString('utf8')
    } catch {
      return ''
    }
  }
  return /<!\s*(?:DOCTYPE|ENTITY)\b/i.test(text) ? '' : text
}

function xmlDigests(raw: unknown, tag: 'img' | 'videomsg') {
  const text = mediaXml(raw)
  const element = new RegExp(`<${tag}\\b[^>]*>`, 'i').exec(text)?.[0]
  if (!element) return []
  const digests = [...element.matchAll(/\b(?:md5|originsourcemd5)\s*=\s*["']([a-f0-9]{32})["']/ig)].map(match => match[1]!.toLowerCase())
  if (tag === 'videomsg') {
    const digest = /<md5>\s*([a-f0-9]{32})\s*<\/md5>/i.exec(text)?.[1]
    if (digest) digests.push(digest.toLowerCase())
  }
  return digests
}

export function protobufBytes(data: Buffer, field: number): Buffer | undefined {
  let index = 0
  function readNumber() {
    let value = 0
    for (let shift = 0; shift <= 49 && index < data.length; shift += 7) {
      const byte = data[index++]!
      value += (byte & 127) * 2 ** shift
      if (byte < 128) return value
    }
    throw new RangeError()
  }
  try {
    while (index < data.length) {
      const tag = readNumber()
      const kind = tag & 7
      if (kind === 0) {
        readNumber()
        continue
      }
      const length = kind === 2 ? readNumber() : kind === 1 ? 8 : kind === 5 ? 4 : -1
      if (length < 0 || length + index > data.length) return undefined
      if (kind === 2 && Math.floor(tag / 8) === field) return data.subarray(index, index + length)
      index += length
    }
  } catch {
    return undefined
  }
}

function packedDigest(blob: unknown, outer: number, inner: number) {
  if (!(Buffer.isBuffer(blob) && blob.length <= 1024 * 1024)) return ''
  const parent = protobufBytes(blob, outer)
  const text = parent && protobufBytes(parent, inner)?.toString('ascii').toLowerCase()
  return text && /^[a-f0-9]{32}$/.test(text) ? text : ''
}

function resourceDigest(reader: SqlcipherReader, session: string, id: bigint, stamp: bigint) {
  try {
    return reader.open('message/message_resource.db', db => {
      const matches = db.prepare<[string, bigint, bigint], Row>(`
        SELECT r.packed_info FROM MessageResourceInfo r JOIN ChatName2Id c ON c.rowid=r.chat_id
        WHERE c.user_name=? AND r.message_local_id=? AND r.message_create_time=?
        AND (r.message_local_type & 4294967295)=3 LIMIT 2`).all(session, id, stamp)
      return matches.length === 1 ? packedDigest(matches[0]!.packed_info, 2, 1) : ''
    })
  } catch {
    return ''
  }
}

function batchResourceDigests(reader: SqlcipherReader, session: string, rows: MediaRow[]) {
  const identities = new Map(rows.filter(row => row.type === 3).map(row => [`${row.localId}:${row.stamp}`, row]))
  if (!identities.size) return new Map<string, string>()
  try {
    return reader.open('message/message_resource.db', db => {
      const values = [...identities.values()]
      const results = new Map<string, string>()
      for (let offset = 0; offset < values.length; offset += 400) {
        const batch = values.slice(offset, offset + 400)
        const matches = db.prepare<Array<string | bigint>, Row>(`
          WITH wanted(local_id, stamp) AS (VALUES ${batch.map(() => '(?,?)').join(',')})
          SELECT r.message_local_id AS local_id, r.message_create_time AS stamp, r.packed_info
          FROM MessageResourceInfo r JOIN ChatName2Id c ON c.rowid=r.chat_id
          JOIN wanted w ON w.local_id=r.message_local_id AND w.stamp=r.message_create_time
          WHERE c.user_name=? AND (r.message_local_type & 4294967295)=3
        `).safeIntegers(true).all(...batch.flatMap(row => [row.localId, row.stamp]), session)
        for (const match of matches) {
          const identity = `${match.local_id}:${match.stamp}`
          results.set(identity, results.has(identity) ? '' : packedDigest(match.packed_info, 2, 1))
        }
      }
      return results
    })
  } catch {
    return new Map<string, string>()
  }
}

export function messageImageBatch(reader: SqlcipherReader, dataDir: string, session: string) {
  const read = messageImageReader(reader, dataDir, createHash('md5').update(session).digest('hex'))
  const cached = new MomentsCdnCache(dataDir, reader.accountRef)
  return (rows: Map<string, MediaRow>) => {
    const digests = batchResourceDigests(reader, session, [...rows.values()])
    return (messageId: string) => {
      const row = rows.get(messageId)
      if (!row) return undefined
      const resource = () => digests.get(`${row.localId}:${row.stamp}`) ?? ''
      return read(row, resource, () => cachedMessageMedia(cached, dataDir, row, resource))
    }
  }
}

export function readMessageImage(reader: SqlcipherReader, dataDir: string, session: string, messageId: string, requestedType: number): ImageFile | undefined {
  const row = readMediaRow(reader, session, messageId, requestedType)
  return row && readMessageImageRow(reader, dataDir, session, row)
}

export function readMessageImageRow(reader: SqlcipherReader, dataDir: string, session: string, row: MediaRow) {
  const hash = createHash('md5').update(session).digest('hex')
  return messageImageReader(reader, dataDir, hash)(row,
    () => resourceDigest(reader, session, row.localId, row.stamp))
}

export function readMediaRow(reader: SqlcipherReader, session: string, messageId: string, requestedType: number) {
  const id = /^((?:biz_)?message_\d{1,10}):(\d{1,19})$/.exec(messageId)
  if (!id || BigInt(id[2]!) > (1n << 63n) - 1n) return undefined
  const localId = BigInt(id[2]!)
  const hash = createHash('md5').update(session).digest('hex')
  const table = 'Msg_' + hash
  const row = reader.open(`message/${id[1]}.db`, db => {
    const columns = new Set(db.prepare<[], Row>(`PRAGMA table_info("${table}")`).all().map(field => field.name))
    if (!columns.has('local_id') || !columns.has('create_time') || !columns.has('local_type')) return undefined
    const optional = ['message_content', 'compress_content', 'packed_info_data']
      .map(field => columns.has(field) ? field : `NULL AS ${field}`)
    return db.prepare<[bigint], Row>(`SELECT create_time,local_type,${optional.join(',')} FROM "${table}" WHERE local_id=?`).safeIntegers().get(localId)
  })
  if (!row || typeof row.local_type !== 'bigint' || typeof row.create_time !== 'bigint'
      || Number(BigInt.asUintN(32, row.local_type)) !== requestedType) return undefined
  const stamp = row.create_time
  return { localId, type: requestedType, rawType: row.local_type, stamp, content: row.message_content, alternate: row.compress_content, packed: row.packed_info_data }
}

export function cachedImageReader(reader: SqlcipherReader, dataDir: string) {
  const root = parse(reader.root).base.toLowerCase() === 'db_storage' ? dirname(reader.root) : reader.root
  const keys = imageKeys(dataDir, reader.account)
  return (relativePath: string) => {
    const raw = readableFile(root, join(root, relativePath), IMAGE_LIMIT)
    return raw && decodeImage(raw, keys)
  }
}

function messageImageReader(reader: SqlcipherReader, dataDir: string, hash: string) {
  const root = parse(reader.root).base.toLowerCase() === 'db_storage' ? dirname(reader.root) : reader.root
  let keys = imageKeys(dataDir, reader.account)
  let attemptedDerivation = false
  return (row: MediaRow, resourceDigestForRow: () => string,
    findCached?: () => ImageFile | undefined): ImageFile | undefined => {
    let keyError: unknown
    const image = readImageRow(root, hash, row, resourceDigestForRow, raw => {
      const decoded = decodeImage(raw, keys)
      if (decoded || attemptedDerivation || (keys.aes && keys.xor !== undefined)) return decoded
      // Resolve missing keys before trying a lower-quality file for this message.
      attemptedDerivation = true
      try {
        keys = { ...keys, ...derivedImageKeys(reader, dataDir) }
        return decodeImage(raw, keys)
      } catch (error) {
        keyError = error
        return undefined
      }
    })
    const candidate = image ?? findCached?.()
    if (!candidate && keyError) throw keyError
    return candidate
  }
}

function readImageRow(root: string, hash: string, row: MediaRow, resourceDigestForRow: () => string,
  decode: (raw: Buffer) => ReturnType<typeof decodeImage>): ImageFile | undefined {
  const { localId, type, stamp } = row
  const when = new Date(Number(stamp) * 1000)
  if (!Number.isFinite(when.getTime())) return undefined
  const month = FILE_MONTH.format(when)
  const read = (path: string, status: Quality) => {
    const raw = readableFile(root, path, IMAGE_LIMIT)
    const decoded = raw && decode(raw)
    return decoded ? { ...decoded, status } : undefined
  }
  const cache = join(root, 'cache', month, 'Message', hash)
  const bubble = join(cache, 'Bubble')
  const directory = join(root, 'msg', 'attach', hash, month, 'Img')
  if (type === 43) {
    const digests = new Set([...xmlDigests(row.content, 'videomsg'), ...xmlDigests(row.alternate, 'videomsg')])
    const formats = [['.jpg', 'preview'], ['_thumb.jpg', 'thumbnail']] as const
    for (const [suffix, quality] of formats) {
      for (const monthName of [month, month.replace('-', '')]) {
        for (const digest of digests) {
          const image = read(join(root, 'msg', 'video', monthName, digest + suffix), quality)
          if (image) return image
        }
      }
    }
  }
  if (type !== 3) {
    const saved = read(join(bubble, `${localId}_${stamp}_b.dat`), 'preview')
    if (saved || type !== 49) return saved
    const thumb = read(join(cache, 'Thumb', `${localId}_${stamp}_thumb.jpg`), 'thumbnail')
      ?? read(join(directory, `${localId}_${stamp}_t.dat`), 'thumbnail')
    if (thumb) return thumb
    for (const digest of cardThumbnailDigests(row)) {
      for (const suffix of ['_t', '_thumb', '']) {
        const image = read(join(directory, digest + suffix + '.dat'), 'thumbnail')
        if (image) return image
      }
    }
    return undefined
  }
  const digests = new Set([
    packedDigest(row.packed, 3, 4), ...xmlDigests(row.content, 'img'), ...xmlDigests(row.alternate, 'img'),
  ])
  digests.delete('')
  for (const digest of digests) {
    const image = read(join(directory, digest + '_h.dat'), 'original')
    if (image) return image
  }
  const resource = resourceDigestForRow()
  if (resource && !digests.has(resource)) {
    const image = read(join(directory, resource + '_h.dat'), 'original')
    if (image) return image
    digests.add(resource)
  }
  for (const digest of digests) {
    const image = read(join(directory, digest + '.dat'), 'preview')
    if (image) return image
  }
  let best: ImageFile | undefined
  for (const digest of digests) {
    best = read(join(directory, digest + '_t.dat'), 'thumbnail')
    if (best) break
  }
  for (const digest of digests) {
    for (const suffix of ['_b.dat', '.dat']) {
      const candidate = read(join(bubble, digest + suffix), 'preview')
      if (candidate && (!best || hasLargerDimensions(candidate, best))) best = candidate
    }
  }
  return best
}

function hasLargerDimensions(candidate: ImageFile, current: ImageFile) {
  const size = rasterDimensions(candidate.body, candidate.mediaType)?.sort((a, b) => a - b)
  const previous = rasterDimensions(current.body, current.mediaType)?.sort((a, b) => a - b)
  return size && previous && size[0] >= previous[0] && size[1] >= previous[1]
    && (size[0] > previous[0] || size[1] > previous[1])
}

function cardThumbnailDigests(row: MediaRow) {
  const digests = new Set<string>()
  for (const raw of [row.content, row.alternate]) {
    for (const match of mediaXml(raw).matchAll(/<cdnthumbmd5>\s*([a-f0-9]{32})\s*<\/cdnthumbmd5>/ig)) {
      digests.add(match[1]!.toLowerCase())
    }
  }
  return digests
}

function cachedMessageMedia(cache: MomentsCdnCache, dataDir: string, row: MediaRow, resourceDigestForRow: () => string): ImageFile | undefined {
  const urls = new Set<string>()
  let digests: Iterable<string>
  if (row.type === 3) {
    const imageDigests = new Set([
      packedDigest(row.packed, 3, 4), ...xmlDigests(row.content, 'img'), ...xmlDigests(row.alternate, 'img'), resourceDigestForRow(),
    ])
    for (const raw of [row.content, row.alternate]) {
      const element = /<img\b[^>]*>/i.exec(mediaXml(raw))?.[0] ?? ''
      for (const match of element.matchAll(/\b(cdnthumbmd5|cdnbigimgurl|cdnmidimgurl|cdnthumburl)\s*=\s*["']([^"']+)["']/ig)) {
        if (match[1].toLowerCase() === 'cdnthumbmd5') imageDigests.add(match[2])
        else urls.add(match[2].replaceAll('&amp;', '&'))
      }
    }
    digests = imageDigests
  } else {
    for (const raw of [row.content, row.alternate]) {
      const xml = mediaXml(raw)
      if (!xml) continue
      const offset = xml.indexOf('<')
      if (offset < 0) continue
      const parsed = decodeMessage(xml.slice(offset), null, BigInt(row.type), null)
      for (const value of [
        parsed.link?.cover, parsed.video_card?.cover_url, parsed.music_card?.cover_url,
        parsed.channel_post?.cover_url, parsed.channel_post?.thumbnail_url,
        parsed.profile_card?.avatar_url,
      ]) {
        if (value) urls.add(value)
      }
      for (const match of xml.matchAll(/<(thumburl|cdnthumburl)>\s*(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<]*))\s*<\/\1>/ig)) {
        const url = (match[2] ?? match[3]).trim().replaceAll('&amp;', '&')
        if (url) urls.add(url)
      }
    }
    digests = cardThumbnailDigests(row)
  }
  const read = (entry: ReturnType<MomentsCdnCache['byDigest']>) => {
    const body = entry && readableFile(dataDir, entry.path, IMAGE_LIMIT)
    return body && entry ? { body, mediaType: entry.mime, status: 'preview' as const } : undefined
  }
  for (const digest of digests) {
    const image = read(cache.byDigest(digest))
    if (image) return image
  }
  for (const url of urls) {
    const image = read(cache.find({ url })) ?? read(cache.find({ url }, true))
    if (image) return image
  }
}

@Controller('api/reader/recent')
export class MessageImageController {
  constructor(@Inject(ReaderState) private readonly state: ReaderState, @Inject(serverSettings) private readonly settings: ServerSettings) {}

  private send(type: number, query: Record<string, unknown>, response: Response) {
    const { account_ref: ref, session_id: id, message_id: message } = query
    if (typeof ref !== 'string' || !/^[a-f0-9]{24}$/.test(ref) || typeof id !== 'string' || !id || id.length > 256
        || typeof message !== 'string' || message.length > 64) throw new ReaderError(422, '图片查询参数无效')
    const source = this.state.selected(ref)
    const image = readMessageImage(source, this.settings.dataDir, id, message, type)
    if (!image) throw new ReaderError(404, '本机暂无可预览文件')
    response.set({ 'Content-Type': image.mediaType, 'X-Image-Quality': image.status, 'Cache-Control': 'no-store' }).send(image.body)
  }

  @Get('image')
  image(@Query() query: Record<string, unknown>, @Res() response: Response) { this.send(3, query, response) }

  @Get('video-cover')
  video(@Query() query: Record<string, unknown>, @Res() response: Response) { this.send(43, query, response) }

  @Get('location-map')
  location(@Query() query: Record<string, unknown>, @Res() response: Response) { this.send(48, query, response) }

  @Get(['link-cover', 'mini-program-cover'])
  card(@Query() query: Record<string, unknown>, @Res() response: Response) { this.send(49, query, response) }
}
