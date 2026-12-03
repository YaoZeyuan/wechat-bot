import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempDisposableSync, readFileSync, readdirSync } from 'node:fs'
import { EOL, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const manifest = JSON.parse(readFileSync(new URL('./plugin.node.json', import.meta.url), 'utf8'))

function run(text: string, directory: string) {
  assert.equal(manifest.runtime, 'node')
  const entry = fileURLToPath(new URL(manifest.entry, import.meta.url))
  return JSON.parse(execFileSync(process.execPath, [entry], {
    input: JSON.stringify({
      version: 1,
      preview: true,
      event: { group_id: 'fixture@chatroom', message_id: 'fixture:1', text },
      settings: { heading: '自定义群聊回执' },
      output_directory: directory,
    }),
    encoding: 'utf8',
  }))
}

test('returns ordered text and attachment with the configured heading', () => {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'wechat-bot-receipt-test-'))
  try {
    assert.deepEqual(run('生成回执', directory.path), {
      operations: [
        { type: 'text', text: '自定义群聊回执已生成。' },
        { type: 'file', path: '回执.txt' },
      ],
    })
    assert.equal(readFileSync(join(directory.path, '回执.txt'), 'utf8'),
      ['自定义群聊回执', '群聊 ID：fixture@chatroom', '消息 ID：fixture:1', ''].join(EOL))
  } finally {
    directory.remove()
  }
})

test('the no-operation trigger leaves the output directory empty', () => {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'wechat-bot-receipt-test-'))
  try {
    assert.deepEqual(run(' 回执无操作  ', directory.path), { operations: [] })
    assert.deepEqual(readdirSync(directory.path), [])
  } finally {
    directory.remove()
  }
})
