export type Source = 'real' | 'fixture'
export type FeatureId = 'trial' | 'dialogue' | 'memory'
export type RunStatus = 'ok' | 'failed' | 'no_reply' | 'insufficient_evidence'

export interface GroupBinding {
  accountRef: string
  groupId: string
  source: Source
}

export interface GroupSummary {
  id: string
  name: string
  accountRef: string
  source: Source
}

export interface MemberSummary {
  id: string
  name: string
}

export interface ImageData {
  mimeType: string
  data: string
}

export interface ImageInput extends ImageData {
  evidenceId: string
}

export interface RunMessage {
  id: string
  evidenceId: string
  nativeId?: string
  source: Source | 'simulation'
  senderId: string | null
  senderName?: string | null
  role?: string
  timestampMs: number
  kind: string
  text: string
  sequence?: number
  mentions?: string[]
}

export interface HistoryQuery {
  memberId?: string
  startMs?: number
  endMs?: number
  limit?: number
  cursor?: string
}

export interface HistoryPage {
  items: RunMessage[]
  hasMore: boolean
  nextCursor: string | null
}

export interface TraceEvent {
  phase: string
  summary?: string
  memberId?: string
  startMs?: number
  endMs?: number
  count?: number
  evidenceIds?: string[]
  evidenceId?: string
  findingCount?: number
  memoryState?: string
  tool?: string
  status?: string
  groupId?: string
  source?: Source
  durationMs?: number
  sessionId?: string
  callId?: string
  step?: number
  limit?: number
  hasMore?: boolean
  code?: string
  details?: TraceBlock[]
}

export interface TraceBlock {
  label: string
  text: string
}

export interface ModelRoute {
  provider: string
  model: string
}

export interface ToolDefinition {
  name: string
  description?: string
  parameters: Record<string, unknown>
  execute(args: unknown): unknown | Promise<unknown>
}

export interface SubmissionDefinition {
  name: string
  description?: string
  parameters: Record<string, unknown>
  validate(args: unknown): unknown | Promise<unknown>
}

export interface GenerationRequest {
  prompt: string
  tools?: ToolDefinition[]
  images?: ImageInput[]
  allowWeb?: boolean
  submission?: SubmissionDefinition
  runId?: string
  trace?(event: TraceEvent): void
}

export interface GenerationResult {
  text: string
  value?: unknown
  sessionId?: string
  route?: ModelRoute
}

export type Generate = (request: GenerationRequest) => Promise<GenerationResult>

export interface FeatureResult {
  status: RunStatus
  summary?: string
  reply?: string
  [field: string]: unknown
}

export interface RunContext extends GroupBinding {
  actorId: string
  botId: string
  runId: string
  cutoffMs: number
  dataRoot: string
  rulesMarkdown?: string
  warningState?: unknown
  removalEligibleMemberIds?: readonly string[]
  members: MemberSummary[]
  messages: RunMessage[]
  request: { text: string; mentions: string[] }
  evidence: Map<string, RunMessage>
  history(query?: HistoryQuery): Promise<HistoryPage>
  getImage(message: Pick<RunMessage, 'evidenceId'>): Promise<ImageInput | null>
  trace(event: TraceEvent): void
  generate: Generate
}

export interface FeatureDefinition {
  id: FeatureId
  title: string
  run(context: RunContext): Promise<FeatureResult>
}

export interface FeatureRegistry {
  register(definition: FeatureDefinition): () => void
}

export interface PluginContext {
  groupChatDebug: FeatureRegistry
  effect(setup: () => () => void): void
}

export interface ErrorDetails {
  message?: string
  name?: string
  code?: string
  status?: number
  statusCode?: number
  runId?: string
  sessionId?: string
}

export function errorDetails(error: unknown): ErrorDetails {
  if (error === null || error === undefined) return {}
  return typeof error === 'object' && error !== null ? error as ErrorDetails : { message: String(error) }
}
