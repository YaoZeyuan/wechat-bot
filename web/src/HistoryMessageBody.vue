<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { hasActivityCard, isMessageCardKind, isVideoMessage, readerImageUrl, type ReaderMessageContent } from './api'
import MessageActivityCard from './MessageActivityCard.vue'
import ConsoleIcon from './ConsoleIcon.vue'
import MessageChannelPost from './MessageChannelPost.vue'
import MessageDetailCard from './MessageDetailCard.vue'
import MessageEmoji from './MessageEmoji.vue'
import MessageImage from './MessageImage.vue'
import MessageMiniProgram from './MessageMiniProgram.vue'
import MessageProfileCard from './MessageProfileCard.vue'
import MessageRedPacket from './MessageRedPacket.vue'
import MessageSummaryText from './MessageSummaryText.vue'
import TextWithEmoji from './TextWithEmoji.vue'

const props = defineProps<{ message: ReaderMessageContent; recent?: boolean; zoomable?: boolean }>()
const emit = defineEmits<{ preview: [] }>()
function coverUrl(url = '', localOnly = false) {
  if (!url) return ''
  if (url.startsWith('/api/')) return readerImageUrl(url)
  if (localOnly) return ''
  try {
    const parsed = new URL(url)
    return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password ? parsed.href : ''
  } catch { return '' }
}
const covers = computed(() => [...new Set([
  coverUrl(props.message.link?.local_cover, true), coverUrl(props.message.link?.cover),
].filter(Boolean))])
const coverIndex = ref(0)
watch([() => props.message, covers], () => { coverIndex.value = 0 }, { flush: 'sync' })
const cover = computed(() => covers.value[coverIndex.value])
function nextCover(event: Event) {
  if ((event.currentTarget as HTMLImageElement).getAttribute('src') === cover.value) coverIndex.value++
}
function readableLines(text = '') {
  return text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !/^https?:\/\/\S+$/i.test(line)).join('\n')
}
const title = computed(() => readableLines(props.message.link?.title) || '网页链接')
const description = computed(() => readableLines(props.message.link?.description))
</script>

<template>
  <MessageRedPacket v-if="message.kind === 'red_packet'" :greeting="message.text" :outgoing="message.direction === 'out'" />
  <MessageMiniProgram v-else-if="message.mini_program" class="card-tail" :class="{ outgoing: message.direction === 'out' }" :program="message.mini_program" />
  <MessageChannelPost v-else-if="message.channel_post" :post="message.channel_post" />
  <MessageChannelPost v-else-if="isVideoMessage(message)" :video="message" />
  <MessageProfileCard v-else-if="message.profile_card" class="card-tail" :class="{ outgoing: message.direction === 'out' }" :card="message.profile_card" :label="message.message_label" />
  <MessageActivityCard v-else-if="hasActivityCard(message)" :message="message" />
  <MessageDetailCard v-else-if="isMessageCardKind(message.kind)" :kind="message.kind" :label="message.message_label" :text="message.text" />
  <div v-else-if="message.emoji || message.image" class="message-media" :class="{ outgoing: message.direction === 'out' }">
    <MessageEmoji v-if="message.emoji" :emoji="message.emoji" />
    <template v-else-if="message.image">
      <MessageSummaryText v-if="recent && (message.text || message.message_label)" :message="message" />
      <MessageImage :image="message.image" :zoomable="zoomable" @preview="emit('preview')" />
    </template>
  </div>
  <div v-else class="bubble" :class="{ outgoing: message.direction === 'out', 'link-card card-tail': message.link }">
    <template v-if="message.kind === 'quote' && (!recent || message.quotes)">
      <div v-if="message.text"><TextWithEmoji :text="message.text" /></div>
      <div v-for="(quote, index) in message.quotes" :key="index" class="quoted-message"
        :style="{ marginInlineStart: `${index * 12}px` }">
        <strong v-if="quote.sender">{{ quote.sender }}： </strong><TextWithEmoji :text="quote.text" />
      </div>
      <small v-if="!message.quotes?.length">[引用内容不可用]</small>
    </template>
    <div v-else-if="message.link" class="shared-link">
      <strong class="link-title">{{ title }}</strong>
      <div v-if="description || cover" class="link-summary">
        <span v-if="description" class="link-description">{{ description }}</span>
        <img v-if="cover" :key="cover" :src="cover" alt="" width="58" height="58" loading="lazy" referrerpolicy="no-referrer"
          @error="nextCover" />
      </div>
      <div class="link-footer">
        <small v-if="message.link.source" class="link-source" :class="{ 'source-xhs': message.link.source === '小红书' }">
          <b v-if="message.link.source === '小红书'" class="source-mark" aria-hidden="true">书</b>
          <ConsoleIcon v-else name="book" /><span :title="message.link.source">{{ message.link.source }}</span>
        </small>
        <a :href="message.link.url" target="_blank" rel="noopener noreferrer" class="link-url">点击访问<ConsoleIcon name="external" /></a>
      </div>
    </div>
    <template v-else-if="message.file_name">[文件] {{ message.file_name }}</template>
    <template v-else>
      <MessageSummaryText :message="message" />
      <div v-for="(entry, index) in message.forwarded" :key="index" class="quoted-message"
        :style="{ marginInlineStart: `${(entry.depth - 1) * 12}px` }">
        <small v-if="entry.sender || entry.time">{{ [entry.sender, entry.time].filter(Boolean).join(' · ') }}</small>
        <div><TextWithEmoji :text="entry.text" /></div>
        <div v-for="(quote, quoteIndex) in entry.quotes" :key="quoteIndex" class="quoted-message"
          :style="{ marginInlineStart: `${quoteIndex * 12}px` }">
          <strong v-if="quote.sender">{{ quote.sender }}： </strong><TextWithEmoji :text="quote.text" />
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.bubble {
  max-width: min(84%, 680px);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  padding: 10px 13px;
  border: 1px solid #e8edf3;
  border-radius: 0 10px 10px;
  background: white;
  font-size: 13px;
  line-height: 1.7;
  color: #273345;
}
.bubble.outgoing { background: #95ec69; border-color: #8ade60; border-radius: 10px 0 10px 10px; }
.message-media { max-width: 100%; min-width: 0; overflow-wrap: anywhere; }
.message-media.outgoing { text-align: end; }
.message-media.outgoing :deep(.image-trigger), .message-media.outgoing :deep(img) { margin-inline-start: auto; }
.bubble small { color: #7b8799; }
.card-tail { position: relative; }
.card-tail::before {
  content: ''; position: absolute; top: 14px; left: -4px;
  width: 9px; height: 9px; transform: rotate(45deg); background: inherit;
}
.card-tail.outgoing::before { left: auto; right: -4px; }
.bubble.link-card { box-sizing: border-box; width: 308px; max-width: 100%; height: 160px; padding: 10px 13px 7px;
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
.quoted-message {
  margin-top: 7px;
  padding: 5px 0 5px 9px;
  border-left: 2px solid #bdcadf;
  font-size: 12px;
  background: #526a9110;
  color: #5a6a81;
}
@media (max-width: 760px) { .bubble { max-width: 94%; } }
</style>
