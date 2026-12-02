<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Dropdown as ADropdown, Doption as ADoption } from '@arco-design/web-vue'
import { api, isLocationShareEnd, requestIdOf, type Conversation, type ConversationDetails, type HistoryMessage, type HistoryQuery, type LocalReaderAccount, type MonitoredGroup } from './api'
import { clearHistoryWorkspace, readHistoryWorkspace, saveHistoryWorkspace, type HistoryWorkspaceSnapshot } from './historyWorkspaceState'
import { refreshReaderContext } from './readerContext'
import HistoryMessageBody from './HistoryMessageBody.vue'
import WorkspaceAvatar from './WorkspaceAvatar.vue'
import WorkspaceExport from './WorkspaceExport.vue'
import WorkspaceExportTasks from './WorkspaceExportTasks.vue'
import WorkspaceCsvExport from './WorkspaceCsvExport.vue'
import TroubleshootingLink from './TroubleshootingLink.vue'

const route = useRoute()
const router = useRouter()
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
const selected = ref<Conversation>()
const messages = ref<HistoryMessage[]>([])
const timeline = ref<HTMLElement>()
const conversationList = ref<HTMLElement>()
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
const ordered = computed(() => [...messages.value].reverse())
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
const accountReference = computed(() => activeAccount.value?.account_ref || '')
const filterMember = ref('')
const filterStart = ref('')
const filterEnd = ref('')
const messageFilter = ref<Omit<HistoryQuery, 'account_ref' | 'cursor'>>({})

function filterDate(value: string, end = false) {
  if (!value) return undefined
  return Date.parse(value + 'T00:00:00+08:00') + (end ? 86400000 : 0)
}

function clearMessageFilter() {
  filterMember.value = filterStart.value = filterEnd.value = ''
  messageFilter.value = {}
}

function applyMessageFilter() {
  if (!selected.value || !accountReference.value) return
  if (filterStart.value && filterEnd.value && filterStart.value > filterEnd.value) {
    messageError.value = '结束日期不能早于开始日期。'
    errorRequests.value.message = undefined
    return
  }
  messageFilter.value = { member_id: filterMember.value.trim() || undefined,
    start_ms: filterDate(filterStart.value), end_ms: filterDate(filterEnd.value, true) }
  void openConversation(selected.value)
}

function atLatest() {
  const element = timeline.value
  return !!element && element.scrollHeight - element.clientHeight - element.scrollTop <= 2
}

function setTimelineTop(top: number) {
  if (!timeline.value) return
  timeline.value.scrollTop = top
  // Record the clamped position so our own scroll event is not mistaken for
  // the user scrolling upward after the next image changes the content height.
  lastTimelineTop = timeline.value.scrollTop
}

function onTimelineScroll() {
  if (!timeline.value) return
  const top = timeline.value.scrollTop
  if (top < lastTimelineTop - 1) followLatest = false
  else if (top > lastTimelineTop + 1 && atLatest()) followLatest = true
  lastTimelineTop = top
}

function onTimelineWheel(event: WheelEvent) {
  if (event.deltaY < 0) followLatest = false
  else if (event.deltaY > 0 && atLatest()) followLatest = true
}

function onTimelineKey(event: KeyboardEvent) {
  if (['ArrowUp', 'PageUp', 'Home'].includes(event.key) || (event.key === ' ' && event.shiftKey)) followLatest = false
  else if (['ArrowDown', 'PageDown', 'End', ' '].includes(event.key) && atLatest()) followLatest = true
}

function onTimelineTouchMove() { followLatest = false }

async function onTimelineMediaLoad() {
  const version = messageVersion
  await nextTick()
  if (disposed || version !== messageVersion || !followLatest || !timeline.value) return
  setTimelineTop(timeline.value.scrollHeight)
}

function routeState() {
  return {
    query: typeof route.query.q === 'string' ? route.query.q.slice(0, 100).trim() : '',
    kind: filters.some(item => item.key === route.query.kind) ? String(route.query.kind) : 'all',
    session: typeof route.query.session === 'string' ? route.query.session : '',
  }
}

function historyQuery(session = selected.value?.id, search = query.value.trim(), filter = kind.value) {
  return { session: session || undefined, q: search || undefined, kind: filter === 'all' ? undefined : filter }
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

async function chooseConversation(conversation: Conversation) {
  if (selected.value?.id === conversation.id) return
  await router.push({ path: '/history', query: historyQuery(conversation.id, appliedQuery) })
}

function date(value: number) {
  return value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : ''
}

function shortDate(value: number) {
  return value ? new Date(value).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' }) : ''
}

function messageAuthor(message: HistoryMessage) {
  const systemNotice = message.is_system_notice ?? (message.kind !== 'emoji' && message.type_code % 4294967296 !== 47
    && (message.message_label === '系统消息' || message.message_label === '拍一拍'))
  if (systemNotice) return '系统消息'
  return message.direction === 'out' ? '我'
    : message.sender.display_name || (selected.value?.kind === 'private' ? selected.value.name : '未知发送者')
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
    const result = accountReference.value
      ? await api.conversations(appliedQuery, kind.value, conversationOffset, accountReference.value)
      : await api.conversations(appliedQuery, kind.value, conversationOffset)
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

function invalidateDialogs() {
  detailsVersion++
  membersVersion++
  detailsVisible.value = membersVisible.value = false
  details.value = undefined
  memberList.value = []
  exportTarget.value = undefined
}

async function openConversation(conversation: Conversation, append = false) {
  if (!canRead.value || (append && messagesBusy.value)) return
  const version = ++messageVersion
  selected.value = conversation
  messagesBusy.value = true
  messageError.value = ''
  retryMessagesAppend = append
  const previousHeight = timeline.value?.scrollHeight ?? 0
  const previousTop = timeline.value?.scrollTop ?? 0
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
    const result = query ? await api.conversationMessages(conversation.id, messageOffset, query)
      : await api.conversationMessages(conversation.id, messageOffset)
    if (disposed || version !== messageVersion) return
    if (messageAccountRef && result.account_ref !== messageAccountRef) {
      clearHistoryWorkspace()
      messages.value = []
      conversations.value = []
      moreMessages.value = moreConversations.value = false
      accountError.value = '读取账号已切换，请在「账号与读取」确认后重新进入。'
      errorRequests.value.account = undefined
      return
    }
    messageAccountRef = result.account_ref
    messageWarnings.value = [...new Set([...messageWarnings.value, ...(result.warnings ?? [])])]
    const seen = new Set(messages.value.map(message => message.messageId))
    messages.value.push(...result.items.filter(message => !seen.has(message.messageId)))
    messageOffset += result.items.length
    messageCursor = result.next_cursor
    moreMessages.value = result.has_more
    await nextTick()
    if (!disposed && version === messageVersion && timeline.value) {
      followLatest = !append
      setTimelineTop(append ? previousTop + timeline.value.scrollHeight - previousHeight : timeline.value.scrollHeight)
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
  if (state.session === selected.value?.id) return
  messageVersion++
  messagesBusy.value = false
  messages.value = []
  messageWarnings.value = []
  messageError.value = ''
  restoredHistory.value = false
  selected.value = undefined
  clearMessageFilter()
  invalidateDialogs()
  if (!state.session) {
    openingSession.value = false
    return
  }
  openingSession.value = true
  try {
    const existing = conversations.value.find(item => item.id === state.session)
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

watch(() => [route.path, route.query.session, route.query.q, route.query.kind], () => void syncRoute())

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

function moreAction(action: string | number | Record<string, unknown> | undefined) {
  if (!selected.value) return
  if (action === 'members') void showMembers(selected.value.id)
  if (action === 'details') void showDetails()
  if (action === 'export') exportTarget.value = selected.value
}

async function restoreWorkspace(snapshot: HistoryWorkspaceSnapshot) {
  followLatest = false
  conversations.value = snapshot.conversations.slice()
  conversationOffset = snapshot.conversationOffset
  moreConversations.value = snapshot.moreConversations
  listError.value = snapshot.listError
  errorRequests.value.list = snapshot.listRequestId
  if (routeState().session === snapshot.selected?.id) {
    selected.value = snapshot.selected
    messages.value = snapshot.messages.slice()
    messageOffset = snapshot.messageOffset
    messageCursor = snapshot.messageCursor
    messageFilter.value = snapshot.messageFilter ?? {}
    filterMember.value = messageFilter.value.member_id || ''
    const localDate = (ms: number) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(ms)
    filterStart.value = messageFilter.value.start_ms == null ? '' : localDate(messageFilter.value.start_ms)
    filterEnd.value = messageFilter.value.end_ms == null ? '' : localDate(messageFilter.value.end_ms - 1)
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
  if (timeline.value && selected.value) setTimelineTop(snapshot.timelineScrollTop)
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
      messages.value = []
      selected.value = undefined
      clearMessageFilter()
      messageAccountRef = ''
    }
    accountKey = nextKey
    const snapshot = readHistoryWorkspace(accountKey)
    if (!route.query.session && !route.query.q && !route.query.kind && snapshot) {
      await router.replace({ path: '/history', query: historyQuery(snapshot.selected?.id, snapshot.query, snapshot.kind) })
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
  if (ready && accountKey && canRead.value) {
    saveHistoryWorkspace({
      accountKey, query: appliedQuery, kind: kind.value,
      conversations: conversations.value.slice(), conversationOffset, moreConversations: moreConversations.value,
      listPending: listBusy.value,
      selected: messagesBusy.value ? undefined : selected.value,
      messages: messages.value.slice(), messageOffset, messageCursor, messageFilter: messageFilter.value, moreMessages: moreMessages.value,
      messageAccountRef, messageWarnings: messageWarnings.value.slice(), listError: listError.value,
      messageError: messageError.value, retryMessagesAppend, listScrollTop: conversationList.value?.scrollTop ?? 0,
      listRequestId: listError.value ? errorRequests.value.list : undefined,
      messageRequestId: messageError.value ? errorRequests.value.message : undefined,
      timelineScrollTop: timeline.value?.scrollTop ?? 0,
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
  <main class="history-page">
    <header class="history-title">
      <div>
        <p class="eyebrow">消息工作区</p>
        <h1>聊天记录</h1>
        <p class="page-description">浏览本地会话，查看上下文，管理群机器人。</p>
      </div>
      <div class="history-actions">
        <RouterLink class="account-link" to="/setup">
          <span class="account-dot" aria-hidden="true"></span>
          {{ activeAccount?.nickname || activeAccount?.wechat_id || '读取账号' }}
          <span class="account-link-action">切换账号 ↗</span>
        </RouterLink>
        <template v-if="canRead && accountReference">
          <WorkspaceCsvExport :account-ref="accountReference" />
          <WorkspaceExportTasks :key="accountReference" :account-ref="accountReference" />
        </template>
      </div>
    </header>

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

    <div v-if="!accountBusy && canRead" class="workspace">
      <aside class="conversations" aria-label="会话列表">
        <div class="conversation-tools">
          <form class="search" @submit.prevent="applySearch">
            <input v-model="query" aria-label="搜索会话" placeholder="搜索联系人或群聊" maxlength="100" />
            <a-button html-type="submit" type="primary" :loading="listBusy">搜索</a-button>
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
          <button v-for="conversation in conversations" :key="conversation.id" class="conversation"
            :class="{ active: selected?.id === conversation.id }" :aria-pressed="selected?.id === conversation.id"
            @click="chooseConversation(conversation)">
            <WorkspaceAvatar :name="conversation.name" :url="conversation.avatar_url" />
            <span class="conversation-label">
              <strong>{{ conversation.name }}</strong>
              <small>{{ conversation.kind === 'group' ? '群聊' : '联系人' }}</small>
            </span>
            <time class="conversation-date">{{ shortDate(conversation.timestamp_ms) }}</time>
          </button>
          <a-button v-if="moreConversations" class="more-conversations" long :loading="listBusy"
            @click="loadConversations(true)">加载更多会话</a-button>
        </div>
        <footer class="conversation-footer">已加载 {{ conversations.length }} 个会话</footer>
      </aside>

      <section class="chat" aria-label="消息时间线">
        <template v-if="selected">
          <header class="chat-header">
            <div class="chat-identity">
              <h2>{{ selected.name }}</h2>
              <p>{{ selected.kind === 'group' ? '群聊' : '联系人' }}
                <span v-if="selected.kind === 'group' && configuredGroup"> · 已添加机器人配置</span>
              </p>
            </div>
            <div class="chat-actions">
              <a-button v-if="selected.kind === 'group'" type="primary" :loading="robotBusy || robotLoading"
                :disabled="!robotGroups" @click="configureRobot">
                {{ configuredGroup ? '群机器人' : '添加并配置' }}
              </a-button>
              <a-button :loading="messagesBusy" @click="openConversation(selected)">刷新消息</a-button>
              <a-dropdown trigger="click" position="br" @select="moreAction">
                <a-button aria-label="更多会话操作">更多 ···</a-button>
                <template #content>
                  <a-doption v-if="selected.kind === 'group'" value="members">群成员</a-doption>
                  <a-doption value="details">会话详情</a-doption>
                  <a-doption value="export">导出聊天记录</a-doption>
                </template>
              </a-dropdown>
            </div>
          </header>

          <form v-if="accountReference" class="message-filters" aria-label="定位消息" @submit.prevent="applyMessageFilter">
            <label>开始日期 <input v-model="filterStart" type="date" /></label>
            <label>结束日期 <input v-model="filterEnd" type="date" /></label>
            <label v-if="selected.kind === 'group'">发言者 ID <input v-model="filterMember" maxlength="256" placeholder="可从成员详情选择" /></label>
            <a-button html-type="submit" size="small" :loading="messagesBusy">定位消息</a-button>
            <a-button size="small" type="text" @click="clearMessageFilter(); openConversation(selected)">清除条件</a-button>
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
            <p v-if="restoredHistory" class="restored-note">
              已恢复上次浏览位置，点击“刷新消息”查看最新记录。
            </p>
          </div>

          <div ref="timeline" class="timeline" :aria-busy="messagesBusy" tabindex="0"
            @scroll.passive="onTimelineScroll" @wheel.passive="onTimelineWheel"
            @keydown="onTimelineKey" @touchmove.passive="onTimelineTouchMove"
            @load.capture="onTimelineMediaLoad" @error.capture="onTimelineMediaLoad">
            <a-button v-if="moreMessages" class="older" :loading="messagesBusy"
              @click="openConversation(selected, true)">加载更早消息</a-button>
            <p v-else-if="messages.length" class="timeline-start">已到当前可读记录的起点</p>
            <div v-if="messagesBusy && !messages.length" class="message-placeholder" role="status">
              <span class="loading-ring" aria-hidden="true"></span><p>正在读取消息…</p>
            </div>
            <div v-else-if="!messages.length && !messageError" class="message-placeholder">
              <span class="empty-symbol" aria-hidden="true">—</span>
              <h3>此会话暂无本地消息</h3><p>可尝试刷新，或选择其他会话。</p>
            </div>
            <article v-for="message in ordered" :key="message.messageId" class="message-row"
              :class="{ outgoing: message.direction === 'out' }">
              <small v-if="!isLocationShareEnd(message)" class="message-heading">
                <button v-if="message.sender.username && !message.is_system_notice" class="sender-identity" type="button" @click="openSender(message)">
                  <WorkspaceAvatar :name="messageAuthor(message)" :url="message.sender.avatar_url" />
                  <span>{{ messageAuthor(message) }}</span>
                </button>
                <span v-else>{{ messageAuthor(message) }}</span>
                <time>{{ date(message.timestampMs) }}</time>
              </small>
              <HistoryMessageBody :message="message" />
            </article>
          </div>
          <footer class="chat-footer">
            <span>已加载 {{ messages.length }} 条消息</span>
            <span>本地记录 · 图片可能仅有缩略图</span>
          </footer>
        </template>
        <div v-else class="empty-chat">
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
    <WorkspaceExport v-if="exportTarget" :key="accountReference + exportTarget.id" :account-ref="accountReference"
      :session-id="exportTarget.id" :session-name="exportTarget.name" @close="exportTarget = undefined" />
    <a-modal v-model:visible="membersVisible" :title="memberDetail ? '成员详情' : '群成员'" :width="'min(820px, 94vw)'" :footer="false">
      <a-alert v-if="membersError" type="error">{{ membersError }}
        <a-button v-if="selected" type="text" @click="showMembers(selected.id)">重试</a-button>
        <TroubleshootingLink area="history-members" :detail="membersError" :request-id="errorRequests.members" :session-id="selected?.id" />
      </a-alert>
      <p v-else-if="membersBusy" role="status">正在读取群成员…</p>
      <template v-else-if="memberDetail">
        <a-button v-if="selected?.kind === 'group'" type="text" @click="showMembers(selected.id)">← 返回成员列表</a-button>
        <div class="identity-profile"><WorkspaceAvatar :name="memberDetail.name" :url="memberDetail.avatar_url" /><strong>{{ memberDetail.name }}</strong></div>
        <dl class="member-profile">
          <dt>成员 ID</dt><dd>{{ memberDetail.id }}</dd>
          <dt>微信号</dt><dd>{{ memberDetail.wechat_id || '未记录' }}</dd>
          <dt>群昵称</dt><dd>{{ memberDetail.group_nickname || '未设置' }}</dd>
          <dt>微信昵称</dt><dd>{{ memberDetail.original_name || '未设置' }}</dd>
          <dt>本机备注</dt><dd>{{ memberDetail.remark || '未设置' }}</dd>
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
                <td><div class="identity-profile"><WorkspaceAvatar :name="member.name" :url="member.avatar_url" />
                  <div><strong>{{ member.name }}</strong><small>{{ member.id }}</small></div></div></td>
                <td>{{ member.original_name || '—' }}</td>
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
        <dt>头像</dt><dd><WorkspaceAvatar :name="details.name" :url="details.avatar_url" /></dd>
        <dt>{{ details.kind === 'group' ? '群名' : '昵称' }}</dt><dd>{{ details.original_name || '未记录' }}</dd>
        <dt>备注名</dt><dd>{{ details.remark || '未设置' }}</dd>
        <dt>{{ details.kind === 'group' ? '群 ID' : '用户 ID' }}</dt><dd>{{ details.id }}</dd>
        <template v-if="details.kind === 'private'"><dt>微信号</dt><dd>{{ details.wechat_id || '未记录' }}</dd></template>
      </dl>
      <p v-else role="status">正在读取详情…</p>
    </a-modal>
  </main>
</template>

<style scoped>
.identity-profile, .message-heading, .sender-identity { display: flex; min-width: 0; align-items: center; gap: 8px; }
.sender-identity { background: none; border: 0; padding: 0; color: inherit; cursor: pointer; font: inherit; --avatar-size: 27px; }
.sender-identity:hover span { text-decoration: underline; }
.message-filters { display: flex; align-items: end; flex-wrap: wrap; gap: 8px 12px; padding: 9px 16px; border-bottom: 1px solid var(--color-border-2); }
.message-filters label { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; font-size: 12px; color: var(--color-text-2); }
.message-filters input { min-width: 0; max-width: 155px; }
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
.history-page { max-width: 1440px; margin: auto; padding: 26px clamp(18px, 2.6vw, 36px) 24px; }
.history-title { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin-bottom: 22px; }
.history-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.eyebrow { margin: 0 0 5px; color: var(--console-muted, #687386); font-size: 11px; letter-spacing: .08em; }
.history-title h1 { font-size: 27px; font-weight: 650; line-height: 1.3; letter-spacing: -.04em; }
.page-description { margin: 6px 0 0; color: var(--console-muted, #687386); font-size: 13px; }
.account-link { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 9px 12px; border: 1px solid var(--console-border, #e3e7ee); background: white; border-radius: 8px; color: var(--console-ink, #192332); font-size: 12px; }
.account-link:hover { text-decoration: none; border-color: var(--console-accent, #3264dc); }
.account-dot { width: 7px; height: 7px; border-radius: 50%; background: #7a91ba; }
.account-link-action { padding-left: 4px; color: var(--console-accent, #3264dc); }
.workspace { display: grid; grid-template-columns: 280px minmax(0, 1fr); height: max(440px, calc(100dvh - 230px)); border: 1px solid var(--console-border, #e3e7ee); border-radius: 12px; overflow: hidden; background: white; box-shadow: 0 2px 6px #1b305508; }
.conversations { display: flex; flex-direction: column; min-width: 0; min-height: 0; border-right: 1px solid var(--console-border, #e3e7ee); background: white; }
.conversation-tools { padding: 16px 14px 12px; border-bottom: 1px solid #edf0f4; }
.search { display: flex; align-items: center; gap: 6px; margin-bottom: 12px; }
.search input { min-width: 0; flex: 1; margin: 0; height: 34px; padding: 6px 9px; border-radius: 6px; font-size: 12px; background: #fafbfd; }
.search :deep(.arco-btn) { padding: 0 10px; }
.filters { display: flex; padding: 3px; gap: 3px; border-radius: 6px; background: #f1f3f6; }
.filters button { flex: 1; min-width: 0; padding: 5px 8px; font-size: 12px; border-radius: 4px; background: transparent; color: var(--console-muted, #687386); }
.filters button.selected { background: white; color: var(--console-accent, #3264dc); font-weight: 600; box-shadow: 0 1px 3px #1923320e; }
.conversation-items { min-height: 0; overflow: auto; flex: 1; padding: 7px; scrollbar-width: thin; }
.conversation { position: relative; width: 100%; display: flex; align-items: center; gap: 10px; text-align: left; background: transparent; padding: 12px 9px; border: 1px solid transparent; border-radius: 7px; }
.conversation:hover { background: #f7f8fb; }
.conversation.active { background: #eef3ff; border-color: #dce7ff; }
.conversation-label { min-width: 0; flex: 1; }
.conversation-label strong, .conversation-label small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.conversation-label strong { font-size: 13px; font-weight: 550; color: var(--console-ink, #192332); }
.conversation-label small { margin-top: 3px; color: #8a94a4; font-size: 11px; }
.conversation-date { align-self: flex-start; padding-top: 1px; color: #8a94a4; white-space: nowrap; font-size: 10px; }
.more-conversations { margin-top: 8px; }
.conversation-footer { padding: 9px 16px; border-top: 1px solid #edf0f4; color: #8a94a4; font-size: 11px; }
.chat { display: flex; flex-direction: column; min-width: 0; min-height: 0; background: #f8f9fc; }
.chat-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 74px; padding: 13px 20px; background: white; border-bottom: 1px solid var(--console-border, #e3e7ee); }
.chat-identity { min-width: 0; }
.chat-identity h2 { margin: 0; font-size: 16px; font-weight: 600; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.chat-identity p { margin: 4px 0 0; font-size: 11px; color: var(--console-muted, #687386); }
.chat-actions { display: flex; flex-shrink: 0; align-items: center; gap: 6px; }
.chat-actions :deep(.arco-btn) { font-size: 12px; padding: 0 11px; }
.chat-notices:empty { display: none; }
.chat-notices :deep(.arco-alert) { border-radius: 0; font-size: 12px; }
.restored-note { margin: 0; padding: 7px 20px; font-size: 11px; color: #687386; background: #f0f3f8; border-bottom: 1px solid #e6ebf2; }
.timeline { flex: 1; min-height: 0; overflow: auto; padding: 20px 24px; scrollbar-width: thin; }
.older { display: block; margin: 0 auto 18px; font-size: 12px; }
.timeline-start { margin: 0 0 22px; text-align: center; color: #9ca5b3; font-size: 11px; }
.message-row { display: flex; flex-direction: column; align-items: flex-start; margin-bottom: 20px; }
.message-row > small { margin-bottom: 5px; color: #818c9c; font-size: 11px; }
.message-row.outgoing { align-items: flex-end; }
.chat-footer { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 9px 20px; border-top: 1px solid #e7ebf1; background: #fcfdff; color: #8a94a4; font-size: 10px; }
.inline-state { padding: 30px 12px; text-align: center; font-size: 12px; color: var(--console-muted, #687386); }
.inline-state strong { display: block; color: #435268; font-weight: 500; }
.inline-state p { margin: 8px 0 14px; overflow-wrap: anywhere; line-height: 1.7; }
.error-state { color: #b34343; }
.error-state strong { color: #a23636; }
.workspace-loading, .account-empty { display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 440px; text-align: center; border: 1px solid var(--console-border, #e3e7ee); border-radius: 12px; background: white; padding: 30px; }
.workspace-loading h2, .account-empty h2 { margin: 18px 0 0; font-size: 18px; }
.workspace-loading p, .account-empty p { margin: 10px 0 0; color: var(--console-muted, #687386); max-width: 540px; overflow-wrap: anywhere; }
.empty-actions { display: flex; align-items: center; justify-content: center; gap: 10px; margin-top: 24px; }
.primary-link { display: inline-block; padding: 7px 14px; border-radius: 6px; color: white; background: var(--console-accent, #3264dc); font-size: 13px; }
.primary-link:hover { text-decoration: none; background: #2554c2; }
.empty-chat { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 36px; text-align: center; color: var(--console-muted, #687386); background: #fcfdff; }
.empty-chat h2 { margin: 15px 0 8px; font-size: 17px; color: #435268; font-weight: 550; }
.empty-chat p { margin: 0 0 18px; max-width: 380px; font-size: 13px; line-height: 1.8; overflow-wrap: anywhere; }
.chat-empty-icon { width: 64px; height: 64px; color: #9eafca; }
.empty-symbol { display: grid; place-items: center; width: 42px; height: 42px; border: 1px solid #dce4ee; border-radius: 12px; color: #8798af; font-size: 20px; background: #f5f7fa; }
.message-placeholder { display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 220px; text-align: center; color: var(--console-muted, #687386); font-size: 12px; }
.message-placeholder h3 { margin: 12px 0 0; font-weight: 500; }
.loading-ring { width: 25px; height: 25px; border: 2px solid #e2e9f5; border-top-color: var(--console-accent, #3264dc); border-radius: 50%; animation: history-spin .8s linear infinite; }
.list-skeleton { padding: 7px; }
.list-skeleton div { display: flex; align-items: center; gap: 10px; margin-bottom: 22px; }
.list-skeleton span { width: 36px; height: 36px; border-radius: 10px; background: #eef1f6; }
.list-skeleton i { display: block; width: 60%; height: 28px; border-radius: 4px; background: linear-gradient(#eef1f6 0 40%, transparent 40% 70%, #f3f5f8 70%); }
.details { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 12px 16px; }
.details dt { color: var(--console-muted, #687386); }
.details dd { margin: 0; overflow-wrap: anywhere; }
@keyframes history-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .loading-ring { animation: none; } }
@media (max-width: 1120px) {
  .workspace { grid-template-columns: 250px minmax(0, 1fr); }
  .chat-header { flex-wrap: wrap; gap: 9px; padding: 12px 16px; }
  .chat-actions { flex-wrap: wrap; }
  .conversation-date { display: none; }
  .history-title .account-link { max-width: 260px; }
}
@media (max-width: 760px) {
  .history-title { flex-wrap: wrap; }
  .history-page { padding: 18px 12px; }
  .workspace { grid-template-columns: 1fr; grid-template-rows: minmax(160px, 30%) minmax(0, 1fr); height: max(650px, calc(100dvh - 230px)); }
  .conversations { border-right: 0; border-bottom: 1px solid var(--console-border, #e3e7ee); }
  .conversation-tools { padding: 10px; }
  .conversation-items { display: flex; align-items: flex-start; gap: 4px; }
  .conversation { min-width: 180px; }
  .conversation-footer { display: none; }
  .chat-header { min-height: 100px; }
  .timeline { padding: 16px; }
  .chat-footer span:last-child { display: none; }
}
</style>
