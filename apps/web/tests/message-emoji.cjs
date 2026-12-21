// Run: node apps/web/tests/message-emoji.cjs
// Mount the real SFC in Vue's in-memory renderer, without browser/network access.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { test } = require('node:test')
const vue = require('vue')
const compiler = require('vue/compiler-sfc')
const ts = require('typescript')

const filename = path.resolve(__dirname, '../src/MessageEmoji.vue')
const parsed = compiler.parse(fs.readFileSync(filename, 'utf8'), { filename })
assert.deepEqual(parsed.errors, [])
const script = compiler.compileScript(parsed.descriptor, { id: 'emoji-regression', inlineTemplate: true })
const code = ts.transpileModule(script.content, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
const moduleExports = {}
new Function('require', 'exports', code)(name => {
  if (name === 'vue') return vue
  if (name === './api') return { readerImageUrl: url => url }
  throw new Error('Unexpected emoji dependency: ' + name)
}, moduleExports)

function node(type, text = '') { return { type, text, props: {}, children: [], parent: null } }
function remove(child) {
  if (!child.parent) return
  const siblings = child.parent.children
  siblings.splice(siblings.indexOf(child), 1)
  child.parent = null
}
const renderer = vue.createRenderer({
  createElement: type => node(type), createText: text => node('#text', text), createComment: text => node('#comment', text),
  setText: (target, text) => { target.text = text },
  setComment: (target, text) => { target.text = text },
  setElementText: (target, text) => { target.text = text; target.children = [] },
  patchProp: (target, key, previous, value) => { target.props[key] = value },
  insert(child, parent, anchor = null) {
    remove(child)
    const at = anchor ? parent.children.indexOf(anchor) : -1
    parent.children.splice(at < 0 ? parent.children.length : at, 0, child)
    child.parent = parent
  },
  remove,
  parentNode: target => target.parent,
  nextSibling: target => target.parent?.children[target.parent.children.indexOf(target) + 1] || null,
})

function harness(emoji) {
  const root = node('root')
  const state = vue.reactive({ emoji })
  const app = renderer.createApp({ setup: () => () => vue.h(moduleExports.default, { emoji: state.emoji }) })
  app.mount(root)
  function all(type, target = root) {
    return [...(target.type === type ? [target] : []), ...target.children.flatMap(child => all(type, child))]
  }
  return { state, all, close: () => app.unmount() }
}

test('caption and original animated asset render together with lazy native image loading', async t => {
  const url = '/api/reader/recent/emoji?message_id=custom-gif'
  const h = harness({ label: '自定义表情', url })
  t.after(h.close)
  assert.equal(h.all('strong')[0].text, '[自定义表情]')
  assert.equal(h.all('a')[0].props.href, url)
  assert.equal(h.all('a')[0].props.target, '_blank')
  assert.equal(h.all('img')[0].props.src, url)
  assert.equal(h.all('img')[0].props.loading, 'lazy')
  assert.equal(h.all('img')[0].props.alt, '自定义表情')
  assert.equal(h.all('small')[0].text, '正在载入表情…')
  h.all('img')[0].props.onLoad()
  await vue.nextTick()
  assert.equal(h.all('small').length, 0)
})

test('failed assets retain their caption and retry loading the original media', async t => {
  const url = '/api/reader/recent/emoji?message_id=store-gif'
  const h = harness({ label: '摊手', url })
  t.after(h.close)
  h.all('img')[0].props.onError()
  await vue.nextTick()
  assert.equal(h.all('strong')[0].text, '[摊手]')
  assert.equal(h.all('img').length, 0)
  assert.match(h.all('p')[0].text, /表情暂时无法读取/)
  assert.equal(h.all('p')[0].props.role, 'status')
  h.all('button')[0].props.onClick()
  await vue.nextTick()
  assert.equal(h.all('img')[0].props.src, url + '&retry=1')
  assert.equal(h.all('a')[0].props.href, url)
  assert.equal(h.all('p').length, 0)
  h.state.emoji = { label: '另一个表情', url: '/api/reader/recent/emoji?message_id=next' }
  await vue.nextTick()
  assert.equal(h.all('img')[0].props.src, h.state.emoji.url)
  assert.equal(h.all('strong')[0].text, '[另一个表情]')
})

test('missing URLs show the backend explanation without requesting an empty image source', async t => {
  const h = harness({ label: '商店表情', url: '', detail: '无法确定表情所在会话' })
  t.after(h.close)
  assert.equal(h.all('strong')[0].text, '[商店表情]')
  assert.equal(h.all('img').length, 0)
  assert.equal(h.all('a').length, 0)
  assert.equal(h.all('button').length, 0)
  assert.equal(h.all('p')[0].text, '无法确定表情所在会话')
})
