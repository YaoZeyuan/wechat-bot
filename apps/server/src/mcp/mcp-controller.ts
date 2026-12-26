import { Controller, Get, Inject, Optional, Post, Req, Res } from '@nestjs/common'
import type { Request, Response } from 'express'
import { MAX_CURSOR, MAX_TIMESTAMP, MCP_PAGE_SIZE, queryHistory } from '../reader/history-query.js'
import { DEFAULT_PREVIEW, messageIdPattern, tools } from './tools.js'
import { queryTools } from './query-tools.js'
import { QueryService } from './query-service.js'
import { ReaderState } from '../reader/reader-state.js'
import { RuntimeLogService } from '../observability/runtime-logs.js'
import { boundedInt, boundedText, ReaderError, record } from '../shared/input.js'
import { findGroupMembers, searchGroupMessages, summarizeGroupMessages } from './group-insights.js'

const protocols = ['2025-11-25', '2025-06-18', '2025-03-26']

function previewLength(args: Record<string, unknown>) {
  if (args.full_text !== undefined && typeof args.full_text !== 'boolean') {
    throw new ReaderError(422, 'full_text 必须是布尔值')
  }
  if (args.full_text && args.preview_chars !== undefined) {
    throw new ReaderError(422, 'full_text 为 true 时不能同时指定 preview_chars')
  }
  if (args.full_text) return undefined
  return args.preview_chars === undefined ? DEFAULT_PREVIEW
    : boundedInt(args.preview_chars, 'preview_chars', 1, Number.MAX_SAFE_INTEGER)
}

function preview<T extends { text: string }>(item: T, limit?: number) {
  if (limit !== undefined && item.text.length > limit) {
    let end = 0
    for (const character of item.text) {
      if (limit-- === 0) return { ...item, text: item.text.slice(0, end), text_truncated: true }
      end += character.length
    }
  }
  return { ...item, text_truncated: false }
}

type RpcID = number | string | null
function rpc(response: Response, id: RpcID, body: { result: unknown } | { error: { code: number; message: string } }) {
  response.status(200).json({ jsonrpc: '2.0', id, ...body })
}

function rpcError(response: Response, id: RpcID, code: number, message: string) {
  rpc(response, id, { error: { code, message } })
}

@Controller('mcp')
export class McpController {
  constructor(
    @Inject(ReaderState) private readonly state: ReaderState,
    @Optional() @Inject(RuntimeLogService) private readonly logs?: RuntimeLogService,
    @Optional() @Inject(QueryService) private readonly queries?: QueryService,
  ) {}

  @Get()
  get(@Res() response: Response) {
    response.set('Allow', 'POST').status(405).end()
  }

  @Post()
  async post(@Req() request: Request, @Res() response: Response) {
    const protocol = request.get('MCP-Protocol-Version')
    if (protocol !== undefined && !protocols.includes(protocol)) {
      response.status(400).json({ detail: 'MCP-Protocol-Version 不受支持' })
      return
    }
    if (!request.is('application/json')) {
      response.status(415).json({ detail: 'MCP 请求需要 application/json' })
      return
    }
    let message: unknown
    try {
      if (!Buffer.isBuffer(request.body)) throw new Error()
      message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(request.body))
    } catch {
      rpcError(response, null, -32700, 'JSON 解析失败')
      return
    }
    if (!record(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      rpcError(response, null, -32600, '无效的 JSON-RPC 请求')
      return
    }
    if (!Object.hasOwn(message, 'id')) {
      response.status(202).end()
      return
    }
    const id = message.id
    if (typeof id !== 'string' && (typeof id !== 'number' || !Number.isInteger(id))) {
      rpcError(response, null, -32600, '无效的请求 ID')
      return
    }
    const params = message.params === undefined ? {} : message.params
    if (!record(params)) {
      rpcError(response, id, -32602, 'params 必须是对象')
      return
    }
    switch (message.method) {
      case 'initialize': {
        const preferred = params.protocolVersion
        rpc(response, id, { result: {
          protocolVersion: typeof preferred === 'string' && protocols.includes(preferred) ? preferred : protocols[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'wechat-bot-history', version: '1.0' },
        } })
        return
      }
      case 'ping':
        rpc(response, id, { result: {} })
        return
      case 'tools/list':
        rpc(response, id, { result: { tools: [...tools, ...queryTools] } })
        return
      case 'tools/call': {
        const query = queryTools.find(candidate => candidate.name === params.name)
        if (query) {
          try {
            const args = params.arguments ?? {}
            const schema = query.inputSchema
            if (!record(args) || Object.keys(args).some(k => !Object.hasOwn(schema.properties, k))
                || schema.required.some(k => !Object.hasOwn(args, k))) throw new ReaderError(422, '请核对查询参数')
            if (!this.queries) throw new ReaderError(503, '后台查询服务尚未就绪')
            const result = await this.queries.call(query.name, args)
            rpc(response, id, { result: {
              content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result,
            } })
          } catch (error) {
            const message = error instanceof ReaderError ? error.status + ' ' + error.message : '当前查询暂不可用，请核对工作台读取账号与服务状态'
            rpc(response, id, { result: { isError: true, content: [{ type: 'text', text: message }] } })
          }
          return
        }
        const tool = tools.find(candidate => candidate.name === params.name)
        if (!tool) {
          rpcError(response, id, -32602, '未知的工具名称')
          return
        }
        const controller = new AbortController()
        const abort = () => controller.abort()
        response.once?.('close', abort)
        // Searches can yield between pages or wait for a free query slot.
        // Invalidate the request even if the user switches back before it resumes.
        const unsubscribe = this.state.onSelectionChanged?.(() => {
          controller.abort(new ReaderError(409, '当前读取账号已切换，请重新获取账号引用'))
        })
        try {
          const run = async () => {
            if (!this.queries) return this.history(tool, params.arguments, controller.signal)
            let result!: Awaited<ReturnType<typeof this.history>>
            await this.queries.queue.submit([async signal => {
              result = await this.history(tool, params.arguments, signal)
            }], controller.signal).done
            return result
          }
          const page = this.logs ? await this.logs.businessOperation({
            operation: `mcp.${tool.name}`, source: 'mcp',
            request: [{ label: '工具名称', text: tool.name }],
            result: result => 'item' in result ? [
              { label: '返回条数', text: 'before' in result ? String(1 + result.before.length + result.after.length) : '1' },
            ] : 'total_matches' in result ? [
              { label: '命中条数', text: String(result.total_matches) },
              { label: '统计完整', text: result.coverage.complete ? '是' : '否' },
            ] : [
              { label: '返回条数', text: String(result.items.length) },
              { label: '还有下一页', text: result.has_more ? '是' : '否' },
            ],
          }, run) : await run()
          controller.signal.throwIfAborted()
          rpc(response, id, {
            result: { content: [{ type: 'text', text: JSON.stringify(page) }], structuredContent: page },
          })
        } catch (error) {
          if (controller.signal.aborted) {
            if (response.destroyed || !(controller.signal.reason instanceof ReaderError)) return
            error = controller.signal.reason
          }
          if (!(error instanceof ReaderError)) {
            rpcError(response, id, -32603, '历史查询失败')
            return
          }
          rpc(response, id, { result: { isError: true, content: [{ type: 'text', text: `${error.status} ${error.message}` }] } })
        } finally {
          unsubscribe?.()
          response.off?.('close', abort)
        }
        return
      }
      default:
        rpcError(response, id, -32601, '未知的 MCP 方法')
    }
  }

  private history(tool: typeof tools[number], input: unknown, signal: AbortSignal) {
    const args = input === undefined ? {} : input
    if (!record(args) || Object.keys(args).some(key => !Object.hasOwn(tool.inputSchema.properties, key))) {
      throw new ReaderError(422, '参数不符合工具输入约束')
    }
    const group = boundedText(args.group_id, '群 ID', 256)
    const reference = boundedText(args.account_ref, '账号引用', 24)
    if (group.length < 10 || !group.endsWith('@chatroom') || !/^[a-f0-9]{24}$/.test(reference)) {
      throw new ReaderError(422, '群 ID 或账号引用不符合工具输入约束')
    }
    const reader = this.state.selected(reference)
    if (tool.name === 'find_group_members') return findGroupMembers(reader, group, args)
    if (tool.name === 'search_group_messages') return searchGroupMessages(reader, group, args, signal)
    if (tool.name === 'summarize_group_messages') return summarizeGroupMessages(reader, group, args, signal)
    if (tool.name === 'query_group_message' || tool.name === 'query_group_context') {
      const match = typeof args.message_id === 'string' && messageIdPattern.exec(args.message_id)
      if (!match) throw new ReaderError(422, 'message_id 格式无效，请使用列表返回的 messageId')
      const localId = BigInt(match[2]!)
      if (BigInt.asIntN(64, localId) !== localId) throw new ReaderError(422, 'message_id 超出有效范围')
      const endSeconds = tool.name === 'query_group_context'
        ? Math.ceil(boundedInt(args.end_ms, '结束时间', 0, MAX_TIMESTAMP) / 1000) : undefined
      const { items: [item], last } = reader.history(group, {
        message: { shard: match[1]!, localId }, limit: 1, offset: 0, endSeconds,
      })
      if (!item || !last) throw new ReaderError(404, '当前群未找到这条消息')
      const result = { account_ref: reader.accountRef, item: preview(item) }
      if (tool.name === 'query_group_message') return result
      const before = boundedInt(args.before === undefined ? 10 : args.before, '前文条数', 0, 100)
      const after = boundedInt(args.after === undefined ? 10 : args.after, '后文条数', 0, 10)
      if (before + after > 100) throw new ReaderError(422, '前后消息合计不能超过 100 条')
      const adjacent = (limit: number, direction: 'before' | 'after') => limit
        ? reader.history(group, { [direction]: last, limit, offset: 0, endSeconds }).items.map(row => preview(row, DEFAULT_PREVIEW))
        : []
      return { ...result, before: adjacent(before, 'before').reverse(), after: adjacent(after, 'after') }
    }
    const length = previewLength(args)
    const page = queryHistory(reader, {
      sessionId: group,
      memberId: tool.name === 'query_group_member_history' ? boundedText(args.member_id, '成员 ID', 256) : undefined,
      start: args.start_ms == null ? undefined : boundedInt(args.start_ms, '开始时间', 0, MAX_TIMESTAMP),
      end: args.end_ms == null ? undefined : boundedInt(args.end_ms, '结束时间', 0, MAX_TIMESTAMP),
      limit: boundedInt(args.limit === undefined ? 50 : args.limit, '每页条数', 1, MCP_PAGE_SIZE),
      cursor: args.cursor == null ? undefined : boundedText(args.cursor, '分页游标', MAX_CURSOR),
    })
    return { ...page, items: page.items.map(item => preview(item, length)) }
  }
}
