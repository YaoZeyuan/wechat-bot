<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch } from 'vue'
import { cancelChatExport, canCancelChatExport, isChatExportPending, listChatExports, type AnnualPlanningStage, type ChatExport } from './workspaceExports'
import WorkspaceExportSave from './WorkspaceExportSave.vue'

const props = defineProps<{ accountRef: string; submitted?: ChatExport }>()
const jobs = shallowRef<ChatExport[]>([])
const active = ref('')
const loading = ref(false)
const cancelling = ref(false)
const loadError = ref('')
const cancelError = ref('')
const current = computed(() => jobs.value.find(job => job.id === active.value) ?? jobs.value[0])
const finalizing = computed(() => isFinalizing(current.value))
const activeSessions = computed(() => {
  const job = current.value
  return job?.status === 'running' && !finalizing.value ? job.annual_progress?.active_sessions ?? 0 : 0
})
const planning = computed(() => {
  const info = current.value?.annual_progress
  return info?.phase === 'planning' ? info : undefined
})
const step = computed(() => {
  const info = planning.value
  if (current.value?.status !== 'running' || !info?.current_stage) return
  const { label, unit, parallel } = stages[info.current_stage]
  const value = unit ? info.current_checked : undefined
  const total = value != null && (info.current_total ?? 0) > 0 ? info.current_total : undefined
  const percent = value != null && total ? percentage(value, total) : undefined
  const workers = parallel ? info.current_workers : undefined
  return { label, unit, value, total, percent, workers, parallel }
})
const meters = computed(() => {
  const job = current.value
  const info = job?.annual_progress
  if (info?.phase !== 'writing' || job?.total_count == null) return []
  return [
    { label: '当前会话', value: info.session_count, total: info.session_total },
    { label: '全部会话', value: job.count, total: job.total_count },
  ].map(meter => ({
    ...meter,
    percent: meter.total ? percentage(meter.value, meter.total) : undefined,
  }))
})
const count = new Intl.NumberFormat('zh-CN')
const date = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short' })
const labels: Record<ChatExport['status'], string> = {
  queued: '已提交，排队中', running: '正在导出', cancelling: '正在取消',
  cancelled: '已取消', completed: '导出完成', failed: '导出失败',
}
const stages: Record<AnnualPlanningStage, { label: string; unit?: string; parallel?: string }> = {
  starting: { label: '准备会话' },
  anchors: { label: '查找本人发言' },
  positions: { label: '读取消息位置', unit: '个分库', parallel: '并行扫描分库' },
  windows: { label: '定位对话窗口', unit: '条本人发言', parallel: '并行定位窗口' },
  references: { label: '查找引用上下文', unit: '条引用', parallel: '并行查找引用' },
  counting: { label: '统计范围消息', unit: '段范围' },
}
let request: AbortController | undefined
let timer: ReturnType<typeof setTimeout> | undefined
const life = new AbortController()

function percentage(value: number, total: number) {
  return Math.min(100, Math.floor(value * 1000 / total) / 10)
}
function stop() {
  request?.abort()
  clearTimeout(timer)
}
function createdAt(job: ChatExport) {
  const time = Date.parse(job.created_at)
  return Number.isNaN(time) ? job.created_at : date.format(time)
}
function isFinalizing(job?: ChatExport) {
  return job?.status === 'running' && !!job.total_sessions && job.processed_sessions === job.total_sessions
}
function statusLabel(job: ChatExport) {
  if (job.status !== 'running') return labels[job.status]
  if (isFinalizing(job)) return '正在整理导出结果'
  return job.annual_progress?.phase === 'planning' ? '正在计算导出范围' : labels.running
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
        <option v-for="job in jobs" :key="job.id" :value="job.id">{{ job.scope }} · {{ createdAt(job) }} · {{ statusLabel(job) }}</option>
      </select>
    </label>
    <p v-if="loadError" class="error" role="alert">{{ loadError }}</p>
    <div v-if="current" :key="current.id">
      <div class="line scope">
        <strong>{{ current.scope }}</strong>
        <span class="muted">{{ createdAt(current) }}</span>
      </div>
      <div class="job-progress" role="status">
        <strong :class="{ error: current.status === 'failed' }">{{ statusLabel(current) }}</strong>
        <p v-if="activeSessions > 1" class="muted">并行处理 {{ count.format(activeSessions) }} 个会话</p>
        <p v-if="current.current_session && current.status === 'running' && !finalizing" class="muted">
          {{ activeSessions > 1 ? '当前展示 ' : '' }}{{ current.current_session }}
        </p>
        <p v-if="current.status === 'queued'" class="muted">轮到此任务时，工作台会自动计算导出范围。</p>
        <template v-else-if="planning">
          <div v-if="step" class="meter">
            <div class="line">
              <strong>{{ step.label }}</strong>
              <strong v-if="step.percent != null">{{ step.percent }}%</strong>
            </div>
            <p v-if="step.workers != null && step.workers > 1" class="muted">{{ count.format(step.workers) }} 个读取进程{{ step.parallel }}</p>
            <progress v-if="step.total" :aria-label="step.label + '进度'" :max="step.total" :value="step.value" />
            <span v-if="step.value != null">
              已处理 {{ count.format(step.value) }}{{ step.total ? ' / ' + count.format(step.total) : '' }} {{ step.unit }}
            </span>
          </div>
          <p v-if="planning.current_own && (!planning.current_stage || planning.current_stage === 'anchors')">
            当前会话已找到 {{ count.format(planning.current_own) }} 条本人发言
          </p>
          <p>已计算 <strong>{{ count.format(planning.planned_sessions) }}{{ current.total_sessions == null ? '' : ' / ' + count.format(current.total_sessions) }}</strong> 个会话</p>
          <p v-if="planning.planned_sessions">已确定 {{ count.format(planning.planned_count) }} 条待导出消息</p>
          <progress v-if="current.status === 'running' && current.total_sessions" aria-label="计算全部会话范围"
            :max="current.total_sessions" :value="planning.planned_sessions" />
          <p v-if="current.status === 'running'" class="muted">算完所有会话的消息数后，自动开始写入 TXT。</p>
        </template>
        <template v-else>
          <div v-for="meter in meters" :key="meter.label" class="meter">
            <div class="line">
              <strong>{{ meter.label }}</strong>
              <strong v-if="meter.percent != null">{{ meter.percent }}%</strong>
            </div>
            <progress v-if="meter.total" :aria-label="meter.label + '导出进度'" :max="meter.total" :value="meter.value" />
            <span v-if="meter.total">已写入 {{ count.format(meter.value) }} / {{ count.format(meter.total) }} 条消息</span>
            <span v-else>所选时段没有可导出的消息</span>
          </div>
          <p v-if="!meters.length">已写入 <strong>{{ count.format(current.count) }}</strong> 条消息</p>
          <p v-if="current.total_sessions != null" class="muted">
            已处理 {{ count.format(current.processed_sessions ?? 0) }} / {{ count.format(current.total_sessions) }} 个会话
          </p>
          <progress v-if="!meters.length && isChatExportPending(current) && current.total_sessions && !finalizing"
            :max="current.total_sessions" :value="current.processed_sessions ?? 0" aria-label="导出会话进度" />
        </template>
        <p v-if="current.error" class="error">{{ current.error }}</p>
      </div>
      <p v-if="current.status === 'running' && !planning && !finalizing" class="muted">每写入 1,000 条或处理完会话时刷新。</p>
      <p v-if="cancelError" class="error" role="alert">{{ cancelError }}</p>
      <div class="line">
        <RouterLink v-if="current.request_id" :to="{ path: '/runtime-logs', query: { reference: current.id, live: '1' } }">
          查看任务日志
        </RouterLink>
        <RouterLink :to="{ path: '/runtime-logs', query: { source: 'business', event: 'sql.query', reference: current.id, live: '1' } }">
          查看 SQL 记录
        </RouterLink>
        <a-button v-if="canCancelChatExport(current)" size="small" :loading="cancelling" @click="cancel">取消导出</a-button>
      </div>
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
.job-progress { padding: 10px 12px; border-radius: 7px; margin-block: 12px; background: var(--console-canvas); overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.job-progress p { margin: 6px 0 0; font-size: 13px; }
.meter { margin-block: 14px; font-size: 13px; }
.meter span { color: var(--console-muted); }
progress { display: block; width: 100%; height: 10px; margin-block: 6px; accent-color: var(--console-accent); }
</style>
