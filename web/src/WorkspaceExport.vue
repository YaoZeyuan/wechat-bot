<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import {
  chatDownloadUrl, getChatExport, startChatExport,
  type ChatExport, type ExportFormat, type ExportRange,
} from './workspaceExports'
import TroubleshootingLink from './TroubleshootingLink.vue'

const props = defineProps<{ sessionId: string; sessionName: string; accountRef: string }>()
const emit = defineEmits<{ close: [] }>()
const range = ref<ExportRange>('day')
const format = ref<ExportFormat>('txt')
const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date())
const start = ref(today)
const end = ref(today)
const job = ref<ChatExport>()
const busy = ref(false)
const error = ref('')
const copied = ref(false)
const valid = computed(() => !!props.accountRef
  && (range.value !== 'custom' || (!!start.value && !!end.value && start.value <= end.value)))
const directory = computed(() => job.value?.path?.replace(/[/\\]index\.html$/i, '') || '')

let request: AbortController | undefined
let poll: ReturnType<typeof setTimeout> | undefined

onBeforeUnmount(() => {
  request?.abort()
  clearTimeout(poll)
})

function watchJob(current: ChatExport, scope: AbortController) {
  job.value = current
  if (current.status === 'completed' || current.status === 'failed') {
    busy.value = false
    return
  }
  poll = setTimeout(async () => {
    try {
      const next = await getChatExport(current.id, props.accountRef, scope.signal)
      if (!scope.signal.aborted) watchJob(next, scope)
    } catch (cause) {
      if (!scope.signal.aborted) {
        busy.value = false
        error.value = cause instanceof Error ? cause.message : String(cause)
      }
    }
  }, 800)
}

async function submit() {
  if (busy.value || !valid.value) return
  request?.abort()
  const scope = request = new AbortController()
  error.value = ''
  busy.value = true
  copied.value = false
  job.value = undefined
  try {
    const result = await startChatExport(props.accountRef, props.sessionId, format.value,
      range.value, start.value, end.value, scope.signal)
    if (!scope.signal.aborted) watchJob(result, scope)
  } catch (cause) {
    if (!scope.signal.aborted) {
      error.value = cause instanceof Error ? cause.message : String(cause)
      busy.value = false
    }
  }
}

async function copyDirectory() {
  try {
    await navigator.clipboard.writeText(directory.value)
    copied.value = true
  } catch {
    error.value = '请选中文本后复制保存目录。'
  }
}
</script>

<template>
  <a-modal :visible="true" title="导出聊天记录" :footer="false" @cancel="emit('close')">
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
      <a-alert v-if="error || job?.error" type="error">{{ error || job?.error }}
        <TroubleshootingLink v-if="job?.status !== 'completed'" area="history-export" :detail="error || job?.error || ''" :session-id="sessionId" />
      </a-alert>
      <a-alert v-else-if="!accountRef" type="warning">会话账号尚未读取，请返回消息列表后重试。</a-alert>
      <p v-if="busy" role="status">{{ job?.status === 'running' ? '已写入 ' + job.count + ' 条消息' : '等待导出' }}</p>
      <div v-if="job?.status === 'completed'" class="export-result" role="status">
        <strong>已导出 {{ job.count }} 条消息</strong>
        <p v-if="job.missing_media">有 {{ job.missing_media }} 条消息保留了媒体缺失提示。</p>
        <a v-if="job.format === 'txt'" :href="chatDownloadUrl(job.id, accountRef)">下载 TXT</a>
        <template v-else>
          <p>在文件管理器中打开保存目录，再打开 index.html。</p>
          <code class="export-directory">{{ directory }}</code>
          <a-button size="small" @click="copyDirectory">{{ copied ? '已复制目录' : '复制目录' }}</a-button>
        </template>
      </div>
      <a-button html-type="submit" type="primary" :disabled="!valid" :loading="busy">{{ job?.status === 'completed' ? '重新导出' : '生成导出' }}</a-button>
    </form>
  </a-modal>
</template>

<style scoped>
.export-fields, .export-fields label, .export-result { display: grid; gap: 8px; }
.export-fields { gap: 12px; }
.export-fields p { margin: 0; }
.export-fields :is(select, input) { min-height: 32px; padding: 5px 8px; border-radius: 4px; border: 1px solid #cbd3e2; }
.date-range { display: flex; gap: 10px; flex-wrap: wrap; }
.export-directory { display: block; overflow-wrap: anywhere; user-select: all; }
.export-result { justify-items: start; }
</style>
