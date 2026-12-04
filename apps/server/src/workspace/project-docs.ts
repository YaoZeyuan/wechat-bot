import { Controller, Headers, HttpCode, Post, Req } from '@nestjs/common'
import { spawn } from 'node:child_process'
import type { Request } from 'express'
import { requireNativeSaveGrant } from '../exports/native-save.js'
import { ReaderError } from '../shared/input.js'

const docs = {
  project: { url: 'https://wechat-bot.yaozeyuan.online/', label: '项目文档' },
  chatHistory: { url: 'https://kf.qq.com/faq/161224mmmUju161224A3UVrE.html', label: '微信帮助文档' },
} as const

async function openDocs(grant: unknown, request: Request, doc: (typeof docs)[keyof typeof docs]) {
  if (request.get('origin') !== `http://${request.get('host')}`) {
    throw new ReaderError(403, `请从内嵌工作台打开${doc.label}。`)
  }
  requireNativeSaveGrant(grant)

  const launcher = {
    win32: ['rundll32.exe', 'url.dll,FileProtocolHandler'],
    darwin: ['open'],
    linux: ['xdg-open'],
  }[process.platform as 'win32' | 'darwin' | 'linux']
  if (!launcher) throw new ReaderError(501, '当前系统无法从工作台打开浏览器。')
  const [command, ...args] = launcher
  try {
    const child = spawn(command, [...args, doc.url], { detached: true, stdio: 'ignore', windowsHide: true })
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
    child.unref()
  } catch {
    throw new ReaderError(502, `无法打开系统浏览器，请复制${doc.label}链接后访问。`)
  }
}

@Controller('api/workspace/docs')
export class ProjectDocsController {
  @Post('open')
  @HttpCode(204)
  async open(@Headers('x-wechat-workbench-grant') grant: unknown, @Req() request: Request) {
    await openDocs(grant, request, docs.project)
  }

  @Post('chat-history/open')
  @HttpCode(204)
  async openChatHistory(@Headers('x-wechat-workbench-grant') grant: unknown, @Req() request: Request) {
    await openDocs(grant, request, docs.chatHistory)
  }
}
