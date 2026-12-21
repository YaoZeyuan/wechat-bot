<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { List as ArcoList } from '@arco-design/web-vue'
import { api, readerImageUrl, requestIdOf, type Conversation, type ConversationDetails, type ConversationFolder, type ForwardedRecord, type HistoryMessage, type HistoryQuery, type LocalReaderAccount, type MonitoredGroup } from './api'
import { clearHistoryWorkspace, readHistoryWorkspace, saveHistoryWorkspace, type FolderPage, type HistoryWorkspaceSnapshot, type TimelinePosition } from './historyWorkspaceState'
import { refreshReaderContext } from './readerContext'
import AccountPush from './AccountPush.vue'
import ConversationRow from './ConversationRow.vue'
import HistoryMessageBody from './HistoryMessageBody.vue'
import ChatImageViewer from './ChatImageViewer.vue'
import ForwardedViewer from './ForwardedViewer.vue'
import ChatHistoryHelp from './ChatHistoryHelp.vue'
import { displayNickname, isSystemMessage as isNotice, withReaderDirection } from './messageTypes'
import ConsoleIcon from './ConsoleIcon.vue'
import WorkspaceAvatar from './WorkspaceAvatar.vue'
import WorkspaceExport from './WorkspaceExport.vue'
import WorkspaceExportTasks from './WorkspaceExportTasks.vue'
import WorkspaceCsvExport from './WorkspaceCsvExport.vue'
import TroubleshootingLink from './TroubleshootingLink.vue'

const route = useRoute()
const router = useRouter()
const CHAT_PAGE_SIZE = 200
const PREFETCH_REMAINING_MESSAGES = 50
const virtualTimeline = { height: '100%', itemKey: 'key', fixedSize: false, estimatedSize: 80, buffer: 24 }
const activeAccount = ref<LocalReaderAccount | null>(null)
const accountBusy = ref(true)
const accountError = ref('')
const canRead = computed(() => !!activeAccount.value?.keys_available && !accountError.value)
const filters = [
  { key: 'all', label: '全部' }, { key: 'private', label: '联系人' }, { key: 'group', label: '群聊' },
]
const query = ref('')
const kind = ref('all')
const conversations = ref<Conversation[]>([])
const folderTitles = { folded: '折叠的聊天', official: '我关注的公众号', service: '我关注的服务号' }
const folder = ref<FolderPage>()
const folderList = ref<HTMLElement>()
const accountChat = computed(() => folder.value?.view === 'service' || folder.value?.view === 'official')
const backLabel = computed(() => folder.value ? '返回' + folderTitles[folder.value.view] : '返回会话列表')
const selected = ref<Conversation>()
const messages = ref<HistoryMessage[]>([])
const timeline = ref<HTMLElement>()
const timelineList = ref<{ scrollIntoView(options: { key: string; align: 'top' | 'bottom' }): void }>()
const conversationList = ref<HTMLElement>()
const chatPanel = ref<HTMLElement>()
const moreConversations = ref(false)
const moreMessages = ref(false)
const listBusy = ref(false)
const messagesBusy = ref(false)
const openingSession = ref(false)
const listError = ref('')
const messageError = ref('')
const errorRequests = ref<Partial<Record<'account' | 'list' | 'message' | 'robot' | 'members' | 'details', string>>>({})
const messageWarnings = ref<string[]>([])
const restoredHistory = ref(false)
const ordered = computed(() => [...messages.value].reverse().map(message => withReaderDirection(message, activeAccount.value)))
const openImageId = ref<string>()
// The virtual list can recycle a row while the user is reading its forwarded conversation.
const openRecord = ref<ForwardedRecord>()
const chatImages = computed(() => ordered.value.filter(message => message.image?.url && !message.emoji))
const openImageIndex = computed(() => chatImages.value.findIndex(message => message.messageId === openImageId.value))
const openImageUrl = computed(() => {
  const url = chatImages.value[openImageIndex.value]?.image?.url
  return url ? readerImageUrl(url) : ''
})

function stepChatImage(step: -1 | 1) {
  const image = chatImages.value[openImageIndex.value + step]
  if (openImageIndex.value >= 0 && image) openImageId.value = image.messageId
}

const timelineItems = computed(() => {
  const items = ordered.value.map<{ key: string; message: HistoryMessage | null; index: number }>(
    (message, index) => ({ key: message.messageId, message, index }),
  )
  if (items.length && moreMessages.value) items.unshift({ key: '#older', message: null, index: -1 })
  return items
})
const isFiltered = computed(() => !!route.query.q || kind.value !== 'all')
let disposed = false
let ready = false
let accountKey = ''
let listVersion = 0
let messageVersion = 0
let navigationVersion = 0
let accountVersion = 0
let conversationOffset = 0
let messageOffset = 0
let messageCursor: string | undefined
let appliedQuery = ''
let messageAccountRef = ''
let retryMessagesAppend = false
let followLatest = false
let lastTimelineTop = 0
let positioningTimeline = false
let timelineSizeObserver: ResizeObserver | undefined
const accountReference = computed(() => activeAccount.value?.account_ref || '')
const filterMember = ref('')
const filterStart = ref('')
const filterEnd = ref('')
const filtersOpen = ref(false)
const filterToggle = ref<HTMLButtonElement>()
const filterError = ref('')
const messageFilter = ref<Omit<HistoryQuery, 'account_ref' | 'cursor'>>({})
const filterDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' })
const appliedFilterLabel = computed(() => {
  const { member_id, start_ms, end_ms } = messageFilter.value
  return [start_ms != null && `自 ${filterDay.format(start_ms)}`, end_ms != null && `至 ${filterDay.format(end_ms - 1)}`,
    member_id && `发言者 ${member_id}`].filter(Boolean).join(' · ')
})

function filterDate(value: string, end = false) {
  if (!value) return undefined
  return Date.parse(value + 'T00:00:00+08:00') + (end ? 86400000 : 0)
}

function clearMessageFilter() {
  filterMember.value = filterStart.value = filterEnd.value = ''
  filterError.value = ''
  messageFilter.value = {}
}

function closeFilters() {
  filtersOpen.value = false
  void nextTick(() => filterToggle.value?.focus())
}

function applyMessageFilter() {
  if (!selected.value || !accountReference.value) return
  if (filterStart.value && filterEnd.value && filterStart.value > filterEnd.value) {
    filterError.value = '结束日期不能早于开始日期。'
    filtersOpen.value = true
    return
  }
  filterError.value = ''
  messageFilter.value = { member_id: filterMember.value.trim() || undefined,
    start_ms: filterDate(filterStart.value), end_ms: filterDate(filterEnd.value, true) }
  closeFilters()
  void openConversation(selected.value)
}

function resetMessageFilter() {
  clearMessageFilter()
  closeFilters()
  if (selected.value) void openConversation(selected.value)
}

function timelineViewport() {
  return timeline.value?.querySelector<HTMLElement>('.arco-list-content.arco-list-virtual') ?? undefined
}

function atLatest(element = timelineViewport()) {
  return !!element && element.scrollHeight - element.clientHeight - element.scrollTop <= 2
}

function setTimelineTop(element: HTMLElement, top: number) {
  element.scrollTop = top
  lastTimelineTop = element.scrollTop
}

watch(timelineList, () => {
  timelineSizeObserver?.disconnect()
  const element = timelineViewport()
  const content = element?.firstElementChild
  if (!element || !content) return
  // The virtual spacer can grow after Arco settles its scroll range or measures media.
  timelineSizeObserver = new ResizeObserver(() => {
    if (followLatest && !positioningTimeline && element === timelineViewport()) {
      setTimelineTop(element, element.scrollHeight)
    }
  })
  timelineSizeObserver.observe(content, { box: 'border-box' })
}, { flush: 'post' })

function firstVisibleMessage(element: HTMLElement) {
  const top = element.getBoundingClientRect().top + element.clientTop
  for (const row of element.querySelectorAll<HTMLElement>('[data-message-id]')) {
    const rect = row.getBoundingClientRect()
    if (rect.bottom > top && rect.top < top + element.clientHeight && row.dataset.messageId) {
      return { messageId: row.dataset.messageId, index: Number(row.dataset.messageIndex), offset: rect.top - top }
    }
  }
}

async function restoreTimelinePosition(position: TimelinePosition, version: number) {
  const element = timelineViewport()
  const key = position === 'latest' ? ordered.value.at(-1)?.messageId : position.messageId
  if (!element || !key) return
  const isCurrent = () => !disposed && version === messageVersion && element === timelineViewport()
  const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
  element.tabIndex = 0
  positioningTimeline = true
  try {
    const seek = async () => {
      timelineList.value?.scrollIntoView({ key, align: position === 'latest' ? 'bottom' : 'top' })
      await nextTick()
      await nextFrame()
    }
    // Arco may clamp the first seek against the old spacer before the new scroll extent is applied.
    await seek()
    if (!isCurrent()) return
    if (position === 'latest') {
      setTimelineTop(element, element.scrollHeight)
      return
    }
    const anchorOffset = () => {
      const row = [...element.querySelectorAll<HTMLElement>('[data-message-id]')].find(item => item.dataset.messageId === key)
      if (!row) return
      const offset = row.getBoundingClientRect().top - element.getBoundingClientRect().top - element.clientTop
      if (Math.abs(offset) <= element.clientHeight + Math.abs(position.offset)) return offset
    }
    const isAligned = () => {
      const visible = firstVisibleMessage(element)
      return visible?.messageId === key && Math.abs(visible.offset - position.offset) <= 2
    }
    for (let attempt = 0; attempt < 4 && isCurrent(); attempt++) {
      const offset = anchorOffset()
      if (offset === undefined) await seek()
      else setTimelineTop(element, element.scrollTop + offset - position.offset)
      await nextFrame()
      if (!isCurrent()) return
      if (isAligned()) {
        await nextFrame()
        if (!isCurrent() || isAligned()) return
      }
    }
  } finally {
    if (version === messageVersion) positioningTimeline = false
  }
}

function onTimelineScroll() {
  const element = timelineViewport()
  if (!element) return
  const top = element.scrollTop
  const upward = top < lastTimelineTop - 1
  if (positioningTimeline) { lastTimelineTop = top; return }
  if (upward) followLatest = false
  else if (top > lastTimelineTop + 1 && atLatest(element)) followLatest = true
  lastTimelineTop = top
  if (upward) {
    const version = messageVersion
    // Wait for Arco's range and spacer correction before counting the visible rows.
    requestAnimationFrame(() => {
      if (version === messageVersion && element.scrollTop <= top + 1) prefetchOlderMessages()
    })
  }
}

function keepTimelineRange(event: Event) {
  // The keyed seek sets the window. Keep Arco from shifting it again for our pixel correction.
  if (positioningTimeline && event.target === timelineViewport()) event.stopPropagation()
}

function prefetchOlderMessages() {
  const element = timelineViewport()
  if (!element || !selected.value || disposed || positioningTimeline || messagesBusy.value || messageError.value || !moreMessages.value || !canRead.value) return
  const first = firstVisibleMessage(element)
  if (first && first.index < PREFETCH_REMAINING_MESSAGES) {
    void openConversation(selected.value, true)
  }
}

function onTimelineWheel(event: WheelEvent) {
  if (event.deltaY < 0) { followLatest = false; prefetchOlderMessages() }
  else if (event.deltaY > 0 && atLatest()) followLatest = true
}

function onTimelineKey(event: KeyboardEvent) {
  if (['ArrowUp', 'PageUp', 'Home'].includes(event.key) || (event.key === ' ' && event.shiftKey)) {
    followLatest = false
    prefetchOlderMessages()
  }
  else if (['ArrowDown', 'PageDown', 'End', ' '].includes(event.key) && atLatest()) followLatest = true
}

function onTimelineTouchMove() { followLatest = false }

async function onTimelineMediaLoad() {
  const version = messageVersion
  await nextTick()
  const element = timelineViewport()
  if (!element || disposed || version !== messageVersion || !followLatest || positioningTimeline) return
  setTimelineTop(element, element.scrollHeight)
}

function routeState() {
  const view = route.query.folder
  return {
    query: typeof route.query.q === 'string' ? route.query.q.slice(0, 100).trim() : '',
    kind: filters.some(item => item.key === route.query.kind) ? String(route.query.kind) : 'all',
    session: typeof route.query.session === 'string' ? route.query.session : '',
    folder: typeof view === 'string' && Object.hasOwn(folderTitles, view) ? view as ConversationFolder : undefined,
  }
}

function historyQuery(session = selected.value?.id, search = query.value.trim(), filter = kind.value, view = folder.value?.view) {
  return { session: session || undefined, q: search || undefined, kind: filter === 'all' ? undefined : filter, folder: view }
}

async function applySearch() {
  const target = historyQuery()
  if (routeState().query === query.value.trim() && routeState().kind === kind.value) {
    await loadConversations()
  } else {
    await router.push({ path: '/history', query: target })
  }
}

async function chooseFilter(value: string) {
  if (kind.value === value) return
  await router.push({ path: '/history', query: historyQuery(selected.value?.id, query.value.trim(), value) })
}

async function clearFilters() {
  query.value = ''
  await router.push({ path: '/history', query: historyQuery(selected.value?.id, '', 'all') })
}

async function chooseConversation(conversation: Conversation, inside?: ConversationFolder) {
  const target = { ...historyQuery(conversation.folder ? '' : conversation.id, appliedQuery), folder: conversation.folder ?? inside }
  await router.push({ path: '/history', query: target })
  await nextTick()
  if (chatPanel.value && (inside || window.matchMedia('(max-width: 760px)').matches)) chatPanel.value.focus({ preventScroll: true })
}

async function backToList() {
  const { session, folder: view } = routeState()
  const inside = session && view
  await router.push({ path: '/history', query: { ...historyQuery('', appliedQuery), folder: inside || undefined } })
  await nextTick()
  const list = inside ? folderList.value : conversationList.value
  if (!list) return
  const row = [...list.querySelectorAll<HTMLButtonElement>('.conversation')].find(item =>
    session ? item.dataset.session === session : item.dataset.folder === view)
  if (row) row.focus({ preventScroll: true })
  else if (inside) chatPanel.value?.focus()
  else document.getElementById('session-search')?.focus()
}

function date(value: number) {
  return value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : ''
}

const clockFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })

function startsDay(index: number) {
  const current = ordered.value[index].timestampMs
  return current && (!index || new Date(current).toDateString() !== new Date(ordered.value[index - 1].timestampMs).toDateString())
}

function messageAuthor(message: HistoryMessage) {
  if (isNotice(message)) return '系统消息'
  if (withReaderDirection(message, activeAccount.value).direction === 'out') return '我'
  const nickname = message.sender.display_name || (selected.value?.kind === 'private' ? selected.value.name : '')
  return displayNickname(nickname) || message.sender.username || '未知发送者'
}

function senderAvatar(message: HistoryMessage) {
  return message.sender.avatar_url || (message.direction === 'out' ? activeAccount.value?.avatar_url
    : selected.value?.kind === 'private' ? selected.value.avatar_url : undefined) || undefined
}

function avatarTone(name: string) {
  return 'tone-' + (Array.from(name).reduce((sum, letter) => sum + letter.codePointAt(0)!, 0) % 5)
}

async function loadConversations(append = false) {
  if (!canRead.value || (append && listBusy.value)) return
  const version = ++listVersion
  listBusy.value = true
  listError.value = ''
  if (!append) {
    appliedQuery = query.value.trim()
    conversations.value = []
    conversationOffset = 0
    moreConversations.value = false
  }
  try {
    const view = !appliedQuery && kind.value === 'all' ? 'desktop' : undefined
    const result = await api.conversations(appliedQuery, kind.value, conversationOffset, accountReference.value, view)
    if (disposed || version !== listVersion) return
    const known = new Set(conversations.value.map(item => item.id))
    conversations.value.push(...result.items.filter(item => !known.has(item.id)))
    conversationOffset += result.items.length
    moreConversations.value = result.has_more
  } catch (error) {
    if (!disposed && version === listVersion) {
      listError.value = (error as Error).message
      errorRequests.value.list = requestIdOf(error)
    }
  } finally {
    if (!disposed && version === listVersion) listBusy.value = false
  }
}

async function loadFolder(view: ConversationFolder, append = false) {
  if (!canRead.value) return
  if (!append) folder.value = { view, items: [], offset: 0, more: false, scrollTop: 0, busy: false }
  const page = folder.value
  if (!page || page.view !== view || page.busy) return
  page.busy = true
  page.error = undefined
  try {
    const result = await api.conversations('', 'all', page.offset, accountReference.value, view)
    if (disposed || page !== folder.value) return
    const known = new Set(page.items.map(item => item.id))
    page.items.push(...result.items.filter(item => !known.has(item.id)))
    page.offset += result.items.length
    page.more = result.has_more
  } catch (error) {
    if (disposed || page !== folder.value) return
    page.error = (error as Error).message
    page.requestId = requestIdOf(error)
  } finally {
    if (!disposed && page === folder.value) page.busy = false
  }
}

function rememberFolderScroll() {
  if (folder.value && folderList.value && !routeState().session) folder.value.scrollTop = folderList.value.scrollTop
}

function invalidateDialogs() {
  detailsVersion++
  membersVersion++
  detailsVisible.value = membersVisible.value = false
  details.value = undefined
  memberList.value = []
  exportTarget.value = undefined
  taskDialog.value = undefined
  openImageId.value = undefined
  openRecord.value = undefined
}

async function openConversation(conversation: Conversation, append = false) {
  if (!canRead.value || (append && messagesBusy.value)) return
  const version = ++messageVersion
  selected.value = conversation
  messagesBusy.value = true
  messageError.value = ''
  retryMessagesAppend = append
  positioningTimeline = false
  // Older-message paging and restored history retain the reading position.
  // Only a fresh open/refresh follows images that finish loading afterward.
  followLatest = false
  if (!append) {
    invalidateDialogs()
    if (conversation.kind === 'group') void loadRobotGroups()
    messages.value = []
    messageWarnings.value = []
    messageOffset = 0
    messageCursor = undefined
    moreMessages.value = false
    restoredHistory.value = false
  }
  try {
    const query = accountReference.value && (!append || messageCursor)
      ? { account_ref: accountReference.value, ...messageFilter.value, cursor: messageCursor } : undefined
    const result = await api.conversationMessages(conversation.id, messageOffset, query, CHAT_PAGE_SIZE)
    if (disposed || version !== messageVersion) return
    if (messageAccountRef && result.account_ref !== messageAccountRef) {
      invalidateDialogs()
      clearHistoryWorkspace()
      messages.value = []
      conversations.value = []
      folder.value = undefined
      moreMessages.value = moreConversations.value = false
      accountError.value = '读取账号已切换，请在「账号与读取」确认后重新进入。'
      errorRequests.value.account = undefined
      return
    }
    messageAccountRef = result.account_ref
    // Capture the current visible message after the request, including any in-flight scrolling.
    const element = timelineViewport()
    const anchor = append && element ? firstVisibleMessage(element) : undefined
    messageWarnings.value = [...new Set([...messageWarnings.value, ...(result.warnings ?? [])])]
    const seen = new Set(messages.value.map(message => message.messageId))
    messages.value.push(...result.items.filter(message => !seen.has(message.messageId)))
    messageOffset += result.items.length
    messageCursor = result.next_cursor
    moreMessages.value = result.has_more
    await nextTick()
    if (!disposed && version === messageVersion) {
      followLatest = !append
      if (anchor || !append) await restoreTimelinePosition(anchor || 'latest', version)
    }
  } catch (error) {
    if (!disposed && version === messageVersion) {
      messageError.value = (error as Error).message
      errorRequests.value.message = requestIdOf(error)
    }
  } finally {
    if (!disposed && version === messageVersion) messagesBusy.value = false
  }
}

function retryMessages() {
  if (selected.value) void openConversation(selected.value, retryMessagesAppend)
  else void syncRoute()
}

async function syncRoute() {
  if (!ready || !canRead.value || route.path !== '/history') return
  const version = ++navigationVersion
  const state = routeState()
  const listChanged = state.query !== appliedQuery || state.kind !== kind.value
  query.value = state.query
  kind.value = state.kind
  if (listChanged) void loadConversations()
  if (state.folder !== folder.value?.view) {
    if (state.folder) void loadFolder(state.folder)
    else folder.value = undefined
  }
  if (state.session === selected.value?.id) return
  messageVersion++
  positioningTimeline = false
  messagesBusy.value = false
  messages.value = []
  messageWarnings.value = []
  messageError.value = ''
  restoredHistory.value = false
  selected.value = undefined
  filtersOpen.value = false
  clearMessageFilter()
  invalidateDialogs()
  if (!state.session) {
    openingSession.value = false
    await nextTick()
    if (version === navigationVersion && folder.value && folderList.value) folderList.value.scrollTop = folder.value.scrollTop
    return
  }
  openingSession.value = true
  try {
    const existing = (folder.value?.items ?? conversations.value).find(item => !item.folder && item.id === state.session)
    const conversation = existing ?? { ...(await api.conversationDetails(state.session, accountReference.value || undefined)), timestamp_ms: 0 }
    if (disposed || version !== navigationVersion) return
    openingSession.value = false
    await openConversation(conversation)
  } catch (error) {
    if (!disposed && version === navigationVersion) {
      messageError.value = (error as Error).message
      errorRequests.value.message = requestIdOf(error)
    }
  } finally {
    if (!disposed && version === navigationVersion) openingSession.value = false
  }
}

watch(() => [route.path, route.query.session, route.query.folder, route.query.q, route.query.kind], () => void syncRoute())

const robotGroups = ref<MonitoredGroup[]>()
const robotBusy = ref(false)
const robotLoading = ref(false)
const robotError = ref('')
const configuredGroup = computed(() => robotGroups.value?.find(group => group.group_id === selected.value?.id))
let robotVersion = 0

async function loadRobotGroups() {
  const version = ++robotVersion
  robotLoading.value = true
  robotError.value = ''
  try {
    const groups = await api.monitoredGroups()
    if (!disposed && version === robotVersion) robotGroups.value = groups
  } catch (error) {
    if (!disposed && version === robotVersion) {
      robotGroups.value = undefined
      robotError.value = (error as Error).message
      errorRequests.value.robot = requestIdOf(error)
    }
  } finally {
    if (!disposed && version === robotVersion) robotLoading.value = false
  }
}

async function configureRobot() {
  const group = selected.value
  if (!group || group.kind !== 'group' || robotBusy.value || !robotGroups.value) return
  robotBusy.value = true
  robotError.value = ''
  try {
    if (!robotGroups.value.some(item => item.group_id === group.id)) {
      const saved = await api.saveMonitoredGroup({ group_id: group.id, name: group.name, enabled: false })
      if (disposed) return
      robotGroups.value = [...robotGroups.value, saved]
    }
    if (selected.value?.id === group.id) {
      await router.push({ path: '/group', query: { group: group.id, returnTo: route.fullPath } })
    }
  } catch (error) {
    if (!disposed) {
      robotError.value = (error as Error).message
      errorRequests.value.robot = requestIdOf(error)
    }
  } finally {
    if (!disposed) robotBusy.value = false
  }
}

type Member = Awaited<ReturnType<typeof api.groupMembers>>[number]
const memberList = ref<Member[]>([])
const memberDetail = ref<Member>()
const membersVisible = ref(false)
const membersBusy = ref(false)
const membersError = ref('')
const memberQuery = ref('')
let membersVersion = 0
const filteredMembers = computed(() => memberList.value.filter(member =>
  [member.name, member.id, member.original_name, member.remark, member.wechat_id, member.group_nickname].some(
    value => value?.toLowerCase().includes(memberQuery.value.trim().toLowerCase()))))

function openSender(message: HistoryMessage) {
  const sender = message.sender
  if (!sender.username) return
  membersVersion++
  membersBusy.value = false
  membersError.value = ''
  membersVisible.value = true
  memberDetail.value = { ...sender, id: sender.username, name: sender.display_name || sender.username,
    group_nickname: sender.group_nickname || '' }
}

function showMemberMessages(member: Member) {
  // Only combine this member with dates that are already applied.
  filterStart.value = messageFilter.value.start_ms == null ? '' : filterDay.format(messageFilter.value.start_ms)
  filterEnd.value = messageFilter.value.end_ms == null ? '' : filterDay.format(messageFilter.value.end_ms - 1)
  filterMember.value = member.id
  membersVisible.value = false
  applyMessageFilter()
}

async function showMembers(id: string) {
  const version = ++membersVersion
  membersVisible.value = true
  membersBusy.value = true
  membersError.value = ''
  memberQuery.value = ''
  memberDetail.value = undefined
  memberList.value = []
  try {
    const result = await api.groupMembers(id, accountReference.value || undefined)
    if (!disposed && version === membersVersion) memberList.value = result
  } catch (error) {
    if (!disposed && version === membersVersion) {
      membersError.value = (error as Error).message
      errorRequests.value.members = requestIdOf(error)
    }
  } finally {
    if (!disposed && version === membersVersion) membersBusy.value = false
  }
}

const detailsVisible = ref(false)
const details = ref<ConversationDetails>()
const detailsError = ref('')
let detailsVersion = 0

async function showDetails() {
  if (!selected.value) return
  const version = ++detailsVersion
  detailsVisible.value = true
  details.value = undefined
  detailsError.value = ''
  try {
    const result = await api.conversationDetails(selected.value.id, accountReference.value || undefined)
    if (!disposed && version === detailsVersion) details.value = result
  } catch (error) {
    if (!disposed && version === detailsVersion) {
      detailsError.value = (error as Error).message
      errorRequests.value.details = requestIdOf(error)
    }
  }
}

const exportTarget = ref<Conversation>()
const moreMenu = ref<HTMLDetailsElement>()
const listMenu = ref<HTMLDetailsElement>()
const taskDialog = ref<{ account: string; id?: string }>()

function closeMoreMenu(returnFocus = false, menu = moreMenu.value) {
  if (!menu?.open) return
  menu.open = false
  if (returnFocus) menu.querySelector('summary')?.focus()
}

function openExportTasks(id?: string) {
  if (!accountReference.value) return
  closeMoreMenu(true)
  closeMoreMenu(true, listMenu.value)
  taskDialog.value = { account: accountReference.value, id }
  exportTarget.value = undefined
}

function dismissOutside(target: EventTarget | null) {
  if (!(target instanceof Node)) return
  if (!moreMenu.value?.contains(target)) closeMoreMenu()
  if (listMenu.value && !listMenu.value.contains(target)) closeMoreMenu(false, listMenu.value)
}

async function restoreWorkspace(snapshot: HistoryWorkspaceSnapshot) {
  followLatest = false
  conversations.value = snapshot.conversations.slice()
  conversationOffset = snapshot.conversationOffset
  moreConversations.value = snapshot.moreConversations
  listError.value = snapshot.listError
  errorRequests.value.list = snapshot.listRequestId
  if (snapshot.folder && snapshot.folder.view === routeState().folder) {
    folder.value = { ...snapshot.folder, items: snapshot.folder.items.slice(), busy: false }
    if (snapshot.folder.busy) void loadFolder(snapshot.folder.view, !!snapshot.folder.items.length)
  }
  if (routeState().session === snapshot.selected?.id) {
    selected.value = snapshot.selected
    messages.value = snapshot.messages.slice()
    messageOffset = snapshot.messageOffset
    messageCursor = snapshot.messageCursor
    messageFilter.value = snapshot.messageFilter ?? {}
    filterMember.value = messageFilter.value.member_id || ''
    filterStart.value = messageFilter.value.start_ms == null ? '' : filterDay.format(messageFilter.value.start_ms)
    filterEnd.value = messageFilter.value.end_ms == null ? '' : filterDay.format(messageFilter.value.end_ms - 1)
    moreMessages.value = snapshot.moreMessages
    messageWarnings.value = snapshot.messageWarnings.slice()
    messageError.value = snapshot.messageError
    errorRequests.value.message = snapshot.messageRequestId
    retryMessagesAppend = snapshot.retryMessagesAppend
    messageAccountRef = snapshot.messageAccountRef
    restoredHistory.value = true
    if (selected.value?.kind === 'group') void loadRobotGroups()
  }
  await nextTick()
  if (disposed) return
  if (conversationList.value) conversationList.value.scrollTop = snapshot.listScrollTop
  if (selected.value && snapshot.timelinePosition) {
    followLatest = snapshot.timelinePosition === 'latest'
    await restoreTimelinePosition(snapshot.timelinePosition, messageVersion)
  }
}

async function initialize() {
  const version = ++accountVersion
  accountBusy.value = true
  accountError.value = ''
  errorRequests.value.account = undefined
  ready = false
  try {
    const accounts = await refreshReaderContext(true)
    if (disposed || version !== accountVersion) return
    activeAccount.value = accounts.selected
    if (!accounts.selected) {
      clearHistoryWorkspace()
      accountError.value = accounts.items.length ? '请先选择要读取的微信账号。' : '尚未发现本地账号，请先完成读取准备。'
      return
    }
    if (!accounts.selected.keys_available) {
      clearHistoryWorkspace()
      accountError.value = '所选账号尚未完成读取准备，请在「账号与读取」重试。'
      return
    }
    const nextKey = accounts.selected.account + '\0' + accounts.selected.database_path
    if (accountKey && accountKey !== nextKey) {
      clearHistoryWorkspace()
      conversations.value = []
      folder.value = undefined
      messages.value = []
      selected.value = undefined
      clearMessageFilter()
      messageAccountRef = ''
    }
    accountKey = nextKey
    const snapshot = readHistoryWorkspace(accountKey)
    if (!route.query.session && !route.query.q && !route.query.kind && !route.query.folder && snapshot) {
      await router.replace({ path: '/history', query: historyQuery(snapshot.selected?.id, snapshot.query, snapshot.kind, snapshot.folder?.view) })
      if (disposed || version !== accountVersion) return
    }
    const state = routeState()
    query.value = appliedQuery = state.query
    kind.value = state.kind
    accountBusy.value = false
    if (snapshot && state.query === snapshot.query && state.kind === snapshot.kind) {
      await restoreWorkspace(snapshot)
      if (snapshot.listPending) void loadConversations()
    } else {
      void loadConversations()
    }
    if (disposed || version !== accountVersion) return
    ready = true
    await syncRoute()
  } catch (error) {
    if (!disposed && version === accountVersion) {
      accountError.value = (error as Error).message
      errorRequests.value.account = requestIdOf(error)
    }
  } finally {
    if (!disposed && version === accountVersion) accountBusy.value = false
  }
}

onMounted(initialize)
onBeforeUnmount(() => {
  timelineSizeObserver?.disconnect()
  if (ready && accountKey && canRead.value) {
    const element = timelineViewport()
    saveHistoryWorkspace({
      accountKey, query: appliedQuery, kind: kind.value,
      conversations: conversations.value.slice(), conversationOffset, moreConversations: moreConversations.value,
      folder: folder.value && { ...folder.value, items: folder.value.items.slice() },
      listPending: listBusy.value,
      selected: messagesBusy.value ? undefined : selected.value,
      messages: messages.value.slice(), messageOffset, messageCursor, messageFilter: messageFilter.value, moreMessages: moreMessages.value,
      messageAccountRef, messageWarnings: messageWarnings.value.slice(), listError: listError.value,
      messageError: messageError.value, retryMessagesAppend, listScrollTop: conversationList.value?.scrollTop ?? 0,
      listRequestId: listError.value ? errorRequests.value.list : undefined,
      messageRequestId: messageError.value ? errorRequests.value.message : undefined,
      timelinePosition: element && (atLatest(element) ? 'latest' : firstVisibleMessage(element)),
    })
  }
  disposed = true
  ready = false
  listVersion++
  messageVersion++
  navigationVersion++
  accountVersion++
  membersVersion++
  detailsVersion++
  robotVersion++
})
</script>

<template>
  <main class="history-page" @pointerdown.capture="dismissOutside($event.target)">
    <div v-if="accountBusy" class="workspace-loading" role="status" aria-live="polite">
      <span class="loading-ring" aria-hidden="true"></span>
      <h2>正在确认读取账号</h2>
      <p>已有读取配置会自动复用。</p>
    </div>
    <section v-else-if="accountError" class="account-empty" role="alert">
      <span class="empty-symbol" aria-hidden="true">!</span>
      <h2>暂时无法打开聊天记录</h2>
      <p>{{ accountError }}</p>
      <div class="empty-actions">
        <RouterLink class="primary-link" to="/setup">前往账号与读取</RouterLink>
        <a-button @click="initialize">重试连接</a-button>
        <TroubleshootingLink area="reader-check" :detail="accountError" :request-id="errorRequests.account" />
      </div>
    </section>

    <div v-if="!accountBusy && canRead" class="workspace" :class="{ reading: routeState().session || folder }">
      <aside class="conversations" aria-label="会话列表">
        <div class="conversation-tools">
          <div class="list-heading">
            <div class="list-title"><h1>聊天记录</h1><ChatHistoryHelp /></div>
            <details v-if="accountReference && !selected" ref="listMenu" class="more-menu" @focusout="dismissOutside($event.relatedTarget)" @keydown.esc.prevent="closeMoreMenu(true, listMenu)">
              <summary class="tool-button" aria-label="更多列表操作" title="更多列表操作"><ConsoleIcon name="more" /></summary>
              <div class="more-items"><button type="button" @click="openExportTasks()">导出任务</button></div>
            </details>
          </div>
          <form class="search" role="search" @submit.prevent="applySearch">
            <button type="submit" aria-label="搜索会话" title="搜索会话"><ConsoleIcon name="search" /></button>
            <input id="session-search" v-model="query" type="search" aria-label="搜索联系人或群聊" placeholder="搜索联系人或群聊" maxlength="100" />
          </form>
          <div class="filters" aria-label="会话类型">
            <button v-for="filter in filters" :key="filter.key" type="button"
              :class="{ selected: kind === filter.key }" :aria-pressed="kind === filter.key"
              @click="chooseFilter(filter.key)">{{ filter.label }}</button>
          </div>
        </div>

        <div ref="conversationList" class="conversation-items">
          <div v-if="listError" class="inline-state error-state" role="alert">
            <strong>会话读取失败</strong>
            <p>{{ listError }}</p>
            <a-button size="small" @click="loadConversations(!!conversations.length)">重试</a-button>
            <TroubleshootingLink area="history-conversations" :detail="listError" :request-id="errorRequests.list" />
          </div>
          <div v-else-if="listBusy && !conversations.length" class="list-skeleton" role="status" aria-label="正在读取会话">
            <div v-for="n in 6" :key="n"><span></span><i></i></div>
          </div>
          <div v-else-if="!conversations.length" class="inline-state">
            <strong>{{ isFiltered ? '没有匹配的会话' : '还没有可读的会话' }}</strong>
            <p>{{ isFiltered ? '试试其他名称，或清空当前筛选。' : '确认账号有本地聊天记录后再刷新。' }}</p>
            <a-button v-if="isFiltered" size="small" @click="clearFilters">清空筛选</a-button>
            <a-button v-else size="small" @click="loadConversations()">刷新列表</a-button>
          </div>
          <ConversationRow v-for="conversation in conversations" :key="conversation.id" :conversation="conversation"
            :active="folder ? folder.view === conversation.folder : selected?.id === conversation.id"
            @click="chooseConversation(conversation)" />
          <a-button v-if="moreConversations" class="more-conversations" long :loading="listBusy"
            @click="loadConversations(true)">加载更多会话</a-button>
        </div>
        <footer v-if="accountReference" class="conversation-footer" aria-label="账号导出">
          <WorkspaceCsvExport :account-ref="accountReference" />
        </footer>
      </aside>

      <section ref="chatPanel" class="chat" :class="{ 'account-chat': accountChat }"
        :aria-label="folder && !routeState().session ? folderTitles[folder.view] : '消息时间线'" tabindex="-1">
        <div v-if="folder" v-show="!routeState().session" class="folder-panel">
          <header class="chat-header">
            <button class="tool-button" aria-label="返回会话列表" title="返回会话列表" @click="backToList"><ConsoleIcon name="back" /></button>
            <div class="chat-identity"><h2>{{ folderTitles[folder.view] }}</h2></div>
            <button class="tool-button" aria-label="刷新分类" title="刷新分类" :disabled="folder.busy" @click="loadFolder(folder.view)">
              <ConsoleIcon name="refresh" />
            </button>
          </header>
          <div ref="folderList" class="folder-items" :aria-busy="folder.busy" @scroll.passive="rememberFolderScroll">
            <ConversationRow v-for="conversation in folder.items" :key="conversation.id" :conversation="conversation"
              :inside="folder.view" @click="chooseConversation(conversation, folder.view)" />
            <div v-if="folder.error" class="inline-state error-state" role="alert">
              <strong>分类读取失败</strong>
              <p>{{ folder.error }}</p>
              <a-button size="small" @click="loadFolder(folder.view, !!folder.items.length)">重试</a-button>
              <TroubleshootingLink area="history-conversations" :detail="folder.error" :request-id="folder.requestId" />
            </div>
            <div v-else-if="folder.busy" class="inline-state" role="status">正在读取…</div>
            <div v-else-if="!folder.items.length" class="inline-state">暂无可读的会话</div>
            <a-button v-else-if="folder.more" class="more-conversations" long @click="loadFolder(folder.view, true)">加载更多会话</a-button>
          </div>
        </div>
        <template v-if="selected">
          <header class="chat-header">
            <button class="tool-button" :class="{ 'back-button': !folder }" :aria-label="backLabel" :title="backLabel" @click="backToList">
              <ConsoleIcon name="back" />
            </button>
            <div class="chat-identity">
              <h2 :title="displayNickname(selected.name)">{{ displayNickname(selected.name) }}</h2>
              <p v-if="!accountChat">{{ selected.kind === 'group' ? '群聊' : '联系人' }}
                <span v-if="selected.kind === 'group' && configuredGroup"> · 已配置机器人</span>
              </p>
            </div>
            <div class="chat-actions">
              <button class="tool-button" aria-label="刷新消息" title="刷新消息" :disabled="messagesBusy" @click="openConversation(selected)">
                <ConsoleIcon name="refresh" /><span class="tool-label">刷新</span>
              </button>
              <button v-if="accountReference" ref="filterToggle" class="tool-button filter-toggle" aria-controls="message-filters"
                :class="{ applied: appliedFilterLabel || filtersOpen }" :aria-label="appliedFilterLabel ? '消息筛选，已应用条件' : '筛选消息'"
                :title="appliedFilterLabel || '筛选消息'" :aria-expanded="filtersOpen" @click="filtersOpen = !filtersOpen">
                <ConsoleIcon name="filter" /><span class="tool-label">{{ appliedFilterLabel ? '已筛选' : '筛选' }}</span>
                <i v-if="appliedFilterLabel" aria-hidden="true"></i>
              </button>
              <details ref="moreMenu" class="more-menu" @focusout="dismissOutside($event.relatedTarget)" @keydown.esc.prevent="closeMoreMenu(true)">
                <summary class="tool-button" aria-label="更多会话操作" title="更多会话操作"><ConsoleIcon name="more" /></summary>
                <div class="more-items">
                  <button v-if="selected.kind === 'group'" @click="closeMoreMenu(true); showMembers(selected.id)">群成员</button>
                  <button v-if="selected.kind === 'group'" :disabled="!robotGroups || robotBusy || robotLoading"
                    @click="closeMoreMenu(true); configureRobot()">
                    {{ configuredGroup ? '群机器人' : '添加并配置群机器人' }}
                  </button>
                  <button @click="closeMoreMenu(true); showDetails()">会话详情</button>
                  <button @click="closeMoreMenu(true); exportTarget = selected">导出聊天记录</button>
                  <button v-if="accountReference" @click="openExportTasks()">导出任务</button>
                  <WorkspaceCsvExport v-if="selected.kind === 'group' && accountReference"
                    :account-ref="accountReference" :group-id="selected.id" />
                </div>
              </details>
            </div>
          </header>

          <form v-if="accountReference" v-show="filtersOpen" id="message-filters" class="message-filters" aria-label="定位消息" @submit.prevent="applyMessageFilter" @keydown.esc.prevent="closeFilters">
            <label>开始日期 <input v-model="filterStart" type="date" /></label>
            <label>结束日期 <input v-model="filterEnd" type="date" /></label>
            <label v-if="selected.kind === 'group'">发言者 ID <input v-model="filterMember" maxlength="256" placeholder="可从成员详情选择" /></label>
            <div class="filter-actions">
              <a-button html-type="submit" type="primary" size="small" :loading="messagesBusy">定位消息</a-button>
              <a-button size="small" type="text" @click="resetMessageFilter">清除条件</a-button>
            </div>
            <span v-if="filterError" class="filter-error" role="alert">{{ filterError }}</span>
          </form>

          <div class="chat-notices" aria-live="polite">
            <a-alert v-if="selected.kind === 'group' && robotError" type="error">
              群配置读取失败：{{ robotError }}
              <a-button type="text" size="small" @click="loadRobotGroups">重试</a-button>
              <TroubleshootingLink area="group-config" :detail="robotError" :request-id="errorRequests.robot" :session-id="selected.id" />
            </a-alert>
            <a-alert v-if="messageError" type="error">
              {{ messageError }} <a-button type="text" size="small" @click="retryMessages">重试读取</a-button>
              <TroubleshootingLink area="history-messages" :detail="messageError" :request-id="errorRequests.message" :session-id="selected.id" />
            </a-alert>
            <a-alert v-for="warning in messageWarnings" :key="warning" type="warning">{{ warning }}</a-alert>
          </div>

          <div ref="timeline" class="timeline" :aria-busy="messagesBusy" role="region" aria-label="聊天消息"
            @scroll.capture="keepTimelineRange" @wheel.passive="onTimelineWheel"
            @keydown="onTimelineKey" @touchmove.passive="onTimelineTouchMove"
            @load.capture="onTimelineMediaLoad" @error.capture="onTimelineMediaLoad">
            <div v-if="messagesBusy && !messages.length" class="message-placeholder" role="status">
              <span class="loading-ring" aria-hidden="true"></span><p>正在读取消息…</p>
            </div>
            <div v-else-if="!messages.length && !messageError" class="message-placeholder">
              <span class="empty-symbol"><ConsoleIcon :name="appliedFilterLabel ? 'filter' : 'chat'" /></span>
              <h3>{{ appliedFilterLabel ? '没有符合筛选条件的消息' : '此会话暂无本地消息' }}</h3>
              <a-button v-if="appliedFilterLabel" size="small" @click="resetMessageFilter">清除条件</a-button>
            </div>
            <ArcoList v-else-if="messages.length" :key="selected.id" ref="timelineList" class="timeline-list"
              :data="timelineItems" :bordered="false" :split="false"
              :scrollbar="false" :virtual-list-props="virtualTimeline" @scroll="onTimelineScroll">
              <template #item="{ item: { message, index } }">
                <div class="timeline-item">
                  <a-button v-if="!message" class="older" :loading="messagesBusy"
                    @click="openConversation(selected, true)">加载更早消息</a-button>
                  <AccountPush v-else-if="message.articles?.length" :message="message"
                    :data-message-id="message.messageId" :data-message-index="index" />
                  <template v-else>
                    <div v-if="startsDay(index)" class="day-marker"><time>{{ new Date(message.timestampMs).toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' }) }}</time></div>
                    <article class="message-row" :data-message-id="message.messageId" :data-message-index="index"
                      :class="{ outgoing: message.direction === 'out', notice: isNotice(message) }">
                      <template v-if="isNotice(message)">
                        <small class="notice-label">系统消息 <time v-if="message.timestampMs" :title="date(message.timestampMs)">· {{ clockFormat.format(message.timestampMs) }}</time></small>
                        <HistoryMessageBody :message="message" @forward="openRecord = $event" />
                      </template>
                      <template v-else>
                        <button v-if="message.sender.username" class="sender-avatar" type="button"
                          :aria-label="'查看' + messageAuthor(message) + '的详情'" @click="openSender(message)">
                          <WorkspaceAvatar :class="avatarTone(message.sender.username)" :name="messageAuthor(message)" :url="senderAvatar(message)" />
                        </button>
                        <WorkspaceAvatar v-else :class="avatarTone(messageAuthor(message))" :name="messageAuthor(message)" :url="senderAvatar(message)" />
                        <div class="message-content">
                          <small class="message-heading">
                            <button v-if="message.sender.username" class="sender-identity" type="button" @click="openSender(message)">{{ messageAuthor(message) }}</button>
                            <span v-else>{{ messageAuthor(message) }}</span>
                            <time v-if="message.timestampMs" :title="date(message.timestampMs)">{{ clockFormat.format(message.timestampMs) }}</time>
                          </small>
                          <HistoryMessageBody :message="message" zoomable @preview="openImageId = message.messageId" @forward="openRecord = $event" />
                        </div>
                      </template>
                    </article>
                  </template>
                </div>
              </template>
            </ArcoList>
          </div>
          <footer class="chat-footer">
            <span>已加载 {{ messages.length }} 条消息</span>
            <span v-if="restoredHistory">已恢复上次浏览位置</span>
          </footer>
        </template>
        <div v-else-if="!folder || routeState().session" class="empty-chat">
          <button v-if="routeState().session" class="tool-button back-button" :class="{ 'folder-back': folder }" @click="backToList">
            <ConsoleIcon name="back" />{{ backLabel }}
          </button>
          <template v-if="openingSession">
            <span class="loading-ring" aria-hidden="true"></span>
            <h2>正在打开会话</h2>
          </template>
          <template v-else-if="messageError">
            <span class="empty-symbol" aria-hidden="true">!</span>
            <h2>会话暂时无法读取</h2>
            <p>{{ messageError }}</p>
            <a-button @click="retryMessages">重试</a-button>
            <TroubleshootingLink area="history-details" :detail="messageError" :request-id="errorRequests.message" :session-id="routeState().session" />
          </template>
          <template v-else>
            <svg class="chat-empty-icon" viewBox="0 0 64 64" fill="none" aria-hidden="true">
              <path d="M12 13h40v29H28L17 51v-9h-5V13Z" stroke="currentColor" stroke-width="2.5" stroke-linejoin="round" />
              <path d="M22 24h20M22 31h13" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" />
            </svg>
            <h2>从一段会话开始</h2>
            <p>在左侧选择联系人或群聊，查看消息、图片和引用。</p>
          </template>
        </div>
      </section>
    </div>
    <ForwardedViewer v-if="openRecord" :record="openRecord" @close="openRecord = undefined" />
    <ChatImageViewer v-if="openImageUrl" :source="openImageUrl" :index="openImageIndex"
      :count="chatImages.length" @step="stepChatImage" @close="openImageId = undefined" />
    <WorkspaceExport v-if="exportTarget" :key="accountReference + exportTarget.id" :account-ref="accountReference"
      :session-id="exportTarget.id" :session-name="exportTarget.name" @close="exportTarget = undefined" @tasks="openExportTasks" />
    <WorkspaceExportTasks v-if="taskDialog && taskDialog.account === accountReference" :key="taskDialog.account"
      :account-ref="taskDialog.account" :job-id="taskDialog.id" @close="taskDialog = undefined" />
    <a-modal v-model:visible="membersVisible" :title="memberDetail ? '成员详情' : '群成员'" :width="'min(820px, 94vw)'" :footer="false">
      <a-alert v-if="membersError" type="error">{{ membersError }}
        <a-button v-if="selected" type="text" @click="showMembers(selected.id)">重试</a-button>
        <TroubleshootingLink area="history-members" :detail="membersError" :request-id="errorRequests.members" :session-id="selected?.id" />
      </a-alert>
      <p v-else-if="membersBusy" role="status">正在读取群成员…</p>
      <template v-else-if="memberDetail">
        <a-button v-if="selected?.kind === 'group'" type="text" @click="showMembers(selected.id)">← 返回成员列表</a-button>
        <div class="identity-profile"><WorkspaceAvatar :name="displayNickname(memberDetail.name)" :url="memberDetail.avatar_url" /><strong>{{ displayNickname(memberDetail.name) }}</strong></div>
        <dl class="member-profile">
          <dt>成员 ID</dt><dd>{{ memberDetail.id }}</dd>
          <dt>微信号</dt><dd>{{ memberDetail.wechat_id || '未记录' }}</dd>
          <dt>群昵称</dt><dd>{{ displayNickname(memberDetail.group_nickname || '未设置') }}</dd>
          <dt>微信昵称</dt><dd>{{ displayNickname(memberDetail.original_name || '未设置') }}</dd>
          <dt>本机备注</dt><dd>{{ displayNickname(memberDetail.remark || '未设置') }}</dd>
        </dl>
        <a-button v-if="selected?.kind === 'group' && accountReference" @click="showMemberMessages(memberDetail)">查看此人在本群的发言</a-button>
      </template>
      <template v-else>
        <div class="member-toolbar">
          <input v-model="memberQuery" placeholder="搜索昵称、备注或成员 ID" aria-label="搜索群成员" />
          <span>显示 {{ filteredMembers.length }} / {{ memberList.length }} 位成员</span>
          <WorkspaceCsvExport v-if="selected?.kind === 'group'" :account-ref="accountReference" :group-id="selected.id" />
        </div>
        <div class="member-table">
          <table>
            <thead><tr><th scope="col">成员 / ID</th><th scope="col">微信昵称</th><th scope="col">操作</th></tr></thead>
            <tbody>
              <tr v-for="member in filteredMembers" :key="member.id">
                <td><div class="identity-profile"><WorkspaceAvatar :name="displayNickname(member.name)" :url="member.avatar_url" />
                  <div><strong>{{ displayNickname(member.name) }}</strong><small>{{ member.id }}</small></div></div></td>
                <td>{{ displayNickname(member.original_name || '—') }}</td>
                <td><a-button type="text" size="small" @click="memberDetail = member">查看详情</a-button></td>
              </tr>
              <tr v-if="!filteredMembers.length"><td colspan="3" class="member-empty">没有找到匹配的成员</td></tr>
            </tbody>
          </table>
        </div>
      </template>
    </a-modal>
    <a-modal v-model:visible="detailsVisible" title="会话详情" :footer="false">
      <a-alert v-if="detailsError" type="error">{{ detailsError }}
        <a-button type="text" @click="showDetails">重试</a-button>
        <TroubleshootingLink area="history-details" :detail="detailsError" :request-id="errorRequests.details" :session-id="selected?.id" />
      </a-alert>
      <dl v-else-if="details" class="details">
        <dt>头像</dt><dd><WorkspaceAvatar :name="displayNickname(details.name)" :url="details.avatar_url" /></dd>
        <dt>{{ details.kind === 'group' ? '群名' : '昵称' }}</dt><dd>{{ displayNickname(details.original_name || '未记录') }}</dd>
        <dt>备注名</dt><dd>{{ displayNickname(details.remark || '未设置') }}</dd>
        <dt>{{ details.kind === 'group' ? '群 ID' : '用户 ID' }}</dt><dd>{{ details.id }}</dd>
        <template v-if="details.kind === 'private'"><dt>微信号</dt><dd>{{ details.wechat_id || '未记录' }}</dd></template>
      </dl>
      <p v-else role="status">正在读取详情…</p>
    </a-modal>
  </main>
</template>

<style scoped>
.history-page {
  --line: var(--console-border, #d6dfd7);
  --muted: var(--console-muted, #586a61);
  --accent: var(--console-accent, #21664e);
  height: calc(100vh - var(--workspace-header-height, 0px));
  height: calc(100dvh - var(--workspace-header-height, 0px));
  min-width: 0;
  color: var(--console-ink, #20352e);
}
.workspace { display: grid; grid-template-columns: clamp(248px, 23vw, 320px) minmax(0, 1fr); height: 100%; }
.conversations, .chat { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.conversations { background: #fff; border-right: 1px solid var(--line); }
.conversation-tools { padding: 22px 18px 12px; }
.list-heading { display:flex; align-items:center; justify-content:space-between; margin-bottom:16px; }
.list-title { display: flex; align-items: center; gap: 6px; }
.conversation-tools h1 { margin: 0; font-size: 24px; line-height: 1.3; letter-spacing: -.8px; }
.search { display: flex; align-items: center; overflow: hidden; border: 1px solid #dfe6df; background: #f4f6f3; border-radius: 8px; }
.search:focus-within { border-color: var(--accent); box-shadow: 0 0 0 2px #21664e26; }
.search input { flex: 1; min-width: 0; width: 100%; height: 34px; padding: 0 10px 0 0; margin: 0; border: 0; outline: none; background: transparent; font: inherit; font-size: 13px; }
.search input:focus { outline: none; }
.search input::placeholder { color: #6c7b72; }
.search button { display: grid; place-items: center; flex: 0 0 34px; height: 34px; padding: 0; background: transparent; color: var(--muted); }
.search button:focus-visible { outline-offset: -3px; }
.search svg { width: 16px; height: 16px; }
.filters { display: flex; margin-top: 10px; padding: 3px; border-radius: 7px; background: #f1f4f0; }
.filters button { flex: 1; padding: 4px; min-width: 0; border: 0; border-radius: 5px; background: transparent; color: var(--muted); font-size: 13px; }
.filters button.selected { background: #fff; color: var(--accent); font-weight: 650; box-shadow: 0 1px 4px #20352e18; }
.conversation-items, .folder-items { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding-bottom: 10px; scrollbar-width: thin; scrollbar-color: #c3cdc4 transparent; }
.conversation-items { background: #f3f4f5; }
.folder-panel { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.tone-0 { background: #e0eade; color: #365c45; } .tone-1 { background: #efdfcf; color: #7c4c33; }
.tone-2 { background: #dde8ed; color: #3c5968; } .tone-3 { background: #e8e2ef; color: #685477; } .tone-4 { background: #eee8cf; color: #695d2d; }
.more-conversations { margin-top: 8px; }
.conversation-footer { display: flex; align-items: flex-start; justify-content: space-between; gap: 6px; padding: 12px 16px; border-top: 1px solid var(--line); }
.conversation-footer :deep(.arco-btn) { min-height: 30px; padding-inline: 10px; border-radius: 6px; background: #f0f4ef; color: #375b49; }
.conversation-footer :deep(.roster-export) { min-width: 0; font-size: 12px; overflow-wrap: anywhere; }
.chat { background: #f1f4f0; }
.chat-header { display: flex; flex: none; align-items: center; gap: 12px; min-height: 74px; padding: 12px clamp(16px, 2.2vw, 32px); border-bottom: 1px solid var(--line); background: #fff; }
.chat-identity { min-width: 0; flex: 1; }
.chat-identity h2 { margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 18px; font-weight: 650; line-height: 1.4; }
.chat-identity p { margin: 2px 0 0; color: var(--muted); font-size: 12px; }
.chat-actions { display: flex; flex: none; align-items: center; gap: 5px; }
.tool-button { display: inline-flex; gap: 6px; flex: none; align-items: center; justify-content: center; min-width: 34px; min-height: 34px; padding: 5px 9px; background: transparent; color: #43594b; border: 1px solid transparent; border-radius: 7px; font: inherit; font-size: 13px; }
.tool-button svg { width: 18px; height: 18px; }
.tool-button:hover, .tool-button.applied { background: #e9f1e7; color: var(--accent); }
.filter-toggle i { width: 6px; height: 6px; border-radius: 50%; background: var(--accent); }
.back-button { display: none; }
.folder-back { display: inline-flex; }
.more-menu { position: relative; }
.more-menu summary { cursor: pointer; list-style: none; }
.more-menu summary::-webkit-details-marker { display: none; }
.more-menu[open] summary { background: #e9f1e7; color: var(--accent); }
.more-items { position: absolute; z-index: 3; top: calc(100% + 4px); right: 0; display: grid; min-width: 155px; padding: 4px; border: 1px solid var(--line); border-radius: 8px; background: white; box-shadow: 0 6px 20px #24382c1a; }
.more-items button { padding: 7px 10px; border: 0; border-radius: 5px; background: transparent; color: inherit; font-size: 13px; text-align: left; }
.more-items button:hover, .more-items button:focus-visible { background: #edf3eb; }
.more-items :deep(.roster-export) { max-width: min(250px, 70vw); font-size: 12px; overflow-wrap: anywhere; }
.more-items :deep(.roster-export .arco-btn) { display: flex; justify-content: flex-start; width: 100%; height: auto; padding: 7px 10px; border: 0; border-radius: 5px; background: transparent; color: inherit; font-size: 13px; font-weight: 400; }
.more-items :deep(.roster-export .arco-btn:hover) { background: #edf3eb; }
.message-filters { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 8px 12px; flex: none; max-height: 38%; overflow: auto; padding: 12px clamp(16px, 2.2vw, 32px); border-bottom: 1px solid var(--line); background: #fcfdfb; }
.message-filters label { display: grid; min-width: 0; gap: 4px; color: var(--muted); font-size: 12px; }
.message-filters label input { width: 145px; max-width: 100%; min-width: 0; height: 32px; margin: 0; padding: 4px 7px; border: 1px solid var(--line); border-radius: 5px; font-size: 13px; }
.filter-actions { display: flex; align-items: center; gap: 4px; min-height: 32px; }
.filter-error { flex-basis: 100%; color: #9d3b30; font-size: 13px; }
.chat-notices { flex: none; max-height: 28%; overflow: auto; }
.chat-notices:empty { display: none; }
.chat-notices :deep(.arco-alert) { font-size: 12px; border-radius: 0; overflow-wrap: anywhere; }
.timeline { flex: 1; min-height: 0; padding-top: 18px; overflow: hidden; }
.timeline-list, .timeline-list :deep(.arco-list-spin), .timeline-list :deep(.arco-list), .timeline-list :deep(.arco-list-content-wrapper) { height: 100%; }
.timeline-list :deep(.arco-list-content.arco-list-virtual) {
  overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: #becbc0 transparent;
}
.timeline-item { display: flow-root; padding-inline: clamp(16px, 3vw, 48px); }
.older { display: block; margin: 0 auto 14px; font-size: 12px; }
.day-marker { display: flex; justify-content: center; margin: 4px auto 18px; font-size: 12px; color: #617469; }
.day-marker time { padding: 2px 11px; background: #e6ece5; border-radius: 12px; }
.message-row { display: flex; align-items: flex-start; gap: 10px; margin: 0 auto 18px; max-width: 1080px; --avatar-size: 35px; }
.message-row.outgoing { flex-direction: row-reverse; }
.sender-avatar, .sender-identity { padding: 0; border: 0; background: none; color: inherit; font: inherit; line-height: inherit; }
.sender-avatar { display: flex; flex: none; border-radius: 8px; }
.message-content { display: flex; flex-direction: column; align-items: flex-start; min-width: 0; max-width: min(calc(100% - 50px), 680px); }
.outgoing .message-content { align-items: flex-end; }
.message-heading { display: flex; align-items: baseline; flex-wrap: wrap; gap: 6px; margin: -1px 0 4px; color: #52675a; font-size: 12px; overflow-wrap: anywhere; }
.message-heading time { color: #69786d; font-size: 11px; font-variant-numeric: tabular-nums; }
.sender-identity:hover { text-decoration: underline; }
.message-content :deep(.bubble:not(.link-card)) { max-width: 100%; padding: 8px 12px; border-color: #dbe3da; border-radius: 3px 12px 12px; color: #20352e; font-size: 14px; line-height: 1.6; }
.message-content :deep(.bubble.outgoing:not(.link-card)) { border-color: #8ade60; border-radius: 12px 3px 12px 12px; background: #95ec69; }
.message-row.notice { display: flex; flex-direction: column; align-items: center; gap: 3px; margin: 12px auto 18px; text-align: center; }
.notice-label { color: #62736a; font-size: 11px; }
.notice :deep(.bubble) { max-width: min(100%, 640px); padding: 1px 5px; border: 0; background: transparent; color: #52675a; font-size: 13px; }
.chat-footer { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 6px 20px; border-top: 1px solid #dce4dc; background: #f7f9f5; color: #5b6c61; font-size: 11px; }
.folder-panel, .account-chat { background: #fafafa; }
.account-chat .chat-footer { background: #fafafa; border-color: #ececed; color: #737982; }
.folder-panel .chat-header, .account-chat .chat-header { min-height: 58px; gap: 4px; padding: 10px 12px; background: #fafafa; border-color: #ececed; }
.folder-panel .chat-identity h2, .account-chat .chat-identity h2 { font-size: 16px; font-weight: 500; color: #1c2125; }
.inline-state { padding: 24px 12px; text-align: center; font-size: 13px; color: var(--muted); }
.inline-state strong { display: block; color: #364c40; }
.inline-state p { margin: 8px 0 14px; overflow-wrap: anywhere; }
.error-state, .error-state strong { color: #9a3a31; }
.workspace-loading, .account-empty, .empty-chat, .message-placeholder { display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; gap: 8px; padding: 24px; color: var(--muted); }
.workspace-loading, .account-empty { height: 100%; }
.empty-chat { position: relative; flex: 1; min-height: 0; }
.empty-chat .back-button { position: absolute; top: 12px; left: 12px; }
.workspace-loading h2, .account-empty h2, .empty-chat h2, .message-placeholder h3 { margin: 4px 0 0; color: #324c3f; font-size: 17px; font-weight: 600; }
.workspace-loading p, .account-empty p, .empty-chat p, .message-placeholder p { margin: 0; max-width: 510px; overflow-wrap: anywhere; font-size: 13px; }
.empty-actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; margin-top: 12px; }
.primary-link { display: inline-flex; align-items: center; padding: 6px 12px; border-radius: 7px; color: #fff; background: var(--accent); }
.chat-empty-icon { width: 50px; height: 50px; color: #7f9b88; }
.empty-symbol { display: grid; place-items: center; width: 42px; height: 42px; border-radius: 12px; background: #e2eae1; color: #52715c; }
.message-placeholder { height: 100%; min-height: 100px; }
.loading-ring { width: 25px; height: 25px; border: 2px solid #d9e2d8; border-top-color: var(--accent); border-radius: 50%; animation: history-spin .8s linear infinite; }
.list-skeleton { padding: 7px; }
.list-skeleton div { display: flex; align-items: center; gap: 10px; margin: 6px 0 16px; }
.list-skeleton span { width: 38px; height: 38px; border-radius: 8px; background: #eaf0e9; }
.list-skeleton i { width: 60%; height: 26px; border-radius: 3px; background: linear-gradient(#eaf0e9 0 40%, transparent 40% 70%, #f1f4ef 70%); }
.identity-profile { display: flex; min-width: 0; align-items: center; gap: 8px; }
.member-toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; margin-bottom: 16px; }
.member-toolbar input { flex: 1 1 240px; min-width: 0; }
.member-toolbar span, .member-table small { color: var(--color-text-3); }
.member-table { max-height: 50vh; overflow: auto; border: 1px solid var(--color-border-2); border-radius: 10px; }
.member-table table { width: 100%; border-collapse: separate; border-spacing: 0; text-align: left; }
.member-table th, .member-table td { padding: 12px 16px; border-bottom: 1px solid var(--color-border-2); overflow-wrap: anywhere; }
.member-table th { position: sticky; top: 0; background: var(--color-fill-2); font-weight: 600; }
.member-table td:last-child, .member-table th:last-child { text-align: right; white-space: nowrap; }
.member-table tr:last-child td { border-bottom: 0; }
.member-table tbody tr:hover { background: var(--color-fill-1); }
.member-table small { display: block; margin-top: 4px; }
.member-table td.member-empty { text-align: center; color: var(--color-text-3); padding: 24px; }
.member-profile { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 12px 20px; padding: 16px; border-radius: 10px; background: var(--color-fill-1); }
.member-profile dt { color: var(--color-text-3); }
.member-profile dd { margin: 0; overflow-wrap: anywhere; }
.details { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 12px 16px; }
.details dt { color: var(--muted); }
.details dd { margin: 0; overflow-wrap: anywhere; }
@keyframes history-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .loading-ring { animation: none; } }
@media (max-width: 920px) {
  .tool-label { display: none; }
  .chat-header { gap: 6px; }
}
@media (max-width: 760px) {
  .workspace { grid-template-columns: minmax(0, 1fr); }
  .chat, .workspace.reading .conversations { display: none; }
  .workspace.reading .chat { display: flex; }
  .conversations { border: 0; }
  .back-button { display: inline-flex; }
  .conversation-tools { padding: 16px 16px 10px; }
  .conversation-tools h1 { font-size: 22px; }
  .chat-header { min-height: 62px; padding: 8px 10px; }
  .chat-identity h2 { font-size: 16px; }
  .chat-actions { gap: 1px; }
  .tool-button { min-width: 36px; min-height: 38px; padding-inline: 7px; }
  .message-filters { padding: 10px 12px; }
  .timeline { padding-top: 14px; }
  .timeline-item { padding-inline: 12px; }
  .chat-footer { padding-inline: 12px; }
  .message-row { gap: 7px; --avatar-size: 32px; }
  .message-content { max-width: calc(100% - 42px); }
}
</style>
