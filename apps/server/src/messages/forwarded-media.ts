import { Controller, Get, Inject, Query, Res } from '@nestjs/common'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { Response } from 'express'
import { localAvatar, localAvatarLink } from '../reader/reader-avatar.js'
import { ReaderState } from '../reader/reader-state.js'
import type { SqlcipherReader } from '../reader/sqlcipher-reader.js'
import { boundedText, ReaderError } from '../shared/input.js'
import { serverSettings, type ServerSettings } from '../shared/server-settings.js'
import { asText, decodeMessage } from './message-content.js'
import { cachedImageReader, protobufBytes, readMediaRow } from './message-image.js'
import { forwardedMedia, type Forwarded } from './message-structured.js'

type RecordMessage = { timestampMs: number; forwarded?: Forwarded[]; text: string }
type AddImage = (folder: 'img' | 'avatar', data: Buffer, mime: string) => Promise<string>
const month = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit' })

// Only the account, enclosing message and integer positions cross the HTTP boundary.
// File names, directory tokens and original message IDs come from the selected local account.
export function linkForwardedMedia(items: Forwarded[], query: URLSearchParams, prefix = '') {
  for (const [index, entry] of items.entries()) {
    const path = prefix + index
    const sender = forwardedMedia.get(entry)?.senderId
    if (sender) entry.avatar_url = localAvatarLink(query.get('account_ref')!, sender)
    if (entry.kind === 'image') entry.image_url = '/api/reader/recent/forwarded-image?' + query + '&item=' + path
    if (entry.forwarded) linkForwardedMedia(entry.forwarded, query, path + '.')
  }
}

function storedRecord(reader: SqlcipherReader, session: string, id: string) {
  const row = readMediaRow(reader, session, id, 49)
  if (!row) return
  const content = asText(row.content).replace(/^[\w.@-]{1,256}:\r?\n(?=\s*<)/, '')
  const message = decodeMessage(content, undefined, row.rawType, null)
  if (!message.forwarded?.length) return
  return { timestampMs: Number(row.stamp) * 1000, items: message.forwarded, packed: row.packed }
}

// Record folders are scoped to the outer message's month, not the date printed on an entry.
// Windows WeChat stores the 16-character record folder name in packed_info_data (9 → 1).
function recordFolder(session: string, timestamp: number, packed: unknown) {
  if (!Buffer.isBuffer(packed) || packed.length > 1024 * 1024 || !Number.isFinite(timestamp)) return
  const record = protobufBytes(packed, 9)
  const token = record && protobufBytes(record, 1)?.toString('utf8')
  if (!token || !/^[0-9a-f]{16}$/i.test(token)) return
  const hash = createHash('md5').update(session).digest('hex')
  return join('msg', 'attach', hash, month.format(timestamp), 'Rec', token, 'Img')
}

function mediaResolver(reader: SqlcipherReader, dataDir: string, session: string, timestamp: number, packed: unknown) {
  const read = cachedImageReader(reader, dataDir)
  const outer = recordFolder(session, timestamp, packed)
  const sources = new Map<string, ReturnType<typeof storedRecord>>()
  function nestedSource(parent: Forwarded) {
    const id = forwardedMedia.get(parent)?.sourceId
    if (!id) return
    if (!sources.has(id)) {
      let source
      try {
        const original = reader.localMessageId(session, id)
        if (original) source = storedRecord(reader, session, original)
      } catch (error) {
        if (!(error instanceof ReaderError)) throw error
      }
      sources.set(id, source)
    }
    return sources.get(id)
  }
  return (entry: Forwarded, index: number, parent?: Forwarded) => {
    if (entry.kind !== 'image') return
    let folder = outer
    if (parent) {
      const source = nestedSource(parent)
      const original = source?.items[index]
      if (!source || original?.kind !== 'image') return
      // Never use the same index in the outer card. It may be a completely different picture.
      const a = forwardedMedia.get(entry)
      const b = forwardedMedia.get(original)
      const matches = a?.md5 && b?.md5 ? a.md5 === b.md5 : a?.dataId && a.dataId === b?.dataId
      if (!matches) return
      folder = recordFolder(session, source.timestampMs, source.packed)
    }
    if (!folder) return
    for (const suffix of ['', '_t']) {
      const image = read(join(folder, String(index) + suffix))
      if (image) return { ...image, status: suffix ? 'thumbnail' : 'original' }
    }
  }
}

export async function exportForwardedMedia(reader: SqlcipherReader, message: RecordMessage, addImage: AddImage,
  dataDir: string, session: string, packed: unknown) {
  const resolve = mediaResolver(reader, dataDir, session, message.timestampMs, packed)
  let missing = 0
  const avatars = new Map<string, string | undefined>()
  async function write(items: Forwarded[], parent?: Forwarded) {
    for (const [index, entry] of items.entries()) {
      const sender = forwardedMedia.get(entry)?.senderId
      if (sender) {
        if (!avatars.has(sender)) {
          const avatar = localAvatar(reader, sender)
          avatars.set(sender, avatar && await addImage('avatar', avatar.data, avatar.mime))
        }
        entry.avatar_url = avatars.get(sender)
      }
      if (entry.kind === 'image') {
        const image = resolve(entry, index, parent)
        entry.image_url = image && await addImage('img', image.body, image.mediaType)
        if (!image) missing++
      }
      if (entry.forwarded) await write(entry.forwarded, entry)
    }
  }
  await write(message.forwarded ?? [])
  return missing
}

@Controller('api/reader/recent')
export class ForwardedImageController {
  constructor(@Inject(ReaderState) private readonly state: ReaderState,
    @Inject(serverSettings) private readonly settings: ServerSettings) {}

  @Get('forwarded-image')
  image(@Query() query: Record<string, unknown>, @Res() response: Response) {
    const ref = boundedText(query.account_ref, '账号引用', 24)
    const session = boundedText(query.session_id, '会话 ID', 256)
    const id = boundedText(query.message_id, '消息 ID', 64)
    const path = boundedText(query.item, '转发图片序号', 32)
    if (!/^[a-f0-9]{24}$/.test(ref) || !/^\d{1,3}(?:\.\d{1,3}){0,7}$/.test(path)) {
      throw new ReaderError(422, '转发图片查询参数无效')
    }
    const reader = this.state.selected(ref)
    const record = storedRecord(reader, session, id)
    const missing = new ReaderError(404, '本机暂无这张转发图片')
    if (!record) throw missing
    const indices = path.split('.').map(Number)
    const index = indices.pop()!
    let parent: Forwarded | undefined
    let items = record.items
    for (const position of indices) {
      parent = items[position]
      if (!parent?.forwarded) throw missing
      items = parent.forwarded
    }
    const entry = items[index]
    if (entry?.kind !== 'image') throw missing
    const image = mediaResolver(reader, this.settings.dataDir, session, record.timestampMs, record.packed)(entry, index, parent)
    if (!image) throw missing
    response.set({ 'Content-Type': image.mediaType, 'X-Image-Quality': image.status, 'Cache-Control': 'no-store' }).send(image.body)
  }
}
