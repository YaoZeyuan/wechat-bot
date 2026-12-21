import type {
  DevicesResponse,
  SendPayload,
  SendResult,
  AppConfig,
  ConfigPatch,
} from './types'
import type { RuntimeLogDetail, RuntimeLogPage } from './runtimeDiagnostics'

const BASE = (import.meta.env.VITE_API_BASE as string | undefined) ?? '/api'

export function readerImageUrl(path: string) {
  return path.replace(/^\/api\//, BASE.replace(/\/$/, '') + '/')
}

export async function previewChatSummary(groupId: string, day: string) {
  const response = await fetch(`${BASE}/reader/plugins/chat_summary/preview`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ group_id: groupId, day }),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(typeof body?.detail === 'string' ? body.detail : `预览失败（HTTP ${response.status}）`)
  }
  return response.blob()
}

export async function downloadChatTranscript(sessionId: string, start: string, end: string) {
  const query = new URLSearchParams({ session_id: sessionId, start, end })
  const response = await fetch(`${BASE}/reader/history/export?${query}`)
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(typeof body?.detail === 'string' ? body.detail : `导出失败（HTTP ${response.status}）`)
  }
  return response.blob()
}

export interface WirelessStatus {
  device: { serial: string; state: string; model: string } | null
  device_count: number
}

export interface GlobalAiSettings {
  provider: 'deepseek' | 'doubao' | 'compatible'
  base_url: string
  model: string
  thinking: 'enabled' | 'disabled' | null
  timeout_seconds: number
  summary_prompt: string
  has_api_key: boolean
}

export interface AiChatRoute {
  id: string
  provider: string
  model_alias: string
  has_api_key: boolean
  base_url: string
  timeout_seconds: number
  prefixes: string[]
  strip_prefixes: string[]
  model: { id: string; thinking: 'enabled' | 'disabled' | null; web_search: boolean }
}

export type ConversationFolder = 'folded' | 'official' | 'service'

export interface Conversation {
  id: string
  name: string
  kind: 'group' | 'private'
  timestamp_ms: number
  avatar_url?: string
  pinned?: boolean
  summary?: string
  folder?: ConversationFolder
}

export interface LocalReaderAccount {
  account: string
  database_path: string
  current_login: boolean
  keys_available: boolean
  account_ref?: string
  nickname?: string | null
  wechat_id?: string | null
  avatar_url?: string | null
}

export interface LocalReaderAccounts {
  items: LocalReaderAccount[]
  selected: LocalReaderAccount | null
  key_import_supported?: boolean
  note?: string
  cached?: boolean
  refreshed_at?: string | null
}

export interface MomentMedia {
  kind: 'image' | 'video'
  url?: string
  poster_url?: string
  load_poster_url?: string
  load_url?: string
}

export interface MomentPost {
  id: string
  author_display?: string
  created_at: number
  text: string
  location?: string
  media: MomentMedia[]
  link?: { title: string; url?: string; kind?: string; source?: string }
  likes: string[]
  comments: {
    author: string; reply_to?: string; text: string; avatar_url?: string; created_at?: number
    media?: MomentMedia[]
  }[]
  interaction_gaps?: { likes?: number; comments?: number }
}

export interface MomentPage {
  items: MomentPost[]
  next_cursor: string | null
  warnings?: string[]
}

export interface LocalKeyRefresh {
  accounts: {
    account: string
    database_path: string
    verified_databases: number
    missing_databases: number
  }[]
  checked_databases: number
  recovered_databases: number
  scanned: boolean
  note: string
}

export interface ReaderImage {
  status: 'original' | 'preview' | 'thumbnail' | 'local' | 'missing' | 'locked' | 'unsupported'
  url?: string
  detail?: string
  bytes?: number
}

export interface ReaderEmoji {
  label: string
  url: string
  detail?: string
}

export interface ReaderMiniProgram {
  name: string
  title: string
  cover_url?: string
}

export interface ReaderChannelPost {
  title: string
  author: string
  cover_url?: string
  thumbnail_url?: string
}

export interface ReaderVideoCard {
  duration?: string
  cover_url?: string
}

export interface ReaderProfileCard {
  name: string
  subtitle?: string
  avatar_url?: string
  verified?: boolean
}

export interface ActivityMessage {
  kind: string
  text: string
  direction?: 'in' | 'out'
  message_label?: string | null
  is_system_notice?: boolean
  location_card?: { name: string; address: string; map_url?: string } | null
  transfer_card?: { title?: string; amount: string; note: string } | null
  gift_card?: { title: string; description: string } | null
  music_card?: { title: string; artist: string; source?: string; cover_url?: string; url?: string } | null
}

export function hasActivityCard(message: ActivityMessage) {
  return !!(message.location_card || message.transfer_card || message.gift_card || message.music_card
    || message.kind === 'location_share' || message.kind === 'location' || message.kind === 'transfer'
    || message.message_label === '音乐' || message.message_label === '微信礼物')
}

export function isLocationShareEnd(message: ActivityMessage) {
  return message.kind === 'location_share' && message.is_system_notice === true
}

export interface Forwarded {
  sender: string
  time: string
  text: string
  quotes: { sender: string; text: string }[]
  kind?: 'image' | 'record' | 'link' | 'text' | 'other'
  article?: Pick<NonNullable<HistoryMessage['link']>, 'title' | 'description' | 'source'>
  image_url?: string
  cover_url?: string
  avatar_url?: string
  url?: string
  forwarded?: Forwarded[]
}

export type ForwardedRecord = Pick<Forwarded, 'text' | 'forwarded'>

export interface RecentReaderMessage extends ActivityMessage {
  session_id: string
  session_hash?: string
  source_message_id: string
  sender: string
  timestamp_ms: number
  type_code?: number
  forwarded?: Forwarded[]
  image?: ReaderImage | null
  emoji?: ReaderEmoji | null
  mini_program?: ReaderMiniProgram | null
  channel_post?: ReaderChannelPost | null
  video_card?: ReaderVideoCard | null
  profile_card?: ReaderProfileCard | null
}

const messageCardKinds = ['contact_card', 'call'] as const
export type MessageCardKind = typeof messageCardKinds[number]

export function isMessageCardKind(kind: string): kind is MessageCardKind {
  return messageCardKinds.some(value => value === kind)
}

export interface HistoryMessage extends ActivityMessage {
  messageId: string
  timestampMs: number
  articles?: Array<{ title: string; description: string; url: string; cover: string; pictures?: string[]; picture_count?: number }>
  direction: 'in' | 'out'
  kind: 'text' | 'link' | 'quote' | 'emoji' | 'red_packet' | 'mini_program' | 'channel_post' | 'voice' | 'video' | 'location_share' | 'location' | 'transfer' | 'other' | MessageCardKind
  quotes?: { sender: string; text: string }[]
  forwarded?: Forwarded[]
  link?: { url: string; title: string; description: string; source: string; cover: string; local_cover?: string } | null
  file_name?: string | null
  type_code: number
  sender: { username: string | null; display_name: string | null; avatar_url?: string; group_nickname?: string;
    remark?: string; original_name?: string; wechat_id?: string }
  image?: ReaderImage | null
  emoji?: ReaderEmoji | null
  mini_program?: ReaderMiniProgram | null
  channel_post?: ReaderChannelPost | null
  video_card?: ReaderVideoCard | null
  profile_card?: ReaderProfileCard | null
}

export type ReaderMessageContent = Omit<RecentReaderMessage, 'session_id' | 'source_message_id' | 'timestamp_ms' | 'sender'>
  & Pick<HistoryMessage, 'quotes' | 'link' | 'file_name'>

export function isVideoMessage(message: ReaderMessageContent) {
  return !!message.video_card || message.kind === 'video' || (message.type_code ?? 0) % 4294967296 === 43
    || /^视频(?:$|\s*[:：])/.test(message.message_label || '')
}

export interface SenderAiLog {
  msg: string
  timestamp?: string
  provider?: string
  model?: string
  url?: string
  status?: number
  elapsed_seconds?: number
  request_body?: string
  response_body?: string
}

export interface KeywordRule {
  group_id: string
  keyword: string
  handler: string
  url: string | null
  enabled: boolean
}

export interface MonitoredGroup {
  group_id: string
  name: string
  enabled: boolean
  original_name?: string
  remark?: string
}

export interface ConversationDetails {
  id: string
  name: string
  kind: 'private' | 'group'
  original_name: string
  remark: string
  avatar_url?: string
  wechat_id?: string
}

export interface HistoryQuery {
  account_ref: string
  member_id?: string
  start_ms?: number
  end_ms?: number
  cursor?: string
}

export interface UserPlugin {
  id: string
  name: string
  enabled: boolean
  triggers: string[]
  settings: Record<string, unknown>
}

export interface UserPluginPreview {
  run_id: string
  matched_trigger: string | null
  operations: ({ task_id: string; type: 'text'; text: string } |
    { task_id: string; type: 'file'; attachment: { name: string; path: string; bytes: number } })[]
}

type TrialSettings = { trial_warning_hours?: number; trial_auto_warn?: boolean; trial_intro?: string; trial_summary?: string; trial_judges?: string; trial_clerk?: string; trial_hours?: number; trial_limit?: number; trial_cooldown?: number; trial_prompt?: string }

export interface GroupPlugin extends TrialSettings {
  admin_ids?: string[]
  global_enabled?: boolean
  group?: string
  order?: number
  id: string
  name: string
  description: string
  enabled: boolean
  version: string
  capability: string
  assistant_name?: string | null
  intro_reply?: string | null
  history_count?: number
  max_chars?: number
  fields?: { key: 'assistant_name' | 'intro_reply' | 'history_count' | 'max_chars' | keyof TrialSettings; max?: number; label: string; type: 'input' | 'textarea' | 'number' | 'switch';
    max_length: number; placeholder?: string; description?: string }[]
}

interface Delivery {
  id: number
  group_id: string
  message_id: string
  handler: string
  status: string
  task: string | null
  error: string | null
  created_at: string
}

export interface ReaderStatus {
  enabled: boolean
  interval_seconds: number
  running: boolean
  error: string | null
  last_success_at: string | null
  mock_enabled: boolean
}

export class ApiRequestError extends Error {
  readonly requestId: string | undefined
  readonly status: number

  constructor(detail: string, requestId: string | undefined, status: number) {
    super(detail)
    this.requestId = requestId
    this.status = status
  }
}

export function requestIdOf(cause: unknown): string | undefined {
  return cause instanceof ApiRequestError ? cause.requestId : undefined
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  })
  if (!response.ok) {
    let detail = `${response.status} ${response.statusText}`
    try {
      const body = (await response.json()) as { detail?: string }
      if (typeof body.detail === 'string' && body.detail) detail = body.detail
    } catch {
      detail = `${detail}（响应不是 JSON）`
    }
    throw new ApiRequestError(detail, response.headers.get('X-Request-ID') || undefined, response.status)
  }
  return (await response.json()) as T
}

interface SenderJobResult {
  trial_resumable?: boolean
  reports?: ('pdf' | 'trial-html')[]
  trigger_text?: string
  status: string
  steps: string[]
  step_times_ms?: (number | null)[]
  items: string[]
  screens?: number[]
}

export interface SenderHistoryItem {
  id: string
  source: string
  created_ms: number | null
  target: { name: string }
  status: string
}

export const api = {
  ownMoments: (accountRef: string, cursor: string | null, signal: AbortSignal, date?: string) => {
    const query = new URLSearchParams({ account_ref: accountRef, limit: '200' })
    if (cursor) query.set('cursor', cursor)
    else if (date) query.set('date', date)
    return request<MomentPage>(`/reader/moments?${query}`, { signal, cache: 'no-store' })
  },
  workspaceLocation: (signal: AbortSignal) =>
    request<{ repository_path: string; server_path: string }>('/workspace/location', { signal, cache: 'no-store' }),
  runtimeLogs: (query: URLSearchParams, signal: AbortSignal) =>
    request<RuntimeLogPage>('/runtime-logs?' + query.toString(), { signal, cache: 'no-store' }),
  runtimeLog: (id: string, signal: AbortSignal) =>
    request<RuntimeLogDetail>('/runtime-logs/' + encodeURIComponent(id), { signal, cache: 'no-store' }),
  runtimeLogUrl: (id: string) => BASE.replace(/\/$/, '') + '/runtime-logs/' + encodeURIComponent(id),
  aiChatRoutes: (groupId: string) => request<AiChatRoute[]>(`/reader/monitored-groups/${encodeURIComponent(groupId)}/plugins/ai_chat/routes`),
  saveAiChatRoute: (groupId: string, route: AiChatRoute) => request<AiChatRoute[]>(
    `/reader/monitored-groups/${encodeURIComponent(groupId)}/plugins/ai_chat/routes/${encodeURIComponent(route.id)}`, {
      method: 'PUT', body: JSON.stringify({
        base_url: route.base_url, timeout_seconds: route.timeout_seconds, model: route.model,
        prefixes: route.prefixes, strip_prefixes: route.strip_prefixes,
      }),
    },
  ),
  trialPreviewStatus: (groupId: string) =>
    request<{ status: string; steps: string[]; url?: string }>(`/reader/trial-preview/status?group_id=${encodeURIComponent(groupId)}`),
  generateTrialPreview: (groupId: string) =>
    request<{ status: string; steps: string[]; url?: string }>(`/reader/trial-preview?group_id=${encodeURIComponent(groupId)}`, { method: 'POST' }),
  trialRequestPreview: (groupId: string) =>
    request<{ text: string }>(`/reader/trial-request-preview?group_id=${encodeURIComponent(groupId)}`),
  trialAi: () => request<GlobalAiSettings & { api_key: string }>('/reader/trial-ai'),
  saveTrialAi: (settings: Omit<GlobalAiSettings, 'has_api_key'> & { api_key: string }) =>
    request<GlobalAiSettings & { api_key: string }>('/reader/trial-ai', { method: 'PUT', body: JSON.stringify(settings) }),
  robotContacts: (q: string) => request<{ id: string; nickname: string; remark: string }[]>(
    `/reader/robot-contacts?${new URLSearchParams({ q })}`),
  robotAccount: () => request<{ wxid: string }>('/reader/robot-account'),
  saveRobotAccount: (wxid: string) => request<{ wxid: string }>('/reader/robot-account', {
    method: 'PUT', body: JSON.stringify({ wxid }),
  }),
  globalAi: () => request<GlobalAiSettings>('/reader/global-ai'),
  saveGlobalAi: (settings: Omit<GlobalAiSettings, 'has_api_key'> & { api_key: string }) =>
    request<GlobalAiSettings>('/reader/global-ai', { method: 'PUT', body: JSON.stringify(settings) }),
  senderHistory: (offset = 0) => request<SenderHistoryItem[]>(`/sender/history?offset=${offset}`),
  senderHistoryScreen: (id: string, step: number) => `${BASE}/sender/history/${id}/screens/${step}`,
  async senderScreen() {
    const response = await fetch(`${BASE}/sender/screen`, { cache: 'no-store' })
    if (!response.ok) {
      const body = await response.json().catch(() => ({}))
      throw new Error(body.detail || '获取手机截图失败')
    }
    return response.blob()
  },
  uploadSenderAsset: (id: string, file: File) =>
    request(`/sender/assets/${id}?filename=${encodeURIComponent(file.name)}`, { method: 'PUT', body: file }),
  submitSenderJob: (payload: unknown) =>
    request<SenderJobResult>('/sender/jobs', { method: 'POST', body: JSON.stringify(payload) }),
  senderHealth: () => request<Record<string, { status: "ready" | "unknown" | "failed"; detail: string }>>("/sender/health"),
  prepareSenderDevice: () => request<{ ready: boolean }>('/sender/prepare-device', { method: 'POST', body: JSON.stringify({ confirm: true }) }),
  senderJob: (id: string) => request<SenderJobResult>(`/sender/jobs/${id}`),
  senderHistoryAi: (id: string) => request<SenderAiLog[]>(`/sender/history/${id}/ai`),
  senderHistoryTrialHtml: (id: string) => `${BASE}/sender/history/${id}/trial-html`,
  senderHistoryPdf: (id: string) => `${BASE}/sender/history/${id}/pdf`,
  retrySenderJob: (id: string) =>
    request<{ request_id: string }>(`/sender/history/${id}/retry`, { method: 'POST' }),
  senderProgress: () => request<{ running: boolean; steps: string[] }>('/sender/progress'),
  senderStatus: () => request<{ connected: boolean }>('/sender/status', { signal: AbortSignal.timeout(8000) }),
  restartAdb: () => request<{ connected: boolean }>('/sender/adb/restart', { method: 'POST' }),
  pairWireless: (address: string, code: string) =>
    request<WirelessStatus>('/sender/adb/pair', { method: 'POST', body: JSON.stringify({ address, code }) }),
  createWirelessQr: () =>
    request<{ id: string; image: string; expires_in: number }>('/sender/adb/qr', {
      method: 'POST', signal: AbortSignal.timeout(8000),
    }),
  pollWirelessQr: (id: string, signal: AbortSignal) =>
    request<({ status: 'waiting' } | ({ status: 'paired' } & WirelessStatus))>(
      `/sender/adb/qr/${encodeURIComponent(id)}/poll`, { method: 'POST', signal },
    ),
  connectWireless: (address: string) =>
    request<WirelessStatus>('/sender/adb/connect', { method: 'POST', body: JSON.stringify({ address }) }),
  sendFromConsole: (payload: SendPayload) =>
    request<SendResult>('/sender/send', { method: 'POST', body: JSON.stringify(payload) }),
  pluginCatalog: () => request<(Omit<GroupPlugin, 'enabled'> & { default_enabled: boolean })[]>('/reader/plugins'),
  savePluginDefaults: (pluginId: string, settings: { global_enabled: boolean; enabled: boolean;
    assistant_name?: string | null; intro_reply?: string | null; history_count?: number; max_chars?: number }) =>
    request<Omit<GroupPlugin, 'enabled'> & { default_enabled: boolean }>(`/reader/plugins/${encodeURIComponent(pluginId)}`, {
      method: 'PUT', body: JSON.stringify(settings),
    }),
  conversationDetails: (session_id: string, account_ref?: string) =>
    request<ConversationDetails>(`/reader/history/details?${new URLSearchParams({ session_id, ...(account_ref ? { account_ref } : {}) })}`),
  groupPlugins: (groupId: string) =>
    request<GroupPlugin[]>(`/reader/monitored-groups/${encodeURIComponent(groupId)}/plugins`),
  userPlugins: (group_id: string, account_ref: string) =>
    request<{ items: UserPlugin[]; directory: string; issues: { directory: string; error: string }[] }>(
      `/reader/user-plugins?${new URLSearchParams({ group_id, account_ref })}`),
  saveUserPlugin: (group_id: string, account_ref: string, plugin: UserPlugin) =>
    request<{ enabled: boolean }>(`/reader/user-plugins/${plugin.id}?${new URLSearchParams({ group_id, account_ref })}`, {
      method: 'PUT', body: JSON.stringify({ enabled: plugin.enabled, settings: plugin.settings }),
    }),
  previewUserPlugin: (group_id: string, account_ref: string, pluginId: string, text: string, preview_id: string) =>
    request<UserPluginPreview>(`/reader/user-plugins/${pluginId}/preview?${new URLSearchParams({ group_id })}`, {
      method: 'POST', body: JSON.stringify({ account_ref, text, preview_id }),
    }),
  groupMembers: (groupId: string, accountRef?: string) => request<{ id: string; name: string; group_nickname: string; original_name?: string; remark?: string; wechat_id?: string; avatar_url?: string }[]>(
    `/reader/monitored-groups/${encodeURIComponent(groupId)}/members${accountRef ? '?' + new URLSearchParams({ account_ref: accountRef }) : ''}`),
  saveGroupPlugin: (groupId: string, pluginId: string, enabled: boolean, assistant_name?: string | null, intro_reply?: string | null, history_count?: number, max_chars?: number, admin_ids?: string[], trial?: TrialSettings) =>
    request<GroupPlugin>(`/reader/monitored-groups/${encodeURIComponent(groupId)}/plugins/${encodeURIComponent(pluginId)}`, {
      method: 'PUT', body: JSON.stringify({ enabled, assistant_name, intro_reply, history_count, max_chars, admin_ids, ...trial }),
    }),
  monitoredGroups: () => request<MonitoredGroup[]>('/reader/monitored-groups'),
  deleteMonitoredGroup: (id: string) =>
    request<{ ok: boolean }>(`/reader/monitored-groups/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  saveMonitoredGroup: (group: MonitoredGroup) =>
    request<MonitoredGroup>('/reader/monitored-groups', { method: 'PUT', body: JSON.stringify(group) }),
  monitorGroups: (q: string) =>
    request<{ items: { sessionId: string; displayName: string; original_name: string; remark: string }[]; hasMore: boolean }>(
      `/reader/groups?${new URLSearchParams({ q })}`,
    ),
  conversations: (q: string, kind: string, offset: number, account_ref?: string, view?: 'desktop' | ConversationFolder) =>
    request<{ items: Conversation[]; has_more: boolean }>(
      `/reader/history/conversations?${new URLSearchParams({ q, kind, offset: String(offset), ...(account_ref ? { account_ref } : {}), ...(view ? { view } : {}) })}`,
    ),
  conversationMessages: (session_id: string, offset: number, query?: HistoryQuery, limit = 200) => {
    const params = new URLSearchParams({ session_id, offset: String(offset), limit: String(limit) })
    if (query) for (const [key, value] of Object.entries(query)) {
      if (value != null && value !== '') params.set(key, String(value))
    }
    return request<{ items: HistoryMessage[]; has_more: boolean; warnings?: string[]; account_ref: string; next_cursor?: string }>(
      `/reader/history/messages?${params}`,
    )
  },
  localReaderAccounts: () =>
    request<LocalReaderAccounts>('/reader/local-accounts'),
  refreshLocalReaderAccounts: () =>
    request<LocalReaderAccounts>('/reader/local-accounts/refresh', { method: 'POST' }),
  checkLocalReaderAccount: () =>
    request<{ account: string; database_path: string; readable: boolean; warnings: string[] }>('/reader/local-account/check'),
  refreshLocalReaderKeys: (force = false) =>
    request<LocalKeyRefresh>(`/reader/local-keys/refresh?force=${force}`, { method: 'POST' }),
  selectLocalReaderAccount: ({ account, database_path }: LocalReaderAccount) =>
    request<LocalReaderAccount>('/reader/local-account', { method: 'PUT', body: JSON.stringify({ account, database_path }) }),
  importLocalReaderAccount: (account: string, database_path: string, key_manifest_path: string) =>
    request<LocalReaderAccount>('/reader/local-account', {
      method: 'PUT',
      body: JSON.stringify({ account, database_path, key_manifest_path }),
    }),
  recentReaderMessages: (limit: number) =>
    request<{ account: string; database_path?: string; items: RecentReaderMessage[]; warnings?: string[] }>(`/reader/recent?limit=${limit}`),
  submitMockMessage: (group_id: string, text: string) =>
    request<{ status: string }>('/reader/mock/messages', {
      method: 'POST',
      body: JSON.stringify({
        group_id, text, messageId: crypto.randomUUID(), timestampMs: Date.now(),
        direction: 'in', kind: 'text', sender: { username: 'mock-member' },
      }),
    }),
  readerStatus: () => request<ReaderStatus>('/reader/status'),
  setReaderStatus: (enabled: boolean, interval_seconds?: number) =>
    request<ReaderStatus>('/reader/status', { method: 'PUT', body: JSON.stringify({ enabled, interval_seconds }) }),
  readerRules: () => request<{ items: KeywordRule[]; handlers: string[] }>('/reader/rules'),
  deleteReaderRule: (group_id: string, keyword: string) =>
    request<{ ok: boolean }>(`/reader/rules?${new URLSearchParams({ group_id, keyword })}`, { method: 'DELETE' }),
  saveReaderRule: (rule: KeywordRule) =>
    request<KeywordRule>('/reader/rules', { method: 'PUT', body: JSON.stringify(rule) }),
  previewReaderRule: (rule: KeywordRule, text: string) =>
    request<{ matched: boolean; handler: string; reply: unknown }>('/reader/rules/preview', {
      method: 'POST', body: JSON.stringify({ rule, text }),
    }),
  readerDeliveries: () => request<{ items: Delivery[] }>('/reader/deliveries'),
  retryReaderDelivery: (id: number) =>
    request<{ status: string }>(`/reader/deliveries/${id}/retry`, { method: 'POST', body: '{}' }),
  devices: () => request<DevicesResponse>('/devices'),
  getConfig: () => request<AppConfig>('/config'),
  patchConfig: (patch: ConfigPatch) =>
    request<{ ok: boolean; config: AppConfig }>('/config', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  send: (payload: SendPayload) =>
    request<SendResult>('/send', { method: 'POST', body: JSON.stringify(payload) }),
}
