<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { isLocationShareEnd, type ForwardedRecord, type HistoryMessage } from '../api'
import HistoryMessageBody from '../HistoryMessageBody.vue'
import ForwardedViewer from '../ForwardedViewer.vue'
import { formatMessageTypeId } from '../messageTypes'

interface Section {
  id: string
  title: string
  messages: HistoryMessage[]
}

const sections = ref<Section[]>([])
const openRecord = ref<ForwardedRecord>()
const comparisonView = 'activity-cards'
const comparisonTitle = '截图对照 · 位置共享、位置、转账、礼物、音乐'
const initialFilters = new URLSearchParams(window.location.search)
const category = ref(initialFilters.get('view') === comparisonView ? comparisonView : '')
const searchId = ref(initialFilters.get('id') || '')
const loading = ref(true)
const loadError = ref('')
const copyFeedback = ref({ id: '', text: '' })

const total = computed(() => sections.value.reduce((count, section) => count + section.messages.length, 0))
const comparisonSection = computed<Section>(() => {
  const all = sections.value.flatMap(section => section.messages)
  return {
    id: comparisonView,
    title: comparisonTitle,
    messages: [
      ...all.filter(message => message.kind === 'location_share'),
      ...all.filter(message => message.location_card),
      ...all.filter(message => message.transfer_card),
      ...all.filter(message => message.gift_card),
      ...all.filter(message => message.music_card),
    ],
  }
})
const visibleSections = computed(() => {
  const query = searchId.value.trim().toLowerCase()
  const matching = category.value === comparisonView ? [comparisonSection.value]
    : category.value ? sections.value.filter(section => section.id === category.value) : sections.value
  if (!query) return matching
  const exact = matching.map(section => ({
    ...section,
    messages: section.messages.filter(message => message.messageId.toLowerCase() === query),
  })).filter(section => section.messages.length)
  if (exact.length) return exact
  return matching.map(section => ({
    ...section,
    messages: section.messages.filter(message => message.messageId.toLowerCase().includes(query)),
  })).filter(section => section.messages.length)
})
const visibleCount = computed(() => visibleSections.value.reduce((count, section) => count + section.messages.length, 0))

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hour12: false,
})

function author(message: HistoryMessage) {
  if (message.is_system_notice) return '系统消息'
  if (message.direction === 'out') return '我'
  return message.sender.display_name || '未知发送者'
}

async function load() {
  loading.value = true
  loadError.value = ''
  try {
    const response = await fetch('/__test__/message-gallery', { cache: 'no-store' })
    if (!response.ok) throw new Error(`样例接口返回 HTTP ${response.status}`)
    const result = await response.json() as { sections: Section[] }
    sections.value = result.sections
  } catch (error) {
    loadError.value = error instanceof Error ? error.message : '读取样例失败'
  } finally {
    loading.value = false
  }
}

async function copyId(id: string) {
  try {
    await navigator.clipboard.writeText(id)
    copyFeedback.value = { id, text: '已复制 ID' }
  } catch {
    copyFeedback.value = { id, text: '请选中 ID 手动复制' }
  }
}

onMounted(load)
</script>

<template>
  <main class="gallery">
    <header class="page-heading">
      <h1>消息展示验收</h1>
      <p v-if="sections.length">{{ sections.length }} 类 · {{ total }} 条合成消息</p>
    </header>

    <p v-if="loading" class="state" role="status">正在读取样例…</p>
    <div v-else-if="loadError" class="state" role="alert">
      <p>{{ loadError }}</p><button type="button" @click="load">重试</button>
    </div>
    <template v-else>
      <div class="filters">
        <label>分类
          <select v-model="category">
            <option value="">全部消息</option>
            <option :value="comparisonView">{{ comparisonTitle }}</option>
            <option v-for="section in sections" :key="section.id" :value="section.id">{{ section.title }}</option>
          </select>
        </label>
        <label>消息 ID
          <input v-model="searchId" type="search" placeholder="粘贴 ID 查找样例" />
        </label>
        <span class="filter-count" aria-live="polite">{{ visibleCount }} 条</span>
      </div>

      <p v-if="!visibleCount" class="state">没有匹配的消息。</p>
      <section v-for="section in visibleSections" :key="section.id" :aria-labelledby="`section-${section.id}`">
        <h2 :id="`section-${section.id}`">{{ section.title }}</h2>
        <article v-for="message in section.messages" :key="message.messageId" class="sample">
          <header class="sample-details">
            <div class="sample-id">
              <span>消息 ID</span>
              <code>{{ message.messageId }}</code>
              <button type="button" :aria-label="`复制消息 ID ${message.messageId}`" @click="copyId(message.messageId)">复制 ID</button>
            </div>
            <div class="sample-type">
              类型码 <code :title="`原始类型码 ${message.type_code}`">{{ formatMessageTypeId(message.type_code) }}</code>
            </div>
            <span v-if="copyFeedback.id === message.messageId" class="copy-feedback" role="status">{{ copyFeedback.text }}</span>
          </header>
          <div class="preview" :class="{ outgoing: message.direction === 'out' }">
            <small v-if="!isLocationShareEnd(message)">{{ author(message) }} · {{ timeFormat.format(message.timestampMs) }}</small>
            <HistoryMessageBody :message="message" @forward="openRecord = $event" />
          </div>
        </article>
      </section>
      <ForwardedViewer v-if="openRecord" :record="openRecord" @close="openRecord = undefined" />
    </template>
  </main>
</template>

<style>
:root {
  font-family: Inter, "Segoe UI", "Microsoft YaHei", sans-serif;
  font-size: 14px;
  line-height: 1.6;
  color: #243246;
  background: #f5f7fa;
  --color-text-2: #4e5969;
  --console-accent: #3264dc;
}

* { box-sizing: border-box; }
body { margin: 0; }
button, input, select { font: inherit; }
a { color: var(--console-accent); text-decoration: none; }
a:hover { text-decoration: underline; }
:focus-visible { outline: 2px solid #6489df; outline-offset: 3px; }

.gallery { box-sizing: border-box; max-width: 920px; margin: 0 auto; padding: 28px 24px 56px; }
.page-heading { padding: 4px 0 18px; }
.page-heading h1 { margin: 0; font-size: 26px; }
.page-heading p { margin: 8px 0 0; color: #58677d; font-size: 14px; }
.filters {
  display: flex;
  flex-wrap: wrap;
  align-items: end;
  gap: 12px;
  padding: 14px 16px;
  background: #fff;
  border: 1px solid #dce3eb;
  border-radius: 10px;
  font-size: 13px;
}
.filters label { display: grid; gap: 5px; flex: 1 1 216px; min-width: 0; }
.filters input, .filters select {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  min-height: 35px;
  padding: 5px 8px;
  border: 1px solid #c9d2df;
  border-radius: 6px;
  color: inherit;
  background: #fff;
}
.filter-count { align-self: end; padding: 8px 0; color: #58677d; }
.gallery h2 { margin: 30px 0 10px; font-size: 17px; }
.sample { min-width: 0; margin-bottom: 10px; overflow: hidden; border: 1px solid #dce3eb; border-radius: 10px; background: #fff; }
.sample-details, .sample-id, .sample-type { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
.sample-details { padding: 9px 13px; font-size: 12px; color: #506076; }
.sample-id { min-width: 0; }
.sample-type { margin-left: auto; }
.sample code { color: #183750; overflow-wrap: anywhere; user-select: text; }
.sample button, .state button {
  padding: 4px 8px;
  cursor: pointer;
  border: 1px solid #c9d2df;
  border-radius: 5px;
  background: #fff;
  color: #254d81;
}
.sample button:hover, .state button:hover { background: #edf3fb; }
.copy-feedback { flex-basis: 100%; }
.preview {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 5px;
  padding: 12px 14px;
  border-top: 1px solid #e4e9f0;
  background: #f8f9fc;
}
.preview.outgoing { align-items: flex-end; }
.preview > small { font-size: 11px; color: #68778c; }
.state { padding: 16px 0; color: #58677d; }

@media (max-width: 540px) {
  .gallery { padding: 18px 12px 38px; }
  .sample-type { margin-left: 0; }
  .page-heading h1 { font-size: 22px; }
}
</style>
