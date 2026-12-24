<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { api, readerImageUrl, type Conversation, type ForwardedRecord, type HistoryMessage } from './api'
import HistoryMessageBody from './HistoryMessageBody.vue'
import ChatImageViewer from './ChatImageViewer.vue'
import ForwardedViewer from './ForwardedViewer.vue'
import { webUrl } from './web-url'

const props = defineProps<{ accountRef: string; group: Conversation }>()
const emit = defineEmits<{ close: []; select: [quote: { messageId: string; summary: string }] }>()
const dialog = ref<HTMLDialogElement>()
const timeline = ref<HTMLElement>()
const messages = shallowRef<HistoryMessage[]>([])
const loading = ref(false)
const error = ref('')
const cursor = ref<string>()
const record = shallowRef<ForwardedRecord>()
const image = ref('')

function author(item: HistoryMessage) {
  return item.sender.group_nickname || item.sender.display_name || item.sender.username || '未知发送者'
}

function choose(item: HistoryMessage) {
  const content = item.link?.title || item.text || item.message_label || (item.image ? '图片' : '群消息')
  const brief = content.replace(/\s+/g, ' ').trim()
  const summary = author(item) + '：' + (brief.length > 80 ? brief.slice(0, 80) + '…' : brief)
  emit('select', { messageId: item.messageId, summary })
  dialog.value?.close()
}

async function load() {
  if (loading.value) return
  loading.value = true
  error.value = ''
  try {
    const page = await api.conversationMessages(props.group.id, 0, {
      account_ref: props.accountRef, cursor: cursor.value,
    }, 30)
    if (page.account_ref !== props.accountRef) throw new Error('读取账号已切换，请重新选择群聊。')
    const firstPage = !cursor.value
    cursor.value = page.has_more ? page.next_cursor : undefined
    messages.value = [...page.items.reverse(), ...messages.value]
    await nextTick()
    if (firstPage && timeline.value) timeline.value.scrollTop = timeline.value.scrollHeight
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    loading.value = false
  }
}

onMounted(() => {
  dialog.value?.showModal()
  void load()
})
onBeforeUnmount(() => dialog.value?.close())
</script>

<template>
  <dialog ref="dialog" aria-labelledby="quote-title" @close="emit('close')" @click.self="dialog?.close()">
    <header>
      <h2 id="quote-title">引用群消息 · {{ group.name || group.id }}</h2>
      <button type="button" autofocus @click="dialog?.close()">关闭</button>
    </header>
    <section ref="timeline" tabindex="0" aria-label="群消息预览">
      <p v-if="loading" role="status">正在读取群消息…</p>
      <p v-else-if="error" role="alert">{{ error }} <button type="button" @click="load">重试</button></p>
      <p v-else-if="cursor"><button type="button" @click="load">加载更早消息</button></p>
      <p v-else-if="!messages.length">本群暂无可读取的消息。</p>
      <article v-for="item in messages" :key="item.messageId">
        <div class="heading">
          <strong>{{ author(item) }}</strong>
          <time v-if="item.timestampMs">{{ new Date(item.timestampMs).toLocaleString('zh-CN') }}</time>
          <button type="button" @click="choose(item)">引用这条</button>
        </div>
        <details v-if="item.kind === 'text' && item.text.length > 160">
          <summary>{{ item.text.slice(0, 120) }}… <span>展开全文</span></summary>
          <HistoryMessageBody :message="item" />
        </details>
        <HistoryMessageBody v-else :message="item" zoomable @forward="record = $event"
          @preview="item.image?.url && (image = readerImageUrl(item.image.url))" />
        <small v-if="item.link">{{ webUrl(item.link.url)?.hostname }}</small>
      </article>
    </section>
    <ForwardedViewer v-if="record" :record="record" @close="record = undefined" />
    <ChatImageViewer v-if="image" :source="image" :index="0" :count="1" @close="image = ''" />
  </dialog>
</template>

<style scoped>
dialog { width: min(560px, 94vw); padding: 0; border: 1px solid var(--console-border); border-radius: 12px;
  color: inherit; background: white; }
dialog::backdrop { background: #14241e66; }
header, .heading { display: flex; align-items: center; gap: 8px; }
header { padding: 12px 16px; border-bottom: 1px solid var(--console-border); }
h2 { margin: 0; font-size: 16px; overflow-wrap: anywhere; }
section { max-height: 68vh; overflow: auto; overscroll-behavior: contain; padding: 0 18px; background: var(--console-canvas); }
p { text-align: center; font-size: 13px; }
button { flex: none; margin-left: auto; color: var(--console-accent); background: transparent;
  padding: 5px 8px; border-radius: 6px; font-size: 13px; }
button:hover { background: var(--console-tint); }
article { padding: 12px 0; overflow-wrap: anywhere; }
article + article { border-top: 1px solid var(--console-border); }
.heading { margin-bottom: 4px; font-size: 13px; flex-wrap: wrap; }
time, small { font-size: 12px; color: var(--console-muted); }
summary { cursor: pointer; font-size: 13px; line-height: 1.7; }
summary span { color: var(--console-accent); }
details[open] summary { margin-bottom: 8px; }
details[open] summary span { display: none; }
</style>
