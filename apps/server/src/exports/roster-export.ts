import { Body, Controller, Get, Inject, Post, Query, Res } from '@nestjs/common'
import type { Response } from 'express'
import { ReaderState } from '../reader/reader-state.js'
import { RuntimeLogService } from '../observability/runtime-logs.js'
import type { SqlcipherReader } from '../reader/sqlcipher-reader.js'
import { ReaderError, record } from '../shared/input.js'
import { ChatExportService } from './chat-exports.js'

type Row = Record<string, unknown>
const CSV_FIELDS = ['id', 'name', 'remark', 'original_name', 'wechat_id'] as const
const CSV_HEADERS = ['内部 ID', '显示名', '联系人备注', '微信昵称', '微信号']
const PERSONAL_FIELDS = [
  ['标签', 'labels'], ['星标', 'favorite'], ['性别', 'gender'], ['地区', 'region'], ['电话', 'phone'],
  ['描述', 'description'], ['个性签名', 'signature'], ['共同群聊（本机）', 'common_group_count'],
  ['来源', 'source'], ['添加时间', 'added_at'], ['头像地址', 'avatar_url'],
] as const
const SERVICE_IDS = [
  'brandsessionholder', 'filehelper', 'floatbottle', 'fmessage', 'helper_entry', 'medianote',
  'newsapp', 'notification_messages', 'qmessage', 'qqmail', 'weixin', 'weixinreminder',
]
const BEIJING_DATE = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' })
const FILENAME_SIGNS = new Map([...'< > : " / \\ | ? *'.split(' ')].map((value, index) => [value, [...'＜＞：＂／＼｜？＊'][index]!]))

function str(value: unknown) {
  return ['string', 'number', 'bigint'].includes(typeof value) ? String(value).trim() : ''
}

function entries(data: unknown) {
  if (!(data instanceof Uint8Array)) return []
  const bytes = data
  let offset = 0
  const fields: Array<[number, Uint8Array | number]> = []
  function readInteger() {
    let value = 0
    for (let shift = 0; shift <= 49 && offset < bytes.byteLength; shift += 7) {
      const byte = bytes[offset++]!
      value += (byte & 127) * 2 ** shift
      if (byte < 128 && Number.isSafeInteger(value)) return value
    }
    throw new RangeError()
  }
  try {
    while (offset < data.byteLength) {
      const tag = readInteger()
      const id = Math.floor(tag / 8)
      const wire = tag & 7
      if (wire === 0) {
        fields.push([id, readInteger()])
      } else {
        const length = wire === 2 ? readInteger() : wire === 1 ? 8 : wire === 5 ? 4 : -1
        if (length < 0 || offset + length > data.byteLength) return fields
        if (wire === 2) fields.push([id, data.subarray(offset, offset + length)])
        offset += length
      }
    }
  } catch {
    return fields
  }
  return fields
}

function values(data: unknown) {
  return new Map(entries(data))
}

function contactPhones(data: unknown) {
  const result = new Set<string>()
  for (const [tag, entry] of entries(data)) {
    if (tag !== 2) continue
    for (const [field, value] of entries(entry)) {
      const phone = field === 1 ? fieldText(value) : ''
      if (/^\+?(?:[(). -]*[0-9]){3,20}[(). -]*$/.test(phone)) result.add(phone)
    }
  }
  return [...result].join('、')
}

function fieldText(value: Uint8Array | number | undefined) {
  if (!(value instanceof Uint8Array)) return ''
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(value).trim()
  } catch {
    return ''
  }
}

function dateCell(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return ''
  const ms = value >= 10 ** 12 ? value : value * 1000
  return ms >= Date.parse('2011-01-01T00:00:00+08:00') && ms <= Date.now() ? BEIJING_DATE.format(ms) : ''
}

function profiles(reader: SqlcipherReader) {
  return reader.open('contact/contact.db', db => {
    function columns(table: 'contact' | 'biz_info' | 'contact_label' | 'chatroom_member') {
      return new Set(db.prepare<[], Row>(`PRAGMA table_info("${table}")`).all().map(row => String(row.name)))
    }
    const profileColumns = columns('contact')
    const selector = profileColumns.has('local_type') ? 'c.local_type=1'
      : profileColumns.has('flag') ? '(c.flag & 1)=1' : ''
    if (!selector) throw new ReaderError(502, '联系人库缺少个人联系人类型标志，无法筛选通讯录')
    const owner = db.prepare<[string, string], Row>(
      profileColumns.has('alias') ? 'SELECT username FROM contact WHERE username=? OR alias=? LIMIT 1'
        : 'SELECT username FROM contact WHERE username IN (?, ?) LIMIT 1',
    ).get(reader.account, reader.account)?.username
    const excluded = [...SERVICE_IDS, reader.account.toLowerCase(), str(owner).toLowerCase()]
    const optionalFields = ['id', 'remark', 'nick_name', 'alias', 'small_head_url', 'big_head_url', 'extra_buffer', 'description', 'flag']
      .map(field => profileColumns.has(field) ? `c.${field}` : `NULL AS ${field}`)
    const variants = [
      ['phone', 'phone_number', 'mobile'], ['friend_source', 'add_source', 'source'], ['friend_added_at', 'added_at', 'add_time'],
    ]
    for (const [index, alias] of ['phone', 'source', 'added_at'].entries()) {
      const field = variants[index]!.find(candidate => profileColumns.has(candidate))
      optionalFields.push(`${field ? `c.${field}` : 'NULL'} AS ${alias}`)
    }
    const conditions = [selector, "trim(c.username) <> ''", "instr(c.username, '@') = 0",
      "lower(substr(c.username,1,3)) <> 'gh_'", "lower(substr(c.username,1,5)) <> 'fake_'",
      `lower(c.username) NOT IN (${excluded.map(() => '?').join(',')})`]
    for (const flag of ['delete_flag', 'verify_flag']) {
      if (profileColumns.has(flag)) conditions.push(`COALESCE(c.${flag}, 0)=0`)
    }
    if (columns('biz_info').has('username')) {
      conditions.push('NOT EXISTS (SELECT 1 FROM biz_info b WHERE b.username=c.username)')
    }
    const labelFields = columns('contact_label')
    const labels = labelFields.has('label_id_') && labelFields.has('label_name_')
      ? new Map(db.prepare<[], Row>('SELECT label_id_, label_name_ FROM contact_label').all()
        .map(row => [str(row.label_id_), str(row.label_name_)]))
      : new Map<string, string>()
    const memberships = columns('chatroom_member')
    const common = owner && profileColumns.has('id') && memberships.has('room_id') && memberships.has('member_id')
      ? new Map(db.prepare<[string], Row>(
        `SELECT other.member_id, count(DISTINCT other.room_id) AS count FROM chatroom_member other
         JOIN chatroom_member mine ON mine.room_id=other.room_id
         JOIN contact account ON account.id=mine.member_id AND account.username=? GROUP BY other.member_id`,
      ).all(str(owner)).map(row => [row.member_id, row.count]))
      : new Map()
    const query = `SELECT c.username,${optionalFields.join(',')} FROM contact c WHERE ${conditions.join(' AND ')} ORDER BY c.username`
    return db.prepare<string[], Row>(query).all(...excluded).map(row => {
      const id = str(row.username)
      const remark = str(row.remark)
      const original = str(row.nick_name)
      const details = values(row.extra_buffer)
      const gender = details.get(2)
      const labelsText = fieldText(details.get(30)).replace(/,+$/, '')
      const tags = /^\d+(?:,\d+)*$/.test(labelsText) ? labelsText.split(',').map(label => labels.get(label)).filter(Boolean) : []
      const region = [5, 6, 7].map(field => fieldText(details.get(field))).filter(Boolean)
      const image = str(row.small_head_url) || str(row.big_head_url)
      return {
        id, remark, original_name: original, name: remark || original || id, wechat_id: str(row.alias),
        labels: [...new Set(tags)].join('、'), favorite: typeof row.flag === 'number' ? ((row.flag & 64) ? '是' : '否') : '',
        gender: gender === 1 ? '男' : gender === 2 ? '女' : '', region: [...new Set(region)].join(' '),
        phone: str(row.phone) || contactPhones(details.get(14)),
        description: str(row.description), signature: fieldText(details.get(4)), common_group_count: common.size ? (common.get(row.id) ?? 0) : '',
        source: str(row.source), added_at: str(row.added_at) || dateCell(details.get(41)),
        avatar_url: /^https?:\/\//i.test(image) ? image : '',
      }
    })
  })
}

function filenamePart(value: string, fallback: string) {
  const filename = [...value].map(character => {
    const code = character.codePointAt(0)!
    return FILENAME_SIGNS.get(character) ?? (code < 32 ? String.fromCodePoint(0x2400 + code) : code === 127 ? '␡' : character)
  }).join('').replace(/^[ .]+|[ .]+$/g, '')
  return filename || fallback
}

function length(value: string) {
  return Math.max(Buffer.byteLength(value), Buffer.byteLength(value.normalize('NFD')))
}

export function rosterFilename(owner: string, count: number, group?: { name: string; id: string }, now = new Date()) {
  const names = [filenamePart(owner, '当前账号')]
  if (group) names.push(filenamePart(group.name, '群聊'), filenamePart(group.id, '群'))
  if (/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³]) *(?:\.|$)/i.test(names[0]!)) names[0] = '＿' + names[0]
  const suffix = `-${group ? '成员导出' : '联系人'}-共${count}人-导出时间-${BEIJING_DATE.format(now)}.csv`
  let available = 255 - length(suffix) - names.length + 1
  for (let index = names.length - 1; index >= 0; index--) {
    const earlier = names.slice(0, index).reduce((total, value) => total + length(value), 0)
    const limit = Math.max(Math.floor(available / (index + 1)), available - earlier)
    let shortened = ''
    for (const character of names[index]!) {
      if (length(shortened + character) > limit) break
      shortened += character
    }
    names[index] = shortened.replace(/[ .]+$/, '')
    available -= length(names[index]!)
  }
  return names.join('-') + suffix
}

export function rosterCsv(rows: Row[], groupId?: string) {
  function cell(value: unknown) {
    const text = value == null ? '' : String(value)
    const escaped = /^[\t\r\n]|^\s*[=+\-@]/.test(text) ? "'" + text : text
    return '"' + escaped.replaceAll('"', '""') + '"'
  }
  const extra = groupId ? ['群 ID', '群昵称'] : PERSONAL_FIELDS.map(([label]) => label)
  const lines = [[...CSV_HEADERS, ...extra].map(cell).join(',')]
  for (const row of rows) {
    const rest = groupId ? [groupId, row.group_nickname] : PERSONAL_FIELDS.map(([, field]) => row[field])
    lines.push([...CSV_FIELDS.map(field => row[field]), ...rest].map(cell).join(','))
  }
  return '\ufeff' + lines.join('\r\n') + '\r\n'
}

@Controller('api/reader/exports')
export class RosterExportController {
  constructor(@Inject(ReaderState) private readonly state: ReaderState,
              @Inject(RuntimeLogService) private readonly logs: RuntimeLogService,
              @Inject(ChatExportService) private readonly exports: ChatExportService) {}

  @Get('contacts')
  contacts(@Query('account_ref') reference: unknown, @Res() res: Response) {
    this.logs.readStep('roster_contacts', () => this.send(reference, res), count => count)
  }

  @Get('group-members')
  members(@Query('account_ref') reference: unknown, @Query('group_id') group: unknown, @Res() res: Response) {
    this.logs.readStep('roster_members', () => this.send(reference, res, this.groupId(group)), count => count)
  }

  @Post('roster')
  create(@Body() body: unknown, @Res({ passthrough: true }) response: Response) {
    if (!record(body)) throw new ReaderError(422, '导出参数无效')
    const groupId = body.group_id === undefined ? undefined : this.groupId(body.group_id)
    const item = this.logs.readStep(groupId ? 'roster_members' : 'roster_contacts', () => this.prepare(body.account_ref, groupId), item => item.count)
    return this.exports.createRoster(body.account_ref, item, String(response.getHeader('X-Trace-ID') ?? ''))
  }

  private groupId(value: unknown) {
    if (typeof value !== 'string' || value.length > 256 || !/^.+@chatroom$/.test(value)) {
      throw new ReaderError(422, '群 ID 无效')
    }
    return value
  }

  private prepare(reference: unknown, groupId?: string) {
    if (typeof reference !== 'string' || !/^[0-9a-f]{24}$/.test(reference)) throw new ReaderError(422, '账号引用无效')
    const reader = this.state.selected(reference)
    const rows = groupId ? reader.groupMembers(groupId) : profiles(reader)
    const group = groupId ? { id: groupId, name: reader.conversation(groupId).original_name } : undefined
    const owner = reader.conversation(reader.account).original_name || reader.account
    const title = group ? group.name || group.id : '联系人'
    const createdAt = new Date()
    return { groupId, title, count: rows.length, filename: rosterFilename(owner, rows.length, group, createdAt),
      csv: rosterCsv(rows, groupId), createdAt }
  }

  private send(reference: unknown, res: Response, groupId?: string) {
    const item = this.prepare(reference, groupId)
    const filename = peopleFileHeader(item.filename, !!groupId)
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': filename, 'Cache-Control': 'no-store' })
    res.send(item.csv)
    return item.count
  }
}

function peopleFileHeader(filename: string, isGroup: boolean) {
  const encoded = encodeURIComponent(filename).replace(/[!'()*]/g, character => '%' + character.charCodeAt(0).toString(16))
  return `attachment; filename="${isGroup ? 'wechat-members.csv' : 'wechat-contacts.csv'}"; filename*=UTF-8''${encoded}`
}
