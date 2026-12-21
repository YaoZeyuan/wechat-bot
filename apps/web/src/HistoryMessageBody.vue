<script setup lang="ts">
import { hasActivityCard, isMessageCardKind, isVideoMessage, type ForwardedRecord, type ReaderMessageContent } from './api'
import MessageActivityCard from './MessageActivityCard.vue'
import MessageChannelPost from './MessageChannelPost.vue'
import MessageDetailCard from './MessageDetailCard.vue'
import MessageEmoji from './MessageEmoji.vue'
import MessageForwardCard from './MessageForwardCard.vue'
import MessageImage from './MessageImage.vue'
import MessageLinkCard from './MessageLinkCard.vue'
import MessageMiniProgram from './MessageMiniProgram.vue'
import MessageProfileCard from './MessageProfileCard.vue'
import MessageRedPacket from './MessageRedPacket.vue'
import MessageSummaryText from './MessageSummaryText.vue'
import TextWithEmoji from './TextWithEmoji.vue'

defineProps<{ message: ReaderMessageContent; recent?: boolean; zoomable?: boolean }>()
const emit = defineEmits<{ preview: []; forward: [record: ForwardedRecord] }>()
</script>

<template>
  <MessageForwardCard v-if="message.forwarded?.length || message.message_label === '合并转发的聊天记录'"
    :record="message" class="card-tail" :class="{ outgoing: message.direction === 'out' }" @open="emit('forward', message)" />
  <MessageRedPacket v-else-if="message.kind === 'red_packet'" :greeting="message.text" :outgoing="message.direction === 'out'" />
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
  <MessageLinkCard v-else-if="message.link" :link="message.link" class="card-tail" :class="{ outgoing: message.direction === 'out' }" />
  <div v-else class="bubble text-bubble" :class="{ outgoing: message.direction === 'out' }">
    <template v-if="message.kind === 'quote' && (!recent || message.quotes)">
      <div v-if="message.text"><TextWithEmoji :text="message.text" /></div>
      <div v-for="(quote, index) in message.quotes" :key="index" class="quoted-message"
        :style="{ marginInlineStart: `${index * 12}px` }">
        <strong v-if="quote.sender">{{ quote.sender }}： </strong><TextWithEmoji :text="quote.text" />
      </div>
      <small v-if="!message.quotes?.length">[引用内容不可用]</small>
    </template>
    <template v-else-if="message.file_name">[文件] {{ message.file_name }}</template>
    <MessageSummaryText v-else :message="message" />
  </div>
</template>

<style scoped>
.text-bubble {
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
.text-bubble.outgoing { background: #95ec69; border-color: #8ade60; border-radius: 10px 0 10px 10px; }
.message-media { max-width: 100%; min-width: 0; overflow-wrap: anywhere; }
.message-media.outgoing { text-align: end; }
.message-media.outgoing :deep(.image-trigger), .message-media.outgoing :deep(img) { margin-inline-start: auto; }
.text-bubble small { color: #7b8799; }
.card-tail { position: relative; }
.card-tail::before {
  content: ''; position: absolute; top: 14px; left: -4px;
  width: 9px; height: 9px; transform: rotate(45deg); background: inherit;
}
.card-tail.outgoing::before { left: auto; right: -4px; }
.quoted-message {
  margin-top: 7px;
  padding: 5px 0 5px 9px;
  border-left: 2px solid #bdcadf;
  font-size: 12px;
  background: #526a9110;
  color: #5a6a81;
}
@media (max-width: 760px) { .text-bubble { max-width: 94%; } }
</style>
