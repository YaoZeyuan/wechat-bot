import type { Conversation, HistoryMessage } from './api'

export interface HistoryWorkspaceSnapshot {
  accountKey: string
  query: string
  kind: string
  conversations: Conversation[]
  conversationOffset: number
  moreConversations: boolean
  listPending: boolean
  selected?: Conversation
  messages: HistoryMessage[]
  messageOffset: number
  moreMessages: boolean
  messageAccountRef: string
  messageWarnings: string[]
  listError: string
  messageError: string
  retryMessagesAppend: boolean
  listScrollTop: number
  timelineScrollTop: number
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
