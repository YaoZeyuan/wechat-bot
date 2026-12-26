<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch } from 'vue'
import { errorText, requestLetter, type LetterTask, type SessionCoverage } from './letterBridge'

const props = defineProps<{ accountRef: string; task: LetterTask }>()
const after = ref([0])
const more = ref(false)
const onlyFailed = ref(!!props.task.queue?.failed && props.task.status === 'failed')
const busy = ref(false)
const error = ref('')
const rows = shallowRef<Array<SessionCoverage & { seq: number }>>([])
const labels = { completed: '已查完', failed: '待补查', pending: '待查', running: '检查中' }
const last = computed(() => rows.value.at(-1)?.seq)
let request: AbortController | undefined
onUnmounted(() => request?.abort())

async function load(cursors = after.value) {
  request?.abort()
  const controller = request = new AbortController()
  error.value = ''
  busy.value = true
  try {
    const page = await requestLetter(props.accountRef, 'detail', {
      id: props.task.id, type: 'coverage', after: cursors.at(-1)!, limit: 30,
      ...(onlyFailed.value ? { status: 'failed' } : {}),
    }, controller.signal)
    if (controller.signal.aborted) return
    rows.value = page.events.flatMap(entry => entry.type === 'coverage' ? [{ ...entry.data, seq: entry.seq }] : [])
    after.value = cursors
    more.value = page.hasMore
  } catch (e) {
    if (!controller.signal.aborted) error.value = errorText(e)
  } finally {
    if (!controller.signal.aborted) busy.value = false
  }
}
watch(onlyFailed, () => {
  rows.value = []
  more.value = false
  void load([0])
}, { immediate: true })
watch(() => props.task.updatedAt, () => {
  if (busy.value || error.value) return
  if (onlyFailed.value || rows.value.some(row => row.status !== 'completed')) void load()
})
</script>

<template>
  <div class="sessions">
    <div class="tools">
      <h3>逐个会话核对</h3>
      <label><input v-model="onlyFailed" type="checkbox">只看待补查</label>
      <button class="link" :disabled="busy" @click="load()">刷新本页</button>
    </div>
    <p v-if="error" role="alert" class="error">{{ error }}</p>
    <template v-else-if="rows.length">
      <div class="table" :key="after.at(-1)">
        <table aria-label="会话检查明细">
          <thead><tr><th>会话</th><th>进度</th><th>本人发言</th><th>归属不明</th><th>本人缺正文</th></tr></thead>
          <tbody>
            <tr v-for="row in rows" :key="row.seq">
              <th scope="row"><span class="number">#{{ row.seq }}</span>{{ row.name }}<small v-if="row.error">{{ row.error }}</small></th>
              <td :class="{ error: row.status === 'failed' }">{{ labels[row.status] }}</td>
              <td v-for="field in ['indexed', 'unknown', 'placeholders'] as const" :key="field">{{ row.status === 'pending' ? '—' : row[field].toLocaleString('zh-CN') }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
    <p v-else role="status">{{ busy ? '正在打开会话明细…' : onlyFailed ? '当前没有待补查的会话。' : '暂无可用的会话明细。' }}</p>
    <div v-if="after.length > 1 || more" class="tools">
      <a-button :disabled="busy || after.length === 1" @click="load(after.slice(0, -1))">上一页</a-button>
      <span>第 {{ after.length }} 页</span>
      <a-button :disabled="busy || !more || !last" @click="load([...after, last!])">下一页</a-button>
    </div>
  </div>
</template>

<style scoped>
.tools { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 6px 16px; margin-top: 12px; }
h3 { font-size: 14px; margin: 0 auto 0 0; }
label { display: inline-flex; gap: 6px; align-items: center; cursor: pointer; }
input { accent-color: var(--console-accent); }
.table { max-height: 350px; overflow: auto; margin-top: 8px; }
table { width: 100%; border-collapse: collapse; font-size: 13px; font-variant-numeric: tabular-nums; }
thead { position: sticky; top: 0; background: var(--console-canvas); }
th, td { padding: 8px; border-bottom: 1px solid var(--console-border); text-align: right; white-space: nowrap; }
th { font-weight: 500; }
th:first-child { text-align: left; min-width: 120px; white-space: normal; }
small { display: block; font-size: 12px; color: #854f0b; }
.number { color: var(--console-muted); font-size: 12px; margin-right: 6px; }
</style>
