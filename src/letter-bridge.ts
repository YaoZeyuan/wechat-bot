import type { ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'

// Only the authenticated panel route can submit commands to this child.
export class LetterBridge {
  private readonly pending = new Map<string, (result?: unknown) => void>()

  constructor(private readonly child: ChildProcess) {
    child.on('message', (message: unknown) => {
      if (!message || typeof message !== 'object') return
      const { type, requestId } = message as Record<string, unknown>
      if (type === 'wechat-bot:letter-result' && typeof requestId === 'string') this.pending.get(requestId)?.(message)
    })
    child.once('disconnect', () => {
      for (const complete of this.pending.values()) complete()
    })
  }

  request(input: Record<string, unknown>) {
    if (!this.child.connected || this.pending.size >= 16) throw new Error('来信服务暂时繁忙')
    const requestId = randomBytes(16).toString('hex')
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => complete(), 55_000)
      const complete = (message?: unknown) => {
        if (!this.pending.delete(requestId)) return
        clearTimeout(timer)
        const result = message as { value?: unknown; error?: string } | undefined
        if (result?.value) resolve(result.value)
        else reject(Object.assign(new Error(result?.error || '来信服务连接中断或读取超时，请刷新任务列表'), { status: 422 }))
      }
      this.pending.set(requestId, complete)
      try {
        this.child.send({ type: 'wechat-bot:letter-control', requestId, input }, error => {
          if (error) complete()
        })
      } catch { complete() }
    })
  }
}
