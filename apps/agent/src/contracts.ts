export type Emit = (event: {
  phase: string
  summary: string
  details?: unknown
  comparison?: { before: number; after: number }
  durationMs?: number
  tool?: string
}) => void

export interface AgentTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  execute(args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
}

export interface Simulation {
  accountRef: string
  groupId: string
  memberId: string
  memberName: string
  text: string
  quotedMessageId?: string
  quotedText?: string[]
  sessionId?: string
}

export interface RunInput extends Simulation {
  runId: string
  skillDir: string
  now: number
  recent: unknown[]
  loadEarlier?: (signal: AbortSignal) => Promise<unknown[]>
  quote?: { type: string; [key: string]: unknown }
  image?: { data: Buffer; mediaType: string }
  canVerifyMessage?: (ref: unknown) => boolean
  tools: AgentTool[]
}
