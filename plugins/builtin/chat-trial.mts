interface EvidenceRow {
  user_id: string
  wechat_user_id?: string | null
}

interface Notice {
  uid: string
  notify_content: string
  wechat_user_id: string | null
}

export function restoreNames(text: string, names: Record<string, string>): string {
  return text.replace(/(?<![A-Za-z0-9_])@?U[0-9]+(?![A-Za-z0-9_])/gi, (token) => {
    const name = names[`@${token.replace(/^@/, '').toUpperCase()}`]
    return name === undefined ? token : (token.startsWith('@') ? '@' : '') + name
  })
}

export function validateDecision(text: string, evidence: Record<string, EvidenceRow>): Notice[] {
  const value: unknown = JSON.parse(text)
  if (!isRecord(value) || Object.keys(value).length !== 1 || !Array.isArray(value.verdicts)) {
    throw new Error('裁决须包含 verdicts 数组')
  }
  const members = new Map(Object.values(evidence).map(row => [row.user_id, row.wechat_user_id ?? null]))
  const seen = new Set<string>()
  return value.verdicts.map((verdict: unknown) => {
    if (!isRecord(verdict) || Object.keys(verdict).length !== 2
        || typeof verdict.uid !== 'string' || typeof verdict.notify_content !== 'string') {
      throw new Error('裁决必须提供成员代号和通知文案')
    }
    const uid = verdict.uid.trim().replace(/^@/, '')
    if (!members.has(uid) || seen.has(uid)) throw new Error(`未知或重复成员代号：${uid}`)
    if (!verdict.notify_content.trim()) throw new Error(`${uid} 缺少通知文案`)
    seen.add(uid)
    return { uid, notify_content: verdict.notify_content, wechat_user_id: members.get(uid) ?? null }
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function judgePrompt(transcript: string, intro: string, rules: string): string {
  const readable = transcript.replace(/^M[0-9]+ (@U[0-9]+)：/gm,
    (_match, member: string, offset: number) => `${offset ? '\n' : ''}${member}：\n`)
  return `【群规】\n${intro}\n${rules}\n\n请给出可读判词，说明涉及的成员、违规发言和判定理由。\n\n【原始发言】\n${readable}`
}

export function formatElapsed(seconds: number): string {
  if (!Number.isFinite(seconds)) throw new RangeError('无效的耗时')
  const [mantissa, exponent = '0'] = Math.abs(seconds).toString().split('e')
  const [whole, fraction = ''] = mantissa.split('.')
  const places = Number(exponent) + 2 - fraction.length
  const digits = BigInt(whole + fraction)
  const divisor = 10n ** BigInt(Math.max(-places, 0))
  const scaled = digits * 10n ** BigInt(Math.max(places, 0))
  const cents = scaled / divisor + (seconds >= 0 && scaled % divisor !== 0n ? 1n : 0n)
  return `${seconds < 0 ? '-' : ''}${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`
}
