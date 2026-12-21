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
  assert.doesNotMatch(html, /\[图片\]\s*\[图片\]/)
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
