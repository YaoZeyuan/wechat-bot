import { closeSync, copyFileSync, createReadStream, createWriteStream, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { pipeline } from 'node:stream/promises'
import type { Readable } from 'node:stream'
import { parentPort, workerData } from 'node:worker_threads'
import { archiveAssets } from '../paths.js'
import { cacheRoots, cachedMomentRendition, forEachMomentExportBatch, type MomentMedia, type ParsedMoment } from '../moments/moments.js'
import { describeCdnResource, MomentsCdnCache, processMomentImageQueue, type CachedCdnImage, type CdnDescriptor } from '../moments/moments-cdn.js'
import { SqlcipherReader } from '../reader/sqlcipher-reader.js'

export type MomentWorkerInput = {
  account: string; databasePath: string; manifestPath: string; dataDir: string
  scope: string; format: 'markdown' | 'html'; startSeconds?: number; endSeconds?: number
  scratch: string; target: string; title: string
}

type ZipFile = {
  outputStream: Readable
  addFile(path: string, entry: string): void
  on(event: 'error', handler: (error: Error) => void): void
  end(): void
}
type ArchiveMedia = { kind: 'image' | 'video'; label?: string; src?: string; poster?: string; picture?: number }
type ArchiveMoment = {
  date: string; author: string; text: string; location: string; link?: ParsedMoment['link']
  likes: string[]; media: ArchiveMedia[]
  comments: Array<{ author: string; reply?: string; text: string; stamp: string; media: ArchiveMedia[] }>
  gaps?: ParsedMoment['interaction_gaps']
}
type ViewerAssets = { virtual: string; preview: string; css: string }
type Picture = {
  saved?: CachedCdnImage
  downloads: Array<{ descriptor: CdnDescriptor; thumbnail: boolean; identity: string }>
}

const CSS = `
  *{box-sizing:border-box}body{margin:0;background:#eef3ef;color:#24352c;font:15px/1.6 system-ui,sans-serif}
  header,main{width:min(900px,100%);margin:auto;padding:15px clamp(13px,3vw,36px);background:#f9fbf9}
  header{position:sticky;top:0;border-bottom:1px solid #d5dfd6;z-index:1}
  main{min-height:100vh;display:flex;flex-direction:column}.heading{display:flex;align-items:center;gap:15px;flex-wrap:wrap}h1{margin:0;flex:1;font-size:23px}
  .tools{display:flex;align-items:center;gap:9px;flex-wrap:wrap;margin-top:8px}a{color:#216b51}time,.muted{color:#53685c}
  input,button{font:inherit;border:1px solid #a8c6b4;border-radius:5px;padding:4px 8px}button{color:#215d47;background:#f1f7f3;cursor:pointer}button:disabled{opacity:.5;cursor:default}
  article{padding:20px 0;border-bottom:1px solid #d8e1d9}article p{margin:8px 0;white-space:pre-wrap;overflow-wrap:anywhere}
  .author{color:#28604c;font-weight:650}.gallery{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}
  .gallery :is(img,video){max-width:min(100%,240px);max-height:375px;object-fit:contain}.gallery img{cursor:zoom-in}
  dialog{padding:12px;border:0;border-radius:10px;max-width:94vw;background:#f9fbf9}dialog::backdrop{background:#1b2924db}
  dialog img{display:block;max-height:85vh;max-width:89vw}dialog button{margin-bottom:6px}
  .interactions,.share{margin-top:10px;padding:10px 12px;border-radius:7px;background:#edf2ee}
  .comment{margin-top:5px}.source{font-size:13px}.catalog{padding-left:20px}.catalog li{margin:9px 0}
  .layout{position:relative}.months{position:fixed;top:130px;left:max(8px,calc((100vw - 1170px)/2));max-height:65vh;overflow:auto;width:125px;order:-1}
  #chat-virtual{overflow-anchor:none}
  .months a{display:block;padding:2px 4px}.months h2{font-size:15px;margin:0 0 6px}
  @media(max-width:1200px){.months{position:static;width:auto;max-height:none}.months nav{display:flex;gap:7px;flex-wrap:wrap}}
`
const formatter = new Intl.DateTimeFormat('sv-SE', {
  dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Shanghai', hourCycle: 'h23',
})
const SLICE_BYTES = 2 * 1024 * 1024
const escaped = (input: string) => input.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
const markdownText = (input: string) => input.replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replace(/\[(?=[^\]\n]*\](?:\(|\[))/g, '\\[').replace(/^(\s{0,3})([#=+|\-]|\d+[.)](?=\s))/gm, '$1\\$2')
const dateString = (stamp?: number) => stamp ? formatter.format(stamp * 1000) : ''
const scriptValue = (value: unknown) => JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')

function shell(input: MomentWorkerInput, additionalCss = '') {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self'; media-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
    <title>${escaped(input.title)}</title><style>${CSS}${additionalCss}</style></head><body><header class="chat-title"><div class="heading"><h1>${escaped(input.title)}</h1><a href="index.html">年份目录</a><a href="total.html">查看全部动态</a></div>`
}

class ArchiveFile {
  readonly fd: number
  count = 0
  #closed = false
  readonly #days = new Map<string, number>()

  constructor(path: string, input: MomentWorkerInput, private readonly viewer: ViewerAssets) {
    this.fd = openSync(path, 'wx')
    this.write(shell(input, viewer.css) + `<div class="tools reader-tools"><span class="muted">${escaped(input.scope)}</span>
      <form id="date-navigation" hidden><label>跳至日期 <input type="date" id="chat-jump-date"></label>
      <button type="submit">跳转</button> <output id="chat-jump-result"></output></form>
      <form id="export-search"><label>全文查找 <input name="query" type="search"></label>
      <button type="submit">查找</button> <output></output></form></div>
      </header><main class="layout"><div id="chat-virtual" data-calendar="nearest"></div>
      <dialog class="image-preview-dialog"><button class="image-preview-close" type="button" aria-label="关闭">×</button><img alt=""></dialog>
      <script id="chat-export-config" type="application/json">${scriptValue({ visibleMessages: 500 })}</script>
      <script id="chat-page-data" type="application/json">{"rows":[`)
  }

  write(value: string) { writeFileSync(this.fd, value) }
  push(data: string, day: string) {
    if (day && !this.#days.has(day)) this.#days.set(day, this.count)
    this.write((this.count++ ? ',' : '') + data)
  }
  finish() {
    if (this.#closed) return
    this.#closed = true
    const months = new Map<string, string>()
    for (const day of this.#days.keys()) if (!months.has(day.slice(0, 7))) months.set(day.slice(0, 7), day)
    const nav = [...months.entries()].map(([month, day]) => `<a href="#day-${escaped(day)}">${escaped(month)}</a>`).join('')
    try {
      this.write(`],"days":${scriptValue([...this.#days.entries()].reverse())}}</script>
        <aside class="months month-rail"><h2>月份目录</h2><nav aria-label="按月份浏览" id="months">${nav}</nav></aside>
        <div class="reader-end"></div></main><script>${this.viewer.virtual}</script><script>${this.viewer.preview}</script></body></html>`)
    } finally { closeSync(this.fd) }
  }
}

function gallery(items: ArchiveMedia[]) {
  if (!items.length) return ''
  const rendered = items.map(item => {
    const label = escaped(item.label || (item.kind === 'video' ? '视频' : '朋友圈图片'))
    if (item.kind === 'video' && item.src) {
      const poster = item.poster ? ` poster="${escaped(item.poster)}"` : ''
      return `<video src="${escaped(item.src)}"${poster} controls preload="metadata" aria-label="${label}"></video>`
    }
    const image = item.kind === 'video' ? item.poster : item.src
    if (image) {
      return `<button type="button" class="media-preview" aria-label="查看${label}"><img src="${escaped(image)}" alt="${label}" loading="lazy"></button>`
    }
    return `<span class="muted">${item.kind === 'video' ? '视频未归档' : '图片未归档'}</span>`
  })
  return `<div class="gallery">${rendered.join('')}</div>`
}

function article(row: ArchiveMoment) {
  const comments = row.comments.map(comment =>
    `<div class="comment"><span class="author">${escaped(comment.author)}</span>${comment.stamp ? ` · ${escaped(comment.stamp)}` : ''}
      <p>${comment.reply ? `回复 ${escaped(comment.reply)}：` : ''}${escaped(comment.text)}</p>${gallery(comment.media)}</div>`,
  ).join('')
  const source = row.link?.source ? `<p class="source">${escaped(row.link.source)}</p>` : ''
  const outbound = row.link?.url && /^https?:\/\//i.test(row.link.url)
    ? ` <a href="${escaped(row.link.url)}" rel="noopener noreferrer" target="_blank">查看链接</a>` : ''
  const share = row.link ? `<div class="share">${escaped(row.link.title)}${source}${outbound}</div>` : ''
  const likes = row.likes.length ? `<p>点赞 ${escaped(row.likes.join('、'))}</p>` : ''
  return `<article><div class="author">${escaped(row.author)}</div>
    ${row.text ? `<p>${escaped(row.text)}</p>` : ''}${share}${gallery(row.media)}
    <time>${escaped(row.date || '发布时间未知')}</time>${row.location ? `<p class="muted">${escaped(row.location)}</p>` : ''}
    ${likes || comments ? `<div class="interactions">${likes}${comments}</div>` : ''}
    ${row.gaps ? '<p class="muted">部分互动未保存在本机记录中</p>' : ''}</article>`
}

function markdownPost(row: ArchiveMoment) {
  const sections = [`## ${row.date || '发布时间未知'} · ${markdownText(row.author)}`, '']
  if (row.text) sections.push(markdownText(row.text), '')
  if (row.link) {
    sections.push(`[分享] ${markdownText(row.link.title)}`)
    if (row.link.source) sections.push('来源：' + markdownText(row.link.source))
    if (row.link.url) sections.push(row.link.url)
  } else for (const media of row.media) sections.push(media.kind === 'video' ? '[视频]' : '[图片]')
  if (row.location) sections.push('地点：' + markdownText(row.location))
  if (row.likes.length) sections.push('点赞：' + markdownText(row.likes.join('、')))
  if (row.comments.length) {
    sections.push('', '评论')
    for (const comment of row.comments) {
      const reply = comment.reply ? '回复 ' + markdownText(comment.reply) + '：' : ''
      const labels = comment.media.map(media => `[${media.label || '图片'}]`).join(' ')
      const text = [markdownText(comment.text), labels].filter(Boolean).join(' ').replaceAll('\n', '\n  ')
      sections.push(`- ${markdownText(comment.author)}${comment.stamp ? ' · ' + comment.stamp : ''}：${reply}${text}`)
    }
  }
  return sections.join('\n').trimEnd() + '\n\n'
}

async function exportMoments(input: MomentWorkerInput) {
  const source = new SqlcipherReader(input.account, input.databasePath, input.manifestPath)
  const cache = input.format === 'html' ? cacheRoots(source) : []
  const cdn = new MomentsCdnCache(input.dataDir, source.accountRef)
  const assets = new Set<string>()
  const parts: { name: string; year: string; date: string; count: number }[] = []
  const pictures: Picture[] = []
  const aliases = new Map<string, number>()
  let count = 0
  mkdirSync(input.scratch, { recursive: true })
  const resource = (file: string) => readFileSync(new URL(file, archiveAssets), 'utf8')
  const viewer = input.format === 'html' ? {
    virtual: resource('virtual-list.js'), preview: resource('image-preview.js'), css: resource('image-preview.css'),
  } : undefined
  const markdown = input.format === 'markdown' ? openSync(input.target, 'wx') : undefined
  const spoolPath = join(input.scratch, '.posts.jsonl')
  const spool = viewer ? openSync(spoolPath, 'wx') : undefined
  const save = (asset?: CachedCdnImage) => {
    if (!asset) return undefined
    const extension = asset.mime === 'image/jpeg' ? 'jpg' : asset.mime.split('/')[1]
    const file = `resource/img/${asset.digest}.${extension}`
    if (!assets.has(file)) {
      mkdirSync(join(input.scratch, 'resource', 'img'), { recursive: true })
      copyFileSync(asset.path, join(input.scratch, file))
      assets.add(file)
    }
    return file
  }

  function register(media: MomentMedia, original?: CachedCdnImage, thumbnail?: CachedCdnImage) {
    const variants = media.kind === 'video'
      ? [{ hash: media.thumb, remote: media.remoteThumb, thumbnail: true }]
      : [{ hash: media.digest, remote: media.remote, thumbnail: false },
         { hash: media.thumb, remote: media.remoteThumb, thumbnail: true }]
    const distinct = variants.map(item => {
      const url = describeCdnResource(item.remote)
      const keys = [item.hash && `md5:${item.hash}`, url && `url:${url.identity}`].filter((value): value is string => !!value)
      return { ...item, url, keys }
    })
    const keys = distinct.find(item => item.keys.length)?.keys ?? []
    const known = keys.map(key => aliases.get(key)).find(id => id !== undefined)
    const index = known ?? pictures.length
    const picture = pictures[index] ?? { downloads: [] }
    if (!pictures[index]) pictures.push(picture)
    for (const key of keys) aliases.set(key, index)
    picture.saved ??= original || thumbnail
    if (!picture.saved) {
      for (const item of distinct) {
        if (!item.remote || !item.url?.mayDownload || picture.downloads.some(candidate => candidate.identity === item.url?.identity)) continue
        picture.downloads.push({ descriptor: item.remote, identity: item.url.identity, thumbnail: item.thumbnail })
      }
    }
    return index
  }

  const copyMedia = (media: MomentMedia): ArchiveMedia => {
    const base = { kind: media.kind, label: media.label }
    if (input.format === 'markdown') return base
    const original = cachedMomentRendition(cache, cdn, media, false)
    const thumbnail = media.kind === 'video' || !original ? cachedMomentRendition(cache, cdn, media, true) : undefined
    if (media.kind === 'image') return { ...base, picture: register(media, original, thumbnail) }
    const hasPoster = media.thumb || media.remoteThumb
    return { ...base, src: save(original), ...(hasPoster ? { picture: register(media, undefined, thumbnail) } : {}) }
  }
  let chapter: ArchiveFile | undefined
  let year = ''
  let chapterBytes = 0
  let month = ''
  const report = (imageProgress?: object) => parentPort?.postMessage({ type: 'progress', count,
    ...(imageProgress ? { image_progress: { ...imageProgress, scanned_posts: count } } : {}),
  })
  try {
    if (markdown !== undefined) writeFileSync(markdown, `${markdownText(input.title)}\n${markdownText(input.scope)}\n\n`)
    forEachMomentExportBatch(source, input, (posts, owner) => {
      const usernames = new Set([owner])
      for (const post of posts) {
        for (const { username } of post.likes) if (username) usernames.add(username)
        for (const { username, replyUser } of post.comments) {
          if (username) usernames.add(username)
          if (replyUser) usernames.add(replyUser)
        }
      }
      const profiles = source.contacts([...usernames])
      const display = (username: string, fallback?: string) => {
        const profile = profiles.get(username)
        return profile?.remark || profile?.original_name || fallback || profile?.wechat_id || username
      }
      for (const post of posts) {
        const row: ArchiveMoment = {
          date: dateString(post.created_at), author: display(owner), text: post.text, location: post.location, link: post.link,
          media: post.media.map(copyMedia), likes: post.likes.map(like => display(like.username, like.name)), gaps: post.interaction_gaps,
          comments: post.comments.map(comment => ({
            author: display(comment.username, comment.author), reply: display(comment.replyUser ?? '', comment.reply_to),
            text: comment.text, stamp: dateString(comment.created_at), media: comment.media.map(copyMedia),
          })),
        }
        if (markdown !== undefined) {
          const nextMonth = row.date ? row.date.slice(0, 7) : '发布时间未知'
          if (month !== nextMonth) {
            month = nextMonth
            writeFileSync(markdown, `# ${month}\n\n`)
          }
          writeFileSync(markdown, markdownPost(row))
        } else if (spool !== undefined) writeFileSync(spool, JSON.stringify(row) + '\n')
        count++
      }
      report(viewer ? { phase: 'scanning' } : undefined)
    })
  } finally {
    if (markdown !== undefined) closeSync(markdown)
    if (spool !== undefined) closeSync(spool)
  }
  let missingMedia = 0
  if (viewer) {
    const queue = pictures.filter(picture => !picture.saved && picture.downloads.length)
    const cached = pictures.filter(picture => picture.saved).length
    const progress = {
      phase: 'downloading', total: pictures.length, cached, unavailable: pictures.length - cached - queue.length,
      to_download: queue.length, downloaded: 0, failed: 0, reused: 0, retrying: 0,
    }
    report(progress)
    let lastProgress = performance.now()
    await processMomentImageQueue(queue, async picture => {
      for (const candidate of picture.downloads) {
        const image = cdn.find(candidate.descriptor, candidate.thumbnail)
        if (image) return { result: image, reused: true }
        try {
          return { result: await cdn.downloadImage(candidate.descriptor, candidate.thumbnail) }
        } catch {
          // A recorded thumbnail may still be available when the original expired.
        }
      }
      throw new Error('no CDN rendition available')
    }, (outcome, retrying) => {
      if (outcome?.result) {
        outcome.task.saved = outcome.result
        if (outcome.reused) progress.reused++
        else progress.downloaded++
      } else if (outcome?.failed) progress.failed++
      progress.retrying = retrying ?? 0
      if (performance.now() - lastProgress >= 250) {
        report(progress)
        lastProgress = performance.now()
      }
    })
    progress.phase = 'done'
    report(progress)
    missingMedia = progress.unavailable + progress.failed
    const total = new ArchiveFile(join(input.scratch, 'total.html'), input, viewer)
    const lines = createInterface({ input: createReadStream(spoolPath, 'utf8'), crlfDelay: Infinity })
    const resolveMedia = (media: ArchiveMedia) => {
      if (media.picture === undefined) return media
      const location = save(pictures[media.picture]?.saved)
      return media.kind === 'video' ? { ...media, poster: location } : { ...media, src: location }
    }
    try {
      for await (const line of lines) {
        const row = JSON.parse(line) as ArchiveMoment
        row.media = row.media.map(resolveMedia)
        for (const comment of row.comments) comment.media = comment.media.map(resolveMedia)
        const nextYear = row.date ? row.date.slice(0, 4) : 'unknown'
        const data = scriptValue(article(row))
        const bytes = Buffer.byteLength(data)
        if (!chapter || nextYear !== year || chapterBytes + bytes > SLICE_BYTES) {
          chapter?.finish()
          chapter = undefined
          year = nextYear
          const number = parts.filter(part => part.year === year).length + 1
          const name = `moments-${year}-${String(number).padStart(3, '0')}.html`
          chapter = new ArchiveFile(join(input.scratch, name), input, viewer)
          parts.push({ name, year, date: row.date.slice(0, 10), count: 0 })
          chapterBytes = 0
        }
        total.push(data, row.date.slice(0, 10))
        chapter.push(data, row.date.slice(0, 10))
        chapterBytes += bytes
        parts.at(-1)!.count++
      }
    } finally {
      lines.close()
      chapter?.finish()
      total.finish()
    }
    const links = parts.map(part => `<li><a href="${part.name}">${escaped(part.date || '日期未知')} · ${part.count} 条</a></li>`).join('')
    writeFileSync(join(input.scratch, 'index.html'), shell(input) + `<p class="muted">${escaped(input.scope)} · ${count} 条</p></header>
      <main><ol class="catalog">${links}</ol></main></body></html>`)
    const { ZipFile } = createRequire(import.meta.url)('yazl') as { ZipFile: new () => ZipFile }
    const zip = new ZipFile()
    const file = createWriteStream(input.target, { flags: 'wx' })
    zip.on('error', error => file.destroy(error))
    const complete = pipeline(zip.outputStream, file)
    for (const path of ['index.html', 'total.html', ...parts.map(part => part.name), ...assets]) zip.addFile(join(input.scratch, path), path)
    zip.end()
    await complete
  }
  return { count, missing_media: missingMedia }
}

if (parentPort) {
  try {
    const result = await exportMoments(workerData as MomentWorkerInput)
    parentPort.postMessage({ type: 'complete', ...result })
  } catch {
    parentPort.postMessage({ type: 'error', message: '无法完成朋友圈导出，请检查账号、逐库密钥及磁盘空间。' })
  }
}
