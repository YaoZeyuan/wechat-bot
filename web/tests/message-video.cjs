// Exercise the real compiled Vue component with synthetic props and no media requests.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const vue = require('vue')
const { renderToString } = require('vue/server-renderer')
const compiler = require('vue/compiler-sfc')
const ts = require('typescript')

const filename = path.resolve(__dirname, '../src/MessageChannelPost.vue')
const { descriptor, errors } = compiler.parse(fs.readFileSync(filename, 'utf8'), { filename })
assert.deepEqual(errors, [])
const script = compiler.compileScript(descriptor, { id: 'video-regression', inlineTemplate: true })
const output = ts.transpileModule(script.content, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
const moduleExports = {}
new Function('require', 'exports', output)(name => {
  if (name === 'vue') return vue
  if (name === './api') return { readerImageUrl: url => url.replace(/^\/api\//, '/fixture-api/') }
  throw new Error('Unexpected video component dependency: ' + name)
}, moduleExports)

function render(props) {
  const view = moduleExports.default.setup(props, { expose() {} })
  const renderCache = []
  return () => view({}, renderCache)
}

test('local video poster shares the channel layout, retains the application title and falls back on failure', async () => {
  const url = '/api/reader/recent/video-cover?message_id=fixture'
  const view = render({ video: { text: '会议片段', video_card: { duration: '00:12', cover_url: url } } })
  const figure = view()
  const html = await renderToString(figure)
  assert.match(html, /src="\/fixture-api\/reader\/recent\/video-cover\?message_id=fixture"/)
  assert.match(html, /class="play-symbol"/)
  assert.match(html, /class="video-duration">00:12</)
  assert.match(html, /<figcaption>会议片段<\/figcaption>/)
  assert.doesNotMatch(html, /class="channel-author"/)

  const image = figure.children[0].children.find(child => child.type === 'img')
  image.props.onError({ currentTarget: { getAttribute: () => image.props.src } })
  const fallback = await renderToString(view())
  assert.match(fallback, /\[视频: 00:12\]/)
  assert.match(fallback, /会议片段/)
  assert.doesNotMatch(fallback, /<figure|<img|play-symbol/)
})

test('cached video labels normalize to total minutes and seconds, including hour-long recordings', async () => {
  for (const [label, expected] of [
    ['视频: 12', '[视频: 00:12]'], ['视频: 01:02:03', '[视频: 62:03]'],
    ['视频: 120:09', '[视频: 120:09]'], ['视频', '[视频]'], ['视频: 00:99', '[视频]'],
  ]) {
    const html = await renderToString(render({ video: { message_label: label, text: '' } })())
    assert.ok(html.includes(expected), html)
  }
})

test('channel post retains its author and the alternative thumbnail when the primary poster fails', async () => {
  const view = render({ post: { title: '短片', author: '测试视频号', cover_url: 'https://mmbiz.qpic.cn/full', thumbnail_url: 'https://mmbiz.qpic.cn/thumb' } })
  const figure = view()
  const image = figure.children[0].children.find(child => child.type === 'img')
  image.props.onError({ currentTarget: { getAttribute: () => image.props.src } })
  const html = await renderToString(view())
  assert.match(html, /src="https:\/\/mmbiz.qpic.cn\/thumb"/)
  assert.match(html, /class="channel-author"/)
  assert.match(html, /测试视频号/)
  assert.doesNotMatch(html, /class="video-duration"/)
})
