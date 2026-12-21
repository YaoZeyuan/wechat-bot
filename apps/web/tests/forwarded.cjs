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

test('forwarded articles retain a card without an actionable URL and never leak the label into its title', () => {
  const url = 'https://mp.weixin.qq.com/s?mid=1&idx=2#rd'
  const record = { text: '', forwarded: [
    row('[链接] 读书笔记\r\n读后感', { kind: 'link', url }),
    row('[链接] [链接] 没有网址\n仍有摘要', { kind: 'link' }),
    row('[链接] 不可信的文章', { kind: 'link', url: 'javascript:alert(1)' }),
    row('[链接] 保留用户文本', { kind: 'text' }),
  ] }
  assert.equal(recordSummary(record), '林：[链接] 读书笔记\n林：[链接] 没有网址\n林：[链接] 不可信的文章…')
  const { rows } = recordPage(record)
  assert.equal(rows[0].link, url)
  assert.equal(rows[0].text, '读书笔记')
  assert.equal(rows[0].description, '读后感')
  assert.equal(rows[1].text, '没有网址')
  assert.equal(rows[1].description, '仍有摘要')
  for (const item of rows.slice(1, 3)) {
    assert.equal(item.isLink, true)
    assert.equal(item.link, undefined)
  }
  assert.equal(rows[3].isLink, false)
  assert.equal(rows[3].text, '[链接] 保留用户文本')
})

test('article covers are local only and excluded from the image viewer', () => {
  const cover = '/api/reader/recent/forwarded-image?item=1.0'
  const { rows, images } = recordPage({ text: '', forwarded: [
    row('[链接] 文章', { kind: 'link', cover_url: cover }),
    row('[链接] 外部封面', { kind: 'link', cover_url: 'https://example.org/pixel' }),
    row('文本', { kind: 'text', cover_url: cover }),
  ] })
  assert.equal(rows[0].cover, cover)
  assert.equal(rows[1].cover, undefined)
  assert.equal(rows[2].cover, undefined)
  assert.deepEqual(images, [])
})

test('official articles have the same fields as direct shares, with no fake title, summary or account', () => {
  const url = 'https://mp.weixin.qq.com/s/demo'
  const cover = '/api/reader/recent/forwarded-image?item=0'
  const { rows } = recordPage({ text: '', forwarded: [
    row('[链接] 有标题', { kind: 'link', url, cover_url: cover, article: { title: '有标题', description: '', source: '山野手记' } }),
    row('[链接] 只有摘要', { kind: 'link', url, article: { title: '', description: '只有摘要', source: '' } }),
    row('[链接] 其他网页', { kind: 'link', url: 'https://mp.weixin.qq.com.example.org/' }),
  ] })
  assert.deepEqual(rows[0].article, { title: '有标题', description: '', source: '山野手记', url, cover: '', local_cover: cover })
  assert.deepEqual(rows[1].article, { title: '', description: '只有摘要', source: '', url, cover: '', local_cover: undefined })
  assert.equal(rows[2].article, undefined)
})
