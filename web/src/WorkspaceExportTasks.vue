<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { dshExportGuidance, isDshWorkbench } from './dshWorkbench'
import WorkspaceExportStatus from './WorkspaceExportStatus.vue'
import TroubleshootingLink from './TroubleshootingLink.vue'
import { exportFileTypes, ExportRequestError, isChatExportPending, listChatExports, type ChatExport } from './workspaceExports'

const props = defineProps<{ accountRef: string; jobId?: string; area?: 'history-export' | 'moments-export' }>()
defineEmits<{ close: [] }>()
const jobList = ref<HTMLUListElement>()
let located = false
const jobs = ref<ChatExport[]>()
const loading = ref(false)
const error = ref('')
const requestId = ref<string>()
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short',
})

let request: AbortController | undefined
let poll: ReturnType<typeof setTimeout> | undefined

function cancelRefresh() {
  request?.abort()
  clearTimeout(poll)
}

onBeforeUnmount(cancelRefresh)

async function load(scope: AbortController) {
  try {
    const result = await listChatExports(props.accountRef, scope.signal)
    if (scope.signal.aborted) return
    jobs.value = result
    error.value = ''
    requestId.value = undefined
    if (props.jobId && !located) {
      await nextTick()
      if (scope.signal.aborted) return
      const target = Array.from(jobList.value?.children ?? []).find(row => (row as HTMLElement).dataset.job === props.jobId)
      if (target instanceof HTMLElement) { target.focus({ preventScroll: true }); target.scrollIntoView({ block: 'nearest' }); located = true }
    }
    if (result.some(isChatExportPending)) poll = setTimeout(() => void load(scope), 800)
  } catch (cause) {
    if (scope.signal.aborted) return
    const detail = cause instanceof Error ? cause.message : String(cause)
    if (cause instanceof ExportRequestError && cause.status === 409) {
      jobs.value = undefined
    }
    error.value = detail
    requestId.value = cause instanceof ExportRequestError ? cause.requestId : undefined
    if (jobs.value?.some(isChatExportPending)) poll = setTimeout(() => void load(scope), 1600)
  } finally {
    if (!scope.signal.aborted) loading.value = false
  }
}

function refresh() {
  cancelRefresh()
  const scope = request = new AbortController()
  loading.value = true
  error.value = ''
  void load(scope)
}

function updateJob(updated: ChatExport) {
  jobs.value = jobs.value?.map(job => job.id === updated.id ? { ...job, ...updated } : job)
  // Start a fresh list read so a poll sent before cancellation cannot restore the old status.
  refresh()
}

onMounted(refresh)
</script>

<template>
  <a-modal :visible="true" title="导出任务" :footer="false" :mask-closable="false" :width="'min(640px, 94vw)'" @cancel="$emit('close')">
    <div class="task-toolbar">
      <span>当前账号的导出任务</span>
      <a-button size="small" :loading="loading" @click="refresh">刷新列表</a-button>
    </div>
    <a-alert v-if="error" type="error">{{ error }}
      <TroubleshootingLink :area="area || 'history-export'" :detail="error" :request-id="requestId" />
    </a-alert>
    <a-alert v-if="isDshWorkbench && jobs?.some(job => job.status === 'completed')" type="info">{{ dshExportGuidance }}</a-alert>
    <ul v-if="jobs?.length" ref="jobList" class="task-list" aria-label="当前账号的导出任务">
      <li v-for="job in jobs" :key="job.id" class="task-item" :class="{ located: job.id === jobId }" :data-job="job.id" tabindex="-1">
        <div class="task-title">
          <strong>{{ job.session_name || job.session_id }}</strong>
          <span>{{ job.format === 'html' ? (job.kind === 'moments' ? 'HTML · ZIP' : '离线 HTML · ZIP') : exportFileTypes[job.format].label }}</span>
        </div>
        <p class="task-meta">{{ job.scope }} · <time :datetime="job.created_at">{{ dateFormat.format(new Date(job.created_at)) }}</time></p>
        <WorkspaceExportStatus :job="job" :account-ref="accountRef" @updated="updateJob" />
      </li>
    </ul>
    <p v-else-if="!error" class="task-empty" role="status">{{ loading ? '正在读取导出任务' : '暂无导出任务' }}</p>
  </a-modal>
</template>

<style scoped>
.task-toolbar, .task-title { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
.task-toolbar { margin-bottom: 12px; color: var(--color-text-3); }
.task-list { display: grid; gap: 10px; margin: 12px 0 0; padding: 0; max-height: 58vh; overflow: auto; list-style: none; }
.task-item { display: grid; gap: 8px; min-width: 0; padding: 12px; border: 1px solid var(--color-border-2); border-radius: 8px; }
.task-title strong, .task-meta { overflow-wrap: anywhere; }
.task-item.located { border-color:var(--console-accent); background:var(--console-tint); }
.task-title span { flex-shrink: 0; color: var(--color-text-2); }
.task-meta { margin: 0; color: var(--color-text-3); font-size: 12px; }
.task-empty { margin: 20px 0; color: var(--color-text-3); text-align: center; }
</style>
