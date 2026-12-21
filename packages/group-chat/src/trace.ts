import type { ModelRoute, TraceBlock } from './contracts.js'

const MAX_BLOCK_LENGTH = 240_000

interface ContentBlock {
  type: string
  text?: string
  name?: string
  arguments?: string
  toolName?: string
  attachment?: { mediaType?: string; name?: string }
}

export interface ModelMessage {
  role: string
  content: readonly ContentBlock[]
  isError?: boolean
  source?: { callId?: string }
  toolCallId?: string
  usage?: { inputTokens?: number; outputTokens?: number }
}

export interface ModelRequest extends ModelRoute {
  sessionId?: string
  messages: readonly ModelMessage[]
  system?: string
  tools?: readonly { name: string; description?: string; parameters?: Record<string, unknown> }[]
  maxTokens?: number
  temperature?: number
  reasoningEffort?: string
}

const roles: Record<string, string> = {
  system: '系统提示', developer: '开发者指令', user: '输入消息', assistant: '此前模型输出', tool: '工具返回',
}

export function traceBlock(label: string, value: unknown): TraceBlock {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? ''
  return { label, text: text.length <= MAX_BLOCK_LENGTH ? text : `${text.slice(0, MAX_BLOCK_LENGTH)}\n［此段过长，已截断］` }
}

export function toolArguments(value: string | undefined): unknown {
  if (value === undefined) return ''
  try { return JSON.parse(value) as unknown }
  catch { return value }
}

export function visibleContent(content: readonly ContentBlock[] = []): string {
  return content.flatMap(block => {
    switch (block.type) {
      case 'text': return typeof block.text === 'string' ? [block.text] : []
      case 'tool-call': return [`${block.name ?? '工具调用'} ${block.arguments ?? ''}`.trimEnd()]
      case 'tool-addition':
      case 'tool-removal': return [`${block.type} ${block.toolName ?? ''}`.trimEnd()]
      case 'image':
      case 'file': return [`［${block.type === 'image' ? '图片' : '文件'}${block.attachment?.mediaType ? ` · ${block.attachment.mediaType}` : ''}］`]
      default: return []
    }
  }).join('\n')
}

export function requestDetails(input: ModelRequest): TraceBlock[] {
  const details = [traceBlock('模型与参数', {
    provider: input.provider, model: input.model, maxTokens: input.maxTokens,
    temperature: input.temperature, reasoningEffort: input.reasoningEffort,
  })]
  if (input.system) details.push(traceBlock('系统提示', input.system))
  for (const message of input.messages) {
    const text = visibleContent(message.content)
    if (text) details.push(traceBlock(roles[message.role] ?? message.role, text))
  }
  details.push(traceBlock('可用工具与参数定义', input.tools?.map(({ name, description, parameters }) => ({ name, description, parameters })) ?? []))
  return details
}
