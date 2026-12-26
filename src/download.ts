import { get, type IncomingMessage, type ServerResponse } from 'node:http'
import { basename, dirname, isAbsolute } from 'node:path'
import { pipeline } from 'node:stream/promises'

const META_TIMEOUT_MS = 8_000
const MAX_META_BYTES = 1024 * 1024
const ACCOUNT = /^[0-9a-f]{24}$/
const JOB = /^[0-9a-f]{32}$/
const FILE_TYPES = {
  txt: { extension: 'txt', mediaType: 'text/plain; charset=utf-8' },
  html: { extension: 'zip', mediaType: 'application/zip' },
  markdown: { extension: 'md', mediaType: 'text/markdown; charset=utf-8' },
  csv: { extension: 'csv', mediaType: 'text/csv; charset=utf-8' },
} as const

type ExportFormat = keyof typeof FILE_TYPES
type FileExportItem = {
  id: string
  title: string
  format: ExportFormat
  extension: typeof FILE_TYPES[ExportFormat]['extension']
  filename?: string
}
type ExportItem = FileExportItem | { id: string; title: string; format: 'folder' }

function unavailable(status: number, message: string) {
  return Object.assign(new Error(message), { status })
}

function workbenchOrigin(origin: string) {
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(origin)
  if (!match || Number(match[1]) > 65_535) throw unavailable(503, '微信工作台服务未就绪。')
  return origin
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function workbenchGet(origin: string, path: string, signal: AbortSignal, headers?: Record<string, string>) {
  try {
    return await new Promise<IncomingMessage>((resolve, reject) => {
      const request = get(new URL(path, origin), {
        agent: false, signal, headers: { 'Accept-Encoding': 'identity', ...headers },
      }, resolve)
      request.once('error', reject)
    })
  } catch {
    if (signal.aborted && signal.reason?.name === 'TimeoutError') {
      throw unavailable(504, '微信工作台响应超时，请重试。')
    }
    throw unavailable(502, '无法连接微信工作台，请确认服务仍在运行。')
  }
}

async function readMetadata(origin: string, path: string, signal?: AbortSignal, headers?: Record<string, string>): Promise<unknown> {
  const timeout = AbortSignal.timeout(META_TIMEOUT_MS)
  const upstream = await workbenchGet(origin, path, signal ? AbortSignal.any([signal, timeout]) : timeout, headers)
  if (upstream.statusCode !== 200 || !upstream.headers['content-type']?.startsWith('application/json')) {
    upstream.destroy()
    if (upstream.statusCode === 404) throw unavailable(404, '找不到当前账号的导出任务。')
    if (upstream.statusCode === 409 || upstream.statusCode === 422) {
      throw unavailable(409, '当前账号不可读取，请在工作台检查账号后重试。')
    }
    throw unavailable(502, '无法读取微信工作台的导出信息。')
  }

  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of upstream as AsyncIterable<Buffer>) {
      size += chunk.byteLength
      if (size > MAX_META_BYTES) throw Error('Metadata exceeds its size limit')
      chunks.push(chunk)
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
  } catch {
    if (timeout.aborted) throw unavailable(504, '微信工作台响应超时，请重试。')
    throw unavailable(502, '微信工作台返回了无法读取的导出信息。')
  }
}

async function selectedAccount(origin: string, signal?: AbortSignal) {
  const data = await readMetadata(origin, '/api/reader/local-accounts', signal)
  if (object(data) && object(data.selected) && typeof data.selected.account_ref === 'string'
      && ACCOUNT.test(data.selected.account_ref)) {
    return data.selected.account_ref
  }
  return undefined
}

function exportPath(account: string, jobId: string, extension?: FileExportItem['extension'] | 'folder') {
  const file = extension === undefined ? '' : '/' + extension
  return '/api/reader/exports/chat/' + jobId + file + '?' + new URLSearchParams({ account_ref: account })
}

function completedItem(value: unknown): ExportItem | undefined {
  if (!object(value) || typeof value.id !== 'string' || !JOB.test(value.id)
      || value.status !== 'completed' || typeof value.format !== 'string') {
    return undefined
  }
  const title = typeof value.session_name === 'string' ? value.session_name.replace(/[\u0000-\u001f\u007f]/g, '').trim() : ''
  if (value.format === 'folder' && value.kind === 'annual') {
    return { id: value.id, title: title.slice(0, 120) || '岁末来信聊天文本', format: 'folder' }
  }
  if (!Object.hasOwn(FILE_TYPES, value.format)) return undefined
  const format = value.format as ExportFormat
  const { extension } = FILE_TYPES[format]
  const name = value.download_name
  const hasName = format === 'csv' || (value.kind === 'moments' && (format === 'html' || format === 'markdown'))
  const filename = hasName && typeof name === 'string' && name.length <= 255 && name.length > extension.length + 1
    && name.toLowerCase().endsWith('.' + extension) && /^[^<>:"/\\|?*\u0000-\u001f\u007f]+$/u.test(name) ? name : undefined
  return { id: value.id, title: title.slice(0, 120) || '导出文件', format, extension, ...(filename ? { filename } : {}) }
}

export async function findExport(origin: string, id: string, signal?: AbortSignal) {
  if (!JOB.test(id)) throw unavailable(404, '找不到这个导出任务。')
  const base = workbenchOrigin(origin)
  const account = await selectedAccount(base, signal)
  if (!account) throw unavailable(409, '请先在工作台选择读取账号。')
  const item = completedItem(await readMetadata(base, exportPath(account, id), signal))
  if (!item || item.id !== id) throw unavailable(404, '当前账号的这项导出尚不可保存。')
  return { account, item }
}

export async function findFolderExport(origin: string, account: string, id: string, grant: string, signal: AbortSignal) {
  const base = workbenchOrigin(origin)
  if (!JOB.test(id) || account !== await selectedAccount(base, signal)) {
    throw unavailable(409, '当前读取账号已变更，请刷新导出列表。')
  }
  const source = await readMetadata(base, exportPath(account, id, 'folder'), signal, { 'X-Wechat-Workbench-Grant': grant })
  if (!object(source) || source.id !== id || typeof source.path !== 'string' || !isAbsolute(source.path)
      || basename(source.path) !== 'wechat-annual' || !new RegExp('^\\d{8}-' + id + '$').test(basename(dirname(source.path)))
      || basename(dirname(dirname(source.path))) !== 'exports') {
    throw unavailable(502, '无法读取微信工作台的导出文件夹。')
  }
  if (typeof source.filename !== 'string' || !/^岁末来信聊天文本-[^<>:"/\\|?*\p{Cc}]{1,100}$/u.test(source.filename)
      || /[. ]$/.test(source.filename)) {
    throw unavailable(502, '微信工作台返回了无效的导出文件夹名称。')
  }
  return { path: source.path, filename: source.filename }
}

export async function sendExport(origin: string, id: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.method !== 'GET') throw unavailable(405, '请使用下载入口领取导出文件。')
  const base = workbenchOrigin(origin)
  const controller = new AbortController()
  const cancel = () => { if (!response.writableEnded) controller.abort() }
  response.once('close', cancel)
  if (response.destroyed) cancel()
  try {
    const { account, item } = await findExport(base, id, controller.signal)
    if (item.format === 'folder') throw unavailable(404, '请通过 DSH 保存导出文件夹。')

    const timer = setTimeout(() => controller.abort(new DOMException('Download headers timed out', 'TimeoutError')), META_TIMEOUT_MS)
    timer.unref()
    let upstream: IncomingMessage
    try {
      upstream = await workbenchGet(base, exportPath(account, id, item.extension), controller.signal)
    } finally {
      clearTimeout(timer)
    }
    if (upstream.statusCode !== 200) {
      upstream.destroy()
      if (upstream.statusCode === 409 || upstream.statusCode === 422) {
        throw unavailable(409, '当前读取账号已变更，请刷新导出列表。')
      }
      throw unavailable(404, '导出文件不可用，请在工作台检查任务状态。')
    }

    const mediaType = FILE_TYPES[item.format].mediaType
    const upstreamMediaType = upstream.headers['content-type']?.split(';')[0].trim()
    if (upstreamMediaType !== mediaType.split(';')[0]
        || (upstream.headers['content-encoding'] && upstream.headers['content-encoding'] !== 'identity')) {
      upstream.destroy()
      throw unavailable(502, '微信工作台返回了无法领取的文件格式。')
    }
    const disposition = upstream.headers['content-disposition']
    const attach = /^attachment; filename="wechat-(?:chat|moments|roster)\.(txt|md|zip|csv)"(?:; filename\*=UTF-8''[A-Za-z0-9_.~%-]+)?$/
    const size = upstream.headers['content-length']
    response.writeHead(200, {
      'Content-Type': mediaType,
      'Content-Disposition': disposition && disposition.length <= 1_600 && attach.exec(disposition)?.[1] === item.extension
        ? disposition : `attachment; filename="wechat-export.${item.extension}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(size && /^\d{1,16}$/.test(size) ? { 'Content-Length': size } : {}),
    })
    await pipeline(upstream, response, { signal: controller.signal })
  } finally {
    response.off('close', cancel)
  }
}
