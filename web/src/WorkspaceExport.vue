<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import {
  ExportRequestError, getChatExport, isChatExportPending, startChatExport,
  type ChatExport, type ExportFormat, type ExportRange,
} from './workspaceExports'
import TroubleshootingLink from './TroubleshootingLink.vue'
import WorkspaceExportStatus from './WorkspaceExportStatus.vue'

const props = defineProps<{ sessionId: string; sessionName: string; accountRef: string }>()
const emit = defineEmits<{ close: [] }>()
const range = ref<ExportRange>('day')
const format = ref<ExportFormat>('txt')
const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date())
const start = ref(today)
const end = ref(today)
const job = ref<ChatExport>()
const submitting = ref(false)
const tracking = ref(false)
const busy = computed(() => submitting.value || tracking.value)
const error = ref('')
const valid = computed(() => !!props.accountRef
  && (range.value !== 'custom' || (!!start.value && !!end.value && start.value <= end.value)))

let request: AbortController | undefined
let poll: ReturnType<typeof setTimeout> | undefined

onBeforeUnmount(() => {
  request?.abort()
  clearTimeout(poll)
})

function watchJob(current: ChatExport, scope: AbortController, delay = 800) {
  job.value = current
  tracking.value = isChatExportPending(current)
  if (!tracking.value) return
  poll = setTimeout(async () => {
    try {
      const next = await getChatExport(current.id, props.accountRef, scope.signal)
      if (scope.signal.aborted) return
      error.value = ''
      watchJob(next, scope)
    } catch (cause) {
      if (scope.signal.aborted) return
      const detail = cause instanceof Error ? cause.message : String(cause)
      if (cause instanceof ExportRequestError && (cause.status === 404 || cause.status === 409)) {
        tracking.value = false
        job.value = undefined
        error.value = detail
        return
      }
      error.value = `暂时无法更新进度，正在重试。${detail}`
      watchJob(current, scope, 1600)
    }
  }, delay)
}

async function submit() {
  if (busy.value || !valid.value) return
  request?.abort()
  const scope = request = new AbortController()
  error.value = ''
  submitting.value = true
  job.value = undefined
  try {
    const result = await startChatExport(props.accountRef, props.sessionId, format.value,
      range.value, start.value, end.value, scope.signal)
    if (!scope.signal.aborted) watchJob(result, scope)
  } catch (cause) {
    if (!scope.signal.aborted) error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    if (!scope.signal.aborted) submitting.value = false
  }
}
</script>

<template>
  <a-modal :visible="true" title="导出聊天记录" :footer="false" :mask-closable="false" :esc-to-close="false" @cancel="emit('close')">
    <form class="export-fields" @submit.prevent="submit">
      <p>{{ sessionName }} · 北京时间</p>
      <label>格式
        <select v-model="format" :disabled="busy">
          <option value="txt">TXT 文本</option>
          <option value="html">离线 HTML 目录</option>
        </select>
      </label>
      <label>时间范围
        <select v-model="range" :disabled="busy">
          <option value="day">最近 1 天（今天）</option>
          <option value="week">最近 7 天</option>
          <option value="month">最近 1 个月</option>
          <option value="quarter">最近 3 个月</option>
          <option value="all">全部</option>
          <option value="custom">自选日期</option>
        </select>
      </label>
      <div v-if="range === 'custom'" class="date-range">
        <label>开始日期 <input v-model="start" type="date" :max="end" required :disabled="busy"></label>
        <label>结束日期 <input v-model="end" type="date" :min="start" required :disabled="busy"></label>
      </div>
      <a-alert v-if="error" type="error">{{ error }}
        <TroubleshootingLink area="history-export" :detail="error" :session-id="sessionId" />
      </a-alert>
      <a-alert v-else-if="!accountRef" type="warning">会话账号尚未读取，请返回消息列表后重试。</a-alert>
      <p v-if="submitting" role="status">正在提交导出任务</p>
      <WorkspaceExportStatus v-if="job" :key="job.id" :job="job" :account-ref="accountRef" />
      <p v-if="tracking" class="export-hint">关闭后可在「导出任务」查看进度。</p>
      <div class="export-actions">
        <a-button html-type="button" @click="emit('close')">关闭</a-button>
        <a-button html-type="submit" type="primary" :disabled="!valid" :loading="busy">{{ job?.status === 'completed' ? '重新导出' : '生成导出' }}</a-button>
      </div>
    </form>
  </a-modal>
</template>

<style scoped>
.export-fields, .export-fields label { display: grid; gap: 8px; }
.export-fields { gap: 12px; }
.export-fields p { margin: 0; }
.export-fields :is(select, input) { min-height: 32px; padding: 5px 8px; border-radius: 4px; border: 1px solid #cbd3e2; }
.date-range { display: flex; gap: 10px; flex-wrap: wrap; }
.export-actions { display: flex; justify-content: flex-end; gap: 8px; }
.export-hint { color: var(--color-text-3); }
</style>
