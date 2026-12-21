import { readFileSync, writeFileSync } from 'node:fs'
import { EOL } from 'node:os'
import { join } from 'node:path'

interface ReceiptRequest {
  event: { text: string; group_id: string; message_id: string }
  settings: { heading: string }
  output_directory: string
}

const { event, settings, output_directory: outputDirectory }: ReceiptRequest = JSON.parse(readFileSync(0, 'utf8'))

if (event.text.trim() === '回执无操作') {
  console.log(JSON.stringify({ operations: [] }))
} else {
  const filename = '回执.txt'
  const lines = [settings.heading, `群聊 ID：${event.group_id}`, `消息 ID：${event.message_id}`, '']
  writeFileSync(join(outputDirectory, filename), lines.join(EOL), 'utf8')
  console.log(JSON.stringify({
    operations: [
      { type: 'text', text: `${settings.heading}已生成。` },
      { type: 'file', path: filename },
    ],
  }))
}
