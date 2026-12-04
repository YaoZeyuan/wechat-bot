import { Controller, Get, Inject, Optional, Post, Req, Res } from '@nestjs/common'
import type { Request, Response } from 'express'
import { MAX_CURSOR, MAX_TIMESTAMP, MCP_PAGE_SIZE, queryHistory } from '../reader/history-query.js'
import { ReaderState } from '../reader/reader-state.js'
import { RuntimeLogService } from '../observability/runtime-logs.js'
import { boundedInt, boundedText, ReaderError, record } from '../shared/input.js'

const protocols = ['2025-11-25', '2025-06-18', '2025-03-26']
const timestamp = { anyOf: [{ type: 'integer', minimum: 0, maximum: MAX_TIMESTAMP }, { type: 'null' }], default: null }
const parameters = {
  account_ref: { type: 'string', pattern: '^[0-9a-f]{24}$', description: '工作台当前读取账号的引用。' },
  group_id: { type: 'string', minLength: 10, maxLength: 256, pattern: '@chatroom$', description: '会话的群 ID。' },
  start_ms: { ...timestamp, description: '起点，Unix 毫秒，包含。' },
  end_ms: { ...timestamp, description: '终点，Unix 毫秒，不包含。' },
  limit: { type: 'integer', minimum: 1, maximum: MCP_PAGE_SIZE, default: 50, description: '每页条数，默认 50。' },
  cursor: { anyOf: [{ type: 'string', minLength: 1, maxLength: MAX_CURSOR }, { type: 'null' }], default: null },
}
const optionalText = { type: ['string', 'null'] }
const outputSchema = {
  type: 'object',
  required: ['account_ref', 'items', 'has_more', 'next_cursor'],
  properties: {
    account_ref: { type: 'string' }, has_more: { type: 'boolean' }, next_cursor: optionalText,
    items: {
      type: 'array',
      items: {
        type: 'object',
        required: ['messageId', 'timestampMs', 'sender', 'text', 'message_label', 'type_code', 'kind'],
        properties: {
          messageId: { type: 'string' }, timestampMs: { type: 'integer' }, text: { type: 'string' },
          message_label: optionalText, type_code: { type: 'integer' }, kind: { type: 'string' },
          sender: {
            type: 'object', required: ['username', 'display_name'],
            properties: { username: optionalText, display_name: optionalText },
          },
        },
      },
    },
  },
}
const tools = [
  { name: 'query_group_history', description: '按群和可选时间范围读取历史消息，按最新页优先返回。', member: false },
  { name: 'query_group_member_history', description: '按内部成员 ID 读取指定群内的历史发言，按最新页优先返回。', member: true },
].map(({ name, description, member }) => ({
  name, description, inputSchema: {
    type: 'object', additionalProperties: false, required: member ? ['account_ref', 'group_id', 'member_id'] : ['account_ref', 'group_id'],
    properties: member ? { ...parameters, member_id: { type: 'string', minLength: 1, maxLength: 256 } } : parameters,
  },
  outputSchema, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
}))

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
        rpc(response, id, { result: { tools } })
        return
      case 'tools/call': {
        const tool = tools.find(candidate => candidate.name === params.name)
        if (!tool) {
          rpcError(response, id, -32602, '未知的工具名称')
          return
        }
        try {
          const run = async () => this.history(tool, params.arguments)
          const page = this.logs ? await this.logs.businessOperation({
            operation: `mcp.${tool.name}`, source: 'mcp',
            request: [{ label: '工具名称', text: tool.name }],
            result: result => [
              { label: '返回条数', text: String(result.items.length) },
              { label: '还有下一页', text: result.has_more ? '是' : '否' },
            ],
          }, run) : await run()
          rpc(response, id, {
            result: { content: [{ type: 'text', text: JSON.stringify(page) }], structuredContent: page },
          })
        } catch (error) {
          if (!(error instanceof ReaderError)) {
            rpcError(response, id, -32603, '历史查询失败')
            return
          }
          rpc(response, id, { result: { isError: true, content: [{ type: 'text', text: `${error.status} ${error.message}` }] } })
        }
        return
      }
      default:
        rpcError(response, id, -32601, '未知的 MCP 方法')
    }
  }

  private history(tool: typeof tools[number], input: unknown) {
    const args = input === undefined ? {} : input
    if (!record(args) || Object.keys(args).some(key => !Object.hasOwn(tool.inputSchema.properties, key))) {
      throw new ReaderError(422, '参数不符合工具输入约束')
    }
    const group = boundedText(args.group_id, '群 ID', 256)
    const reference = boundedText(args.account_ref, '账号引用', 24)
    if (group.length < 10 || !group.endsWith('@chatroom') || !/^[a-f0-9]{24}$/.test(reference)) {
      throw new ReaderError(422, '群 ID 或账号引用不符合工具输入约束')
    }
    return queryHistory(this.state.selected(reference), {
      sessionId: group,
      memberId: tool.name === 'query_group_member_history' ? boundedText(args.member_id, '成员 ID', 256) : undefined,
      start: args.start_ms == null ? undefined : boundedInt(args.start_ms, '开始时间', 0, MAX_TIMESTAMP),
      end: args.end_ms == null ? undefined : boundedInt(args.end_ms, '结束时间', 0, MAX_TIMESTAMP),
      limit: boundedInt(args.limit === undefined ? 50 : args.limit, '每页条数', 1, MCP_PAGE_SIZE),
      cursor: args.cursor == null ? undefined : boundedText(args.cursor, '分页游标', MAX_CURSOR),
    })
  }
}
