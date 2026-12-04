import { Controller, Get, Inject, Query } from '@nestjs/common'
import { readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { serverSettings, type ServerSettings } from '../shared/server-settings.js'
import { ReaderError, record } from '../shared/input.js'

function today() {
  const date = new Date()
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map(component => String(component).padStart(2, '0')).join('-')
}

function logLimit(raw: unknown) {
  if (raw === undefined) return 30
  if (typeof raw !== 'string' || !/^[+-]?\d+$/.test(raw.trim())) throw new ReaderError(422, '日志条数必须为整数')
  return Math.max(1, Math.min(200, Number(raw)))
}

@Controller('api')
export class LegacySendLogsController {
  constructor(@Inject(serverSettings) private readonly settings: ServerSettings) {}

  private database() {
    let filename = 'bot.db'
    try {
      const value: unknown = JSON.parse(readFileSync(join(this.settings.dataDir, 'config.json'), 'utf8').replace(/^\uFEFF/, ''))
      if (record(value) && typeof value.database === 'string' && value.database.trim()) filename = value.database.trim()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new ReaderError(502, '无法读取发送日志配置')
    }
    const path = resolve(this.settings.dataDir, filename)
    if (process.platform === 'win32' && path.startsWith('\\\\')) return undefined
    try {
      const local = realpathSync(path)
      if (process.platform === 'win32' && local.startsWith('\\\\')) return undefined
      return new DatabaseSync(local, { readOnly: true, allowExtension: false, timeout: 1000 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  private read<T>(empty: T, query: (db: DatabaseSync) => T): T {
    let db: DatabaseSync | undefined
    try {
      db = this.database()
      if (!db?.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='send_log'").get()) return empty
      return query(db)
    } catch (error) {
      if (error instanceof ReaderError) throw error
      throw new ReaderError(502, '无法读取本机旧版发送日志数据库')
    } finally {
      db?.close()
    }
  }

  @Get('logs')
  logs(@Query('limit') raw: unknown) {
    const limit = logLimit(raw)
    const items = this.read([], db =>
      db.prepare('SELECT id, target, text, ok, message, dry_run, created_at FROM send_log ORDER BY id DESC LIMIT ?').all(limit))
    return { items }
  }

  @Get('stats')
  stats() {
    const date = today()
    return this.read({ today: date, total: 0, ok: 0, dry_run: 0 }, db => {
      const row = db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(ok), 0) AS ok, COALESCE(SUM(dry_run), 0) AS dry_run
        FROM send_log WHERE substr(created_at, 1, 10) = ?`).get(date)
      return { today: date, total: Number(row?.total ?? 0), ok: Number(row?.ok ?? 0), dry_run: Number(row?.dry_run ?? 0) }
    })
  }
}
