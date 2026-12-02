<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import WorkspaceExportStatus from './WorkspaceExportStatus.vue'
import { ExportRequestError, isChatExportPending, listChatExports, type ChatExport } from './workspaceExports'

const props = defineProps<{ accountRef: string }>()
const visible = ref(false)
const jobs = ref<ChatExport[]>()
const loading = ref(false)
const error = ref('')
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
    if (result.some(isChatExportPending)) poll = setTimeout(() => void load(scope), 800)
  } catch (cause) {
    if (scope.signal.aborted) return
    const detail = cause instanceof Error ? cause.message : String(cause)
    if (cause instanceof ExportRequestError && cause.status === 409) {
      jobs.value = undefined
    }
    error.value = detail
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

function open() {
  jobs.value = undefined
  visible.value = true
  refresh()
}

function close() {
  cancelRefresh()
  visible.value = false
}
</script>

<template>
  <a-button size="small" @click="open">导出任务</a-button>
  <a-modal :visible="visible" title="导出任务" :footer="false" :mask-closable="false" :width="'min(640px, 94vw)'" @cancel="close">
    <div class="task-toolbar">
      <span>当前账号的聊天记录导出</span>
      <a-button size="small" :loading="loading" @click="refresh">刷新列表</a-button>
    </div>
    <a-alert v-if="error" type="error">{{ error }}</a-alert>
    <ul v-if="jobs?.length" class="task-list" aria-label="聊天记录导出任务">
      <li v-for="job in jobs" :key="job.id" class="task-item">
        <div class="task-title">
          <strong>{{ job.session_name || job.session_id }}</strong>
          <span>{{ job.format === 'txt' ? 'TXT' : '离线 HTML' }}</span>
        </div>
        <p class="task-meta">{{ job.scope }} · <time :datetime="job.created_at">{{ dateFormat.format(new Date(job.created_at)) }}</time></p>
        <WorkspaceExportStatus :job="job" :account-ref="accountRef" />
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
.task-title span { flex-shrink: 0; color: var(--color-text-2); }
.task-meta { margin: 0; color: var(--color-text-3); font-size: 12px; }
.task-empty { margin: 20px 0; color: var(--color-text-3); text-align: center; }
</style>
