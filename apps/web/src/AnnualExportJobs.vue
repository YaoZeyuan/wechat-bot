<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch } from 'vue'
import { cancelChatExport, canCancelChatExport, isChatExportPending, listChatExports, type ChatExport } from './workspaceExports'
import WorkspaceExportSave from './WorkspaceExportSave.vue'

const props = defineProps<{ accountRef: string; submitted?: ChatExport }>()
const jobs = shallowRef<ChatExport[]>([])
const active = ref('')
const loading = ref(false)
const cancelling = ref(false)
const loadError = ref('')
const cancelError = ref('')
const current = computed(() => jobs.value.find(job => job.id === active.value) ?? jobs.value[0])
const finalizing = computed(() => {
  const job = current.value
  return job?.status === 'running' && !!job.total_sessions && job.processed_sessions === job.total_sessions
})
const count = new Intl.NumberFormat('zh-CN')
const date = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short' })
const labels: Record<ChatExport['status'], string> = {
  queued: '排队中', running: '正在导出', cancelling: '正在取消',
  cancelled: '已取消', completed: '导出完成', failed: '导出失败',
}
let request: AbortController | undefined
let timer: ReturnType<typeof setTimeout> | undefined
const life = new AbortController()

function stop() {
  request?.abort()
  clearTimeout(timer)
}
function createdAt(job: ChatExport) {
  const time = Date.parse(job.created_at)
  return Number.isNaN(time) ? job.created_at : date.format(time)
}
function put(job: ChatExport) {
  const exists = jobs.value.some(item => item.id === job.id)
  jobs.value = exists ? jobs.value.map(item => item.id === job.id ? job : item) : [job, ...jobs.value]
}
function refresh() {
  stop()
  const controller = request = new AbortController()
  loading.value = true
  async function read() {
    try {
      const result = await listChatExports(props.accountRef, controller.signal)
      if (controller.signal.aborted) return
      const annual = result.filter(job => job.kind === 'annual')
      jobs.value = annual
      if (!annual.some(job => job.id === active.value)) active.value = annual[0]?.id || ''
      loadError.value = ''
      if (annual.some(isChatExportPending)) timer = setTimeout(() => void read(), 1000)
    } catch (error) {
      if (!controller.signal.aborted) loadError.value = error instanceof Error ? error.message : String(error)
    } finally {
      if (!controller.signal.aborted) loading.value = false
    }
  }
  void read()
}
async function cancel() {
  const job = current.value
  if (!job || !canCancelChatExport(job) || cancelling.value) return
  cancelling.value = true
  cancelError.value = ''
  try {
    const updated = await cancelChatExport(job.id, props.accountRef)
    if (life.signal.aborted) return
    put(updated)
    refresh()
  } catch (error) {
    if (!life.signal.aborted && current.value?.id === job.id) {
      cancelError.value = error instanceof Error ? error.message : String(error)
    }
  } finally {
    if (!life.signal.aborted) cancelling.value = false
  }
}
watch(() => props.submitted, job => {
  if (job) {
    put(job)
    active.value = job.id
  }
  refresh()
}, { immediate: true })
watch(active, () => { cancelError.value = '' })
onUnmounted(() => { life.abort(); stop() })
</script>

<template>
  <section class="console-panel jobs" aria-labelledby="annual-jobs">
    <div class="line">
      <h2 id="annual-jobs">导出进度</h2>
      <button class="link" type="button" :disabled="loading" @click="refresh">刷新</button>
    </div>
    <label v-if="jobs.length > 1" class="tasks">导出记录
      <select v-model="active">
        <option v-for="job in jobs" :key="job.id" :value="job.id">{{ job.scope }} · {{ createdAt(job) }} · {{ labels[job.status] }}</option>
      </select>
    </label>
    <p v-if="loadError" class="error" role="alert">{{ loadError }}</p>
    <div v-if="current" :key="current.id">
      <div class="line scope">
        <strong>{{ current.scope }}</strong>
        <span class="muted">{{ createdAt(current) }}</span>
      </div>
      <div class="job-progress" role="status">
        <strong :class="{ error: current.status === 'failed' }">{{ finalizing ? '正在整理导出结果' : labels[current.status] }}</strong>
        <p v-if="current.current_session && current.status === 'running' && !finalizing" class="muted">正在处理 {{ current.current_session }}</p>
        <p v-if="current.total_sessions != null">
          已处理 <strong>{{ count.format(current.processed_sessions ?? 0) }} / {{ count.format(current.total_sessions) }}</strong> 个会话
        </p>
        <p>已写入 <strong>{{ count.format(current.count) }}</strong> 条消息</p>
        <p v-if="current.error" class="error">{{ current.error }}</p>
      </div>
      <progress v-if="isChatExportPending(current) && current.total_sessions"
        :max="current.total_sessions" :value="current.processed_sessions ?? 0" aria-label="导出会话进度" />
      <p v-if="current.status === 'running' && !finalizing" class="muted">每写入 1,000 条或处理完会话时刷新。</p>
      <p v-if="cancelError" class="error" role="alert">{{ cancelError }}</p>
      <a-button v-if="canCancelChatExport(current)" size="small" :loading="cancelling" @click="cancel">取消导出</a-button>
      <template v-if="current.status === 'completed'">
        <p v-if="current.format === 'folder'" class="muted">文件夹内每个会话单独一份 TXT，另附导出索引。</p>
        <p v-else class="muted">历史 ZIP 内含各会话的 TXT 和导出索引。</p>
        <WorkspaceExportSave :job-id="current.id" :account-ref="accountRef" :format="current.format" />
      </template>
    </div>
    <p v-else-if="!loadError" class="muted" role="status">{{ loading ? '正在读取导出任务…' : '提交导出后，可在这里查看进度和保存文件。' }}</p>
  </section>
</template>

<style scoped>
h2 { margin: 0; }
.line { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 12px; }
.tasks { display: grid; gap: 6px; margin-block: 12px; color: var(--console-muted); font-size: 13px; }
select { min-width: 0; width: 100%; color: var(--console-ink); font: inherit; padding: 7px 10px; border: 1px solid var(--console-border); background: var(--console-surface, white); border-radius: 6px; }
.scope { margin-top: 14px; }
.job-progress { padding: 10px 12px; border-radius: 7px; margin-block: 12px; background: var(--console-canvas); overflow-wrap: anywhere; }
.job-progress p { margin: 6px 0 0; font-size: 13px; }
.job-progress strong { font-variant-numeric: tabular-nums; }
progress { width: 100%; accent-color: var(--console-accent); }
</style>
