<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { readerImageUrl, type HistoryMessage } from './api'
import { webUrl } from './web-url'
import ConsoleIcon from './ConsoleIcon.vue'

const props = defineProps<{ link: NonNullable<HistoryMessage['link']> }>()

const destination = computed(() => webUrl(props.link.url))
const article = computed(() => destination.value?.hostname === 'mp.weixin.qq.com')
const source = computed(() => {
  const name = props.link.source?.trim() ?? ''
  return article.value && /^(?:mp\.weixin\.qq\.com|gh_[\w-]+|https?:\/\/.*)$/i.test(name) ? '' : name
})

function coverUrl(url = '', localOnly = false) {
  if (url.startsWith('/api/')) return readerImageUrl(url)
  return localOnly || !url ? '' : webUrl(url)?.href || ''
}
const covers = computed(() => [...new Set([
  coverUrl(props.link.local_cover, true), coverUrl(props.link.cover),
].filter(Boolean))])
const coverIndex = ref(0)
watch([() => props.link, covers], () => { coverIndex.value = 0 }, { flush: 'sync' })
const cover = computed(() => covers.value[coverIndex.value])
function nextCover(event: Event) {
  if ((event.currentTarget as HTMLImageElement).getAttribute('src') === cover.value) coverIndex.value++
}
function readableLines(text = '') {
  return text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !/^https?:\/\/\S+$/i.test(line)).join('\n')
}
const title = computed(() => readableLines(props.link.title) || (article.value ? '' : '网页链接'))
const description = computed(() => {
  const text = readableLines(props.link.description)
  return article.value && text === title.value ? '' : text
})
</script>

<template>
  <component :is="article ? 'a' : 'div'" class="bubble link-card" :class="{ 'official-article': article }"
    v-bind="article ? { href: destination?.href, target: '_blank', rel: 'noopener noreferrer' } : {}">
    <div class="shared-link">
      <strong class="link-title">{{ title }}</strong>
      <div v-if="article || description || cover" class="link-summary">
        <span v-if="description" class="link-description">{{ description }}</span>
        <img v-if="cover" :key="cover" :src="cover" alt="" width="58" height="58" loading="lazy" referrerpolicy="no-referrer"
          @error="nextCover" />
      </div>
      <div class="link-footer">
        <small v-if="article || source" class="link-source" :class="{ 'source-xhs': !article && source === '小红书' }">
          <b v-if="!article && source === '小红书'" class="source-mark" aria-hidden="true">书</b>
          <ConsoleIcon v-else name="book" /><span :title="source">{{ source }}</span>
        </small>
        <a v-if="!article && destination" :href="destination.href" target="_blank" rel="noopener noreferrer" class="link-url">点击访问<ConsoleIcon name="external" /></a>
      </div>
    </div>
  </component>
</template>

<style scoped>
.bubble.link-card { box-sizing: border-box; width: 308px; overflow-wrap: anywhere; max-width: 100%; height: 160px; padding: 10px 13px 7px;
  border: 1px solid #d7e1db; border-radius: 10px; background: #eef1ef; white-space: normal; }
.link-card.card-tail::before { border-left: 1px solid #d7e1db; border-bottom: 1px solid #d7e1db; }
.link-card.card-tail.outgoing::before { border: 0; border-right: 1px solid #d7e1db; border-top: 1px solid #d7e1db; }
.shared-link { display: grid; height: 100%; min-width: 0; gap: 4px;
  grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr) auto; }
.link-title, .link-description {
  display: -webkit-box;
  overflow: hidden;
  -webkit-box-orient: vertical;
}
.link-title { color: #233a30; font-size: 15px; font-weight: 600; line-height: 1.45; -webkit-line-clamp: 2; }
.link-summary { grid-row: 2; display: flex; align-items: flex-start; gap: 10px; min-width: 0; overflow: hidden; }
.link-description { flex: 1; min-width: 0; color: #647169; font-size: 13px; line-height: 1.45; -webkit-line-clamp: 3; }
.link-summary img { flex: 0 0 58px; width: 58px; height: 58px; object-fit: cover; border-radius: 6px; margin-inline-start: auto; }
.link-footer { grid-row: 3; display: flex; align-items: center; gap: 8px; min-width: 0; padding-top: 4px; border-top: 1px solid #e9eeeb; }
.bubble .link-source { display: flex; align-items: center; gap: 5px; min-width: 0; color: #647169; font-size: 13px; line-height: 1.4; }
.link-source svg { width: 14px; height: 14px; flex: none; }
.source-mark { display: grid; place-items: center; width: 18px; height: 18px; flex: none; border-radius: 4px;
  color: #a43947; background: #f7dfe4; font-size: 11px; }
.link-source span, .link-url { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.link-url { display: inline-flex; align-items: center; gap: 4px; flex: none; min-height: 26px;
  margin-inline-start: auto; padding: 2px 7px; border: 1px solid #cbd7cf; border-radius: 5px;
  color: var(--console-accent, #286348); font-size: 12px; line-height: 1.4; text-decoration: none; }
.link-url:hover, .link-url:focus-visible { text-decoration: underline; }
.link-url svg { width: 12px; height: 12px; }
.bubble.official-article { display: block; width: 270px; height: auto; padding: 11px 12px; border-radius: 6px;
  text-align: left; color: #191919; background: #fff; border-color: #e5e7e6; text-decoration: none; }
.link-card.official-article.card-tail::before { border-color: #e5e7e6; }
.official-article:hover { background: #f7f7f7; text-decoration: none; }
.official-article:focus-visible { outline: 2px solid #237055; outline-offset: 2px; }
.official-article .shared-link { height: auto; grid-template-rows: minmax(1.45em, auto) minmax(58px, auto) auto; gap: 8px; font-size: 16px; }
.official-article .link-title { color: inherit; font-size: 16px; font-weight: 400; }
.official-article .link-summary { display: grid; grid-template-columns: minmax(0, 1fr) 58px; }
.official-article .link-description { color: #777; font-size: 14px; }
.official-article .link-summary img { grid-column: 2; border-radius: 3px; }
.official-article .link-footer { border: none; padding: 0; }
.official-article .link-source { color: #737373; }
</style>
