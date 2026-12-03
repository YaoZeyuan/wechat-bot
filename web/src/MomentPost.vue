<script setup lang="ts">
import { computed, reactive, type Directive } from 'vue'
import { readerImageUrl, type MomentMedia, type MomentPost } from './api'
import ConsoleIcon from './ConsoleIcon.vue'
import WorkspaceAvatar from './WorkspaceAvatar.vue'
import TextWithEmoji from './TextWithEmoji.vue'

const props = defineProps<{ post: MomentPost; author: string; avatar?: string }>()
const emit = defineEmits<{ preview: [source: string, fallback?: string] }>()
const visible = reactive(new Set<string>())
const failed = reactive(new Set<string>())
const loaded = reactive(new Set<string>())
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit',
  hourCycle: 'h23', timeZone: 'Asia/Shanghai',
})
function displayDate(stamp: number) {
  return dateFormat.format(stamp * 1000)
}
function iso(stamp: number) {
  return new Date(stamp * 1000).toISOString()
}
const observers = new WeakMap<HTMLElement, IntersectionObserver>()
const vNear: Directive<HTMLElement, string> = {
  mounted(element, { value }) {
    if (visible.has(value)) return
    if (typeof IntersectionObserver === 'undefined') { visible.add(value); return }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        visible.add(value)
        observer.disconnect()
      }
    }, { rootMargin: '180px 0px' })
    observers.set(element, observer)
    observer.observe(element)
  },
  unmounted(element) { observers.get(element)?.disconnect() },
}
function localPath(value?: string | null) {
  return value?.startsWith('/api/reader/') ? value : undefined
}
function retry(...urls: (string | undefined)[]) {
  for (const url of urls) if (url) failed.delete(url)
}
function candidates(cached?: string, loadUrl?: string) {
  const paths = [localPath(cached), loadUrl?.startsWith('/api/reader/moments/media?') ? loadUrl : undefined]
  return paths.filter((path): path is string => !!path).map(readerImageUrl)
}
function resolveMedia(item: MomentMedia) {
  const urls = candidates(item.url, item.kind === 'image' ? item.load_url : undefined)
  const posters = candidates(item.poster_url, item.load_poster_url)
  const src = urls.find(url => !failed.has(url))
  const poster = posters.find(url => !failed.has(url))
  return { kind: item.kind, urls, src, full: urls.at(-1), posters, poster }
}
const media = computed(() => props.post.media.map(resolveMedia))
const comments = computed(() => props.post.comments.map(comment => ({
  ...comment, pictures: (comment.media ?? []).filter(item => item.kind === 'image').map(resolveMedia),
})))
const hasMedia = computed(() => media.value.some(item => item.urls.length || item.posters.length))
const mediaSummary = computed(() => {
  const images = media.value.filter(item => item.kind === 'image').length
  const videos = media.value.length - images
  return [images && (images + ' 张图片'), videos && (videos + ' 个视频')].filter(Boolean).join('、')
})
function safeUrl(value?: string) {
  try {
    if (!value || /[\\\u0000-\u001f]/.test(value)) return undefined
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : undefined
  } catch { return undefined }
}
const share = computed(() => props.post.link)
const shareUrl = computed(() => safeUrl(share.value?.url))
const channel = computed(() => share.value?.kind === 'channel')
const cover = computed(() => {
  const item = media.value.find(item => item.kind === 'image') ?? media.value.find(item => item.posters.length)
  return item?.kind === 'image' ? { src: item.src, urls: item.urls } : { src: item?.poster, urls: item?.posters ?? [] }
})
const sourceText = computed(() => {
  if (share.value?.kind === 'article') return ['公众号', share.value.source].filter(Boolean).join(' · ')
  if (channel.value) return ['视频号', share.value?.source].filter(Boolean).join(' · ')
  return share.value?.source
})
const textParts = computed(() => {
  const parts: { text: string; url?: string; topic?: boolean }[] = []
  const text = props.post.text
  const tokens = /https?:\/\/[^\s<>"“”，。！？、；（）【】]+|#[\p{L}\p{N}_]+#?/gu
  let start = 0
  for (const match of text.matchAll(tokens)) {
    const index = match.index!
    if (index > start) parts.push({ text: text.slice(start, index) })
    const value = match[0].replace(/[.,!?;:]+$/, '')
    parts.push(value.startsWith('#') ? { text: value, topic: true } : { text: value, url: safeUrl(value) })
    start = index + value.length
  }
  if (start < text.length) parts.push({ text: text.slice(start) })
  return parts
})
function preview(item: ReturnType<typeof resolveMedia>) {
  if (item.src) emit('preview', item.full && !failed.has(item.full) ? item.full : item.src, item.src)
}
</script>

<template>
  <article class="moment-card">
    <WorkspaceAvatar class="author-avatar" :name="author" :url="avatar" />
    <div class="post-body">
      <header class="byline"><strong>{{ author }}</strong></header>
      <p v-if="post.text" class="moment-text"><template v-for="(part, i) in textParts" :key="i"><a v-if="part.url" :href="part.url" rel="noopener noreferrer" target="_blank">{{ part.text }}</a><span v-else-if="part.topic" class="topic">{{ part.text }}</span><TextWithEmoji v-else :text="part.text" /></template></p>
      <template v-if="share && !channel">
        <component :is="shareUrl ? 'a' : 'div'" v-near="'main'" class="shared article-share" :data-kind="share.kind || 'link'" :href="shareUrl"
          :target="shareUrl ? '_blank' : undefined" :rel="shareUrl ? 'noopener noreferrer' : undefined">
          <span class="article-cover">
            <img v-if="visible.has('main') && cover.src" :src="cover.src" alt="" loading="lazy"
              @error="cover.src && failed.add(cover.src)" />
            <ConsoleIcon v-else name="book" />
            <span v-if="share.kind === 'video_link'" class="cover-play" aria-hidden="true"></span>
          </span>
          <span class="share-title">{{ share.title || '查看分享' }}</span>
        </component>
        <button v-if="cover.urls.length && !cover.src" class="retry-cover" type="button" @click="retry(...cover.urls)">重新加载封面</button>
      </template>
      <div v-else-if="hasMedia" v-near="'main'" class="media-grid" :class="{ single: media.length === 1, pairs: [2, 4].includes(media.length) }">
        <div v-for="(item, index) in media" :key="index" class="media-tile" :class="{ 'video-tile': item.kind === 'video' || channel }">
          <button v-if="item.kind === 'image' && !channel && item.src" type="button" class="photo" :class="{ pending: !loaded.has(item.src) }" :aria-label="'查看第 ' + (index + 1) + ' 张图片'"
            @click="preview(item)">
            <img v-if="visible.has('main')" :src="item.src" alt="" loading="lazy" @load="item.src && loaded.add(item.src)" @error="item.src && failed.add(item.src)" />
          </button>
          <button v-else-if="item.kind === 'image' && item.urls.length && !item.src" type="button" class="retry-photo"
            @click="retry(...item.urls)"><ConsoleIcon name="refresh" />重新加载图片</button>
          <video v-else-if="item.kind === 'video' && item.src" :src="visible.has('main') ? item.src : undefined" :poster="visible.has('main') ? item.poster : undefined"
            controls playsinline preload="none" :aria-label="'第 ' + (index + 1) + ' 个视频'" @error="item.src && failed.add(item.src)" />
          <template v-else-if="item.poster || (channel && item.src)">
            <img v-if="visible.has('main')" :src="item.poster || item.src" alt="视频封面" loading="lazy" @error="(item.poster || item.src) && failed.add((item.poster || item.src)!)" />
            <span class="poster-play" title="仅可查看封面" aria-label="仅可查看封面"></span>
          </template>
          <button v-else-if="item.posters.length" type="button" class="retry-photo" @click="retry(...item.posters)"><ConsoleIcon name="refresh" />重新加载封面</button>
          <span v-else class="missing-tile">{{ item.kind === 'video' ? '视频' : '图片' }}暂不可预览</span>
        </div>
      </div>
      <p v-else-if="media.length" class="media-note"><ConsoleIcon name="photo" />{{ mediaSummary }} · 本机暂无可预览文件</p>
      <p v-else-if="channel && share?.title && share.title !== share.source" class="muted">{{ share.title }}</p>
      <p v-if="!post.text && !media.length && !share" class="muted">本机记录未包含动态正文</p>
      <p v-if="post.location" class="location"><ConsoleIcon name="pin" />{{ post.location }}</p>
      <div class="post-meta">
        <time v-if="post.created_at > 0" :datetime="iso(post.created_at)">{{ displayDate(post.created_at) }}</time>
        <span v-else>发布时间未知</span>
        <span v-if="sourceText" class="share-source">{{ sourceText }}</span>
      </div>
      <section v-if="post.likes.length || post.comments.length" class="interactions" aria-label="点赞与评论">
        <div v-if="post.likes.length" class="likes"><ConsoleIcon name="heart" />
          <span class="like-names"><span class="sr-only">点赞者：</span>{{ post.likes.join('、') }}</span>
        </div>
        <div v-if="post.comments.length" class="comment-section">
          <svg class="comment-icon" aria-hidden="true" width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M3.5 3h13A1.5 1.5 0 0 1 18 4.5v9a1.5 1.5 0 0 1-1.5 1.5H9l-4 3v-3H3.5A1.5 1.5 0 0 1 2 13.5v-9A1.5 1.5 0 0 1 3.5 3Z" /></svg>
          <ul class="comments" aria-label="评论">
            <li v-for="(comment, index) in comments" :key="index">
              <WorkspaceAvatar class="comment-avatar" :name="comment.author || '未知'" :url="localPath(comment.avatar_url)" />
              <div class="comment-body">
                <div class="comment-header">
                  <strong>{{ comment.author || '名称未知' }}</strong>
                  <time v-if="comment.created_at && comment.created_at > 0" :datetime="iso(comment.created_at)">{{ displayDate(comment.created_at) }}</time>
                </div>
                <p v-if="comment.text || comment.reply_to || !comment.pictures.length" class="comment-text"><template v-if="comment.reply_to">回复 <span class="reply-to">{{ comment.reply_to }}</span>：</template><TextWithEmoji :text="comment.text || (comment.pictures.length ? '' : '（本机记录未包含评论内容）')" /></p>
                <div v-if="comment.pictures.length" v-near="'comment-' + index" class="comment-media">
                  <template v-for="(pic, i) in comment.pictures" :key="i">
                    <button v-if="pic.src" class="photo" type="button" :aria-label="'查看评论图片 ' + (i + 1)" @click="preview(pic)">
                      <img v-if="visible.has('comment-' + index)" :src="pic.src" alt="" loading="lazy" @error="pic.src && failed.add(pic.src)" />
                    </button>
                    <button v-else-if="pic.urls.length" class="retry-cover" type="button" @click="retry(...pic.urls)">重新加载评论图片</button>
                    <span v-else class="muted">评论图片暂不可预览</span>
                  </template>
                </div>
              </div>
            </li>
          </ul>
        </div>
      </section>
      <p v-if="post.interaction_gaps?.likes" class="muted">有 {{ post.interaction_gaps.likes }} 个赞缺少本地明细</p>
      <p v-if="post.interaction_gaps?.comments" class="muted">有 {{ post.interaction_gaps.comments }} 条评论缺少本地明细</p>
    </div>
  </article>
</template>

<style scoped src="../../server/moments.css"></style>
