export const aiChatMetadata = {
  name: 'AI 问答', description: '按配置的触发前缀调用模型（不区分大小写）',
  default_enabled: false, version: '1.0.0', capability: '模型 API、手机发送',
} as const

interface RouteAliases {
  prefixes?: string[] | null
  strip_prefixes?: string[]
}

interface Quote {
  sender?: string
  text: string
}

interface ChatModel {
  id: string
  thinking?: 'disabled' | 'enabled' | null
  web_search?: boolean
}

interface ChatProvider {
  base_url: string
  api_key: string
  timeout_seconds?: number
}

interface CompletionOptions {
  fetch?: typeof fetch
  response_format?: Record<string, string>
  onRequest?: () => void
  signal?: AbortSignal
}

type ChatTrigger = [routeId: string, prompt: string]

const separators = /^[\s,，、.。｡!！?？:：;；…‥—–－-]+/
const maxResponseBytes = 256 * 1024

export class ChatError extends Error {}

export function aiChatTrigger(
  text: string, routes: Record<string, RouteAliases>, overrides?: Record<string, RouteAliases>,
): ChatTrigger | null {
  const candidates = new Map<string, ChatTrigger>()
  let longest = 0
  for (const [routeId, baseline] of Object.entries(routes)) {
    const route = overrides?.[routeId] ?? baseline
    const strip = new Set((route.strip_prefixes ?? []).map(prefix => prefix.trim().toLowerCase()))
    const aliases = [...(route.prefixes ?? [routeId]), ...(route.strip_prefixes ?? [])]
    for (const prefix of aliases) {
      const alias = prefix.trim()
      if (!alias) continue
      const literal = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const matched = new RegExp(`^${literal}\\s*`, 'iu').exec(text)
      if (!matched) continue
      const stripAlias = strip.has(alias.toLowerCase())
      const remainder = text.slice(matched[0].length)
      const prompt = stripAlias ? remainder.replace(separators, '') : remainder
      if (!prompt.trim()) continue
      const length = Array.from(alias).length
      if (length < longest) continue
      if (length > longest) {
        candidates.clear()
        longest = length
      }
      const entry: ChatTrigger = [routeId, stripAlias ? prompt : text]
      candidates.set(JSON.stringify(entry), entry)
    }
  }
  return candidates.size === 1 ? candidates.values().next().value ?? null : null
}

export function formatQuestion(text: string, displayName: string, quotes: readonly Quote[]): string {
  const prompt = `${displayName || '提问者'}: ${text}`
  if (!quotes.length) return prompt
  const lines = [prompt, '']
  quotes.slice(0, 3).forEach((quote, index) => {
    const marker = '>'.repeat(index + 1)
    const sender = quote.sender ? `${quote.sender}：` : ''
    for (const line of (sender + quote.text).split('\n')) lines.push(`${marker} ${line}`)
  })
  return lines.join('\n')
}

export function completionPayload(
  providerId: string, model: ChatModel, prompt: string, systemPrompt: string,
): {
  model: string
  messages: { role: 'system' | 'user'; content: string }[]
  thinking?: { type: 'disabled' | 'enabled' }
  web_search_options?: Record<string, never>
} {
  const thinking = model.thinking === undefined ? 'disabled' : model.thinking
  return {
    model: model.id,
    messages: [
      ...(systemPrompt ? [{ role: 'system' as const, content: systemPrompt }] : []),
      { role: 'user', content: prompt },
    ],
    ...(thinking !== null ? { thinking: { type: thinking } } : {}),
    ...(providerId === 'doubao' && model.web_search ? { web_search_options: {} } : {}),
  }
}

export async function completeModel(
  provider: ChatProvider, model: ChatModel, providerId: string,
  prompt: string, systemPrompt: string, options: CompletionOptions = {},
): Promise<{ answer: string; model: string; seconds: number }> {
  const key = provider.api_key.trim()
  if (!key || !model.id.trim()) throw new ChatError('请先在本地配置 API Key 和模型 ID')
  const base = URL.parse(provider.base_url)
  if (!base || base.protocol !== 'https:' || base.username || base.password || /[?#]/.test(base.href)) {
    throw new ChatError('模型 API 地址应为 HTTPS Base URL')
  }
  const timeout = provider.timeout_seconds ?? 600
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 600) throw new ChatError('模型请求超时配置无效')
  const payload = {
    ...completionPayload(providerId, model, prompt, systemPrompt),
    ...(options.response_format ? { response_format: options.response_format } : {}),
  }
  const endpoint = base.href.replace(/\/+$/, '') + '/chat/completions'
  const started = performance.now()
  options.onRequest?.()
  let body: string
  try {
    const send = options.fetch ?? fetch
    const deadline = AbortSignal.timeout(Math.ceil(timeout * 1_000))
    const response = await send(endpoint, {
      method: 'POST', redirect: 'manual', signal: options.signal ? AbortSignal.any([deadline, options.signal]) : deadline,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new ChatError(`模型接口返回 HTTP ${response.status}`)
    }
    body = await boundedResponse(response)
  } catch (error) {
    if (error instanceof ChatError) throw error
    throw new ChatError('模型接口连接失败或超时')
  }
  const seconds = (performance.now() - started) / 1_000
  let answer: unknown
  try {
    const value = JSON.parse(body)
    if (value?.choices?.[0]?.message == null || !('content' in value.choices[0].message)) {
      throw new Error('content field is missing')
    }
    answer = value.choices[0].message.content
  } catch {
    throw new ChatError('模型接口返回了无法识别的回复')
  }
  if (typeof answer !== 'string' || !answer.trim()) throw new ChatError('模型返回了空回复')
  return { answer: answer.trimEnd(), model: model.id, seconds }
}

async function boundedResponse(response: Response): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.length
      if (bytes > maxResponseBytes) {
        await reader.cancel().catch(() => undefined)
        throw new ChatError('模型回复超出大小限制')
      }
      chunks.push(value)
    }
    return Buffer.concat(chunks, bytes).toString('utf8')
  } finally {
    reader.releaseLock()
  }
}
