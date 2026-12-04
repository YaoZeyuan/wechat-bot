import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, linkSync, lstatSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { environmentSettings } from '../main.js'
import { ReaderState } from '../reader/reader-state.js'
import { closeAllMessageConnections, type SqlcipherReader } from '../reader/sqlcipher-reader.js'
import { boundedText, ReaderError } from '../shared/input.js'

const HELP = [
  '将一个群的纯文本消息导出为降序 JSON Lines。',
  'pnpm --filter @wechat-bot/server export:history --group 群名或群ID --output 文件.jsonl',
  'pnpm --filter @wechat-bot/server export:history --snapshot 路径 --account 账号ID --group 群名或群ID --output 文件.jsonl',
  '',
  '  --group     完整群名或群 ID。重名时使用群 ID',
  '  --output    新文件的路径，已有文件会保留',
  '  --snapshot  离线账号目录或 db_storage 目录，使用已保存或导入的逐库清单',
  '  --account   离线副本对应的账号 ID，与 --snapshot 一起指定',
].join('\n')

function outputExists(path: string) {
  if (lstatSync(path, { throwIfNoEntry: false })) throw new ReaderError(409, '输出文件已存在，请选择其他文件名。')
}

export function exportGroupText(reader: SqlcipherReader, search: string, destination: string) {
  const group = boundedText(search, '群聊', 256)
  outputExists(destination)
  const matches = reader.contactGroups(group, Number.MAX_SAFE_INTEGER).items
    .filter(item => item.sessionId === group || item.displayName === group)
  if (matches.length !== 1) throw new ReaderError(422, '未找到唯一匹配的群，请使用群 ID。')
  const { sessionId } = matches[0]!
  const stage = join(dirname(destination), `.wechat-history-${randomUUID()}.tmp`)
  const descriptor = openSync(stage, 'wx', 0o600)
  let count = 0
  try {
    try {
      let before: Parameters<SqlcipherReader['history']>[1]['before']
      while (true) {
        const page = reader.history(sessionId, { offset: 0, limit: 250, before })
        const lines = page.items.filter(item => item.kind === 'text')
        if (lines.length) {
          writeFileSync(descriptor, lines.map(item => JSON.stringify(item)).join('\n') + '\n', 'utf8')
          count += lines.length
        }
        if (!page.has_more) break
        if (!page.last) throw new ReaderError(502, '无法继续翻页导出群聊消息。')
        before = page.last
      }
      if (!count) throw new ReaderError(422, '未找到该群的文本消息。')
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
    // Linking publishes the complete file in one step and fails if another writer reserved the name.
    try {
      linkSync(stage, destination)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') outputExists(destination)
      throw error
    }
    return count
  } finally {
    rmSync(stage, { force: true })
  }
}

function main() {
  const { values } = parseArgs({
    options: {
      group: { type: 'string' }, output: { type: 'string' }, snapshot: { type: 'string' },
      account: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) {
    console.log(HELP)
    return
  }
  if (Boolean(values.snapshot) !== Boolean(values.account) || values.snapshot === '' || values.account === '') {
    throw new ReaderError(422, '--snapshot 和 --account 需要同时指定。不指定时使用已选择的本地账号。')
  }
  if (!values.group || !values.output) throw new ReaderError(422, '请指定 --group 和 --output，或用 --help 查看用法。')
  const cwd = process.env.INIT_CWD || process.cwd()
  const destination = resolve(cwd, values.output)
  outputExists(destination)
  try {
    const state = new ReaderState(environmentSettings())
    const reader = values.snapshot && values.account
      ? state.snapshotReader(values.account, resolve(cwd, values.snapshot)) : state.selected()
    const count = exportGroupText(reader, values.group, destination)
    console.log(`已导出 ${count} 条文本消息`)
  } finally {
    closeAllMessageConnections()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    console.error(error instanceof ReaderError ? error.message : code?.startsWith('ERR_PARSE_ARGS')
      ? '导出参数无效，请用 --help 查看用法。' : '无法导出群聊消息，请检查所选账号、输出目录和文件权限。')
    process.exitCode = 1
  }
}
