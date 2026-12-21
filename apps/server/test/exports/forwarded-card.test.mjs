import assert from 'node:assert/strict'
import test from 'node:test'
import { offlineCard } from '../../dist/exports/offline-cards.js'

const message = { sender: '小南', time: '2022-12-06 22:03:53', quotes: [] }

test('离线合并转发将原群名、头像和图片放入可逐层打开的聊天记录', () => {
  const html = offlineCard({
    text: '骑行群的聊天记录',
    forwarded: [
      { ...message, kind: 'image', text: '[图片] [图片]', image_url: 'resource/img/first.png', avatar_url: 'resource/avatar/nan.jpg' },
      { ...message, kind: 'text', text: '这是明天的路线' },
      { ...message, kind: 'record', text: '', forwarded: [
        { ...message, kind: 'record', text: '同行群的聊天记录', forwarded: [
          { ...message, kind: 'image', image_url: 'resource/img/second.jpg', text: '[图片] 山顶' },
          { ...message, kind: 'link', time: '2022年12月7日 08:00', text: '[链接] 详情\n集合地点', url: 'https://example.org/route?a=1&b=2' },
        ] },
      ] },
    ],
  })
  assert.match(html, /骑行群的聊天记录[\s\S]*小南：\[图片\]\n小南：这是明天的路线\n小南：\[聊天记录\]/)
  assert.equal(html.match(/<template>/g).length, 3)
  assert.match(html, /<template>[\s\S]*群聊的聊天记录[\s\S]*<template>[\s\S]*同行群的聊天记录[\s\S]*<template>/)
  assert.match(html, /data-date="2022年12月6日 至 2022年12月7日"/)
  assert.match(html, /<time>22:03:53<\/time>/)
  assert.equal(html.match(/class="forwarded-avatar"/g).length, 4)
  assert.match(html, /src="resource\/avatar\/nan.jpg"/)
  assert.deepEqual(Array.from(html.matchAll(/class="media-preview"[^>]*><img src="([^"]+)"/g), match => match[1]),
    ['resource/img/first.png', 'resource/img/second.jpg'])
  assert.match(html, /<div class="forwarded-text">山顶<\/div>/)
  assert.match(html, /href="https:\/\/example.org\/route\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer"/)
  assert.match(html, /<a class="forwarded-link" [^>]+><span class="forwarded-link-copy"><span>详情<\/span><small>集合地点<\/small><\/span><\/a>/)
  assert.doesNotMatch(html, /\[图片\]\s*\[图片\]/)
})

test('转发详情为缺地址和无效地址的文章保留只读卡片，记录摘要只显示链接标题', () => {
  const entry = { ...message, kind: 'link', text: '[链接] 本周 <推荐>\r\n周末活动 & 集合地点' }
  const html = offlineCard({
    text: '群聊的聊天记录',
    forwarded: [entry, { ...entry, url: 'javascript:alert(1)' }, { ...entry, url: 'https://user@mp.weixin.qq.com/' }],
  })
  const [summary, detail] = html.split('<template>')
  assert.match(summary, /小南：\[链接\] 本周 &lt;推荐&gt;/)
  assert.doesNotMatch(summary, /集合地点/)
  assert.equal(detail.match(/<div class="forwarded-link"><span class="forwarded-link-copy"><span>本周 &lt;推荐&gt;<\/span><small>周末活动 &amp; 集合地点<\/small><\/span><\/div>/g).length, 3)
  assert.doesNotMatch(detail, /href=|\[链接\]|javascript:|https:/)
})

test('嵌套转发的普通链接维持横排封面并忽略非归档封面', () => {
  const entry = { ...message, kind: 'link', text: '[链接] 冬天穿衣指南', url: 'https://example.net/demo' }
  const covers = ['resource/img/cover.jpg', '/api/reader/cover', 'https://example.org/cover.png',
    'resource/img/../cover.jpg', 'resource/avatar/a.jpg', 'resource/img/a.png" onload="bad()']
  const html = offlineCard({ text: '群聊的聊天记录', forwarded: [
    { ...message, kind: 'record', text: '生活群的聊天记录', forwarded: covers.map(cover_url => ({ ...entry, cover_url })) },
  ] })
  const detail = html.split('<template>').at(-1)
  assert.equal(detail.match(/<a class="forwarded-link"/g).length, covers.length)
  assert.match(detail, /<span>冬天穿衣指南<\/span><\/span><img src="resource\/img\/cover.jpg" loading="lazy" alt=""><\/a>/)
  assert.equal(detail.match(/<img /g).length, 1)
  assert.doesNotMatch(detail, /<small>|media-preview|onload|example.org|\/api\/|\.\.\//)
})

test('离线普通聊天与多层转发中的公众号文章使用完全相同的整卡链接、介绍、缩略图和来源', () => {
  const article = { title: '冬日穿衣', description: '出门前的准备', source: '科普 & 生活' }
  const link = { ...article, url: 'https://mp.weixin.qq.com/s?a=1&b=2', cover: 'https://example.org/avatar.jpg' }
  const cover = 'resource/img/example.jpg'
  const html = offlineCard({ link }, cover)
  assert.match(html, /^<a class="archive-card official-article" href="https:\/\/mp.weixin.qq.com\/s\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">/)
  assert.match(html, /<h2>冬日穿衣<\/h2><div class="card-body"><p>出门前的准备<\/p><img class="card-thumb" src="resource\/img\/example.jpg"/)
  assert.match(html, /<span>科普 &amp; 生活<\/span><\/footer><\/a>$/)
  assert.doesNotMatch(html, /点击访问|example.org/)
  const entry = { ...message, kind: 'link', text: '[链接] 原始摘要', article, url: link.url, cover_url: cover }
  const nested = offlineCard({ text: '群聊的聊天记录', forwarded: [entry,
    { ...message, kind: 'record', text: '生活群的聊天记录', forwarded: [entry] },
  ] })
  assert.equal(nested.split(html).length - 1, 2)
  assert.match(nested, /小南：\[链接\] 冬日穿衣/)
  assert.doesNotMatch(nested, /原始摘要|forwarded-link|点击访问/)
  const ordinary = offlineCard({ link: { ...link, url: 'https://mp.weixin.qq.com.example.org/article' } })
  assert.match(ordinary, /点击访问/)
  assert.doesNotMatch(ordinary, /official-article/)
})

test('缺失的公众号字段保持空白，转发中的文章可仅靠地址识别且只展示本地封面', () => {
  const url = 'https://mp.weixin.qq.com/s/demo'
  const simple = offlineCard({ link: { url, title: '冬日穿衣', description: '冬日穿衣', source: 'mp.weixin.qq.com' } }, 'https://example.org/img.jpg')
  assert.match(simple, /<h2>冬日穿衣<\/h2><div class="card-body"><p><\/p><\/div>/)
  assert.match(simple, /<\/svg><span><\/span><\/footer>/)
  assert.doesNotMatch(simple, /<img|微信公众号|公众号文章|example.org/)
  const entry = { ...message, kind: 'link', text: '[链接] 冬日穿衣', url, cover_url: 'resource/img/cover.png' }
  const html = offlineCard({ text: '群聊的聊天记录', forwarded: [
    entry, { ...entry, text: '[链接] 冬日穿衣\n今冬穿搭', cover_url: '/api/reader/img' },
    { ...entry, article: { title: url, description: '微信公众号', source: 'mp.weixin.qq.com' }, url: 'javascript:alert(1)', cover_url: 'resource/avatar/a.jpg' },
    { ...entry, article: { title: '', description: '仅有介绍', source: 'gh_test' }, cover_url: '' },
  ] })
  const [summary, detail] = html.split('<template>')
  assert.doesNotMatch(summary, /mp.weixin.qq.com|微信公众号/)
  assert.equal(detail.match(/class="archive-card official-article"/g).length, 4)
  assert.match(detail, /<h2>冬日穿衣<\/h2><div class="card-body"><p><\/p><img class="card-thumb" src="resource\/img\/cover.png"/)
  assert.match(detail, /<h2>冬日穿衣<\/h2><div class="card-body"><p>今冬穿搭<\/p><\/div>/)
  assert.match(detail, /<section class="archive-card official-article"><h2><\/h2><div class="card-body"><p><\/p><\/div>/)
  assert.match(detail, /<h2><\/h2><div class="card-body"><p>仅有介绍<\/p><\/div>/)
  assert.equal(detail.match(/<img /g).length, 1)
  assert.doesNotMatch(detail, /\[链接\]|微信公众号|公众号文章|网页链接|javascript:|\/api\/|>mp.weixin.qq.com<|gh_test/)
})

test('离线转发详情不访问预览服务，不重复输出缺图占位，转义嵌套原文与引用', () => {
  const html = offlineCard({
    text: '<标题>',
    forwarded: [
      { ...message, sender: '<头像>', avatar_url: 'https://example.org/avatar.jpg', kind: 'image', image_url: '/api/reader/image', text: '[图片][图片]' },
      { ...message, kind: 'link', text: '详情', url: 'javascript:alert(1)' },
      { ...message, kind: 'record', text: '内部', forwarded: [
        { ...message, time: '上午 9:17', text: '</template><script>bad()</script>', quotes: [{ sender: 'A&B', text: '<引用>' }] },
      ] },
    ],
  })
  const detail = html.slice(html.indexOf('<template>'))
  assert.doesNotMatch(html, /<标题>|<头像>|<引用>|<script>|javascript:|<img|\/api\/|https:/)
  assert.doesNotMatch(detail, /\[图片\]/)
  assert.equal(detail.match(/图片暂不可用/g).length, 1)
  assert.match(detail, /上午 9:17[\s\S]*&lt;\/template&gt;[\s\S]*A&amp;B：&lt;引用&gt;/)
})
