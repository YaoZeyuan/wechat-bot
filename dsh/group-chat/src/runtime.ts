import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { resolve } from 'node:path'
import { errorDetails, type Generate, type GenerationRequest, type ModelRoute } from './contracts.js'
import { requestDetails, toolArguments, traceBlock, visibleContent, type ModelMessage, type ModelRequest } from './trace.js'

const INFERENCE_TIMEOUT_MS = 180_000
const WEB_TOOLS = ['web_search', 'web_fetch']
export const DEBUG_SESSION_PREFIX = 'group-chat-'

interface ToolExecution {
  name: string
  arguments?: Record<string, unknown>
  token?: unknown
  callId?: string
  concludeTurn(): void
}

interface TextBlock { type: 'text'; text: string }
interface ImageBlock { type: 'image'; attachment: unknown }
type InputBlock = TextBlock | ImageBlock

interface ToolResult {
  isError?: boolean
}

interface TurnEnd {
  kind: string
  error?: { message?: string; code?: string }
}

interface SessionEvent {
  type: string
  data: {
    message?: ModelMessage
    reason?: TurnEnd
    name?: string
    callId?: string
    arguments?: string
    step?: number
    error?: { code?: string }
  }
}

interface AgentContext {
  tools: {
    get(name: string): unknown
    restrict(options: { allow: string[] }): void
    guard(guard: (execution: ToolExecution) => string | undefined): void
    register(tool: {
      name: string
      description: string
      parameters: Record<string, unknown>
      output: { schema: Record<string, unknown>; render(args: unknown, value: string): TextBlock[] }
      execute(args: unknown, execution: ToolExecution): Promise<string>
    }): void
  }
  on(event: 'tools/result', listener: (execution: ToolExecution, result: ToolResult) => void): () => void
  on(event: 'session/event', listener: (session: unknown, event: SessionEvent) => void): () => void
  on(event: 'agent/error', listener: (event: { agent: DshAgent; error: unknown }) => void): () => void
}

interface DshAgent {
  ctx: AgentContext
  session: unknown
  cancel(): void
  followup(message: { id: string; role: 'user'; content: InputBlock[]; source: { kind: 'user' } }): void
  whenIdle(): Promise<void>
}

interface AgentHandle {
  agent: DshAgent
  dispose(): Promise<void> | void
}

interface AttachmentService {
  saveImage(input: { data: Buffer; mediaType: string; name: string }): Promise<unknown>
}

export interface DshRuntime {
  agents: {
    create(options: {
      sessionId: string
      meta: { cwd: string }
      agentOptions: ModelRoute & { maxTokens: number }
      signal: AbortSignal
      setup(ctx: AgentContext): void
    }): Promise<AgentHandle>
  }
  agentDefaultModel: { currentSelection(): ModelRoute | null | undefined }
  on(
    event: 'llm/stream',
    listener: (request: ModelRequest, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>,
    options: { global: true },
  ): () => void
  get(name: string): unknown
}

function modelSelection(ctx: DshRuntime, env = process.env): ModelRoute {
  const provider = env.DSH_GROUP_CHAT_PROVIDER?.trim()
  const model = env.DSH_GROUP_CHAT_MODEL?.trim()
  if (provider || model) {
    if (!provider || !model) {
      throw new Error('DSH_GROUP_CHAT_PROVIDER 和 DSH_GROUP_CHAT_MODEL 需要同时指定')
    }
    return { provider, model }
  }
  const selected = ctx.agentDefaultModel.currentSelection()
  if (!selected?.provider || !selected?.model) {
    throw new Error('在 DSH 的「设置 → 模型」中配置默认模型后再试')
  }
  return selected
}

function publicWebUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return false
    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
    return host.includes('.') && !isIP(host) && !/\.(?:localhost|local|internal|test|invalid|lan|home|onion)$/.test(host)
  } catch {
    return false
  }
}

interface RuntimeTool {
  name: string
  description?: string
  parameters: Record<string, unknown>
}

function registerTextTool(agentCtx: AgentContext, tool: RuntimeTool, execute: (args: unknown, execution: ToolExecution) => unknown) {
  agentCtx.tools.register({
    name: tool.name,
    description: tool.description ?? '',
    parameters: tool.parameters,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, execution) {
      const value = await execute(args, execution)
      return typeof value === 'string' ? value : JSON.stringify(value ?? null)
    },
  })
}

function configureAgent(agentCtx: AgentContext, request: GenerationRequest, accepted: { done: boolean; value?: unknown }) {
  const allow = request.allowWeb ? WEB_TOOLS.filter(name => agentCtx.tools.get(name)) : []
  agentCtx.tools.restrict({ allow })
  agentCtx.tools.guard(execution => {
    if (accepted.done) return '本轮结果已经提交'
    if (execution.name === 'web_fetch' && !publicWebUrl(execution.arguments?.url)) {
      return '请使用公开的 HTTP 或 HTTPS 网页链接'
    }
  })
  for (const tool of request.tools ?? []) registerTextTool(agentCtx, tool, tool.execute)

  const staged = new Map<unknown, unknown>()
  const submission = request.submission
  if (submission) {
    registerTextTool(agentCtx, {
      ...submission,
      description: submission.description ?? '提交本次验证的最终结构化结果。必须调用该工具完成本轮。',
    }, async (args, execution) => {
      const value = await submission.validate(args)
      execution.concludeTurn()
      staged.set(execution.token ?? execution.callId, value ?? args)
      return '结果已通过校验'
    })
  }
  agentCtx.on('tools/result', (execution, result) => {
    if (execution.name !== submission?.name) return
    const key = execution.token ?? execution.callId
    if (!result.isError && !accepted.done && staged.has(key)) {
      accepted.done = true
      accepted.value = staged.get(key)
    }
    staged.delete(key)
  })
}

async function makeContent(ctx: DshRuntime, request: GenerationRequest): Promise<InputBlock[]> {
  const content: InputBlock[] = [{ type: 'text', text: request.prompt }]
  if (!request.images?.length) return content
  const attachments = ctx.get('attachments') as AttachmentService | undefined
  if (!attachments) throw new Error('当前 DSH 配置缺少图片附件服务')
  for (const image of request.images) {
    const attachment = await attachments.saveImage({
      data: Buffer.from(image.data, 'base64'),
      mediaType: image.mimeType,
      name: image.evidenceId || '聊天图片',
    })
    content.push({ type: 'text', text: `图片证据：${image.evidenceId}` }, { type: 'image', attachment })
  }
  return content
}

export function createDshGenerator(ctx: DshRuntime): Generate {
  const requestObservers = new Map<string, (request: ModelRequest) => void>()
  ctx.on('llm/stream', (input, next) => {
    if (input.sessionId) requestObservers.get(input.sessionId)?.(input)
    return next()
  }, { global: true })

  return async function generate(request) {
    const route = modelSelection(ctx)
    const sessionId = `${DEBUG_SESSION_PREFIX}${randomUUID()}`
    const toolCalls = new Map<string, { tool: string; startedAt: number }>()
    let step: number | undefined
    let modelStartedAt = Date.now()
    const emit = request.trace
    emit?.({ phase: 'model', summary: `${route.provider} / ${route.model}`, sessionId })
    if (emit) {
      requestObservers.set(sessionId, input => {
        modelStartedAt = Date.now()
        emit({
          phase: 'model_request', summary: `${input.provider} / ${input.model}`, sessionId, step,
          details: requestDetails(input),
        })
      })
    }
    const accepted: { done: boolean; value?: unknown } = { done: false }
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(new Error('DSH 模型运行超时')), INFERENCE_TIMEOUT_MS)
    let handle: AgentHandle | undefined
    let stopEvents: (() => void) | undefined
    let stopErrors: (() => void) | undefined
    let stopOnAbort: (() => void) | undefined
    try {
      const content = await makeContent(ctx, request)
      handle = await ctx.agents.create({
        sessionId,
        meta: { cwd: resolve(process.cwd()) },
        agentOptions: { ...route, maxTokens: 4096 },
        signal: controller.signal,
        setup: agentCtx => configureAgent(agentCtx, request, accepted),
      })
      const { agent } = handle
      let text = ''
      const outcome: { reason?: TurnEnd; failure?: unknown } = {}
      stopEvents = agent.ctx.on('session/event', (session, event) => {
        if (session !== agent.session) return
        const { data } = event
        if (event.type === 'step/start') {
          step = data.step
        } else if (event.type === 'assistant/message') {
          const answer = data.message?.content.filter(block => block.type === 'text').map(block => block.text ?? '').join('') ?? ''
          if (answer) text = answer
          const details = answer ? [traceBlock('模型回复文本', answer)] : []
          if (data.message?.usage) details.push(traceBlock('Token 用量', {
            inputTokens: data.message.usage.inputTokens, outputTokens: data.message.usage.outputTokens,
          }))
          emit?.({ phase: 'model_response', sessionId, step, durationMs: Date.now() - modelStartedAt, details })
        } else if (event.type === 'tool/call' && data.name && data.callId) {
          toolCalls.set(data.callId, { tool: data.name, startedAt: Date.now() })
          emit?.({
            phase: 'tool_call', tool: data.name, callId: data.callId, sessionId, step,
            details: [traceBlock('调用参数', toolArguments(data.arguments))],
          })
        } else if (event.type === 'tool/result' && data.message) {
          const callId = data.message.toolCallId ?? data.message.source?.callId
          const call = callId ? toolCalls.get(callId) : undefined
          emit?.({
            phase: 'tool', tool: call?.tool, callId, sessionId, step,
            durationMs: call ? Date.now() - call.startedAt : undefined,
            status: data.message.isError ? 'error' : 'ok', code: data.error?.code,
            details: [traceBlock('返回给模型的内容', visibleContent(data.message.content))],
          })
        } else if (event.type === 'turn/end') {
          outcome.reason = data.reason
        }
      })
      stopErrors = agent.ctx.on('agent/error', ({ agent: subject, error }) => {
        if (subject === agent) outcome.failure = error
      })
      const cancel = () => agent.cancel()
      controller.signal.addEventListener('abort', cancel, { once: true })
      stopOnAbort = () => controller.signal.removeEventListener('abort', cancel)
      controller.signal.throwIfAborted()
      agent.followup(Object.freeze({
        id: randomUUID(),
        role: 'user',
        content,
        source: { kind: 'user' as const },
      }))
      await agent.whenIdle()
      controller.signal.throwIfAborted()
      const { reason, failure } = outcome
      if (reason?.kind && reason.kind !== 'completed') {
        throw Object.assign(
          new Error(reason.error?.message || errorDetails(failure).message || `DSH 回合未完成：${reason.kind}`),
          { code: reason.error?.code || errorDetails(failure).code },
        )
      }
      if (failure && reason?.kind !== 'completed') throw failure
      if (request.submission && !accepted.done) {
        throw new Error('模型结束时没有提交通过校验的结构化结果')
      }
      if (!accepted.done && !text.trim()) throw new Error('模型没有返回可展示的回复')
      return { text, ...(accepted.done ? { value: accepted.value } : {}), sessionId, route }
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error))
      throw Object.assign(failure, { sessionId })
    } finally {
      requestObservers.delete(sessionId)
      clearTimeout(timeout)
      stopOnAbort?.()
      stopEvents?.()
      stopErrors?.()
      await handle?.dispose()
    }
  }
}
