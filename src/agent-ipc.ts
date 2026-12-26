type GenerateReply = (input: Record<string, unknown>, signal: AbortSignal,
  report: (event: { type: string; label: string; data: unknown }) => void) => Promise<string>

// The host only accepts these messages from its own forked workbench process.
export class AgentIpcBridge {
  private readonly pending = new Map<string, AbortController>()

  constructor(private readonly generate: GenerateReply) {}

  receive(message: unknown, send: (message: object) => void) {
    if (!message || typeof message !== 'object') return
    const { type, id, input } = message as Record<string, unknown>
    if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) return
    if (type === 'wechat-bot:agent-cancel') {
      this.pending.get(id)?.abort()
      return
    }
    if (type !== 'wechat-bot:agent-request' || !input || typeof input !== 'object'
        || Array.isArray(input) || this.pending.has(id)) return
    const controller = new AbortController()
    this.pending.set(id, controller)
    void this.complete(id, input as Record<string, unknown>, controller, send)
  }

  private async complete(id: string, input: Record<string, unknown>, controller: AbortController,
                         send: (message: object) => void) {
    const type = 'wechat-bot:agent-result'
    try {
      const reply = await this.generate(input, controller.signal, event => {
        if (input.kind === 'year-end-letter' && !controller.signal.aborted) {
          send({ type: 'wechat-bot:agent-progress', id, event })
        }
      })
      if (!controller.signal.aborted) send({ type, id, reply })
    } catch (error) {
      if (!controller.signal.aborted) send({ type, id,
        error: error instanceof Error ? error.message.slice(0, 500) : 'DSH Agent 未完成' })
    } finally {
      this.pending.delete(id)
    }
  }

  clear() {
    for (const controller of this.pending.values()) controller.abort()
    this.pending.clear()
  }
}
