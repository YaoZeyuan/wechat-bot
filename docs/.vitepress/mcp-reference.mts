import { tools } from '../../apps/server/src/mcp/tools.ts'

type Field = {
  type?: string
  anyOf?: Field[]
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
  default?: unknown
  description?: string
}

function fieldType(field: Field): string {
  if (field.anyOf) return field.anyOf.map(fieldType).join(' 或 ')
  if (field.minimum !== undefined) return `整数 ${field.minimum}–${field.maximum}`
  if (field.minLength !== undefined) return `字符串 ${field.minLength}–${field.maxLength} 字符`
  return field.type ?? ''
}

export function mcpReference(name: string) {
  const tool = tools.find(entry => entry.name === name)
  if (!tool) throw new Error('未知的 MCP 工具 ' + name)
  const { inputSchema, outputSchema } = tool
  const rows = Object.entries<Field>(inputSchema.properties).map(([key, field]) => {
    const required = inputSchema.required.includes(key) ? '必填' : '可选'
    const fallback = field.default === undefined ? '—' : `\`${field.default}\``
    return `| \`${key}\` | ${fieldType(field)} | ${required} | ${fallback} | ${field.description ?? ''} |`
  })
  return [
    `**\`${tool.name}\`**　${tool.description}`,
    '',
    '| 参数 | 类型与范围 | 必填性 | 默认值 | 说明 |',
    '| --- | --- | --- | --- | --- |',
    ...rows,
    '',
    '::: details 展开 tools/list 的输入与返回结构',
    '```json',
    JSON.stringify({ inputSchema, outputSchema }, null, 2),
    '```',
    ':::',
  ].join('\n')
}
