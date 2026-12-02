<script setup lang="ts">
import { hasActivityCard, isMessageCardKind, isVideoMessage, type HistoryMessage } from './api'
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

defineProps<{ message: HistoryMessage }>()

function linkText(url: string) {
  const characters = Array.from(url)
  return characters.length > 30 ? characters.slice(0, 30).join('') + '...' : url
}
</script>

<template>
  <MessageRedPacket v-if="message.kind === 'red_packet'" :greeting="message.text" :outgoing="message.direction === 'out'" />
  <MessageMiniProgram v-else-if="message.mini_program" class="card-tail" :class="{ outgoing: message.direction === 'out' }" :program="message.mini_program" />
  <MessageChannelPost v-else-if="message.channel_post" :post="message.channel_post" />
  <MessageChannelPost v-else-if="isVideoMessage(message)" :video="message" />
  <MessageProfileCard v-else-if="message.profile_card" class="card-tail" :class="{ outgoing: message.direction === 'out' }" :card="message.profile_card" :label="message.message_label" />
  <MessageActivityCard v-else-if="hasActivityCard(message)" :message="message" />
  <MessageDetailCard v-else-if="isMessageCardKind(message.kind)" :kind="message.kind" :label="message.message_label" :text="message.text" />
  <div v-else class="bubble" :class="{ outgoing: message.direction === 'out', 'link-card card-tail': message.link }">
    <MessageEmoji v-if="message.emoji" :emoji="message.emoji" />
    <MessageImage v-else-if="message.image" :image="message.image" />
    <template v-else-if="message.kind === 'quote'">
      <div v-if="message.text">{{ message.text }}</div>
      <div v-for="(quote, index) in message.quotes" :key="index" class="quoted-message"
        :style="{ marginInlineStart: `${index * 12}px` }">
        <strong v-if="quote.sender">{{ quote.sender }}： </strong>{{ quote.text }}
      </div>
      <small v-if="!message.quotes?.length">[引用内容不可用]</small>
    </template>
    <div v-else-if="message.link" class="shared-link">
      <strong class="link-title">{{ message.link.title || '网页链接' }}</strong>
      <div v-if="message.link.description || message.link.cover" class="link-summary">
        <span v-if="message.link.description" class="link-description">{{ message.link.description }}</span>
        <img v-if="message.link.cover" :src="message.link.cover" alt="" loading="lazy" referrerpolicy="no-referrer" />
      </div>
      <div class="link-footer">
        <small v-if="message.link.source" class="link-source">
          <ConsoleIcon name="book" /><span :title="message.link.source">{{ message.link.source }}</span>
        </small>
        <a :href="message.link.url" :title="message.link.url" target="_blank" rel="noopener noreferrer" class="link-url">{{ linkText(message.link.url) }}</a>
      </div>
    </div>
    <template v-else-if="message.file_name">[文件] {{ message.file_name }}</template>
    <template v-else>
      <MessageSummaryText :message="message" />
      <div v-for="(entry, index) in message.forwarded" :key="index" class="quoted-message"
        :style="{ marginInlineStart: `${(entry.depth - 1) * 12}px` }">
        <small v-if="entry.sender || entry.time">{{ [entry.sender, entry.time].filter(Boolean).join(' · ') }}</small>
        <div>{{ entry.text }}</div>
        <div v-for="(quote, quoteIndex) in entry.quotes" :key="quoteIndex" class="quoted-message"
          :style="{ marginInlineStart: `${quoteIndex * 12}px` }">
          <strong v-if="quote.sender">{{ quote.sender }}： </strong>{{ quote.text }}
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
.bubble.outgoing { background: #eaf1ff; border-color: #dce7ff; border-radius: 10px 0 10px 10px; }
.bubble small { color: #7b8799; }
.card-tail { position: relative; }
.card-tail::before {
  content: ''; position: absolute; top: 14px; left: -4px;
  width: 9px; height: 9px; transform: rotate(45deg); background: inherit;
}
.card-tail.outgoing::before { left: auto; right: -4px; }
.bubble.link-card { width: min(296px, 100%); max-width: 100%; padding: 12px; border: 0; border-radius: 7px; background: #ededf0; }
.shared-link { display: grid; gap: 6px; min-width: 0; }
.link-title, .link-description {
  display: -webkit-box;
  overflow: hidden;
  -webkit-box-orient: vertical;
}
.link-title { font-size: 16px; font-weight: 400; color: #202126; line-height: 1.4; -webkit-line-clamp: 2; }
.link-summary { display: flex; align-items: flex-start; gap: 10px; min-width: 0; }
.link-description { flex: 1; min-width: 0; color: #757780; font-size: 14px; line-height: 1.35; -webkit-line-clamp: 3; }
.link-summary img { flex: 0 0 58px; width: 58px; height: 58px; object-fit: cover; border-radius: 4px; margin-left: auto; }
.link-footer { display: flex; align-items: center; gap: 8px; min-width: 0; }
.bubble .link-source { display: flex; align-items: center; gap: 5px; flex: 0 1 auto; min-width: 0; max-width: 45%; color: #757780; font-size: 13px; line-height: 1.4; }
.link-source svg { width: 15px; height: 15px; flex: none; }
.link-source span, .link-url { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.link-url { min-width: 0; margin-inline-start: auto; font-size: 12px; line-height: 1.4; }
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
