import { randomBytes } from 'node:crypto'
import { copyFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runOnce, type DshRuntime } from './runtime.js'
import { prepareHistory } from './history.js'
import { loadSkills } from './skills.js'
import type { Emit, Simulation } from './contracts.js'

interface Run {
  controller: AbortController
  status: 'running' | 'completed' | 'cancelled' | 'failed'
  events: Array<Parameters<Emit>[0] & { seq: number }>
  queried: boolean
  reply?: string
  error?: string
}

function text(value: unknown, label: string, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`${label}不能为空且最多 ${max} 字`)
  return value.trim()
}

function simulation(input: Record<string, unknown>): Simulation {
  const quotedMessageId = input.quotedMessageId == null ? undefined : text(input.quotedMessageId, '引用消息 ID', 64)
  if (quotedMessageId && !/^(?:biz_)?message_\d{1,10}:(?:0|-?[1-9]\d{0,18})$/.test(quotedMessageId)) {
    throw new Error('请从当前群的消息预览里选择引用')
  }
  const accountRef = text(input.accountRef, '账号', 24)
  const groupId = text(input.groupId, '群', 256)
  if (!/^[a-f0-9]{24}$/.test(accountRef) || !groupId.endsWith('@chatroom')) throw new Error('请选择当前账号和群聊')
  const quotedText = Array.isArray(input.quotedText)
    ? input.quotedText.filter((value): value is string => typeof value === 'string').slice(0, 3).map(value => value.slice(0, 1000))
    : undefined
  return {
    accountRef, groupId, quotedMessageId, quotedText, memberId: text(input.memberId, '提问者 ID', 256),
    memberName: text(input.memberName, '群成员名', 256), text: text(input.text, '提问', 4000),
    sessionId: input.sessionId ? text(input.sessionId, 'DSH 会话', 256) : undefined,
  }
}

async function ensureSkills(directory: string) {
  // Upgrade existing installations without replacing edited or removed SKILL.md files.
  const fresh = await mkdir(directory, { recursive: true })
  for (const name of fresh ? ['member-review', 'verification', 'free-dialogue'] : ['verification', 'free-dialogue']) {
    const target = join(directory, name)
    if (await mkdir(target, { recursive: true })) {
      await copyFile(fileURLToPath(new URL('./skills/' + name + '/SKILL.md', import.meta.url)), join(target, 'SKILL.md'))
    }
  }
}

export class AgentRuns {
  private readonly runs = new Map<string, Run>()
  private installing?: Promise<void>
  constructor(private readonly ctx: DshRuntime, private readonly skillDir: string) {}

  private install() {
    this.installing ??= ensureSkills(this.skillDir).finally(() => { this.installing = undefined })
    return this.installing
  }

  async refresh() {
    await this.install()
    const entries = await loadSkills(this.skillDir, AbortSignal.timeout(5000))
    return { skillDir: this.skillDir, skills: entries.map(({ name, description }) => ({ name, description })) }
  }

  private async generate(base: string, input: Simulation, runId: string, now: number, signal: AbortSignal, emit: Emit) {
    await this.install()
    signal.throwIfAborted()
    const prepared = await prepareHistory(base, input, now, signal, emit).catch(error => {
      if (!input.quotedMessageId || !input.quotedText?.length || !(error instanceof Error)
          || !error.message.startsWith('404 当前群未找到这条消息')) throw error
      emit({ phase: 'context', summary: '引用原文无法读取，使用微信保留的引用预览' })
      return prepareHistory(base, { ...input, quotedMessageId: undefined }, now, signal, emit)
    })
    return runOnce(this.ctx, { ...input, runId, now, skillDir: this.skillDir, ...prepared }, signal, emit)
  }

  async reply(base: string, body: Record<string, unknown>, cancelled: AbortSignal) {
    const input = simulation(body)
    // Automated requests use the current DSH default and the incoming message's time.
    input.sessionId = undefined
    const now = typeof body.nowMs === 'number' && Number.isSafeInteger(body.nowMs)
      ? Math.max(1, Math.min(Date.now(), body.nowMs)) : Date.now()
    const signal = AbortSignal.any([cancelled, AbortSignal.timeout(180_000)])
    return this.generate(base, input, randomBytes(16).toString('hex'), now, signal, () => undefined)
  }

  start(base: string, body: Record<string, unknown>) {
    const input = simulation(body)
    if ([...this.runs.values()].some(run => run.status === 'running')) throw new Error('请先结束当前调试')
    while (this.runs.size >= 5) this.runs.delete(this.runs.keys().next().value!)
    const runId = randomBytes(16).toString('hex')
    const run: Run = { status: 'running', controller: new AbortController(), events: [], queried: false }
    this.runs.set(runId, run)
    void this.execute(run, base, input, runId)
    return { runId }
  }

  private async execute(run: Run, base: string, input: Simulation, runId: string) {
    const { controller, events } = run
    const { signal } = controller
    const now = Date.now()
    const timer = setTimeout(() => controller.abort(new Error('本轮运行已超时')), 180_000)
    let remaining = 8 * 1024 * 1024
    const emit: Emit = event => {
      if (event.phase === 'mcp') run.queried = true
      if (remaining <= 0 || events.length > 500) return
      const raw = JSON.stringify(event.details ?? null)
      // Keep raw MCP responses as structured data for comparisons, subject to the per-run budget.
      const size = event.comparison ? remaining : Math.min(remaining, 256 * 1024)
      const details = raw.length <= size ? event.details : raw.slice(0, size) + '…（调试展示已截断）'
      remaining -= Math.min(raw.length, size)
      events.push({ ...event, details, seq: events.length + 1 })
    }
    try {
      emit({ phase: 'input', summary: `模拟 ${input.memberName} @ 机器人`, details: { ...input, now, skillDir: this.skillDir } })
      const reply = await this.generate(base, input, runId, now, signal, emit)
      signal.throwIfAborted()
      run.reply = reply
      run.status = 'completed'
    } catch (error) {
      const reason = signal.aborted ? signal.reason : error
      run.status = reason?.name === 'AbortError' ? 'cancelled' : 'failed'
      if (run.status === 'failed') {
        run.error = reason instanceof Error ? reason.message : '本轮调试失败'
        emit({ phase: 'error', summary: run.error })
      }
    } finally {
      clearTimeout(timer)
    }
  }

  poll(id: string, after: number) {
    const run = this.runs.get(id)
    if (!run) return
    const { status, events, reply, error, queried } = run
    return { runId: id, status, events: events.slice(after), reply, error, queried }
  }

  cancel(id: string) {
    const run = this.runs.get(id)
    if (!run) return
    if (run.status === 'running') run.controller.abort()
    return { runId: id }
  }

  clear() {
    for (const run of this.runs.values()) run.controller.abort()
    this.runs.clear()
  }
}
