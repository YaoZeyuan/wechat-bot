const beijingOffsetMs = 8 * 60 * 60 * 1_000

export const chatSummaryMetadata = {
  name: '聊天梳理',
  description: '按北京时间梳理指定日期的群聊，发送 PDF',
  default_enabled: false,
  version: '1.0.0',
  capability: '模型 API、PDF、手机发送',
} as const

export function summaryCommand(text: string, timestampMs: number): [countOrDay: number | string, refresh: boolean] | null {
  const command = text.trim()
  const count = /^梳理\s*([0-9]{1,3})$/.exec(command)
  if (count) return [Number(count[1]), false]

  const matched = /^(重新梳理|梳理)(?:\s*([0-9]{8}))?$/.exec(command)
  if (!matched) return null
  const date = matched[2]
  let day: string
  if (date) {
    day = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`
    const parsed = Date.parse(`${day}T00:00:00Z`)
    if (day.startsWith('0000') || !Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== day) {
      throw new RangeError('日期无效，请使用 YYYYMMDD 格式，例如 梳理20261111。')
    }
  } else {
    day = new Date(timestampMs + beijingOffsetMs).toISOString().slice(0, 10)
  }
  return [day, matched[1] === '重新梳理']
}

export function summaryFilename(groupId: string, originalName: string | undefined, day: string): string {
  const safe = (originalName?.trim() || groupId).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
  const name = Array.from(safe).slice(0, 50).join('')
  return `群聊梳理-${name}-${day.replaceAll('-', '')}.pdf`
}
