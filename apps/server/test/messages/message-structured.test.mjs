import assert from 'node:assert/strict'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { decodeMessage } from '../../dist/messages/message-content.js'
import { forwardedMedia } from '../../dist/messages/message-structured.js'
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
  const forwarded = plain(app(19, `<title>合并转发</title><recorditem><recordinfo><datalist>
    <dataitem datatype="17"><recordxml><recordinfo><datalist>
      <dataitem datatype="1"><sourcename>示例发送人</sourcename><sourcetime>09:01</sourcetime>
        <datadesc>&lt;内部消息&gt;</datadesc><refermsgitem><type>1</type><content>引用内容</content></refermsgitem>
      </dataitem>
    </datalist></recordinfo></recordxml></dataitem>
    </datalist></recordinfo></recorditem>`), 49)
  assert.match(transcriptDetails(forwarded), /示例发送人[\s\S]*<内部消息>[\s\S]*引用内容/)
  assert.match(offlineCard(forwarded), /示例发送人[\s\S]*&lt;内部消息&gt;[\s\S]*引用内容/)
})

const escapeXml = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const record = (items, title = '') => `<recordinfo><title>${title}</title><datalist>${items}</datalist></recordinfo>`

test('forwarded image hints stay local and preserve positions among other data types', () => {
  const image = `<dataitem datatype="02" dataid="original-id"><sourcename>小李</sourcename>
    <sourcetime>2026-11-15 15:22:03</sourcetime><sourceheadurl>http://wx.qlogo.cn/avatar</sourceheadurl>
    <fullmd5>${'A'.repeat(32)}</fullmd5><thumbfullmd5>${'b'.repeat(32)}</thumbfullmd5>
    <dataitemsource><fromusr>fixture@chatroom</fromusr><realchatname>wxid_sender</realchatname>
      <sourceid>9007199254740997</sourceid><hashusername>original-hash</hashusername>
      <createtime>1710000002</createtime></dataitemsource>
    <datatitle>[图片]</datatitle><datadesc>[图片][图片]</datadesc>
    <cdnthumburl>private</cdnthumburl><cdnthumbkey>private</cdnthumbkey></dataitem>`
  const body = record('<dataitem datatype="1"><datadesc>看图</datadesc></dataitem>' + image
    + '<dataitem datatype="9999"><datatitle>新消息</datatitle></dataitem>', '设计组的聊天记录')
  const msg = plain(app(19, `<title>群聊的聊天记录</title><recorditem><![CDATA[${body}]]></recorditem>`), 49)
  assert.equal(msg.text, '设计组的聊天记录')
  assert.deepEqual(msg.forwarded.map(row => row.text), ['看图', '[图片]', '[其他消息 · 类型 ID 9999] 新消息'])
  assert.equal(msg.forwarded[1].kind, 'image')
  assert.equal(msg.forwarded[1].time, '2026-11-15 15:22:03')
  assert.deepEqual(forwardedMedia.get(msg.forwarded[1]), {
    dataId: 'original-id', md5: 'a'.repeat(32), thumbMd5: 'b'.repeat(32), sourceId: '9007199254740997',
    senderId: 'wxid_sender', senderHash: 'original-hash', sourceTime: '1710000002', roomId: 'fixture@chatroom',
    avatarUrl: 'https://wx.qlogo.cn/avatar',
  })
  assert.doesNotMatch(JSON.stringify(msg), /original-id|original-hash|9007199254740997|qlogo|private|wxid_sender|fixture@chatroom|a{32}|b{32}/i)
  assert.equal(transcriptDetails(msg).match(/\[图片\]/g)?.length, 1)
})

test('nested records decode XML entities, CDATA and direct children without flattening', () => {
  const leaf = record(`<dataitem datatype="2" dataid="child-image"><datadesc>[图片] 设计稿</datadesc></dataitem>
    <dataitem datatype="5"><datatitle>文档</datatitle><link>https://example.org/?a=1&amp;b=2</link></dataitem>`)
  const child = record(`<dataitem datatype="17"><datatitle>两人的聊天记录</datatitle>
    <recorditem>${escapeXml(escapeXml(leaf))}</recorditem>
    <dataitemsource><createtime>1704067200000</createtime></dataitemsource></dataitem>`, '讨论组的聊天记录')
  const outer = record(`<dataitem datatype="17"><recordxml><![CDATA[${child}]]></recordxml>
    <fromnewmsgid>9007199254741234</fromnewmsgid><dataitemsource><sourceid>123</sourceid></dataitemsource></dataitem>
    <dataitem datatype="1"><datadesc>最外层</datadesc></dataitem>`)
  const xml = `sender:\r\n<msg><appmsg><recordxml>${escapeXml(outer)}</recordxml></appmsg></msg>`
  const msg = decodeMessage(zstdCompressSync(Buffer.from(xml)), null, (19n << 32n) | 49n, 'sender')
  assert.equal(msg.text, '群聊的聊天记录')
  assert.equal(msg.forwarded.length, 2)
  const first = msg.forwarded[0]
  assert.equal(first.kind, 'record')
  assert.equal(first.text, '讨论组的聊天记录')
  assert.equal(forwardedMedia.get(first).sourceId, '9007199254741234')
  assert.doesNotMatch(JSON.stringify(msg), /9007199254741234/)
  const nested = first.forwarded[0]
  assert.equal(nested.text, '两人的聊天记录')
  assert.equal(nested.time, '2024-01-01 08:00:00')
  assert.equal(nested.forwarded[0].text, '[图片] 设计稿')
  assert.equal(forwardedMedia.get(nested.forwarded[0]).dataId, 'child-image')
  assert.equal(nested.forwarded[1].url, 'https://example.org/?a=1&b=2')
  assert.match(transcriptDetails(msg), /\n  两人的聊天记录\n    \[图片\] 设计稿\n\n    \[链接\] 文档\n    <https:\/\/example.org\/\?a=1&b=2>\n\n最外层$/)
})

test('forwarded records handle missing content, untrusted resources and incomplete lists', () => {
  const msg = plain(app(19, `<recorditem><recordinfo><chatroomname>阅读小组</chatroomname><datalist count="4">
    <dataitem datatype="5"><link>javascript:alert(1)</link></dataitem>
    <dataitem datatype="2" dataid="../secret"><fullmd5>invalid</fullmd5>
      <sourceheadurl>https://example.org/unsafe</sourceheadurl></dataitem>
    <dataitem datatype="17"><recordxml>&lt;broken</recordxml></dataitem>
    </datalist></recordinfo></recorditem>`), 49)
  assert.equal(msg.text, '阅读小组的聊天记录')
  assert.equal(msg.forwarded[0].url, undefined)
  const hints = forwardedMedia.get(msg.forwarded[1])
  assert.equal(hints.dataId, undefined)
  assert.equal(hints.md5, undefined)
  assert.equal(hints.avatarUrl, undefined)
  assert.match(msg.forwarded[2].forwarded[0].text, /暂无可读/)
  assert.match(msg.forwarded[3].text, /部分转发内容/)
  assert.doesNotMatch(JSON.stringify(msg), /javascript:|secret|unsafe|broken/)
})

test('forwarded depth and item limits report omissions in the transcript', () => {
  let nested = record('<dataitem datatype="1"><datadesc>最深内容</datadesc></dataitem>')
  for (let i = 0; i < 12; i++) nested = record(`<dataitem datatype="17"><recordxml>${nested}</recordxml></dataitem>`)
  const msg = plain(app(19, `<recorditem>${nested}</recorditem>`), 49)
  assert.match(transcriptDetails(msg), /转发层级过多/)
  assert.doesNotMatch(transcriptDetails(msg), /最深内容/)
  const many = record('<dataitem datatype="1"/>'.repeat(1001))
  const result = plain(app(19, `<recorditem>${many}</recorditem>`), 49)
  assert.equal(result.forwarded.length, 1001)
  assert.match(result.forwarded.at(-1).text, /后续记录未展开/)
})
