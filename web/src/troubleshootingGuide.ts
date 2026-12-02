const workbenchAreas = {
  general: { label: '工作台', page: '/' },
  'history-messages': { label: '读取聊天记录', page: '/history' },
  'history-conversations': { label: '读取会话列表', page: '/history' },
  'history-details': { label: '读取会话详情', page: '/history' },
  'history-members': { label: '读取群成员', page: '/history' },
  'reader-check': { label: '检查读取账号', page: '/setup' },
  'reader-prepare': { label: '准备本机数据', page: '/setup' },
  'reader-preview': { label: '读取最近消息', page: '/setup' },
  'group-config': { label: '配置群机器人', page: '/group' },
  'history-export': { label: '导出聊天记录', page: '/history' },
  'contacts-export': { label: '导出联系人', page: '/history' },
  'members-export': { label: '导出群成员', page: '/history' },
  'plugin-preview': { label: '运行插件预览', page: '/group' },
} as const

const issues = {
  'missing-shard': {
    title: '逐库密钥清单缺项',
    explanation: '所选账号的本机数据库中有文件缺少清单条目。聊天记录可能在合并分库时中断。',
    checks: [
      '确认当前读取账号和实际使用的清单。只比对数据库相对文件名、清单条目是否存在及文件时间。',
      '列出同一账号所有未登记的消息分库。核对错误是首次打开分库时中断，还是只影响部分消息，并给出恢复步骤。',
    ],
  },
  'manifest-mismatch': {
    title: '分库与清单不匹配',
    explanation: '清单里已有条目，当前数据库文件与对应条目记录的文件标识不一致。',
    checks: [
      '确认工作台选中的账号和数据副本，核对实际读取的清单是否属于该副本。',
      '只报告匹配结果和文件时间。检查是否在复制或更新数据库后仍使用旧清单，并给出恢复步骤。',
    ],
  },
  'account-changed': {
    title: '读取账号需要重新确认',
    explanation: '当前请求依赖所选读取账号。另一页面切换账号或账号尚未选定时，需要重新确认。',
    checks: [
      '在账号与读取页核对当前选中状态。检查发起请求与收到结果之间是否发生账号切换，核对旧请求是否被拒绝。',
      '区分账号未选定、账号已切换和本机资料尚未准备这几种状态，给出恢复步骤。',
    ],
  },
  connection: {
    title: '无法连接工作台服务',
    explanation: '浏览器未能取得工作台的正常响应，可以先检查本机服务和前端代理。',
    checks: [
      '检查工作台当前地址、前端代理的目标和本机服务是否正在监听。用健康检查确认响应。',
      '核对失败请求的状态、服务日志与启动参数，判断是服务未启动、端口不一致，还是请求被中断。',
    ],
  },
  'plugin-timeout': {
    title: '插件执行超时',
    explanation: '插件进程在配置的时间内没有结束，可以从本次运行的日志确认触发与执行阶段。',
    checks: [
      '根据本次请求编号定位失败运行。若有多次相同报错，逐条核对运行编号，找到本次触发词、插件 ID、预览标识及超时配置。',
      '核对超时前最后一个阶段，以及这次运行是否生成有效的 JSONL 和附件。请给出最短复现步骤与恢复建议。',
    ],
  },
  generic: {
    title: '工作台操作失败',
    explanation: '可以复制下面的提示词，并在对话中补上页面上的报错原文和复现步骤。',
    checks: [
      '先核对操作对应的页面和接口，结合失败时间及关联编号查看本机运行日志。',
      '说明失败发生在哪一步、有哪些证据、怎样复现和恢复。找不到关联日志时，请指出缺少的信息。',
    ],
  },
} as const

type Area = keyof typeof workbenchAreas
type Issue = keyof typeof issues

const databasePattern = /^(?:message\/message_\d{1,10}\.db|contact\/contact\.db|session\/session\.db|head_image\/head_image\.db)$/i

function knownArea(value: unknown): Area {
  return typeof value === 'string' && Object.hasOwn(workbenchAreas, value) ? value as Area : 'general'
}

function knownIssue(value: unknown): Issue | undefined {
  return typeof value === 'string' && Object.hasOwn(issues, value) ? value as Issue : undefined
}

function normalizeShard(value: unknown) {
  if (typeof value !== 'string') return ''
  const normalized = value.replaceAll('\\', '/').toLowerCase()
  return databasePattern.test(normalized) ? normalized : ''
}

const requestId = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{32}$/i.test(value) ? value.toLowerCase() : ''
const sessionId = (value: unknown) => typeof value === 'string' && /^[\w-]{1,80}@chatroom$/.test(value) ? value : ''
const timeoutSeconds = (value: unknown) => typeof value === 'string' && /^(?:[1-9]|[1-5][0-9]|60)$/.test(value) ? value : ''

function classify(message: string): { issue: Issue; shard?: string; seconds?: string } {
  const missing = /逐库密钥清单缺少\s+([^\s；，。:：,;]+)/.exec(message)
  const shard = normalizeShard(missing?.[1])
  if (missing) return { issue: 'missing-shard', shard }
  const mismatch = /([^\s：；，。]+)\s+与逐库密钥清单不匹配/.exec(message)
  if (mismatch) return { issue: 'manifest-mismatch', shard: normalizeShard(mismatch[1]) }
  if (/账号已(?:在其他页面变更|切换)|账号尚未完成读取准备|请先选择.{0,12}账号|请先确认.{0,12}读取账号/.test(message)) {
    return { issue: 'account-changed' }
  }
  const timeout = /插件超时(?:[（(](\d{1,2})\s*秒[）)])?/.exec(message)
  if (timeout) return { issue: 'plugin-timeout', seconds: timeoutSeconds(timeout[1]) }
  if (/Failed to fetch|NetworkError|Network request failed|ECONNREFUSED|(?:无法|未能)连接(?:工作台|后端|服务)|连接(?:后端|服务)失败/i.test(message)) {
    return { issue: 'connection' }
  }
  return { issue: 'generic' }
}

export function troubleshootingTarget(area: string, detail: string, options?: { requestId?: string; sessionId?: string }) {
  const { issue, shard, seconds } = classify(detail)
  const query: Record<string, string> = { issue, area: knownArea(area) }
  const request = requestId(options?.requestId)
  const session = sessionId(options?.sessionId)
  if (shard) query.shard = shard
  if (seconds) query.seconds = seconds
  if (request) query.request_id = request
  if (session) query.session_id = session
  return { path: '/troubleshooting' as const, query }
}

interface WorkbenchLocation {
  repository_path?: string
  server_path?: string
  origin?: string
}

export function troubleshootingGuide(query: Record<string, unknown>, location: WorkbenchLocation = {}) {
  const issue = knownIssue(query.issue)
  if (!issue) return undefined
  const area = workbenchAreas[knownArea(query.area)]
  const definition = issues[issue]
  const trace = requestId(query.request_id)
  const session = sessionId(query.session_id)
  const shard = issue === 'missing-shard' || issue === 'manifest-mismatch' ? normalizeShard(query.shard) : ''
  const seconds = issue === 'plugin-timeout' ? timeoutSeconds(query.seconds) : ''
  const metadata = [
    ...(location.repository_path ? [`项目根目录 ${location.repository_path}`] : []),
    ...(location.server_path ? [`当前后端入口 ${location.server_path}`] : []),
    ...(location.origin ? [`工作台地址 ${location.origin}`] : []),
    `操作 ${area.label}（${area.page}）`,
    `现象 ${definition.title}`,
    ...(shard ? [`数据库 ${shard}`] : []),
    ...(seconds ? [`配置的超时时间 ${seconds} 秒`] : []),
    ...(session ? [`群会话 ID ${session}`] : []),
    ...(trace ? [`HTTP 请求编号 ${trace}`] : []),
  ]
  const prompt = [
    '请按以下运行位置和操作信息排查。先按只读方式定位，给出证据和下一步。',
    ...(!location.repository_path ? ['本次暂未取得后端项目路径，请通过工作台地址对应的服务确认运行目录。'] : []),
    '',
    ...metadata,
    '',
    ...definition.checks,
    '请用文件名、状态和关联编号说明结论。保留密钥和聊天内容在本机，回复中只列排查所需的证据。',
  ].join('\n')
  const historyLink = area.page === '/history' && session ? { path: '/history', query: { session, kind: 'group' } } : undefined
  return { ...definition, area: area.label, trace, shard, session, seconds, prompt, historyLink,
    showAccount: issue === 'missing-shard' || issue === 'manifest-mismatch' || issue === 'account-changed' || area.page === '/setup' }
}
