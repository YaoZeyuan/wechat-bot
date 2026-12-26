<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch } from 'vue'
import { dateTime, errorText, requestLetter, type LetterEvent, type LetterTask } from './letterBridge'
import LetterSources from './LetterSources.vue'

const props = defineProps<{ accountRef: string; task: LetterTask; type: 'trace' | 'note' }>()
const events = shallowRef<LetterEvent[]>([])
const previous = ref(false)
const feed = ref<HTMLElement>()
const more = ref(false)
const busy = ref(false)
const error = ref('')
const raw = ref(false)
const notice = ref('')
const exporting = ref(false)
const pageSize = 20
const first = computed(() => events.value[0]?.seq)
const last = computed(() => events.value.at(-1)?.seq)
const jsonl = computed(() => lines(events.value))
const kinds: Record<string, string> = {
  plan: '计划', scene: '场景', theme: '主题', withdrawn: '已撤回', draft: '草稿',
  revise: '修订', final: '成信', read: '精读', merge: '汇总', review: '复查',
}
const lifetime = new AbortController()
let request: AbortController | undefined
onUnmounted(() => {
  lifetime.abort()
  request?.abort()
})

function lines(rows: LetterEvent[]) {
  return rows.map(row => JSON.stringify({ id: props.task.id, ...row }) + '\n').join('')
}

async function load(cursor: { before?: number; after?: number } = { before: Number.MAX_SAFE_INTEGER }, auto = false) {
  request?.abort()
  const controller = request = new AbortController()
  busy.value = true
  error.value = ''
  try {
    const result = await requestLetter(props.accountRef, 'detail', {
      type: props.type, id: props.task.id, ...cursor, limit: pageSize,
    }, controller.signal)
    if (controller.signal.aborted) return
    if (auto && reading()) return
    previous.value = result.hasPrevious
    events.value = result.events
    more.value = result.hasMore
  } catch (e) {
    if (!controller.signal.aborted) error.value = errorText(e)
  } finally {
    if (!controller.signal.aborted) busy.value = false
  }
}

function reading() {
  return raw.value || !!feed.value?.querySelector('details[open]')
}

watch(() => props.task.updatedAt, () => {
  if (!more.value && !reading() && !busy.value && !error.value) void load(undefined, true)
}, { immediate: true })

async function exportAll() {
  if (exporting.value) return
  exporting.value = true
  notice.value = ''
  const { signal } = lifetime
  const id = props.task.id
  const chunks: Blob[] = []
  let cursor = 0
  try {
    while (true) {
      const { events: page, hasMore } = await requestLetter(props.accountRef, 'detail', {
        id, type: 'trace', after: cursor, limit: 100,
      }, signal)
      signal.throwIfAborted()
      chunks.push(new Blob([lines(page)]))
      const next = page.at(-1)?.seq
      if (!hasMore) break
      if (!next || next <= cursor) throw new Error('日志游标未前进，请刷新后重试。')
      notice.value = '已读取至第 ' + next + ' 条记录。'
      cursor = next
    }
    const file = new Blob(chunks, { type: 'application/x-ndjson' })
    const { status } = await requestLetter(props.accountRef, 'export', { id, file }, signal)
    notice.value = { saved: '日志已保存', requested: '已请求下载日志', cancelled: '已取消保存' }[status]
  } catch (e) {
    if (!signal.aborted) notice.value = '导出失败，' + errorText(e)
  } finally {
    exporting.value = false
  }
}
</script>

<template>
  <div class="journal">
    <div v-if="type === 'trace'" class="bar">
      <button class="link" type="button" :aria-pressed="raw" @click="raw = !raw">{{ raw ? '查看轨迹' : '查看本页 JSONL' }}</button>
      <button class="link" type="button" :disabled="exporting || !events.length" @click="exportAll">{{ exporting ? '正在导出…' : '导出全部 JSONL' }}</button>
      <span class="muted">日志含模型请求、回复和聊天原文，请妥善保存。</span>
    </div>
    <p v-if="notice" class="muted" role="status">{{ notice }}</p>
    <p v-if="error" class="error" role="alert">{{ error }} <button class="link" @click="load()">重新读取</button></p>
    <p v-else-if="!events.length" role="status" class="muted">{{ busy ? '正在读取…' : type === 'note' ? '保存阅读计划、笔记或草稿后，这里会显示各个版本。' : '等待第一条记录…' }}</p>
    <template v-if="events.length">
      <textarea v-if="raw" aria-label="本页运行日志 JSONL" readonly spellcheck="false" wrap="off" :value="jsonl" />
      <ol v-else ref="feed">
        <li v-for="entry in events" :key="entry.seq">
          <details>
            <summary>
              <span v-if="entry.type === 'note'" class="kind">{{ kinds[entry.data.kind] || entry.data.kind }} · {{ entry.ref }}</span>
              {{ entry.label }}
              <time>{{ dateTime(entry.time) }}</time>
            </summary>
            <div v-if="entry.type === 'note'">
              <p class="note-body">{{ entry.data.text }}</p>
              <p v-if="entry.data.next" class="muted">下一步　{{ entry.data.next }}</p>
              <LetterSources :id="task.id" :account-ref="accountRef" :refs="entry.data.refs" />
            </div>
            <pre v-else tabindex="0">{{ JSON.stringify(entry.data, null, 2) }}</pre>
          </details>
        </li>
      </ol>
      <div class="bar pager">
        <button class="link" :disabled="!previous || busy" @click="load({ after: 0 })">最早记录</button>
        <a-button :disabled="!previous || busy" @click="load({ before: first })">上一页</a-button>
        <span class="muted">序号 {{ first }} 至 {{ last }}</span>
        <a-button :disabled="!more || busy" @click="load({ after: last })">下一页</a-button>
        <button class="link" :disabled="busy" @click="load()">刷新至最新</button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 16px; margin: 12px 0; }
.pager { justify-content: center; margin-bottom: 0; }
ol { margin: 0; padding-inline-start: 24px; font-size: 13px; }
li { padding: 12px 0; border-bottom: 1px solid var(--console-border); }
li::marker { color: var(--console-muted); }
time { color: var(--console-muted); font-size: 12px; white-space: nowrap; margin-left: 8px; }
.kind { margin-right: 8px; font-size: 12px; color: var(--console-accent); }
.note-body { white-space: pre-wrap; font-size: 14px; line-height: 1.9; }
textarea { height: 350px; font: 12px/1.7 Consolas, monospace; }
</style>
