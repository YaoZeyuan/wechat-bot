import type { api, Conversation } from './api'

export type TargetKind = 'file_helper' | 'contact' | 'group'
export type GroupMember = Awaited<ReturnType<typeof api.groupMembers>>[number]

interface SenderDraft {
  account: string
  kind: TargetKind
  selected?: Conversation
  phoneName: string
  query: string
  body: string
  files: File[]
  members: GroupMember[]
  mentionedIds: string[]
  position: 'start' | 'end'
  dryRun: boolean
}

let deviceSetupDraft: SenderDraft | undefined

export function rememberSenderDraft(draft: SenderDraft) {
  deviceSetupDraft = draft
}

export function takeSenderDraft(account: string) {
  const draft = deviceSetupDraft
  deviceSetupDraft = undefined
  return draft?.account === account ? draft : undefined
}
