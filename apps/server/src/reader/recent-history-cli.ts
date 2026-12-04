import 'reflect-metadata'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { environmentSettings, startServer } from '../main.js'
import { localImageDescriptor, readMessageImage } from '../messages/message-image.js'
import { boundedInt, ReaderError } from '../shared/input.js'
import { ReaderState } from './reader-state.js'
import { closeAllMessageConnections, type SqlcipherReader } from './sqlcipher-reader.js'

const HELP = [
  '读取最近的微信聊天消息及本机图片。',
  'pnpm --filter @wechat-bot/server verify:history [--limit N] [--image-dir 路径]',
  'pnpm --filter @wechat-bot/server verify:history --web [--port N]',
  '',
  '  --limit      读取最新 1–50 条消息，默认 5 条',
  '  --image-dir  额外保存本机可读图片',
  '  --web        启动独立的本机读取验证页',
  '  --port       验证页端口，默认 8134',
].join('\n')

function imageDirectory(input: string) {
  if (!input.trim()) throw new ReaderError(422, '请填写验证图片目录。')
  const directory = resolve(input)
  mkdirSync(directory, { recursive: true })
  if (realpathSync(directory) !== directory || !lstatSync(directory).isDirectory()) {
    throw new ReaderError(422, '验证图片目录必须是实际本机目录。')
  }
  return directory
}

function saveImage(directory: string, url: string, body: Buffer, mime: string) {
  const identity = createHash('sha256').update(url).update('\0').update(body).digest('hex').slice(0, 24)
  const path = join(directory, identity + '.' + mime.slice('image/'.length))
  try {
    writeFileSync(path, body, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    const existing = lstatSync(path)
    if (!existing.isFile() || existing.size !== body.length || realpathSync(path) !== path
        || !readFileSync(path).equals(body)) {
      throw new ReaderError(409, '验证图片目录中存在同名文件，请使用其他目录。')
    }
  }
  return path
}

export function verifyRecentHistory(reader: SqlcipherReader, dataDir: string, limit: number, imageDir?: string) {
  const result = reader.recent(boundedInt(limit, '消息条数', 1, 50))
  const directory = imageDir === undefined ? undefined : imageDirectory(imageDir)
  const items = result.items.map(item => {
    if ((item.type_code >>> 0) !== 3) return item
    const { session_id: session, source_message_id: id } = item
    if (!session) return { ...item, image: { status: 'unsupported', detail: '无法确定图片所在会话' } }
    let image: ReturnType<typeof readMessageImage>
    try {
      image = readMessageImage(reader, dataDir, session, id, 3)
    } catch (error) {
      if (!(error instanceof ReaderError)) throw error
      return { ...item, image: { status: 'unsupported', detail: error.message } }
    }
    if (!image) return { ...item, image: { status: 'missing' } }
    const { url } = localImageDescriptor(reader.accountRef, session, id, 3)!
    const file = directory && saveImage(directory, url, image.body, image.mediaType)
    return { ...item, image: { status: image.status, url, bytes: image.body.length, ...(file ? { file } : {}) } }
  })
  return { ...result, account: reader.account, database_path: reader.root, items }
}

async function main() {
  const { values } = parseArgs({
    options: {
      limit: { type: 'string' }, 'image-dir': { type: 'string' }, web: { type: 'boolean' },
      port: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) {
    console.log(HELP)
    return
  }
  const limit = boundedInt(values.limit ?? '5', '--limit', 1, 50, true)
  const settings = environmentSettings()
  if (values.web) {
    const port = boundedInt(values.port ?? '8134', '--port', 1, 65535, true)
    if (!settings.webDist || !lstatSync(join(settings.webDist, 'index.html'), { throwIfNoEntry: false })?.isFile()) {
      throw new ReaderError(503, '请先构建前端，再启动 --web')
    }
    const app = await startServer({ ...settings, port }, { verificationOnly: true })
    app.enableShutdownHooks(['SIGINT', 'SIGTERM'])
    console.log('在浏览器中打开 http://127.0.0.1:' + port + '/history-check')
    return
  }
  try {
    const state = new ReaderState(settings)
    if (!state.list().selected?.keys_available) {
      const refreshed = await state.refreshKeys()
      if (refreshed.note) console.error(refreshed.note)
    }
    const suppliedDirectory = values['image-dir']
    const output = suppliedDirectory?.trim() ? resolve(process.env.INIT_CWD || process.cwd(), suppliedDirectory) : suppliedDirectory
    const result = verifyRecentHistory(state.selected(), settings.dataDir, limit, output)
    console.log(JSON.stringify(result, null, 2))
  } finally {
    closeAllMessageConnections()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void main().catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException)?.code
    console.error(error instanceof ReaderError ? error.message : code?.startsWith('ERR_PARSE_ARGS')
      ? '验证命令参数无效，可用 --help 查看使用方法。' : code === 'EADDRINUSE'
        ? '本机验证端口已被占用。' : '无法验证最近的消息，请检查读取账号、目录和权限。')
    process.exitCode = 1
  })
}
