export interface GroupEvent {
  group_id: string
  message_id: string
  sender_id: string
  timestamp_ms: number
  text: string
  mentioned_user_ids: string[]
}

export interface ContactDetails {
  original_name?: string
  remark?: string
}

export interface GroupNamesSource {
  conversationDetails(ids: string[]): Record<string, ContactDetails> | Promise<Record<string, ContactDetails>>
  groupNicknames(groupId: string): Record<string, string> | Promise<Record<string, string>>
}

export interface TextOperation {
  type: 'text'
  text: string
  mentions?: { group_nickname: string; username: string; remark: string | null }[]
}
