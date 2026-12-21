import type { Conversation, ConversationFolder, HistoryMessage, HistoryQuery } from './api'

export type TimelinePosition = 'latest' | { messageId: string; offset: number }

export interface FolderPage {
  view: ConversationFolder
  items: Conversation[]
  offset: number
  more: boolean
  scrollTop: number
  busy: boolean
  error?: string
  requestId?: string
}

export interface HistoryWorkspaceSnapshot {
  accountKey: string
  query: string
  kind: string
  conversations: Conversation[]
  conversationOffset: number
  moreConversations: boolean
  listPending: boolean
  folder?: FolderPage
  selected?: Conversation
  messages: HistoryMessage[]
  messageOffset: number
  messageCursor?: string
  messageFilter?: Omit<HistoryQuery, 'account_ref' | 'cursor'>
  moreMessages: boolean
  messageAccountRef: string
  messageWarnings: string[]
  listError: string
  messageError: string
  listRequestId?: string
  messageRequestId?: string
  retryMessagesAppend: boolean
  listScrollTop: number
  timelinePosition?: TimelinePosition
}

// Only the most recent account's workspace is retained, in memory for this tab.
// Chat content must never be written to browser storage for navigation recovery.
let snapshot: HistoryWorkspaceSnapshot | undefined

export function readHistoryWorkspace(accountKey: string) {
  if (snapshot?.accountKey !== accountKey) snapshot = undefined
  return snapshot
}

export function saveHistoryWorkspace(value: HistoryWorkspaceSnapshot) {
  snapshot = value
}

export function clearHistoryWorkspace() {
  snapshot = undefined
}
