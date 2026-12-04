import assert from 'node:assert/strict'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { decodeMessage } from '../../dist/messages/message-content.js'
import { offlineCard } from '../../dist/exports/offline-cards.js'
import { transcriptDetails } from '../../dist/messages/transcript.js'

const app = (type, body) => `<msg><appmsg><type>${type}</type>${body}</appmsg></msg>`
const plain = (content, type) => decodeMessage(content, null, BigInt(type), null)

test('message projection keeps business fields and avoids resource credentials', () => {
  const compressed = zstdCompressSync(Buffer.from('wxid_fixture:\n可读取的文本'))
  const message = decodeMessage(compressed, '<msgsource><atuserlist>group_target,self</atuserlist></msgsource>', 1n, 'wxid_fixture')
  assert.equal(message.text, '可读取的文本')
  assert.deepEqual(message.mentioned_user_ids, ['group_target', 'self'])
  assert.equal(plain('<msg><voicemsg voicelength="1234" aeskey="private"/></msg>', 34).message_label, '语音消息:1.2秒')
  assert.deepEqual(plain('<msg><videomsg playlength="120"/></msg>', 43).video_card, { duration: '02:00' })
  assert.deepEqual(plain(app(50, '<findernamecard><username>service@finder</username><nickname>样例</nickname><auth_job>作者</auth_job><auth_icon>1</auth_icon></findernamecard>'), 49).profile_card,
    { name: '样例', subtitle: '作者', verified: true })
  assert.match(plain(app(2001, '<wcpayinfo><receivertitle>祝福</receivertitle><nativeurl>private</nativeurl></wcpayinfo>'), 49).text, /^祝福$/)
  assert.deepEqual(plain(app(2000, '<wcpayinfo><feedesc>¥1</feedesc><pay_memo>示例</pay_memo></wcpayinfo>'), 49).transfer_card,
    { amount: '¥1', note: '示例' })
  assert.deepEqual(plain(app(57, '<title>答复</title><refermsg><type>3</type><displayname>同事</displayname></refermsg>'), 49).quotes,
    [{ sender: '同事', text: '[图片]' }])
  const restored = decodeMessage(app(57, '<refermsg><type>57</type><svrid>9007199254740997</svrid><displayname>引用人</displayname></refermsg>'),
    null, 49n, null, id => {
      assert.equal(id, '9007199254740997')
      return { content: app(57, '<title>远端父消息</title><refermsg><type>1</type><content>消息</content></refermsg>'), sender: '' }
    })
  assert.deepEqual(restored.quotes, [{ sender: '引用人', text: '远端父消息' }, { sender: '', text: '消息' }])
  assert.equal(plain(app(5, '<title>页面</title><url>https://xhslink.com/demo</url><thumburl>https://example.invalid/pic</thumburl>'), 49).link.source, '小红书')
  assert.equal(plain(app(5, '<title>页面</title><url>https://xhslink.com/demo</url><thumburl>https://example.invalid/pic</thumburl>'), 49).link.cover, '')
  assert.equal(plain('<sysmsg type="revokemsg"><revokemsg><content>bad</content></revokemsg></sysmsg>', 10000).text, '撤回了一条消息')
})

test('exported link has a separate visit button and its own thumbnail', () => {
  const item = plain(app(5, '<title><![CDATA[阅读 <条目>]]></title><des>介绍</des><url>https://example.org/info?a=1&amp;b=2</url>'), 49)
  const html = offlineCard(item, 'resource/img/example.jpg')
  assert.match(html, /<h2>阅读 &lt;条目&gt;<\/h2>/)
  assert.match(html, /<div class="card-body"><p>介绍<\/p><img class="card-thumb"/)
  assert.match(html, /<a href="https:\/\/example.org\/info\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">点击访问<\/a>/)
  assert.equal(offlineCard({ ...item, link: { ...item.link, url: 'javascript:alert(1)' } }), undefined)
})

test('the TXT and HTML archives retain nested forwarded messages and quoted content', () => {
  const forwarded = { ...plain(app(19, '<title>合并转发</title>'), 49),
    forwarded: [{ sender: '示例发送人', time: '09:01', text: '<内部消息>', depth: 2, quotes: [{ sender: '', text: '引用内容' }] }] }
  assert.match(transcriptDetails(forwarded), /示例发送人[\s\S]*<内部消息>[\s\S]*引用内容/)
  assert.match(offlineCard(forwarded), /示例发送人[\s\S]*&lt;内部消息&gt;[\s\S]*引用内容/)
})
