import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentTool, Emit } from './contracts.js'

const INLINE = 10_000
const TOTAL = 30_000
const CALLS = 16
const STORAGE = 16 * 1024 * 1024

export const DIALOGUE = '自由对话'
export const dialogueTools = new Set([
  'find_group_members', 'search_group_messages', 'summarize_group_messages', 'query_group_context',
])

export class DialogueResults {
  private readonly started = performance.now()
  private readonly files = new Map<string, string>()
  private directory?: Promise<string>
  private stored = 0
  private calls = 0
  private used = 0

  constructor(private readonly emit: Emit, initial: unknown) {
    this.used = Array.from(JSON.stringify(initial)).length
  }

  begin() {
    this.calls++
    if (this.calls <= CALLS && this.used < TOTAL && performance.now() - this.started < 145_000) return
    this.progress('已达自由对话查询预算')
    throw new Error('本轮已达到查询预算，请用已核对的信息回复，或请提问者缩小范围。')
  }

  private progress(summary: string, details = {}) {
    this.emit({ phase: 'dialogue_budget', summary, details: {
      calls: this.calls, maxCalls: CALLS, readChars: this.used, maxReadChars: TOTAL, ...details,
    } })
  }

  private charge(text: string) {
    const size = Array.from(text).length
    if (this.used + size > TOTAL) {
      this.progress('补读会超过累计阅读上限')
      throw new Error('剩余阅读预算不足，请缩小查询范围或根据已有证据回复。')
    }
    this.used += size
    this.progress('计入本轮阅读量')
    return text
  }

  async deliver(result: string, signal: AbortSignal): Promise<string> {
    const size = Array.from(result).length
    if (size <= INLINE) return this.charge(result)
    const bytes = Buffer.byteLength(result)
    if (this.stored + bytes > STORAGE) {
      this.progress('结果超出本轮文件容量')
      throw new Error('本次结果无法保存，请缩小查询范围。')
    }
    this.stored += bytes
    const id = 'R' + this.calls + '-' + this.stored
    const preview = Array.from(result).slice(0, Math.min(400, Math.max(0, TOTAL - this.used - 400))).join('')
    const envelope = this.charge(JSON.stringify({
      result_id: id, total_chars: size, preview, file_format: 'JSON 文本',
      next_offset: 0, instruction: '用 read_query_result 按结果编号分段读取。偏移按 Unicode 码点计数。',
    }))
    try {
      this.directory ??= mkdtemp(join(tmpdir(), 'wechat-bot-dialogue-'))
      const path = join(await this.directory, id + '.json')
      await writeFile(path, result, { encoding: 'utf8', signal })
      this.files.set(id, path)
    } catch {
      signal.throwIfAborted()
      this.progress('无法保存长结果')
      throw new Error('临时文件保存失败，请缩小查询范围。')
    }
    this.progress('长结果已保存，可由本轮分段读取', { resultId: id, totalChars: size, bytes })
    return envelope
  }

  readonly reader: AgentTool = {
    name: 'read_query_result',
    description: '读取本轮查询保存的长结果。输入结果编号和从零开始的字符偏移，可按返回的 next_offset 继续。每次至多 4,000 字。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['result_id'],
      properties: {
        result_id: { type: 'string' },
        offset: { type: 'integer', minimum: 0, default: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 4000, default: 2000 },
      },
    },
    execute: async (args, signal) => {
      const path = typeof args.result_id === 'string' ? this.files.get(args.result_id) : undefined
      if (!path) throw new Error('请使用本轮工具返回的结果编号')
      const offset = args.offset ?? 0
      const limit = args.limit ?? 2000
      if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0
          || typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 4000) throw new Error('读取范围无效')
      const chars = Array.from(await readFile(path, { encoding: 'utf8', signal }))
      const end = Math.min(offset + limit, chars.length)
      return {
        text: chars.slice(offset, end).join(''), next_offset: end < chars.length ? end : null,
        total_chars: chars.length,
      }
    },
  }

  async dispose() {
    this.files.clear()
    if (this.directory) await this.directory.then(path => rm(path, { recursive: true, force: true })).catch(() => {
      this.progress('未能立即清理临时结果')
    })
  }
}
