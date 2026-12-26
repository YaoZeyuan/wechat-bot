import { createWriteStream } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { finished, pipeline } from 'node:stream/promises'
import type { Readable } from 'node:stream'
import { parentPort, workerData } from 'node:worker_threads'
import { archiveAssets } from '../paths.js'
import { SqlcipherReader, type CursorPosition } from '../reader/sqlcipher-reader.js'
import { messageImageBatch } from '../messages/message-image.js'
import { exportForwardedMedia } from '../messages/forwarded-media.js'
import { CARD_STYLES, escaped, offlineCard } from './offline-cards.js'
import { localAvatar } from '../reader/reader-avatar.js'
import { textEmojiAsset } from '../messages/text-emojis.js'
import { readCachedSticker, stickerDigest } from '../messages/sticker-image.js'
import { transcriptDetails } from '../messages/transcript.js'

export type ChatWorkerInput = {
  account: string
  databasePath: string
  manifestPath: string
  dataDir: string
  sessionId: string
  title: string
  scope: string
  format: 'txt' | 'html'
  startSeconds?: number
  endSeconds?: number
  scratch: string
  target: string
}

export type ChatExportStep = {
  type: 'step'
  step: 'prepare' | 'read_decode' | 'media_metadata' | 'media_files' | 'render_write' | 'write_output' | 'archive'
  durationMs: number
  count: number
  failed: boolean
}

function reportStep(step: ChatExportStep['step'], durationMs: number, count: number, failed = false) {
  parentPort?.postMessage({ type: 'step', step, durationMs, count, failed } satisfies ChatExportStep)
}

async function measureStep<T>(step: ChatExportStep['step'], work: () => T | Promise<T>, count: (result: T) => number) {
  const started = performance.now()
  let result: T
  try {
    result = await work()
  } catch (error) {
    reportStep(step, performance.now() - started, 0, true)
    throw error
  }
  reportStep(step, performance.now() - started, count(result))
  return result
}

type ZipFile = {
  outputStream: Readable
  addFile(path: string, entry: string): void
  addBuffer(value: Buffer, entry: string): void
  on(event: 'error', handler: (error: Error) => void): void
  end(): void
}
type Row = ReturnType<SqlcipherReader['history']>['items'][number]
type ArchiveRow = { timestamp: string; day: string; author: string; text: string; outgoing: boolean; system: boolean; url?: string;
  avatar?: string; image?: string; body?: string; stickerLabel?: string }
type ArchivePart = { name: string; label: string; firstDay: string; lastDay: string; days: string[] }

const PAGE_SIZE = 10_000
const TEXT_BUDGET = 2 * 1024 * 1024
const TEXT_DATE = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23',
})
const INDEX_CSS = `
  *{box-sizing:border-box}body{margin:0;color:#26382f;background:#eef2ef;font:15px/1.65 system-ui,sans-serif}
  main{max-width:960px;margin:auto;padding:0 clamp(14px,3vw,36px);background:#f9fbf9;min-height:100vh}
  header{position:sticky;top:0;z-index:1;padding:16px 0;background:inherit;border-bottom:1px solid #d9e3db}
  h1{margin:0;font-size:24px}p{margin:0;color:#5e6b64}
  a{color:#205e47}button,input{font:inherit;padding:4px 9px;border:1px solid #bfd2c5;border-radius:5px}
  ul{padding-left:20px}li{padding:7px}button{background:#eff5f1;color:#214635;cursor:pointer}
  .tools{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:8px}
  .chapter-list{padding-block:15px}.chapter-list h2{margin-bottom:0;font-size:17px}.chapter-list ul{margin-top:4px}
  #chat-virtual{overflow-anchor:none}.virtual-message{display:flow-root}.virtual-spacer{pointer-events:none}
  .message{display:flex;gap:9px;width:fit-content;max-width:80%;margin:12px 0}.message img{display:block;width:auto;max-width:min(310px,100%);max-height:260px;border-radius:7px}
  .message.outgoing{margin-inline-start:auto;flex-direction:row-reverse;text-align:right}.message-content{min-width:0}
  .message .message-avatar{display:grid;width:32px;height:32px;flex:none;place-items:center;border-radius:6px;background:#e0e9e2;color:#547260;object-fit:cover;font-size:13px}
  .message .text-emoji{display:inline-block;width:1.3em;height:1.3em;vertical-align:-.24em;object-fit:contain;border-radius:0}
  .sticker-label{display:block;margin:0 0 3px;color:#687c70;font-size:13px}
  .meta{font-size:12px;color:#687c70}
  .bubble{display:block;white-space:pre-wrap;overflow-wrap:anywhere;background:#e9efeb;border-radius:8px;padding:8px 12px;text-align:left}
  .outgoing .bubble{background:#c5edc5}.visit{display:block;text-align:right;margin-top:4px}
`

function scriptData(value: unknown) {
  return JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')
}

function convert(item: Row): ArchiveRow {
  const stamp = TEXT_DATE.format(item.timestampMs)
  const description = item.text || item.link?.title || item.file_name || ''
  const text = [item.message_label ? '[' + item.message_label + ']' : '', description].filter(Boolean).join(' ')
  return {
    timestamp: stamp, day: stamp.slice(0, 10),
    author: item.is_system_notice ? '系统消息' : item.sender.display_name || '未知发送者',
    text: text || '[图片]', outgoing: item.direction === 'out', system: item.is_system_notice, url: item.link?.url,
  }
}

function shell(title: string, content: string, extraStyle = '') {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' file:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'">
    <title>${escaped(title)}</title><style>${INDEX_CSS}${CARD_STYLES}${extraStyle}</style></head><body><main>${content}</main></body></html>`
}

function offlineMessage(row: ArchiveRow) {
  const action = row.url && /^https?:\/\//i.test(row.url)
    ? `<a class="visit" href="${escaped(row.url)}" target="_blank" rel="noopener noreferrer">点击访问</a>` : ''
  const body = row.body ?? (row.image
    ? `${row.stickerLabel ? `<span class="sticker-label">${escaped(row.stickerLabel)}</span>` : ''}<button class="media-preview" type="button" aria-label="放大图片"><img src="${escaped(row.image)}" alt="${row.stickerLabel ? '表情' : '聊天图片'}" loading="lazy"></button>`
    : `<div class="bubble">${escaped(row.text)}${action}</div>`)
  if (row.system) return `<div class="offline-notice">${escaped(row.timestamp)} · ${escaped(row.text)}</div>`
  const avatar = row.avatar ? `<img class="message-avatar" src="${escaped(row.avatar)}" alt="" loading="lazy">`
    : `<span class="message-avatar" aria-hidden="true">${escaped([...row.author][0] ?? '？')}</span>`
  return `<article class="message${row.outgoing ? ' outgoing' : ''}">${avatar}<div class="message-content"><div class="meta">${escaped(row.author)} · ${escaped(row.timestamp)}</div>${body}</div></article>`
}

function chapter(input: ChatWorkerInput, rows: ArchiveRow[], script: string, preview: string, previewCss: string, previous: string, next: string) {
  const days = new Map<string, number>()
  for (const [index, row] of rows.entries()) if (!days.has(row.day)) days.set(row.day, index)
  return shell(input.title, `<header class="chat-title"><h1>${escaped(input.title)}</h1><p>${escaped(input.scope)}</p>
    <div class="tools"><a href="index.html">返回目录</a>
    ${previous ? `<a href="${previous}">上一卷</a>` : ''}${next ? `<a href="${next}">下一卷</a>` : ''}
    <form id="date-navigation" hidden><label>跳至日期 <input type="date" id="chat-jump-date"></label>
      <button type="submit">跳转</button> <output id="chat-jump-result"></output></form></div></header>
    <div id="chat-virtual"></div>
    <dialog class="forwarded-dialog" aria-labelledby="forwarded-heading" aria-describedby="forwarded-date">
      <div class="forwarded-bar">
        <button class="forwarded-back" type="button" aria-label="返回" autofocus></button>
        <div aria-live="polite"><h2 id="forwarded-heading"></h2><div id="forwarded-date"></div></div>
        <button class="forwarded-close" type="button" aria-label="关闭聊天记录">×</button>
      </div>
    </dialog>
    <dialog class="image-preview-dialog"><button class="image-preview-close" type="button" aria-label="关闭">×</button><img alt=""></dialog>
    <script id="chat-export-config" type="application/json">${scriptData({ visibleMessages: 500 })}</script>
    <script id="chat-page-data" type="application/json">${scriptData({ days: [...days], rows: rows.map(offlineMessage) })}</script>
    <script>${script}</script><script>${preview}</script>`, previewCss)
}

function archiveIndex(input: ChatWorkerInput, parts: ArchivePart[], count: number) {
  const byMonth = new Map<string, ArchivePart[]>()
  const days = new Map<string, string>()
  for (const part of parts) {
    const month = part.firstDay.slice(0, 7)
    const chapters = byMonth.get(month) ?? []
    chapters.push(part)
    byMonth.set(month, chapters)
    for (const day of part.days) if (!days.has(day)) days.set(day, part.name)
  }
  const latest = parts.at(-1)
  const tools = latest ? `<div class="tools"><a href="${latest.name}#latest">直达最新消息</a>
    <form id="archive-date"><label>跳至日期 <input type="date" name="day" required min="${escaped(parts[0]!.firstDay)}" max="${escaped(latest.lastDay)}"></label>
      <button type="submit">跳转</button></form></div>` : ''
  const list = [...byMonth.entries()].map(([month, chapters]) => `<section><h2>${escaped(month)}</h2><ul>${
    chapters.map(part => `<li><a href="${part.name}">${escaped(part.label)}</a></li>`).join('')}</ul></section>`).join('')
  const script = latest ? `<script id="archive-date-data" type="application/json">${scriptData([...days.entries()].sort())}</script><script>
    document.getElementById('archive-date').addEventListener('submit', event => {
      event.preventDefault();
      const requested = event.currentTarget.elements.day.value;
      const days = JSON.parse(document.getElementById('archive-date-data').textContent);
      const [day, page] = days.find(entry => entry[0] >= requested) || days.at(-1);
      location.href = page + '?requested=' + encodeURIComponent(requested) + '#day-' + day;
    });</script>` : ''
  return shell(input.title, `<header><h1>${escaped(input.title)}</h1><p>${escaped(input.scope)} · ${count} 条</p>${tools}</header>
    <div class="chapter-list">${list || '<p>没有符合条件的消息。</p>'}</div>${script}`)
}

async function exportChat(input: ChatWorkerInput) {
  const { reader, prepareImages, viewer, preview, previewStyle, totalCount } = await measureStep('prepare', async () => {
    const reader = new SqlcipherReader(input.account, input.databasePath, input.manifestPath)
    await mkdir(input.scratch, { recursive: true })
    const prepareImages = input.format === 'html' ? messageImageBatch(reader, input.dataDir, input.sessionId) : undefined
    const resource = (name: string) => input.format === 'html' ? readFile(new URL(name, archiveAssets), 'utf8') : ''
    const [viewer, images, imageStyle, records, recordStyle] = await Promise.all([
      resource('virtual-list.js'), resource('image-preview.js'), resource('image-preview.css'),
      resource('forwarded.js'), resource('forwarded.css'),
    ])
    const totalCount = reader.historyCount(input.sessionId, input)
    return { reader, prepareImages, viewer, preview: images + '\n' + records, previewStyle: imageStyle + '\n' + recordStyle, totalCount }
  }, result => result.totalCount)
  parentPort?.postMessage({ type: 'progress', count: 0, total_count: totalCount })
  const parts: ArchivePart[] = []
  let rows: ArchiveRow[] = []
  let months = ''
  let bytes = 0
  let count = 0
  let missingMedia = 0
  const media = new Map<string, string>()
  const avatars = new Map<string, string | undefined>()
  const emojis = new Map<string, string | undefined>()
  let containsEmojiAssets = false

  async function addImage(folder: 'img' | 'avatar' | 'text-emoji', bytes: Buffer, mime: string) {
    const digest = createHash('sha256').update(bytes).digest('hex')
    const extension = mime === 'image/jpeg' ? 'jpg' : mime.slice(6)
    const name = digest + '.' + extension
    const entry = `resource/${folder}/${name}`
    if (!media.has(entry)) {
      const path = join(input.scratch, name)
      await writeFile(path, bytes)
      media.set(entry, path)
    }
    return entry
  }

  async function renderTextEmoji(raw: string) {
    const tokens = [...raw.matchAll(/\[([^\[\]\r\n]{1,64})\]/g)]
    if (!tokens.length) return undefined
    const result: string[] = []
    let offset = 0
    let replaced = false
    for (const token of tokens) {
      const label = token[1]!
      if (!emojis.has(label)) {
        const image = await textEmojiAsset(input.dataDir, label)
        emojis.set(label, image ? await addImage('text-emoji', image, 'image/png') : undefined)
      }
      const asset = emojis.get(label)
      if (!asset) continue
      result.push(escaped(raw.slice(offset, token.index)), `<img class="text-emoji" src="${asset}" alt="${escaped(token[0])}">`)
      offset = token.index + token[0].length
      replaced = true
    }
    if (!replaced) return undefined
    containsEmojiAssets = true
    return `<div class="bubble">${result.join('')}${escaped(raw.slice(offset))}</div>`
  }

  async function closePart(hasOlder = false) {
    if (!rows.length) return
    const current = parts.length + 1
    const filename = (index: number) => `${String(index).padStart(4, '0')}.${input.format}`
    const name = filename(current)
    rows.reverse()
    const first = rows[0]!.day
    const last = rows.at(-1)!.day
    const label = (first === last ? first : first + ' 至 ' + last) + ` · ${rows.length} 条`
    const content = input.format === 'html'
      ? chapter(input, rows, viewer, preview, previewStyle, hasOlder ? filename(current + 1) : '', parts.at(-1)?.name ?? '')
      : rows.map(row => `${row.timestamp} ${row.author}\n${row.text}\n\n`).join('')
    await writeFile(join(input.scratch, name), content, 'utf8')
    parts.push({ name, label, firstDay: first, lastDay: last, days: [...new Set(rows.map(row => row.day))] })
    rows = []
    bytes = 0
  }

  let before: CursorPosition | undefined
  while (true) {
    const mediaRows: NonNullable<Parameters<SqlcipherReader['history']>[1]['mediaRows']> | undefined = prepareImages ? new Map() : undefined
    const page = await measureStep('read_decode', () => reader.history(input.sessionId, {
      before, limit: PAGE_SIZE, offset: 0, startSeconds: input.startSeconds, endSeconds: input.endSeconds,
      quoteAuthor: input.format === 'txt' ? contact => contact.name === contact.id ? '' : contact.name : undefined,
      mediaRows,
    }), result => result.items.length)
    const findImage = mediaRows ? await measureStep('media_metadata', () => prepareImages!(mediaRows), () => mediaRows.size) : undefined
    const beforeBatch = count
    const renderStarted = performance.now()
    let mediaDuration = 0
    let mediaStarted: number | undefined
    let failed = true
    try {
      for (const message of page.items) {
        const row = convert(message)
        const type = message.type_code >>> 0
        if (input.format === 'html') {
          mediaStarted = performance.now()
          let cover: string | undefined
          if (type === 3 || message.video_card || message.channel_post || message.mini_program
              || message.link || message.articles?.length || message.location_card || message.music_card || message.profile_card) {
            const image = findImage?.(message.messageId)
            if (image) {
              const entry = await addImage('img', image.body, image.mediaType)
              if (type === 3) row.image = entry
              else cover = entry
            } else if (type === 3) missingMedia++
          }
          const sticker = type === 47 ? mediaRows?.get(message.messageId) : undefined
          if (sticker) {
            const digest = stickerDigest(sticker.content) || stickerDigest(sticker.alternate)
            const file = digest ? readCachedSticker(reader, input.dataDir, digest) : undefined
            if (file) {
              row.image = await addImage('img', file.body, file.mime)
              row.stickerLabel = row.text
            } else missingMedia++
          }
          if (message.forwarded?.length) {
            missingMedia += await exportForwardedMedia(reader, message, addImage, input.dataDir, input.sessionId,
              mediaRows?.get(message.messageId)?.packed)
          }
          row.body = offlineCard(message, cover)
          if (!row.body && !row.image && type === 1) row.body = await renderTextEmoji(row.text)
          const username = message.sender.username
          if (username && !row.system) {
            if (!avatars.has(username)) {
              const image = localAvatar(reader, username)
              avatars.set(username, image ? await addImage('avatar', image.data, image.mime) : undefined)
            }
            row.avatar = avatars.get(username)
          }
          mediaDuration += performance.now() - mediaStarted
          mediaStarted = undefined
        } else row.text = transcriptDetails(message)
        const month = row.day.slice(0, 7)
        const incoming = Buffer.byteLength(JSON.stringify(row))
        if (rows.length && (bytes + incoming > TEXT_BUDGET || (input.format === 'html' && months !== month))) {
          await closePart(true)
        }
        rows.push(row)
        bytes += incoming
        months = month
        count++
      }
      // Charge the final part to rendering before the output is copied or compressed.
      if (!page.has_more || !page.last) await closePart()
      failed = false
    } finally {
      const rendered = count - beforeBatch
      const finishedAt = performance.now()
      const elapsed = finishedAt - renderStarted
      if (mediaStarted !== undefined) mediaDuration += finishedAt - mediaStarted
      if (prepareImages) reportStep('media_files', mediaDuration, rendered, mediaStarted !== undefined)
      reportStep('render_write', elapsed - mediaDuration, rendered, failed)
    }
    parentPort?.postMessage({ type: 'progress', count, total_count: Math.max(totalCount, count) })
    if (!page.has_more || !page.last) break
    before = page.last
  }
  parts.reverse()
  if (input.format === 'txt') {
    await measureStep('write_output', async () => {
      const output = createWriteStream(input.target, { flags: 'wx' })
      try {
        output.write(`${input.title}\n${input.scope}\n\n`)
        for (const part of parts) {
          const contents = await readFile(join(input.scratch, part.name))
          if (!output.write(contents)) await once(output, 'drain')
        }
        output.end()
        await finished(output)
      } finally {
        output.destroy()
      }
    }, () => count)
  } else {
    await measureStep('archive', async () => {
      const require = createRequire(import.meta.url)
      const { ZipFile } = require('yazl') as { ZipFile: new () => ZipFile }
      const archive = new ZipFile()
      const output = createWriteStream(input.target, { flags: 'wx' })
      archive.on('error', error => output.destroy(error))
      const done = pipeline(archive.outputStream, output)
      archive.addBuffer(Buffer.from(archiveIndex(input, parts, count)), 'index.html')
      for (const part of parts) archive.addFile(join(input.scratch, part.name), part.name)
      for (const [entry, path] of media) archive.addFile(path, entry)
      if (containsEmojiAssets) archive.addBuffer(Buffer.from('文字表情 PNG 来自导出者提供的本机素材。原图版权归各自权利人。\n'), 'resource/text-emoji/README.txt')
      archive.end()
      await done
    }, () => count)
  }
  return { count, missing_media: missingMedia, first_date: parts[0]?.firstDay, last_date: parts.at(-1)?.lastDay }
}

if (parentPort) {
  const channel = parentPort
  try {
    const result = await exportChat(workerData as ChatWorkerInput)
    channel.postMessage({ type: 'complete', ...result })
  } catch {
    channel.postMessage({ type: 'error', message: '无法完成聊天导出，请检查账号、会话、逐库密钥及磁盘空间。' })
  }
}
