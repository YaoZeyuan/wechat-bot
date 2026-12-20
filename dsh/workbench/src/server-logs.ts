import { open } from 'node:fs/promises'
import { join } from 'node:path'

const maxBytes = 128 * 1024
const maxItems = 50
const levels = new Set(['debug', 'info', 'warning', 'error', 'critical'])
type ServerLog = { timestamp: string; level: string; message: string }

function decodeLine(line: string): ServerLog | undefined {
  let entry
  try {
    entry = JSON.parse(line)
  } catch {
    // A write may still be in progress when the panel reads the file.
    return
  }
  if (!entry || !levels.has(entry.level) || typeof entry.timestamp !== 'string'
    || typeof entry.event !== 'string' || !/^[a-z][a-z0-9_.-]{0,79}$/i.test(entry.event)
    || entry.event === 'business_operation') return
  const time = Date.parse(entry.timestamp)
  if (!Number.isFinite(time)) return

  // Only project diagnostic fields. Raw messages and request data stay on disk.
  const parts = [entry.event]
  if (entry.record_kind === 'lifecycle' && typeof entry.stage === 'string'
    && /^[\p{L}\p{N} _./·（）()-]{1,80}$/u.test(entry.stage)) {
    parts.unshift(entry.stage)
  } else if (entry.event === 'http_request' && typeof entry.method === 'string'
    && /^(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)$/.test(entry.method)) {
    parts[0] = 'HTTP ' + entry.method
  }
  if (Number.isInteger(entry.http_status) && entry.http_status >= 100 && entry.http_status <= 599) {
    parts.push(String(entry.http_status))
  }
  if (typeof entry.error_type === 'string' && /^[a-z][a-z0-9_]{0,79}$/i.test(entry.error_type)) {
    parts.push(entry.error_type)
  }
  if (typeof entry.error_code === 'string' && /^(?:E[A-Z]{2,24}|(?:ERR|SQLITE)_[A-Z0-9_]{1,60})$/.test(entry.error_code)) {
    parts.push(entry.error_code)
  }
  return { timestamp: new Date(time).toISOString(), level: entry.level, message: parts.join(' · ') }
}

export async function readServerLogs(dataDir: string): Promise<{ items: ServerLog[]; error?: string }> {
  const items: ServerLog[] = []
  try {
    const file = await open(join(dataDir, 'logs', 'server.log'), 'r')
    try {
      const stats = await file.stat()
      if (!stats.isFile()) return { items, error: '服务日志路径不是文件。' }
      // Include the preceding byte so a line starting exactly at the cutoff survives.
      const length = Math.min(stats.size, maxBytes + 1)
      const tail = Buffer.alloc(length)
      const { bytesRead } = await file.read(tail, 0, length, stats.size - length)
      const lines = tail.toString('utf8', 0, bytesRead).split('\n')
      if (stats.size > maxBytes) lines.shift()
      for (const line of lines.reverse()) {
        if (!line) continue
        const item = decodeLine(line)
        if (item) items.push(item)
        if (items.length === maxItems) break
      }
    } finally {
      await file.close()
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return { items, error: '读取服务日志失败，请检查日志文件和目录权限。' }
    }
  }
  return { items }
}
