const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const ts = require('typescript')
const vue = require('vue')
const { renderToString } = require('vue/server-renderer')
const compiler = require('vue/compiler-sfc')

const filename = path.resolve(__dirname, '../src/AccountPush.vue')
const { descriptor, errors } = compiler.parse(fs.readFileSync(filename, 'utf8'), { filename })
assert.deepEqual(errors, [])
const script = compiler.compileScript(descriptor, { id: 'account-push', inlineTemplate: true })
const output = ts.transpileModule(script.content, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
const compiled = {}
new Function('require', 'exports', output)(name => {
  if (name === 'vue') return vue
  if (name === './web-url') return require('../src/web-url.ts')
  if (name === './ConsoleIcon.vue') return () => vue.h('svg')
  throw new Error('Unexpected dependency: ' + name)
}, compiled)

function setup(articles) {
  const message = { messageId: 'test', timestampMs: new Date(2020, 11, 8, 9, 5).getTime(), articles }
  const view = compiled.default.setup({ message }, { expose() {} })
  let tree
  const wrapper = { render: (...args) => (tree = view(...args)) }
  return { render: () => renderToString(vue.h(wrapper)), fail: () => findImage(tree).props.onError() }
}

function findImage(node) {
  if (node.type === 'img') return node
  if (Array.isArray(node.children)) return node.children.map(findImage).find(Boolean)
}

const article = { title: '读书随笔', description: '春天的故事', url: 'https://mp.weixin.qq.com/s/a', cover: 'http://mmbiz.qpic.cn/1' }

test('single push shows the title and description with a dated cover, and stays readable on image failure', async () => {
  const view = setup([article])
  const html = await view.render()
  assert.match(html, /12月8日 09:05/)
  assert.match(html, /https:\/\/mmbiz\.qpic\.cn\/1/)
  assert.match(html, /referrerpolicy="no-referrer"/)
  assert.match(html, /读书随笔[\s\S]*春天的故事/)
  view.fail()
  const fallback = await view.render()
  assert.doesNotMatch(fallback, /<img|push-pictures/)
  assert.match(fallback, /href="https:\/\/mp.weixin.qq.com\/s\/a"/)
  assert.match(fallback, /读书随笔[\s\S]*春天的故事/)
})

test('digest entries open independently, keep their order and drop unsafe links and thumbnails', async () => {
  const view = setup([article, { ...article, title: '次条', url: 'https://example.org/2', cover: '' },
    { ...article, title: '仅供阅读', url: 'javascript:alert(1)', cover: 'https://qpic.cn.example.org/pixel' }])
  const html = await view.render()
  assert.match(html, /lead overlay/)
  assert.match(html, /读书随笔[\s\S]*次条[\s\S]*仅供阅读/)
  assert.deepEqual(Array.from(html.matchAll(/href="([^"]+)"/g), match => match[1]), [article.url, 'https://example.org/2'])
  assert.doesNotMatch(html, /javascript|pixel|春天的故事/)
  view.fail()
  assert.doesNotMatch(await view.render(), /overlay|<img/)
})

test('album previews keep three distinct trusted pictures and show the full count', async () => {
  const pictures = ['1', '2', '2', '3', '4'].map(id => 'https://mmbiz.qpic.cn/' + id)
  const html = await setup([{ ...article, pictures, picture_count: 7 }]).render()
  assert.deepEqual(Array.from(html.matchAll(/src="([^"]+)"/g), match => match[1]), [pictures[0], pictures[1], pictures[3]])
  assert.match(html, /7 张图片/)
})
