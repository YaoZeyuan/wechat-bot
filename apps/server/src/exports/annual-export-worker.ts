import { createHash } from 'node:crypto'
import { mkdir, open, rm, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import type { ReaderState } from '../reader/reader-state.js'
import { closeAllMessageConnections, SqlcipherReader } from '../reader/sqlcipher-reader.js'
import { ReaderError } from '../shared/input.js'
import { annualRows } from './annual-material.js'

export type AnnualBounds = { start: number; end: number }
export type AnnualSession = { id: string; name: string; kind: 'group' | 'private'; count: number }
type Credentials = ReturnType<ReaderState['workerCredentials']>
type Export = { bounds: AnnualBounds; mode: 'export'; sessions: AnnualSession[]; target: string; scope: string; rankingScope?: string }
export type AnnualWorkerInput = Credentials & Export

type ExportProgress = { count: number; processed_sessions: number; total_sessions: number; current_session: string }
export type AnnualWorkerMessage = { type: 'error'; message: string }
  | ({ type: 'progress' | 'complete' } & ExportProgress)

const publishEvery = 1000
const writeAt = 64 * 1024

function displayName(name: string) {
  return Array.from(name, char => {
    const code = char.codePointAt(0)!
    return code < 32 || (code >= 127 && code <= 159) || char === '\u2028' || char === '\u2029' ? ' ' : char
  }).join('').trim() || '未命名会话'
}

function entryName(account: string, session: AnnualSession, name: string) {
  const ref = 'C' + createHash('sha256').update(account).update('\0').update(session.id).digest('hex').slice(0, 14)
  const label = Array.from(name.normalize('NFC')).slice(0, 48).join('')
    .replace(/[<>:"/\\|?*]/g, ' ').replace(/^[. ]+|[. ]+$/g, '') || '未命名会话'
  return [ref, session.kind === 'group' ? '群聊' : '单聊', label].join('-') + '.txt'
}

async function writeSession(path: string, rows: ReturnType<typeof annualRows>, alreadyWritten: number, progress: (count: number) => void) {
  const file = await open(path, 'wx', 0o600)
  let count = 0
  let buffer = ''
  try {
    for await (const row of rows) {
      buffer += row.text
      count += row.count
      const milestone = row.count > 0 && (alreadyWritten + count) % publishEvery === 0
      if (buffer.length >= writeAt || milestone) {
        await file.writeFile(buffer)
        buffer = ''
      }
      if (milestone) progress(alreadyWritten + count)
    }
    if (buffer.length) await file.writeFile(buffer)
  } finally {
    await file.close()
  }
  return count
}

export async function exportAnnual(reader: SqlcipherReader, input: Export & Pick<Credentials, 'account'>,
                                   report: (value: ExportProgress) => void, rows: typeof annualRows = annualRows) {
  const total = input.sessions.length
  let count = 0
  let processed = 0
  const progress = (current: string, count: number): ExportProgress => ({
    current_session: current, processed_sessions: processed, total_sessions: total, count,
  })
  report(progress('', 0))
  // The export queue atomically publishes this staging directory after the index is written.
  await mkdir(input.target, { mode: 0o700 })
  let files = 0
  const index = [
    '岁末来信 · 聊天文本导出',
    '导出筛选范围 · ' + displayName(input.scope),
    ...(input.rankingScope ? ['会话排序范围 · ' + displayName(input.rankingScope)] : []),
    '本人发言数用于选择会话。导出条数按主窗口和引用回查窗口合计的唯一消息计算。',
    '',
  ]
  const rankingLabel = input.rankingScope ? '统计范围内本人 ' : '范围内本人 '
  try {
    for (const session of input.sessions) {
      const name = displayName(session.name.trim() === session.id ? '' : session.name)
      const entry = entryName(input.account, session, name)
      const path = join(input.target, entry)
      report(progress(name, count))
      const written = await writeSession(path, rows(reader, session, input.bounds), count, n => report(progress(name, n)))
      count += written
      processed++
      const ranked = entry + ' · ' + rankingLabel + session.count + ' 条'
      if (written) {
        files++
        index.push(ranked + ' · 导出 ' + written + ' 条')
      } else {
        await unlink(path)
        index.push(ranked + ' · 略过：所选时段没有可确认的本人发言')
      }
      report(progress(name, count))
    }
    index.push('', '已处理 ' + processed + ' 个会话，实际导出 ' + files + ' 个会话，共 ' + count + ' 条消息。', '')
    await writeFile(join(input.target, '导出索引.txt'), index.join('\n'), { flag: 'wx', mode: 0o600 })
    const result = progress('', count)
    report(result)
    return result
  } catch (error) {
    await rm(input.target, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

if (parentPort) {
  const channel = parentPort
  const input = workerData as AnnualWorkerInput
  const report = (value: ExportProgress) => {
    channel.postMessage({ type: 'progress', ...value } satisfies AnnualWorkerMessage)
  }
  try {
    const reader = new SqlcipherReader(input.account, input.databasePath, input.manifestPath)
    const result = await exportAnnual(reader, input, report)
    channel.postMessage({ type: 'complete', ...result } satisfies AnnualWorkerMessage)
  } catch (error) {
    const message = error instanceof ReaderError ? error.message : '无法完成年度聊天导出，请检查读取账号、会话及磁盘空间。'
    channel.postMessage({ type: 'error', message } satisfies AnnualWorkerMessage)
  } finally {
    closeAllMessageConnections()
  }
}
