<script setup lang="ts">
import { computed, reactive, watch } from 'vue'
import type { HistoryMessage } from './api'
import ConsoleIcon from './ConsoleIcon.vue'
import { webUrl } from './web-url'

const props = defineProps<{ message: HistoryMessage }>()
const failed = reactive(new Set<string>())
watch(() => props.message.messageId, () => failed.clear())

const sent = computed(() => {
  const stamp = new Date(props.message.timestampMs)
  if (!props.message.timestampMs || !Number.isFinite(stamp.getTime())) return
  const today = new Date()
  const clock = stamp.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  const day = stamp.toLocaleDateString('zh-CN', {
    year: stamp.getFullYear() !== today.getFullYear() ? 'numeric' : undefined, month: 'long', day: 'numeric',
  })
  return { iso: stamp.toISOString(), label: stamp.toDateString() === today.toDateString() ? clock : day + ' ' + clock }
})

function picture(value: string) {
  const url = webUrl(value)
  if (!url || url.port || !/(^|\.)qpic\.cn$/.test(url.hostname)) return ''
  url.protocol = 'https:'
  return failed.has(url.href) ? '' : url.href
}

const entries = computed(() => (props.message.articles ?? []).map((article, index, articles) => {
  const gallery = [...new Set((article.pictures ?? []).map(picture).filter(Boolean))]
  const cover = picture(article.cover) || gallery[0]
  const single = articles.length === 1
  const images = single && gallery.length > 1 ? gallery.slice(0, 3) : cover ? [cover] : []
  const count = Math.max(article.picture_count ?? 0, gallery.length)
  return {
    title: article.title || article.description,
    description: single && article.title && article.description !== article.title ? article.description : '',
    href: webUrl(article.url)?.href, images, count,
    overlay: !single && index === 0 && !!cover,
  }
}))
</script>

<template>
  <article class="account-push">
    <time v-if="sent" :datetime="sent.iso">{{ sent.label }}</time>
    <div class="push-card">
      <component v-for="(entry, index) in entries" :key="index" :is="entry.href ? 'a' : 'div'"
        class="push-entry" :class="{ lead: index === 0, overlay: entry.overlay }"
        v-bind="entry.href ? { href: entry.href, target: '_blank', rel: 'noopener noreferrer', 'aria-label': entry.title || '打开图文' } : {}">
        <span v-if="entry.images.length" class="push-pictures">
          <img v-for="src in entry.images" :key="src" :src="src" alt="" referrerpolicy="no-referrer" loading="lazy"
            @error="failed.add(src)" />
          <span v-if="entries.length === 1 && entry.count > 1" class="picture-count" :aria-label="entry.count + ' 张图片'">
            <ConsoleIcon name="photo" />{{ entry.count }}
          </span>
        </span>
        <span v-if="entry.title" class="push-copy">
          <span class="push-title">{{ entry.title }}</span>
          <span v-if="entry.description" class="push-description">{{ entry.description }}</span>
        </span>
      </component>
    </div>
  </article>
</template>

<style scoped>
.account-push { width: min(444px, 100%); min-width: 0; margin: 0 auto 28px; color: #191919; text-align: left; }
.account-push time { display: block; margin-bottom: 24px; font-size: 14px; line-height: 1.4; text-align: center; color: #86878f; }
.push-card { background: #ededee; border-radius: 8px; overflow: hidden; }
.push-entry { display: flex; flex-direction: row-reverse; align-items: center; gap: 14px; position: relative;
  padding: 18px; color: inherit; font-size: 16px; line-height: 1.5; text-decoration: none; }
a.push-entry:hover { background: #e5e5e6; }
a.push-entry:focus-visible { outline: 2px solid var(--console-accent, #286348); outline-offset: -2px; }
.push-entry:nth-child(n + 3)::before, .lead:not(.overlay) + .push-entry::before { content: ''; position: absolute; inset: 0 18px auto;
  border-top: 1px solid #dfdfe0; }
.push-pictures { position: relative; display: flex; gap: 4px; width: min(66px, 25%); aspect-ratio: 1; flex: none;
  border-radius: 4px; overflow: hidden; background: #e2e2e3; }
.push-pictures img { flex: 1; min-width: 0; height: 100%; object-fit: cover; }
.picture-count { display: flex; align-items: center; gap: 3px; position: absolute; bottom: 8px; right: 10px;
  padding: 1px 5px; color: #fff; background: #0008; border-radius: 4px; font-size: 13px; }
.picture-count svg { width: 15px; height: 15px; }
.push-copy { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.push-title, .push-description { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.push-description { color: #737373; margin-top: 6px; font-size: 15px; }
.lead { display: block; padding: 0; }
.lead .push-pictures { width: 100%; aspect-ratio: 2.35; border-radius: 0; }
.lead .push-copy { display: block; padding: 15px 18px; }
.overlay .push-copy { position: absolute; inset: auto 0 0; color: #fff; padding-top: 40px;
  background: linear-gradient(transparent, #000a); text-shadow: 0 1px 3px #0006; }
</style>
