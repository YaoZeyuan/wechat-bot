import { spawn } from 'node:child_process'
import type { DatabaseSync } from 'node:sqlite'
import { ReaderError } from '../shared/input.js'

export const automationBrowser = Symbol('automationBrowser')

export async function openRuleBrowser() {
  const launcher = {
    win32: ['rundll32.exe', 'url.dll,FileProtocolHandler'],
    darwin: ['open'],
    linux: ['xdg-open'],
  }[process.platform as 'win32' | 'darwin' | 'linux']
  if (!launcher) throw new ReaderError(501, '当前系统无法打开电脑默认浏览器')
  const [command, ...arguments_] = launcher
  const child = spawn(command, [...arguments_, 'https://www.baidu.com/'], {
    detached: true, stdio: 'ignore', windowsHide: true,
  })
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve)
    child.once('error', reject)
  })
  child.unref()
}

export function reserveBrowserDelivery(db: DatabaseSync, groupId: string, messageId: string, keyword: string) {
  const row = db.prepare(`
    INSERT INTO deliveries(group_id, message_id, handler, status)
    SELECT r.group_id, ?, 'open_baidu', 'processing' FROM rules r
      LEFT JOIN plugin_defaults d ON d.plugin_id='open_baidu'
      LEFT JOIN group_plugins p ON p.group_id=r.group_id AND p.plugin_id='open_baidu'
    WHERE r.group_id=? AND r.keyword=? AND json_extract(r.config, '$.handler')='open_baidu'
      AND json_extract(r.config, '$.enabled')=1
      AND COALESCE(json_extract(d.settings, '$.global_enabled'), 1)=1
      AND COALESCE(p.enabled, 1)=1
    ON CONFLICT(group_id, message_id) DO NOTHING RETURNING id
  `).get(messageId, groupId, keyword)
  return row ? Number(row.id) : undefined
}
