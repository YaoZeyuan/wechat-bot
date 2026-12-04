import { Controller, Get, Inject, Query, Res } from '@nestjs/common'
import { DOMParser } from '@xmldom/xmldom'
import type { Response } from 'express'
import { createHash } from 'node:crypto'
import { closeSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { MomentsCdnCache, describeCdnResource, downloadMomentPreview, type CdnDescriptor } from './moments-cdn.js'
import { localAvatarLink } from '../reader/reader-avatar.js'
import { ReaderState } from '../reader/reader-state.js'
import { serverSettings, type ServerSettings } from '../shared/server-settings.js'
import { RuntimeLogService } from '../observability/runtime-logs.js'
import type { SqlcipherReader } from '../reader/sqlcipher-reader.js'
import { boundedInt, boundedText, ReaderError } from '../shared/input.js'

const PAGE_SIZE = 200
const MAX_XML_SIZE = 8 * 1024 * 1024
const EIGHT_HOURS = 8 * 3600
const DAY = 86400
const CARRIER_TAGS = new Set(['record', 'xml', 'msg', 'snsdataitem', 'content', 'objectdesc', 'timelineobject', 'localextrainfo'])
const DECODE_XML_ERROR = '无法解析朋友圈记录'
const TIME_HEADER = /^\s*<SnsDataItem>\s*<TimelineObject>\s*<id>[^<]*<\/id>\s*<username>[^<]*<\/username>\s*<createTime>\s*(\d{1,11})\s*<\/createTime>/

type MomentRow = { tid: bigint; content: string | Buffer }
type Position = { tid: bigint; stamp: bigint }
export type MomentMedia = {
  kind: 'image' | 'video'; digest: string; thumb: string; label?: string; url?: string; poster_url?: string
  remote?: CdnDescriptor; remoteThumb?: CdnDescriptor
}
type MomentComment = {
  author: string; username: string; reply_to?: string; replyUser?: string; replyId?: string; avatar_url?: string
  text: string; created_at?: number; media: MomentMedia[]
}
export type ParsedMoment = {
  id: string; created_at: number; text: string; location: string; media: MomentMedia[]
  link?: { kind: string; title: string; url: string; source?: string }
  likes: { username: string; name: string }[]; comments: MomentComment[]
  author_display?: string; interactions_available?: boolean; interaction_gaps?: { likes?: number; comments?: number }
}

function elementName(node: Element | Attr) {
  return (node.localName || node.nodeName.split(':').at(-1) || '').toLowerCase().replaceAll('_', '')
}

function children(node?: Element) {
  return node ? Array.from(node.childNodes).filter((child): child is Element => child.nodeType === 1) : []
}

function child(node: Element | undefined, ...names: string[]) {
  return children(node).find(item => names.includes(elementName(item)))
}

function textField(node: Element | undefined, ...names: string[]) {
  return directText(child(node, ...names)).trim()
}

function directText(node: Element | undefined) {
  return Array.from(node?.childNodes ?? []).filter(item => item.nodeType === 3 || item.nodeType === 4).map(item => item.nodeValue ?? '').join('')
}

function attributes(node?: Element) {
  return Object.fromEntries(Array.from(node?.attributes ?? []).map(attribute => [elementName(attribute), attribute.value]))
}

function documentRoot(content: string | Buffer) {
  if (content.length > MAX_XML_SIZE) throw new Error(DECODE_XML_ERROR)
  let raw = typeof content === 'string' ? content : Buffer.isBuffer(content)
    ? new TextDecoder(content[0] === 255 && content[1] === 254 ? 'utf-16le'
      : content[0] === 254 && content[1] === 255 ? 'utf-16be' : 'utf-8', { fatal: true }).decode(content) : ''
  raw = raw.trimStart().replace(/^<\?xml\s+[^?]*\?>\s*/i, '')
  if (!raw.startsWith('<') || /<!\s*(?:ENTITY|DOCTYPE)\b/i.test(raw)) throw new Error(DECODE_XML_ERROR)
  const parser = new DOMParser({ errorHandler: () => { throw new Error(DECODE_XML_ERROR) } })
  return parser.parseFromString(`<record>${raw}</record>`, 'application/xml').documentElement
}

function recordStructure(content: string | Buffer) {
  const carriers: Element[] = [documentRoot(content)]
  let depthBudget = 0
  for (const node of carriers) {
    if (++depthBudget > 2000) throw new Error(DECODE_XML_ERROR)
    const name = elementName(node)
    const embedded = directText(node).trimStart()
    if (['content', 'objectdesc', 'timelineobject', 'localextrainfo'].includes(name) && embedded.startsWith('<')) {
      const embeddedRoot = documentRoot(embedded)
      // Direct interaction lists can be encoded in LocalExtraInfo text.
      carriers.push(embeddedRoot)
    }
    carriers.push(...children(node).filter(item => CARRIER_TAGS.has(elementName(item))))
  }
  const timeline = carriers.find(node => elementName(node) === 'timelineobject' && !!child(node, 'contentdesc', 'contentobject', 'createtime'))
  if (!timeline) throw new Error(DECODE_XML_ERROR)
  return { timeline, carriers }
}

function createdAt(value: string) {
  return /^\d{1,11}$/.test(value) ? Number(value) : 0
}

function momentTimestamp(content: unknown) {
  if (typeof content !== 'string' && !Buffer.isBuffer(content)) return 0
  try {
    const head = content.slice(0, 1024).toString()
    const native = TIME_HEADER.exec(head)
    return native ? Number(native[1]) : createdAt(textField(recordStructure(content).timeline, 'createtime'))
  } catch {
    return 0
  }
}

function nativeStamp(content: unknown) {
  if (typeof content !== 'string' && !Buffer.isBuffer(content)) return null
  const native = TIME_HEADER.exec(content.toString())
  return native ? Number(native[1]) : null
}

function digest(...candidates: string[]) {
  return (candidates.find(value => /^[a-f0-9]{32}$/i.test(value)) ?? '').toLowerCase()
}

function remoteImage(node: Element | undefined, md5?: string, fields: { token?: string; key?: string; index?: string } = {}) {
  if (!node) return undefined
  const attrs = attributes(node)
  const descriptor: CdnDescriptor = {
    url: directText(node).trim(),
    token: fields.token || attrs.token,
    key: fields.key || attrs.key,
    index: fields.index || attrs.encidx,
    md5: md5 || digest(attrs.md5 ?? ''),
  }
  return describeCdnResource(descriptor) ? descriptor : undefined
}

function momentLink(timeline: Element, obj?: Element) {
  const finder = child(obj, 'finderfeed')
  if (finder) {
    const source = textField(finder, 'nickname')
    return { kind: 'channel', title: textField(finder, 'desc') || source || '视频号', url: '', ...(source ? { source } : {}) }
  }
  const type = textField(obj, 'type')
  if (type && !['3', '42'].includes(type)) return undefined
  const music = child(obj, 'musicshareitem')
  const title = textField(obj, 'title') || textField(child(music, 'media'), 'title') || textField(music, 'title')
  let url = textField(obj, 'contenturl')
  let hostname = ''
  try {
    const parsed = new URL(url)
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || /[\\\0-\x1f\x7f]/.test(url)) url = ''
    else hostname = parsed.hostname
  } catch { url = '' }
  if (!title && !url) return undefined
  let kind = 'link'
  if (type === '42' || music) kind = 'music'
  else if (hostname === 'b23.tv' || hostname === 'bilibili.com' || hostname.endsWith('.bilibili.com')) kind = 'video_link'
  else if (child(obj, 'mmreadershare') || hostname === 'mp.weixin.qq.com') kind = 'article'
  const source = textField(timeline, 'sourcenickname') || textField(child(timeline, 'appinfo'), 'appname')
    || (kind === 'video_link' ? '哔哩哔哩' : '')
  return { kind, title: title || '网页链接', url, ...(source ? { source } : {}) }
}

function momentMedia(obj?: Element): MomentMedia[] {
  const finder = child(obj, 'finderfeed')
  const music = textField(obj, 'type') === '42' || child(obj, 'musicshareitem') !== undefined
  const items: MomentMedia[] = []
  for (const node of children(child(finder ?? obj, 'medialist'))) {
    if (elementName(node) !== 'media') continue
    const type = textField(node, 'type')
    const url = textField(node, 'url').toLowerCase()
    const video = finder || ['6', '15'].includes(type) || textField(obj, 'type') === '15' || /\.mp4|snsvideodownload/.test(url)
    if (!video && !music && type !== '2' && (type || !child(node, 'url', 'thumb', 'size'))) continue
    const urlNode = child(node, 'url')
    const urlAttributes = attributes(urlNode)
    const thumb = finder ? child(node, 'coverurl', 'thumburl') : child(node, 'thumb', ...(music ? ['songalbumurl'] : []))
    const md5 = finder || music ? '' : digest(video ? urlAttributes.videomd5 ?? '' : '', urlAttributes.md5 ?? '', textField(node, 'md5'))
    const thumbMd5 = digest(attributes(thumb).md5 ?? '', textField(node, 'thumbmd5'))
    items.push({
      kind: video ? 'video' : 'image',
      digest: md5,
      thumb: thumbMd5,
      remote: !video && !finder && !music ? remoteImage(urlNode, md5) : undefined,
      remoteThumb: remoteImage(thumb, thumbMd5),
    })
  }
  return items
}

function interactions(carriers: Element[]) {
  const likes: ParsedMoment['likes'] = []
  const comments: MomentComment[] = []
  const expected = new Map<'likes' | 'comments', number>()
  const listed = new Map<'likes' | 'comments', number>()
  const byComment = new Map<string, { author: string; username: string } | null>()
  const byUsername = new Map<string, string>()
  for (const group of carriers.flatMap(children)) {
    const name = elementName(group)
    if (['likecount', 'likenum', 'commentcount', 'commentnum'].includes(name)) {
      const count = directText(group).trim()
      if (/^\d{1,10}$/.test(count)) expected.set(name.startsWith('like') ? 'likes' : 'comments', Number(count))
    }
    const isLike = ['likeuserlist', 'likelist'].includes(name)
    if (!isLike && !['commentuserlist', 'commentlist'].includes(name)) continue
    const key = isLike ? 'likes' : 'comments'
    if (!listed.has(key)) listed.set(key, 0)
    for (const item of children(group)) {
      if (!['likeuser', 'commentuser', 'comment', 'usercomment'].includes(elementName(item))) continue
      listed.set(key, (listed.get(key) ?? 0) + 1)
      if (!['', '0', 'false'].includes(textField(item, 'bdeleted'))) continue
      const username = textField(item, 'username')
      const name = textField(item, 'nickname')
      if (name && username) byUsername.set(username, name)
      if (isLike) {
        if (name || username) likes.push({ username, name: name || username })
        continue
      }
      const author = name || username || '未知用户'
      for (const id of [textField(item, 'comment64id'), textField(item, 'cmtid', 'id', 'commentid')]) {
        if (id && id !== '0') {
          const previous = byComment.get(id)
          byComment.set(id, previous === null || (previous && previous.username !== username) ? null : { author, username })
        }
      }
      const labels = [textField(item, 'content')]
      const media: MomentMedia[] = []
      for (const entry of children(item).filter(node => ['imagelist', 'emojilist'].includes(elementName(node))).flatMap(children)) {
        const name = elementName(entry)
        if (name !== 'imageinfo' && name !== 'emojiinfo') continue
        const image = name === 'emojiinfo' ? child(entry, 'snsemojidata') : entry
        const url = child(image, 'url')
        const preview = child(image, 'thumburl')
        const main = digest(textField(entry, 'md5'), attributes(url).md5 ?? '')
        const thumb = digest(textField(image, 'thumbmd5'), attributes(preview).md5 ?? '')
        const remote = remoteImage(url, main, name === 'imageinfo' ? {
          token: textField(image, 'token'), key: textField(image, 'key'), index: textField(image, 'encidx'),
        } : {})
        const remoteThumb = remoteImage(preview, thumb, name === 'imageinfo' ? {
          token: textField(image, 'thumburltoken'), key: textField(image, 'thumbkey'), index: textField(image, 'thumbencidx'),
        } : {})
        if (main || thumb || remote || remoteThumb) media.push({
          kind: 'image', digest: main, thumb, remote, remoteThumb, ...(name === 'emojiinfo' ? { label: '表情' } : {}),
        })
        else labels.push(name === 'emojiinfo' ? '[表情]' : '[图片]')
      }
      const timestamp = createdAt(textField(item, 'createtime'))
      comments.push({
        author, username, text: labels.filter(Boolean).join(' '), media,
        reply_to: textField(item, 'refnickname', 'replynickname') || undefined,
        replyUser: textField(item, 'refusername', 'replyusername') || undefined,
        replyId: textField(item, 'refcomment64id') || textField(item, 'refcommentid', 'replycommentid') || undefined,
        ...(timestamp ? { created_at: timestamp } : {}),
      })
    }
  }
  for (const comment of comments) {
    const match = comment.replyId ? byComment.get(comment.replyId) : null
    const username = comment.replyUser || match?.username
    comment.reply_to ||= (match && match.username === username ? match.author : undefined)
      || (username ? byUsername.get(username) || username : undefined)
    comment.replyUser = username
  }
  const gaps: { likes?: number; comments?: number } = {}
  for (const field of ['likes', 'comments'] as const) {
    const difference = (expected.get(field) ?? 0) - (listed.get(field) ?? 0)
    if (difference > 0) gaps[field] = difference
  }
  const missing = gaps.likes !== undefined || gaps.comments !== undefined
  const known = missing || ['likes', 'comments'].every(key => listed.has(key as 'likes' | 'comments') || expected.has(key as 'likes' | 'comments'))
  return { likes, comments, ...(known ? { interactions_available: !missing } : {}), ...(missing ? { interaction_gaps: gaps } : {}) }
}

export function parseMoment(row: MomentRow, username: string): ParsedMoment {
  const { timeline, carriers } = recordStructure(row.content)
  const owner = textField(timeline, 'username')
  if (owner && username !== owner) throw new Error('朋友圈记录作者与所选账号不一致')
  const text = textField(timeline, 'contentdesc')
  const locationNode = child(timeline, 'location')
  const props = attributes(locationNode)
  const location = ['poiname', 'label', 'poiaddress', 'city'].map(name => props[name] || textField(locationNode, name)).find(Boolean) ?? ''
  const obj = child(timeline, 'contentobject')
  const link = momentLink(timeline, obj)
  const media = momentMedia(obj)
  if (!text && !link && !media.length) throw new Error('无法识别这条朋友圈的内容')
  return {
    id: row.tid.toString(), created_at: createdAt(textField(timeline, 'createtime')), text, location, media,
    ...interactions(carriers), ...(link ? { link } : {}),
  }
}

function signedTid(value: string) {
  if (!/^-?[0-9]{1,20}$/.test(value)) throw new ReaderError(422, '朋友圈动态编号无效')
  const int = BigInt(value)
  if (int < -(1n << 63n) || int >= 1n << 64n) throw new ReaderError(422, '朋友圈动态编号无效')
  return BigInt.asIntN(64, int)
}

function validateDate(value: string) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : new Date(NaN)
  if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== value) throw new ReaderError(422, '朋友圈日期无效')
  return date.getTime() / 1000 / DAY
}

function momentWhere(ignored: boolean) {
  return `FROM SnsTimeLine t WHERE t.user_name COLLATE BINARY=?${ignored ? ' AND NOT EXISTS (SELECT 1 FROM SnsIgnoredDataItem i WHERE i.tid=t.tid)' : ''}`
}

export function readMoments(source: SqlcipherReader, limit: number, date?: string, cursor?: string) {
  const owner = source.ownerUsername()
  if (!owner) throw new ReaderError(502, '无法从当前账号的联系人库确认本人的微信 ID')
  let before: bigint | undefined
  let timeBefore: number | undefined
  if (cursor) {
    const parts = cursor.split('.')
    if (parts[0] !== source.accountRef) throw new ReaderError(422, '朋友圈分页位置无效或读取账号已切换，请刷新')
    if (parts[1] === 'day' && parts.length === 5 && /^[1-9]\d{0,10}$/.test(parts[3]) && (!date || date === parts[2])) {
      date = parts[2]
      timeBefore = Number(parts[3])
      before = signedTid(parts[4])
    } else if (parts.length === 2 && !date) {
      before = signedTid(parts[1])
    } else {
      throw new ReaderError(422, '朋友圈分页位置无效，请刷新后重试')
    }
  }
  const requestedDay = date ? validateDate(date) : undefined
  return source.open('sns/sns.db', db => {
    const columns = new Set(db.prepare<unknown[], { name: string }>('PRAGMA table_info(SnsTimeLine)').all().map(row => row.name.toLowerCase()))
    if (!['tid', 'user_name', 'content'].every(field => columns.has(field))) throw new ReaderError(502, '当前版本的朋友圈数据库缺少已发布动态所需字段')
    const ignored = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='SnsIgnoredDataItem' COLLATE NOCASE").get()
    const where = momentWhere(ignored)
    if (requestedDay === undefined) {
      const condition = before === undefined ? '' : before < 0n ? ' AND (t.tid < ? OR t.tid >= 0)' : ' AND t.tid >= 0 AND t.tid < ?'
      const params = before === undefined ? [owner, limit + 1] : [owner, before, limit + 1]
      const rows = db.prepare<Array<string|number|bigint>, MomentRow>(`SELECT t.tid, t.content ${where}${condition}
        ORDER BY (t.tid < 0) DESC, t.tid DESC LIMIT ?`).safeIntegers().all(...params)
      return {
        rows: rows.slice(0, limit),
        cursor: rows.length > limit ? `${source.accountRef}.${rows[limit - 1].tid}` : null, owner,
      }
    }
    db.function('moment_native_stamp', { deterministic: true }, nativeStamp)
    db.function('moment_created_at', { deterministic: true }, momentTimestamp)
    db.exec('BEGIN')
    const filter = timeBefore !== undefined ? 'AND (stamp,(tid < 0),tid) < (?,?,?)' : ''
    const positions = db.prepare<Array<string|number|bigint>, Position>(`
      WITH published(tid,stamp) AS MATERIALIZED (
        SELECT t.tid,coalesce(moment_native_stamp(substr(t.content,1,1024)),moment_created_at(t.content)) ${where}
      )
      SELECT tid,stamp FROM published WHERE stamp > 0 ${filter} ORDER BY stamp DESC, (tid < 0) DESC, tid DESC`
    ).safeIntegers().all(...(timeBefore === undefined ? [owner] : [owner, timeBefore, before! < 0n ? 1 : 0, before!]))
    const findBody = db.prepare<bigint[], MomentRow>('SELECT tid,content FROM SnsTimeLine WHERE tid=?').safeIntegers()
    const rows: MomentRow[] = []
    let lastStamp = 0n
    const add = (group: Position[]) => {
      for (const position of group) {
        if (rows.length > limit) break
        const row = findBody.get(position.tid)
        if (!row) continue
        try {
          if (parseMoment(row, owner).created_at !== Number(position.stamp)) continue
          rows.push(row)
          if (rows.length === limit) lastStamp = position.stamp
        } catch {
          // A malformed publication must not be used to select the nearest day.
        }
      }
    }
    if (timeBefore !== undefined) add(positions)
    else {
      const byDay = new Map<number, Position[]>()
      for (const item of positions) {
        const day = Math.floor((Number(item.stamp) + EIGHT_HOURS) / DAY)
        const group = byDay.get(day) ?? []
        if (!byDay.has(day)) byDay.set(day, group)
        group.push(item)
      }
      const days = [...byDay.keys()].sort((a, b) => Math.abs(a - requestedDay) - Math.abs(b - requestedDay) || a - b)
      for (const day of days) {
        add(byDay.get(day)!)
        if (!rows.length) continue
        for (const [previous, group] of byDay) {
          if (rows.length > limit) break
          if (previous < day) add(group)
        }
        break
      }
    }
    return {
      rows: rows.slice(0, limit), owner,
      cursor: rows.length > limit ? `${source.accountRef}.day.${date}.${lastStamp}.${rows[limit - 1].tid}` : null,
    }
  })
}

export function forEachMomentExportBatch(source: SqlcipherReader, bounds: { startSeconds?: number; endSeconds?: number },
                                         accept: (posts: ParsedMoment[], owner: string) => void) {
  const owner = source.ownerUsername()
  if (!owner) throw new ReaderError(502, '无法从当前账号的联系人库确认本人的微信 ID')
  source.open('sns/sns.db', db => {
    const ignored = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='SnsIgnoredDataItem' COLLATE NOCASE").get()
    db.function('moment_native_stamp', { deterministic: true }, nativeStamp)
    db.function('moment_created_at', { deterministic: true }, momentTimestamp)
    db.exec('BEGIN')
    const range: string[] = []
    const params: Array<string | number> = [owner]
    if (bounds.startSeconds !== undefined) {
      range.push('p.stamp >= ?')
      params.push(bounds.startSeconds)
    }
    if (bounds.endSeconds !== undefined) {
      range.push('p.stamp > 0', 'p.stamp < ?')
      params.push(bounds.endSeconds)
    }
    const where = range.length ? ' WHERE ' + range.join(' AND ') : ''
    const rows = db.prepare<Array<string | number>, MomentRow>(`
      WITH published(tid,stamp) AS MATERIALIZED (
        SELECT t.tid,coalesce(moment_native_stamp(substr(t.content,1,1024)),moment_created_at(t.content)) ${momentWhere(ignored)}
      )
      SELECT p.tid,t.content FROM published p JOIN SnsTimeLine t ON t.tid=p.tid ${where}
      ORDER BY p.stamp DESC,(p.tid < 0) DESC,p.tid DESC
    `).safeIntegers().iterate(...params)
    let page: ParsedMoment[] = []
    for (const row of rows) {
      try {
        page.push(parseMoment(row, owner))
      } catch {
        // An unreadable publication is skipped with the same rule as the preview.
      }
      if (page.length === 200) {
        accept(page, owner)
        page = []
      }
    }
    if (page.length) accept(page, owner)
  })
}

function mediaType(head: Buffer) {
  if (head[0] === 255 && head[1] === 216 && head[2] === 255) return 'image/jpeg'
  if (head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'
  if (['GIF87a', 'GIF89a'].includes(head.subarray(0, 6).toString('ascii'))) return 'image/gif'
  if (head.subarray(0, 4).toString('ascii') === 'RIFF' && head.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  if (head.subarray(4, 8).toString('ascii') === 'ftyp'
      && ['isom', 'iso2', 'avc1', 'mp41', 'mp42', 'M4V '].includes(head.subarray(8, 12).toString('ascii'))) return 'video/mp4'
  return undefined
}

const mediaChecks = new Map<string, string | undefined>()

function verifiedMedia(path: string, hash: string) {
  const stat = statSync(path, { bigint: true })
  if (!stat.isFile()) return undefined
  const cacheKey = `${path}\0${hash}\0${stat.ino}\0${stat.size}\0${stat.mtimeNs}\0${stat.ctimeNs}`
  if (mediaChecks.has(cacheKey)) return mediaChecks.get(cacheKey)
  const handle = openSync(path, 'r')
  let type: string | undefined
  try {
    const head = Buffer.alloc(16)
    const count = readSync(handle, head)
    type = mediaType(head.subarray(0, count))
    if (type) {
      const checksum = createHash('md5').update(head.subarray(0, count))
      const batch = Buffer.alloc(1024 * 1024)
      for (let size = readSync(handle, batch); size; size = readSync(handle, batch)) checksum.update(batch.subarray(0, size))
      const after = statSync(path, { bigint: true })
      if (checksum.digest('hex') !== hash || stat.ino !== after.ino || stat.size !== after.size || stat.mtimeNs !== after.mtimeNs
          || stat.ctimeNs !== after.ctimeNs) type = undefined
    }
  } finally {
    closeSync(handle)
  }
  mediaChecks.set(cacheKey, type)
  if (mediaChecks.size > 256) mediaChecks.delete(mediaChecks.keys().next().value!)
  return type
}

export function cacheRoots(source: SqlcipherReader) {
  const cache = join(dirname(source.root), 'cache')
  try {
    if (realpathSync(cache) === cache) return readdirSync(cache)
      .filter(month => /^\d{4}-(?:0[1-9]|1[0-2])$/.test(month)).map(month => join(cache, month, 'Sns'))
  } catch {
    // Cache may not have been created yet.
  }
  return []
}

export function findLocalMedia(cache: string[], kind: 'image' | 'video', hash: string) {
  if (!/^[a-f0-9]{32}$/.test(hash)) return undefined
  const name = hash.slice(2)
  for (const root of cache) {
    for (const leaf of kind === 'video' ? [name, `${name}.tmp`] : [name]) {
      const path = join(root, kind === 'video' ? 'Video' : 'Img', hash.slice(0, 2), leaf)
      try {
        if (realpathSync(path) !== path) continue
        const mime = verifiedMedia(path, hash)
        if (mime?.startsWith(`${kind}/`)) return { path, mime }
      } catch {
        // A missing or unfinished downloaded cache file is unavailable.
      }
    }
  }
  return undefined
}

export function cachedMomentRendition(cache: string[], cdn: MomentsCdnCache, media: MomentMedia, thumbnail: boolean) {
  const hash = thumbnail ? media.thumb : media.digest
  const descriptor = thumbnail ? media.remoteThumb : media.remote
  const kind = thumbnail ? 'image' : media.kind
  const local = findLocalMedia(cache, kind, hash)
  if (local) return { ...local, digest: hash }
  if (kind === 'video') return undefined
  return cdn.byDigest(hash) || cdn.find(descriptor, thumbnail)
}

function galleryMedia(source: SqlcipherReader, cache: string[], cdn: MomentsCdnCache, post: ParsedMoment, media: MomentMedia, index: number, comment?: number) {
  const query = new URLSearchParams({ account_ref: source.accountRef, post_id: post.id, index: String(index) })
  if (comment !== undefined) {
    query.set('comment', String(comment))
    query.set('media_ref', mediaRef(media))
  }
  const endpoint = `/api/reader/moments/media?${query}`
  const original = cachedMomentRendition(cache, cdn, media, false)
  const thumbnail = cachedMomentRendition(cache, cdn, media, true)
  const originalUrl = describeCdnResource(media.remote)
  const thumbUrl = describeCdnResource(media.remoteThumb)
  return {
    kind: media.kind, ...(media.label ? { label: media.label } : {}),
    ...(original ? { url: endpoint } : thumbnail && media.kind === 'image' ? { url: `${endpoint}&thumbnail=1` } : {}),
    ...(thumbnail && media.kind === 'video' ? { poster_url: `${endpoint}&thumbnail=1` } : {}),
    ...(!original && media.kind === 'image' && originalUrl?.mayDownload ? { load_url: `${endpoint}&download=1` }
      : !original && !thumbnail && media.kind === 'image' && thumbUrl?.mayDownload ? { load_url: `${endpoint}&thumbnail=1&download=1` } : {}),
    ...(!thumbnail && media.kind === 'video' && thumbUrl?.mayDownload ? { load_poster_url: `${endpoint}&thumbnail=1&download=1` } : {}),
  }
}

function mediaRef(media: MomentMedia) {
  return createHash('sha256').update(JSON.stringify([
    media.kind, media.digest, media.thumb, describeCdnResource(media.remote)?.identity, describeCdnResource(media.remoteThumb)?.identity,
  ])).digest('hex').slice(0, 24)
}

@Controller('api/reader/moments')
export class MomentsController {
  constructor(
    @Inject(ReaderState) private readonly state: ReaderState,
    @Inject(serverSettings) private readonly settings: ServerSettings,
    @Inject(RuntimeLogService) private readonly logs: RuntimeLogService,
  ) {}

  @Get()
  browse(@Query() query: Record<string, unknown>) {
    const source = this.state.selected(boundedText(query.account_ref, '账号引用', 24))
    const limit = boundedInt(query.limit ?? PAGE_SIZE, '朋友圈条数', 1, PAGE_SIZE, true)
    const cursor = query.cursor === undefined ? undefined : boundedText(query.cursor, '朋友圈分页位置', 128)
    const date = query.date === undefined ? undefined : boundedText(query.date, '日期', 10)
    const result = this.logs.readStep('moments_query', () => readMoments(source, limit, date, cursor), page => page.rows.length)
    return this.logs.readStep('moments_render', () => this.renderPage(source, result), page => page.items.length)
  }

  private renderPage(source: SqlcipherReader, result: ReturnType<typeof readMoments>) {
    const cache = cacheRoots(source)
    const cdn = new MomentsCdnCache(this.settings.dataDir, source.accountRef)
    const posts: ParsedMoment[] = []
    const allNames = new Set([result.owner])
    let skipped = 0
    for (const row of result.rows) {
      try {
        const parsed = parseMoment(row, result.owner)
        for (const { username } of parsed.likes) if (username) allNames.add(username)
        for (const { username, replyUser } of parsed.comments) {
          if (username) allNames.add(username)
          if (replyUser) allNames.add(replyUser)
        }
        posts.push(parsed)
      } catch { skipped += 1 }
    }
    const profiles = source.contacts([...allNames])
    function display(username: string, fallback?: string) {
      const profile = profiles.get(username)
      return profile?.remark || profile?.original_name || fallback || profile?.wechat_id || username
    }
    const items = posts.map(post => ({
      ...post,
      author_display: display(result.owner),
      media: post.media.map((media, index) => galleryMedia(source, cache, cdn, post, media, index)),
      likes: post.likes.map(({ username, name }) => display(username, name)),
      comments: post.comments.map(({ username, replyUser, reply_to, media, author, text, created_at }, index) => ({
        author: display(username, author), text, ...(created_at ? { created_at } : {}),
        ...(username ? { avatar_url: localAvatarLink(source.accountRef, username) } : {}),
        ...(reply_to || replyUser ? { reply_to: display(replyUser ?? '', reply_to) } : {}),
        ...(media.length ? { media: media.map((attachment, mediaIndex) => galleryMedia(source, cache, cdn, post, attachment, mediaIndex, index)) } : {}),
      })),
    }))
    return { items, next_cursor: result.cursor, warnings: skipped ? [`本页有 ${skipped} 条动态的本地记录无法解析。`] : [] }
  }

  @Get('media')
  async media(@Query() query: Record<string, unknown>, @Res() response: Response) {
    const source = this.state.selected(boundedText(query.account_ref, '账号引用', 24))
    const id = signedTid(boundedText(query.post_id, '动态编号', 21))
    const index = boundedInt(query.index, '媒体序号', 0, Number.MAX_SAFE_INTEGER, true)
    const comment = query.comment === undefined ? undefined : boundedInt(query.comment, '评论序号', 0, Number.MAX_SAFE_INTEGER, true)
    const thumbnail = query.thumbnail === '1' || query.thumbnail === 'true'
    const owner = source.ownerUsername()
    const row = source.open('sns/sns.db', db => {
      const ignored = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='SnsIgnoredDataItem' COLLATE NOCASE").get()
      return db.prepare<[string, bigint], MomentRow>(`SELECT t.tid,t.content ${momentWhere(ignored)} AND t.tid=?`).safeIntegers().get(owner, id)
    })
    if (!row) throw new ReaderError(404, '当前账号没有这条动态')
    let post: ParsedMoment
    try { post = parseMoment(row, owner) } catch { throw new ReaderError(404, '无法读取这项朋友圈媒体') }
    const item = comment === undefined ? post.media[index] : post.comments[comment]?.media[index]
    if (!item) throw new ReaderError(404, '动态中没有这项媒体')
    if (comment !== undefined && query.media_ref !== mediaRef(item)) throw new ReaderError(409, '评论中的图片已更新，请刷新动态')
    const cdn = new MomentsCdnCache(this.settings.dataDir, source.accountRef)
    const cache = cacheRoots(source)
    let asset = cachedMomentRendition(cache, cdn, item, thumbnail)
    if (!asset && (query.download === '1' || query.download === 'true') && (thumbnail || item.kind === 'image')) {
      const controller = new AbortController()
      const cancel = () => controller.abort()
      response.once('close', cancel)
      try {
        const descriptor = thumbnail ? item.remoteThumb : item.remote
        if (descriptor && describeCdnResource(descriptor)?.mayDownload) {
          try {
            asset = await downloadMomentPreview(cdn, descriptor, thumbnail, controller.signal)
          } catch (error) {
            if (thumbnail || !item.remoteThumb || controller.signal.aborted) throw error
          }
        }
        const fallback = item.remoteThumb
        if (!asset && !thumbnail && fallback) {
          asset = cachedMomentRendition(cache, cdn, item, true)
          if (!asset && describeCdnResource(fallback)?.mayDownload) {
            asset = await downloadMomentPreview(cdn, fallback, true, controller.signal)
          }
        }
        this.state.selected(source.accountRef)
      } finally {
        response.off('close', cancel)
      }
    }
    if (!asset) throw new ReaderError(404, '本机没有可预览的这项媒体')
    response.type(asset.mime).set('Cache-Control', 'private, no-store').sendFile(asset.path)
  }
}
