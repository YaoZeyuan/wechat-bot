const assert = require('node:assert/strict')
const { test } = require('node:test')
const { recordPage, recordSummary, recordTitle } = require('../src/forwarded.ts')

function row(text, props) {
  return { text, sender: '林', time: '2026-12-05 09:20:14', quotes: [], ...props }
}

test('forwarded cards prefer original group titles, summarize at most three entries and keep one image label', () => {
  const record = { text: '周末读书会的聊天记录', forwarded: [
    row('[图片][图片]', { kind: 'image' }),
    row('第二行\n继续'),
    row('聊天记录', { kind: 'record', forwarded: [row('详情')] }),
    row('第四行'),
  ] }
  assert.equal(recordTitle(record), '周末读书会的聊天记录')
  assert.equal(recordTitle({ text: '' }), '群聊的聊天记录')
  assert.equal(recordSummary(record), '林：[图片]\n林：第二行 继续\n林：[聊天记录]…')
})

test('forwarded pages expose one level at a time and preserve day changes, photos and captions', () => {
  const source = '/api/reader/recent/forwarded-image?index=2'
  const nested = row('子记录', { kind: 'record', forwarded: [row('[图片]', { image_url: source })] })
  const page = recordPage({ text: '标题', forwarded: [
    row('[图片][图片]', { kind: 'image' }), row('[图片] 测试说明', { image_url: source }),
    row('跨月', { time: '2027年1月2日 上午 8:30' }), nested,
  ] })
  assert.equal(page.date, '2026年12月5日 至 2027年1月2日')
  assert.equal(page.rows[0].text, '')
  assert.equal(page.rows[0].clock, '09:20:14')
  assert.equal(page.rows[1].showAvatar, false)
  assert.equal(page.rows[1].text, '测试说明')
  assert.equal(page.rows[2].showAvatar, true)
  assert.equal(page.rows[2].clock, '上午 8:30')
  assert.deepEqual(page.images, [source])
  assert.equal(page.rows.length, 4)
  assert.deepEqual(recordPage(nested).images, [source])
})

test('forwarded resources stay local and only safe links are clickable', () => {
  const list = [
    row('[图片]', { image_url: 'https://remote.invalid/pixel', avatar_url: '//remote.invalid/avatar' }),
    row('危险', { url: 'javascript:alert(1)' }),
    row('凭据', { url: 'https://user:pass@remote.invalid/' }),
    row('[链接] 示例文章', { url: 'https://example.invalid/article' }),
  ]
  const { rows, images } = recordPage({ text: '', forwarded: list })
  assert.deepEqual(images, [])
  assert.equal(rows[0].avatar, undefined)
  assert.equal(rows[1].link, undefined)
  assert.equal(rows[2].link, undefined)
  assert.equal(rows[3].link, 'https://example.invalid/article')
  assert.equal(rows[3].text, '示例文章')
})
