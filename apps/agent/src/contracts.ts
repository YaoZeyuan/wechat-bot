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
  sessionId?: string
}

export interface RunInput extends Simulation {
  runId: string
  skillDir: string
  now: number
  recent: unknown[]
  tools: AgentTool[]
}
