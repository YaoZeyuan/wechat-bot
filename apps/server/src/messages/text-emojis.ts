import { Controller, Get, Inject, Param, Res } from '@nestjs/common'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Response } from 'express'
import { serverSettings, type ServerSettings } from '../shared/server-settings.js'
import { ReaderError } from '../shared/input.js'

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

function labelAllowed(label: string) {
  return label.length >= 1 && label.length <= 64 && label === label.trim() && !label.endsWith('.')
    && !/[\/\\\[\]<>:"|?*\u0000-\u001f\u007f]/.test(label)
}

export async function textEmojiAsset(dataDir: string, label: string) {
  if (!labelAllowed(label)) return undefined
  try {
    const root = await realpath(join(dataDir, 'text-emojis'))
    const path = await realpath(join(root, label + '.png'))
    if (dirname(path) !== root || path !== join(root, label + '.png')) return undefined
    const file = await stat(path)
    if (!file.isFile() || file.size > 2 * 1024 * 1024) return undefined
    const bytes = await readFile(path)
    return bytes.subarray(0, PNG.length).equals(PNG) ? bytes : undefined
  } catch {
    return undefined
  }
}

@Controller('api/reader/text-emoji')
export class TextEmojisController {
  constructor(@Inject(serverSettings) private readonly settings: ServerSettings) {}

  @Get()
  async list() {
    const folder = join(this.settings.dataDir, 'text-emojis')
    try {
      const labels = (await readdir(folder, { withFileTypes: true }))
        .filter(file => file.isFile() && file.name.endsWith('.png'))
        .map(file => file.name.slice(0, -4)).filter(labelAllowed).sort()
      return { labels }
    } catch {
      return { labels: [] }
    }
  }

  @Get(':label.png')
  async image(@Param('label') label: string, @Res() response: Response) {
    const file = await textEmojiAsset(this.settings.dataDir, label)
    if (!file) throw new ReaderError(404, '未找到内置表情')
    response.set({ 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=3600' }).send(file)
  }
}
