export function normalizeSenderText(value: string) {
  return value.replace(/\r\n?/g, '\n').replace(/\p{Cc}/gu, char => char === '\n' || char === '\t' ? char : '')
}

export function senderTextPreview(value: string, maxChars: number) {
  const normalized = normalizeSenderText(value)
  const lines = normalized.split('\n')
  const chars = Array.from(normalized).length
  const warnings = []
  if (normalized !== value) warnings.push('文本已规范化：CRLF 转为 LF、控制字符已移除')
  if (chars > maxChars) warnings.push(chars + ' 字超过上限 ' + maxChars + '，会被拒绝发送')
  if (!normalized.trim()) warnings.push('规范化后只剩空白，会被拒绝发送')
  return {
    normalized_text: normalized, chars, original_chars: Array.from(value).length, lines: lines.length,
    probe: Array.from(lines.find(line => line.trim())?.trim() || '').slice(0, 8).join(''), warnings,
  }
}

export function senderTextParts(value: string) {
  const chars = Array.from(value)
  if (chars.length <= 500) return [value]
  const parts = []
  let start = 0
  while (chars.length - start > 500 && parts.length < 5) {
    const newline = chars.slice(start + 400, start + 500).indexOf('\n')
    const end = start + (newline >= 0 ? 401 + newline : 500)
    parts.push(chars.slice(start, end).join(''))
    start = end
  }
  if (parts.length === 5) parts[4] += '……(此处略去' + (chars.length - start) + '字)'
  else if (start < chars.length) parts.push(chars.slice(start).join(''))
  return parts.map((part, index) => '(' + (index + 1) + '/' + parts.length + ')' + part)
}
