import { linkForwardedMedia } from '../messages/forwarded-media.js'
import { Body, Controller, Get, HttpCode, Inject, Param, Post, Put, Query, Res } from '@nestjs/common'
import type { Response } from 'express'
import { MAX_CURSOR, MAX_TIMESTAMP, queryHistory } from './history-query.js'
import { localImageDescriptor } from '../messages/message-image.js'
import type { decodeMessage } from '../messages/message-content.js'
import { boundedInt, boundedText, ReaderError } from '../shared/input.js'
import { serverDirectory, serverEntry } from '../paths.js'
import { ReaderState } from './reader-state.js'
import { desktopConversations, hiddenAccountFilter } from './desktop-conversations.js'
import { serverSettings, type ServerSettings } from '../shared/server-settings.js'
import { RuntimeLogService } from '../observability/runtime-logs.js'
import { summaryMessage } from '../messages/transcript.js'
import { monitoringActive } from '../automation/automation-monitor.js'

function numberQuery(input: unknown, fallback: number, name: string, min: number, max: number) {
  return boundedInt(input ?? fallback, name, min, max, true)
}

function ref(value: unknown) {
  return value == null ? undefined : boundedText(value, '账号引用', 64)
}

function transcriptDate(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) {
    throw new ReaderError(422, '请填写有效日期')
  }
  const time = Date.parse(value + 'T00:00:00Z')
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) throw new ReaderError(422, '请填写有效日期')
  return { date: value, seconds: time / 1000 - 8 * 3600 }
}

function messageMedia<T extends ReturnType<typeof decodeMessage>>(item: T, account: string, session: string, message: string) {
  const query = new URLSearchParams({ account_ref: account, session_id: session, message_id: message })
  const cover = (kind: string) => `/api/reader/recent/${kind}?${query}`
  const primary = item.type_code >>> 0
  if (item.forwarded?.length) linkForwardedMedia(item.forwarded, query)
  return {
    ...item,
    image: localImageDescriptor(account, session, message, item.type_code),
    ...(primary === 47 ? { emoji: { label: item.message_label || '表情', url: cover('emoji') } } : {}),
    ...(item.video_card && primary === 43 ? { video_card: { ...item.video_card, cover_url: cover('video-cover') } } : {}),
    ...(item.location_card ? { location_card: { ...item.location_card, map_url: cover('location-map') } } : {}),
    ...(item.mini_program ? { mini_program: { ...item.mini_program, cover_url: cover('mini-program-cover') } } : {}),
    ...(item.link ? { link: { ...item.link, local_cover: cover('link-cover') } } : {}),
  }
}

@Controller('api')
export class ReaderController {
  constructor(@Inject(ReaderState) private readonly state: ReaderState,
              @Inject(serverSettings) private readonly settings: ServerSettings,
              @Inject(RuntimeLogService) private readonly logs: RuntimeLogService) {}

  @Get('health')
  health() {
    return {
      ok: true, runtime: 'node', node: process.versions.node,
      database: this.settings.dataDir, database_exists: true,
    }
  }

  @Get('workspace/location')
  location() {
    return { repository_path: serverDirectory, server_path: serverEntry, data_path: this.settings.dataDir }
  }

  @Get('reader/local-accounts')
  accounts() { return this.state.list() }

  @Post('reader/local-accounts/refresh')
  @HttpCode(200)
  refreshAccounts() { return this.state.refreshAccounts() }

  @Get('reader/local-account/check')
  checkAccount() { return this.state.check() }

  @Put('reader/local-account')
  selectAccount(@Body() body: unknown) { return this.state.select(body, monitoringActive(this.settings.dataDir)) }

  @Post('reader/local-keys/refresh')
  @HttpCode(200)
  async refreshLocalKeys(@Query('force') force: unknown) {
    if (force !== undefined && !['true', 'false', '1', '0'].includes(String(force))) throw new ReaderError(422, 'force 必须是布尔值')
    const started = performance.now()
    try {
      return await this.state.refreshKeys(force === 'true' || force === '1')
    } finally {
      this.logs.step('key_refresh', started)
    }
  }

  @Get('reader/history/details')
  details(@Query('session_id') sessionId: unknown, @Query('account_ref') accountRef: unknown) {
    return this.logs.readStep('conversation_details', () => {
      const reader = this.state.selected(ref(accountRef))
      const id = boundedText(sessionId, '会话 ID', 256)
      if (!id.endsWith('@chatroom') && hiddenAccountFilter(reader)(id)) {
        throw new ReaderError(404, '聊天记录中不展示此会话')
      }
      return reader.conversation(id)
    })
  }

  @Get('reader/history/conversations')
  conversations(@Query() query: Record<string, unknown>) {
    const kind = query.kind ?? 'all'
    if (kind !== 'all' && kind !== 'private' && kind !== 'group') throw new ReaderError(422, '会话类型无效')
    const { view } = query
    const q = boundedText(query.q ?? '', '搜索词', 100, true)
    const offset = numberQuery(query.offset, 0, '偏移量', 0, 100000)
    const limit = numberQuery(query.limit, 50, '每页条数', 1, 100)
    if (view !== undefined && (q || kind !== 'all' || (view !== 'desktop' && view !== 'folded'))) {
      throw new ReaderError(422, '会话列表视图或筛选条件无效')
    }
    return this.logs.readStep('conversation_list', () => {
      const reader = this.state.selected(ref(query.account_ref))
      return view ? desktopConversations(reader, view, offset, limit) : reader.conversations(q, kind, offset, limit)
    }, result => result.items.length)
  }

  @Get('reader/groups')
  groups(@Query('q') search: unknown) {
    return this.state.selected().contactGroups(boundedText(search ?? '', '搜索词', 100, true), 50)
  }

  @Get('reader/monitored-groups/:groupId/members')
  members(@Param('groupId') groupId: unknown, @Query('account_ref') accountRef: unknown) {
    return this.state.selected(ref(accountRef)).groupMembers(boundedText(groupId, '群 ID', 256))
  }

  @Get('reader/history/messages')
  messages(@Query() query: Record<string, unknown>) {
    const account = ref(query.account_ref)
    const filters = { member: query.member_id, start: query.start_ms, end: query.end_ms, cursor: query.cursor }
    if (!account && Object.values(filters).some(value => value !== undefined)) {
      throw new ReaderError(422, '筛选消息时必须指定账号引用')
    }
    const reader = this.logs.readStep('account_source', () => this.state.selected(account))
    const sessionId = boundedText(query.session_id, '会话 ID', 256)
    const result = this.logs.readStep('message_query', () => queryHistory(reader, {
      sessionId,
      limit: numberQuery(query.limit, 200, '每页条数', 1, 200),
      offset: account ? 0 : numberQuery(query.offset, 0, '偏移量', 0, 100000),
      memberId: filters.member == null ? undefined : boundedText(filters.member, '成员 ID', 256),
      start: filters.start == null ? undefined : boundedInt(filters.start, '开始时间', 0, MAX_TIMESTAMP, true),
      end: filters.end == null ? undefined : boundedInt(filters.end, '结束时间', 0, MAX_TIMESTAMP, true),
      cursor: filters.cursor == null ? undefined : boundedText(filters.cursor, '分页游标', MAX_CURSOR),
      measure: (step, started) => this.logs.step(step, started),
    }), result => result.items.length)
    const items = this.logs.readStep('media', () =>
      result.items.map(item => messageMedia(item, reader.accountRef, sessionId, item.messageId)))
    return { ...result, warnings: [], items }
  }

  @Get('reader/history/export')
  transcript(@Query() query: Record<string, unknown>, @Res() response: Response) {
    const session = boundedText(query.session_id, '会话 ID', 256)
    const start = transcriptDate(query.start)
    const end = transcriptDate(query.end)
    if (end.seconds < start.seconds) throw new ReaderError(422, '结束日期不能早于开始日期')
    const reader = this.state.selected(ref(query.account_ref))
    const title = reader.conversation(session).original_name || '聊天记录'
    const blocks: string[] = []
    let before: Parameters<typeof reader.history>[1]['before']
    let count = 0
    while (true) {
      const page = reader.history(session, {
        limit: 10_000, offset: 0, before, startSeconds: start.seconds, endSeconds: end.seconds + 86400,
      })
      blocks.push(page.items.reverse().map(summaryMessage).join('\n'))
      count += page.items.length
      if (!page.has_more || !page.last) break
      before = page.last
    }
    response.type('text/plain; charset=utf-8').set('Content-Disposition', `attachment; filename="chat-${start.date}-${end.date}.txt"`)
      .send(`# ${title}\n\n北京时间 ${start.date} 至 ${end.date} · ${count} 条\n\n${blocks.reverse().join('\n')}`)
  }

  @Get('reader/recent')
  recent(@Query('limit') limit: unknown) {
    const reader = this.state.selected()
    const result = reader.recent(numberQuery(limit, 5, '条数', 1, 50))
    return { ...result, account: reader.account, database_path: reader.root, items: result.items.map(item =>
      item.session_id ? messageMedia(item, reader.accountRef, item.session_id, item.source_message_id) : item) }
  }
}
