import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HistoryClient, ReaderError } from './mcp.js'
import type { RawHistoryMessage } from './mcp.js'
import {
  errorDetails, type FeatureDefinition, type FeatureId, type FeatureResult, type Generate,
  type GroupBinding, type GroupSummary, type HistoryPage, type HistoryQuery,
  type ImageData, type ImageInput, type MemberSummary, type RunMessage, type TraceEvent,
} from './contracts.js'
import { traceBlock } from './trace.js'

const dataDirectory = fileURLToPath(new URL('../../../local-data/dsh-group-chat/', import.meta.url))
const accountPattern = /^[0-9a-f]{24}$/
const groupPattern = /^.{1,245}@chatroom$/
const runIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const botId = 'dsh-group-chat-bot'
const dayMs = 86_400_000
const inlineImageTypes = new Set(['image/jpeg', 'image/png', 'image/webp'])
const MAX_TRACE_DETAIL_LENGTH = 2_000_000
const MAX_RECENT_RUNS = 12

function defaultDataRoot(desktop: boolean) {
  if (!desktop) return dataDirectory
  const appData = join(process.env.LOCALAPPDATA || join(homedir(), '.local', 'share'), 'wechat-bot', 'dsh-group-chat')
  const sourcePlugin = existsSync(new URL('../src/host.ts', import.meta.url))
  if (!existsSync(appData) && sourcePlugin && existsSync(dataDirectory)) return dataDirectory
  return appData
}

function checkBinding({ accountRef, groupId, source }: {
  accountRef?: unknown; groupId?: unknown; source?: unknown
}): GroupBinding {
  if (typeof accountRef !== 'string' || !accountPattern.test(accountRef)
    || typeof groupId !== 'string' || !groupPattern.test(groupId)
    || (source !== 'real' && source !== 'fixture')) {
    throw new ReaderError('请选择有效的读取账号和群聊', 422)
  }
  return { accountRef, groupId, source }
}

function normalizedMessage(raw: RawHistoryMessage, binding: GroupBinding): RunMessage {
  if (typeof raw?.messageId !== 'string' || !Number.isSafeInteger(raw.timestampMs)) {
    throw new ReaderError('MCP 消息缺少有效的来源标识或时间')
  }
  const kind = raw.link || raw.kind === 'link' ? 'link'
    : raw.kind === 'emoji' || raw.type_code === 47 ? 'sticker'
    : raw.kind === 'image' || raw.type_code === 3 ? 'image'
    : raw.kind || 'text'
  let text = typeof raw.text === 'string' ? raw.text : ''
  if (kind === 'link') text = raw.link?.title || ''
  if (kind === 'sticker' && /^(?:\[表情\]|表情|\[表情包\])$/.test(text.trim())) text = ''
  const evidenceId = `${binding.source}:${raw.messageId}`
  return {
    id: evidenceId, evidenceId, nativeId: raw.messageId,
    source: binding.source, senderId: raw.sender?.username ?? null,
    senderName: raw.sender?.display_name ?? null,
    timestampMs: raw.timestampMs, kind, role: raw.role, text,
  }
}

function simulationMessages(messages: unknown, members: MemberSummary[], cutoffMs: number, images: Map<string, ImageInput>, mode: FeatureId): RunMessage[] {
  if (!Array.isArray(messages)) throw new ReaderError('模拟消息应为一个列表', 422)
  const knownUsers = new Map(members.map(member => [member.id, member.name]))
  return messages.map((raw: unknown, index) => {
    const { senderId, text = '', mentions = [], image, role } = (raw ?? {}) as Record<string, unknown>
    const evidenceId = `simulation:${index + 1}`
    if (mode === 'dialogue' && role === 'bot' && senderId === botId && !image && typeof text === 'string' && text.trim()) {
      return { id: evidenceId, evidenceId, source: 'simulation', senderId, kind: 'text', role: 'bot', text, timestampMs: cutoffMs - 1 }
    }
    if (typeof senderId !== 'string' || !knownUsers.has(senderId) || typeof text !== 'string' || (!text.trim() && !image)) {
      throw new ReaderError('模拟消息缺少有效的发言成员、文字或图片', 422)
    }
    if (image) {
      const { mimeType, data } = image as Partial<ImageData>
      if (!mimeType || !inlineImageTypes.has(mimeType) || typeof data !== 'string'
        || data.length > 165_000 || data.length % 4 !== 0
        || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
        throw new ReaderError('模拟图片数据无效，请重新添加图片', 422)
      }
      images.set(evidenceId, { mimeType, data, evidenceId })
    }
    return {
      id: evidenceId, evidenceId, source: 'simulation', senderId, senderName: knownUsers.get(senderId),
      kind: image ? 'image' : 'text', text, role: mode === 'dialogue' && role === 'request' ? 'request' : undefined,
      mentions: Array.isArray(mentions) ? mentions.filter((value: unknown): value is string => typeof value === 'string') : [],
      sequence: index + 1, timestampMs: cutoffMs - 1,
    }
  })
}

function integerOption(value: number | null | undefined, defaultValue: number, label: string): number {
  if (value === undefined || value === null) return defaultValue
  if (!Number.isSafeInteger(value) || value < 0) throw new ReaderError(`${label}应为非负整数`, 422)
  return value
}

function modelErrorSummary(error: ReturnType<typeof errorDetails>) {
  const message = String(error?.message || '')
  if (/^(?:INVALID_IMAGE|UNSUPPORTED_IMAGE|IMAGE_)/.test(error?.code ?? '') || /malformed image|vision|图像输入|图片附件/.test(message)) {
    return '图片未能送入所选模型，请检查图片格式和模型的视觉能力。'
  }
  if (error.code === 'ACCOUNT_SIGN_IN_REQUIRED' || /unauth|credential|api[ -]?key|\b401\b|鉴权|凭据|默认模型|登录/i.test(message)) {
    return 'DSH 模型未完成认证，请在 DSH 模型设置中检查账号或凭据。'
  }
  if (/timeout|timed out|超时/i.test(message)) return 'DSH 模型调用超时。'
  if (/rate limit|\b429\b|限流/i.test(message)) return 'DSH 模型服务限流。'
  if (/校验|结构化|没有返回/.test(message)) return 'DSH 模型未提交可用结果。'
  return 'DSH 模型调用失败，请检查所选模型和网络。'
}

interface MergeState {
  key: string
  remote: RunMessage[]
  seen: Set<string | undefined>
  remoteCursor?: string
  remoteDone: boolean
  simIndex: number
}

function historyForRun({ client, binding, mode, cutoffMs, simulation, evidence, trace }: {
  client: HistoryClient
  binding: GroupBinding
  mode: FeatureId
  cutoffMs: number
  simulation: RunMessage[]
  evidence: Map<string, RunMessage>
  trace(event: TraceEvent): void
}) {
  const cursors = new Map<string, MergeState>()

  return async function history({ memberId, startMs, endMs, limit, cursor }: HistoryQuery = {}): Promise<HistoryPage> {
    const start = Math.max(integerOption(startMs, 0, '起始时间'), mode === 'trial' ? cutoffMs - 90 * dayMs : 0)
    const end = Math.min(integerOption(endMs, cutoffMs, '截止时间'), cutoffMs)
    const pageSize = Math.min(100, Math.max(1, integerOption(limit, 50, '页大小')))
    if (memberId !== undefined && (typeof memberId !== 'string' || !memberId.trim())) {
      throw new ReaderError('成员 ID 不能为空', 422)
    }
    const key = JSON.stringify([memberId ?? '', start, end, pageSize])
    const previous = cursor ? cursors.get(cursor) : null
    if (cursor && previous?.key !== key) throw new ReaderError('分页标识与本轮查询范围不匹配', 409)
    if (start >= end) return { items: [], hasMore: false, nextCursor: null }

    const simulated = simulation.filter(message => (!memberId || memberId === message.senderId)
      && message.timestampMs >= start && message.timestampMs < end).reverse()
    const state: MergeState = previous
      ? { ...previous, remote: [...previous.remote], seen: new Set(previous.seen) }
      : { key, remote: [], seen: new Set(), remoteCursor: undefined, remoteDone: false, simIndex: 0 }
    const items: RunMessage[] = []

    async function fillRemote() {
      while (!state.remote.length && !state.remoteDone) {
        if (state.seen.has(state.remoteCursor)) throw new ReaderError('历史 MCP 返回了重复的分页游标')
        state.seen.add(state.remoteCursor)
        let page
        try {
          page = await client.history({
            ...binding, memberId, startMs: start, endMs: end, limit: pageSize, cursor: state.remoteCursor,
          })
        } catch (error) {
          trace({
            phase: 'mcp_error', summary: '读取历史失败', status: 'error', code: errorDetails(error).code,
            memberId, startMs: start, endMs: end, limit: pageSize,
          })
          throw error
        }
        state.remote = page.items.map(raw => normalizedMessage(raw, binding))
        state.remoteCursor = page.next_cursor ?? undefined
        state.remoteDone = !page.has_more
        trace({
          phase: 'mcp', summary: memberId ? '查询群成员历史' : '查询群历史',
          memberId, startMs: start, endMs: end, count: state.remote.length, limit: pageSize, hasMore: page.has_more,
          evidenceIds: state.remote.map(item => item.evidenceId),
        })
      }
    }

    while (items.length < pageSize) {
      await fillRemote()
      const fake = simulated[state.simIndex]
      const real = state.remote[0]
      if (!fake && !real) break
      if (fake && (!real || fake.timestampMs >= real.timestampMs)) {
        items.push(fake)
        state.simIndex++
      } else {
        items.push(real)
        state.remote.shift()
      }
    }
    for (const message of items) evidence.set(message.evidenceId, message)
    const hasMore = state.simIndex < simulated.length || state.remote.length > 0 || !state.remoteDone
    const nextCursor = hasMore ? randomUUID() : null
    if (nextCursor) cursors.set(nextCursor, state)
    return { items, hasMore, nextCursor }
  }
}

interface JournalEntry extends TraceEvent {
  runId: string
  at: string
}

interface RunRecord {
  runId: string
  status: string
  trace: JournalEntry[]
  dshSessions: string[]
  result?: FeatureResult
  detailAvailable: boolean
  logError?: string
}

function journal(dataRoot: string, runId: string) {
  const events: JournalEntry[] = []
  const directory = join(dataRoot, 'runs')
  let pending: Promise<void> = mkdir(directory, { recursive: true }).then(() => undefined)
  let logError: string | undefined
  let remaining = MAX_TRACE_DETAIL_LENGTH
  let limitNoticeShown = false

  return {
    events,
    write(event: TraceEvent) {
      const {
        phase, summary, memberId, startMs, endMs, count, evidenceId, evidenceIds, tool, status, groupId,
        source, durationMs, sessionId, step, callId, code, details, limit, hasMore, memoryState, findingCount,
      } = event
      const entry = {
        runId, at: new Date().toISOString(), phase,
        summary: typeof summary === 'string' ? summary.slice(0, 480) : undefined,
        memberId, startMs, endMs, count, evidenceId,
        evidenceIds: Array.isArray(evidenceIds) ? evidenceIds.slice(0, 100) : undefined,
        tool, status, groupId, source, durationMs, sessionId, step, callId, limit, hasMore, memoryState, findingCount,
        code: typeof code === 'string' && /^[a-z0-9_./-]{1,64}$/i.test(code) ? code : undefined,
      }
      const captured = []
      for (const block of details ?? []) {
        const size = block.label.length + block.text.length
        if (size > remaining) {
          if (!limitNoticeShown) {
            captured.push(traceBlock('详情达到上限', '已保留后续步骤的摘要。'))
            limitNoticeShown = true
          }
          remaining = 0
          break
        }
        remaining -= size
        captured.push(block)
      }
      events.push(captured.length ? { ...entry, details: captured } : entry)
      pending = pending.then(() => appendFile(join(directory, `${runId}.jsonl`), `${JSON.stringify(entry)}\n`, 'utf8'))
        .catch(error => { logError = errorDetails(error).code || 'LOG_WRITE_FAILED' })
    },
    async flush() {
      await pending
      return logError
    },
  }
}

interface LocalPreferences {
  groupId?: string
  groupName?: string
  memberId?: string
  memberName?: string
}

async function readPreferences(dataRoot: string): Promise<LocalPreferences | null> {
  let preferences: Record<string, unknown> | null
  try {
    const content = await readFile(join(dataRoot, 'preferences.json'), 'utf8')
    preferences = JSON.parse(content.replace(/^\uFEFF/, '')) as Record<string, unknown> | null
  } catch {
    return null
  }
  const { groupId, groupName, memberId, memberName } = preferences ?? {}
  const group = typeof groupId === 'string' && groupPattern.test(groupId)
    ? { groupId }
    : typeof groupName === 'string' && groupName.trim() ? { groupName: groupName.trim() } : null
  if (!group) return null
  return {
    ...group,
    ...(typeof memberId === 'string' && memberId.trim() ? { memberId: memberId.trim() } : {}),
    ...(typeof memberName === 'string' && memberName.trim() ? { memberName: memberName.trim() } : {}),
  }
}

export interface DebugOptions {
  generate: Generate
  desktop?: boolean
  dataRoot?: string
  realBaseUrl?: string
  workbenchStatus?: () => WorkbenchStatus | undefined
  fixtureBaseUrl?: string | false
  fetchImpl?: typeof fetch
}

export interface WorkbenchStatus {
  status: string
  url?: string
}

export function createGroupChatDebug({
  generate,
  desktop = false,
  dataRoot = process.env.WECHAT_DSH_DATA_DIR || defaultDataRoot(desktop),
  realBaseUrl = process.env.WECHAT_DSH_READER_URL,
  workbenchStatus,
  fixtureBaseUrl = process.env.WECHAT_DSH_FIXTURE_URL || (desktop ? false : 'http://127.0.0.1:8149'),
  fetchImpl = globalThis.fetch,
}: DebugOptions) {
  const plugins = new Map<string, FeatureDefinition>()
  const recentRuns = new Map<string, RunRecord>()
  const fixture = fixtureBaseUrl ? new HistoryClient(fixtureBaseUrl, fetchImpl) : undefined
  let real: { address: string; client: HistoryClient } | undefined

  function clientFor(source: GroupBinding['source']): HistoryClient {
    if (source === 'fixture') {
      if (!fixture) throw new ReaderError('当前未启用合成群服务', 409)
      return fixture
    }
    let address = realBaseUrl
    if (!address && (workbenchStatus || desktop)) {
      const state = workbenchStatus?.()
      if (state?.status !== 'running' || !state.url) {
        real = undefined
        throw new ReaderError('请在微信工作台启动本机服务', 409)
      }
      address = state.url
    }
    address ||= 'http://127.0.0.1:8000'
    if (real?.address !== address) real = { address, client: new HistoryClient(address, fetchImpl) }
    return real.client
  }

  return {
    register(definition: FeatureDefinition) {
      if (plugins.has(definition.id)) throw new Error(`重复注册群聊插件：${definition.id}`)
      plugins.set(definition.id, definition)
      return () => plugins.delete(definition.id)
    },
    modules() {
      return { items: [...plugins.values()].map(({ id, title }) => ({ id, title })) }
    },
    async groups(q = '', { preferDefaults = false } = {}) {
      const sources: GroupBinding['source'][] = fixture ? ['fixture', 'real'] : ['real']
      const [results, preferences] = await Promise.all([
        Promise.allSettled(sources.map(async source => {
          const client = clientFor(source)
          return { client, groups: await client.groups(q) }
        })),
        preferDefaults && !q ? readPreferences(dataRoot) : null,
      ])
      const items: GroupSummary[] = []
      const warnings: string[] = []
      results.forEach((result, index) => {
        const source = sources[index]
        if (result.status === 'fulfilled') items.push(...result.value.groups.map(group => ({ ...group, source })))
        else warnings.push(`${source === 'real' ? '真实群' : '合成群'}：${errorDetails(result.reason).message}`)
      })
      const realResult = results[sources.indexOf('real')]
      if (!preferences || realResult.status === 'rejected') return { items, warnings }
      const { groupId, groupName, memberId, memberName } = preferences
      const matchGroup = (group: { id: string; name: string }) => groupId ? group.id === groupId : group.name === groupName
      const listed = groupId ? items.find(group => group.source === 'real' && matchGroup(group)) : null
      const candidates = listed
        ? [listed]
        : (await realResult.value.client.groups(groupId || groupName || '').catch(() => [])).filter(matchGroup)
      if (candidates.length !== 1) return { items, warnings }
      const group: GroupSummary = { ...candidates[0], source: 'real' }
      if (items.some(item => item.source === 'real' && item.accountRef !== group.accountRef)) return { items, warnings }
      if (!items.some(item => item.source === 'real' && item.id === group.id && item.accountRef === group.accountRef)) {
        items.push(group)
      }
      return {
        items, warnings,
        defaultSelection: { groupId: group.id, accountRef: group.accountRef, memberId, memberName },
      }
    },
    async members(parameters: Parameters<typeof checkBinding>[0]) {
      const binding = checkBinding(parameters)
      return { items: await clientFor(binding.source).members(binding), botId }
    },
    async run(body: Record<string, unknown>) {
      const plugin = typeof body?.mode === 'string' ? plugins.get(body.mode) : undefined
      if (!plugin) throw new ReaderError('该群聊插件未启用', 404)
      const binding = checkBinding(body)
      const { senderId, text, mentions = [], messages = [] } = body
      if (typeof senderId !== 'string' || typeof text !== 'string' || !text.trim()
        || !Array.isArray(mentions) || mentions.some(id => typeof id !== 'string')) {
        throw new ReaderError('请选择发言人并输入要验证的消息', 422)
      }
      const client = clientFor(binding.source)
      const runId = randomUUID()
      const startedAt = Date.now()
      const log = journal(dataRoot, runId)
      const dshSessions = new Set<string>()
      function trace(event: TraceEvent) {
        if (event.sessionId) dshSessions.add(event.sessionId)
        log.write(event)
      }
      let result: FeatureResult
      trace({
        phase: 'start', summary: plugin.title, groupId: binding.groupId, source: binding.source, memberId: senderId,
        details: [traceBlock('触发消息', text.trim())],
      })
      try {
        const members = await client.members(binding)
        if (!members.some(member => member.id === senderId)) throw new ReaderError('触发请求的发言人不在选中群的成员列表', 422)
        const images = new Map<string, ImageInput>()
        const messagesInRun = simulationMessages(messages, members, startedAt, images, plugin.id)
        const simulation = messagesInRun.filter(message => message.role !== 'bot')
        const evidence = new Map(simulation.map(message => [message.evidenceId, message]))
        const history = historyForRun({ client, binding, mode: plugin.id, cutoffMs: startedAt, simulation, evidence, trace })
        result = await plugin.run({
          ...binding, botId, runId, dataRoot, members,
          actorId: senderId, request: { text: text.trim(), mentions },
          messages: messagesInRun, cutoffMs: startedAt, history, evidence, trace,
          async getImage(record) {
            const message = evidence.get(record?.evidenceId)
            const inlineImage = images.get(record?.evidenceId)
            if (inlineImage) return inlineImage
            if (!message?.nativeId || message.kind !== 'image') return null
            const image = await client.image(binding, message.nativeId)
            return image && { ...image, evidenceId: message.evidenceId }
          },
          async generate(options) {
            trace({
              phase: 'plugin_input', summary: '群聊插件组装输入',
              details: [
                traceBlock('业务提示与本轮上下文', options.prompt),
                ...(options.images?.length
                  ? [traceBlock('图片证据', options.images.map(({ evidenceId, mimeType }) => ({ evidenceId, mimeType })))]
                  : []),
              ],
            })
            try {
              const outcome = await generate({ ...options, runId, trace })
              if (outcome.sessionId && !dshSessions.has(outcome.sessionId)) trace({ phase: 'model', summary: 'DSH 会话', sessionId: outcome.sessionId })
              return outcome
            } catch (error) {
              const details = errorDetails(error)
              trace({ phase: 'model_error', summary: modelErrorSummary(details), status: 'error', code: details.code, sessionId: details.sessionId })
              throw error
            }
          },
        })
      } catch (error) {
        result = { status: 'failed', summary: errorDetails(error).message || '群聊插件运行失败' }
      }
      trace({ phase: 'finish', summary: result.status === 'failed' ? result.summary : '运行已结束', status: result.status, durationMs: Date.now() - startedAt })
      const logError = await log.flush()
      const record = {
        runId, status: result.status, result, trace: log.events, dshSessions: [...dshSessions], detailAvailable: true,
        ...(logError ? { logError } : {}),
      }
      recentRuns.set(runId, record)
      if (recentRuns.size > MAX_RECENT_RUNS) recentRuns.delete(recentRuns.keys().next().value!)
      return record
    },
    async readRun(runId: string) {
      if (!runIdPattern.test(runId)) throw new ReaderError('运行 ID 格式无效', 422)
      const recent = recentRuns.get(runId)
      if (recent) return recent
      let data
      try { data = await readFile(join(dataRoot, 'runs', `${runId}.jsonl`), 'utf8') }
      catch (error) {
        if (errorDetails(error).code === 'ENOENT') throw new ReaderError('找不到该轮排障日志', 404)
        throw error
      }
      const trace = data.trimEnd().split('\n').filter(Boolean).map(line => JSON.parse(line) as JournalEntry)
      return {
        runId, status: trace.at(-1)?.status || 'running', trace, detailAvailable: false,
        dshSessions: [...new Set(trace.flatMap(event => event.sessionId ? [event.sessionId] : []))],
      }
    },
  }
}
