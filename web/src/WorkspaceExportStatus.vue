<script setup lang="ts">
import { computed, ref } from 'vue'
import TroubleshootingLink from './TroubleshootingLink.vue'
import { cancelChatExport, canCancelChatExport, chatDownloadUrl, ExportRequestError, type ChatExport } from './workspaceExports'

const props = defineProps<{ job: ChatExport; accountRef: string }>()
const emit = defineEmits<{ updated: [job: ChatExport] }>()
const cancelling = ref(false)
const cancelError = ref('')
const cancelRequestId = ref<string>()
const countFormat = new Intl.NumberFormat('zh-CN')
const count = computed(() => countFormat.format(props.job.count))
const total = computed(() => props.job.total_count == null ? undefined : countFormat.format(props.job.total_count))
const percentage = computed(() => {
  const { count, total_count: total } = props.job
  if (total == null) return undefined
  return count >= total ? 100 : Math.floor(count / total * 100)
})

async function cancel() {
  if (cancelling.value || !canCancelChatExport(props.job)) return
  cancelling.value = true
  cancelError.value = ''
  cancelRequestId.value = undefined
  try {
    emit('updated', await cancelChatExport(props.job.id, props.accountRef))
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    cancelError.value = cause instanceof ExportRequestError && [404, 405].includes(cause.status)
      ? '未能取消任务，请刷新任务列表确认状态及服务版本。' : '取消请求失败。' + detail
    cancelRequestId.value = cause instanceof ExportRequestError ? cause.requestId : undefined
  } finally {
    cancelling.value = false
  }
}
</script>

<template>
  <div v-if="job.status === 'queued' || job.status === 'running'" class="export-status">
    <p role="status">
      <template v-if="job.status === 'queued'">排队中</template>
      <template v-else-if="total === undefined">正在统计消息总数</template>
      <template v-else>
        已处理 {{ count }} / {{ total }} 条消息 · {{ percentage }}%
        <span v-if="percentage === 100"> · {{ job.format === 'html' ? '正在生成 ZIP' : '正在生成 TXT' }}</span>
      </template>
    </p>
    <progress aria-label="导出进度" :value.attr="percentage" max="100"></progress>
    <a-button v-if="canCancelChatExport(job)" html-type="button" size="small" :loading="cancelling" @click="cancel">取消导出</a-button>
  </div>
  <div v-else-if="job.status === 'cancelling' || job.status === 'cancelled'" class="export-status" role="status">
    <strong>{{ job.status === 'cancelling' ? '正在取消导出' : '导出已取消' }}</strong>
    <p v-if="job.status === 'cancelling'">正在结束当前操作，可关闭此窗口。</p>
    <p v-if="job.count">已处理 {{ count }} 条消息。</p>
  </div>
  <a-alert v-else-if="job.status === 'failed'" type="error">
    <strong>导出失败</strong>
    <span v-if="job.error"> · {{ job.error }}</span>
    <TroubleshootingLink area="history-export" :detail="job.error || ''" :session-id="job.session_id" :export-job="job" />
  </a-alert>
  <div v-else-if="job.status === 'completed'" class="export-status">
    <strong role="status">已导出 {{ count }} 条消息</strong>
    <p v-if="job.missing_media">有 {{ countFormat.format(job.missing_media) }} 条消息保留了媒体缺失提示。</p>
    <a :href="chatDownloadUrl(job.id, accountRef, job.format)" download>{{ job.format === 'html' ? '下载 ZIP' : '下载 TXT' }}</a>
    <p v-if="job.format === 'html'">解压后打开 index.html 即可离线浏览。</p>
  </div>
  <a-alert v-if="cancelError" type="error" role="alert">{{ cancelError }}
    <TroubleshootingLink area="history-export" :detail="cancelError" :request-id="cancelRequestId" :session-id="job.session_id" :export-job="job" />
  </a-alert>
</template>

<style scoped>
.export-status { display: grid; gap: 8px; justify-items: start; }
.export-status p { margin: 0; }
.export-status progress { width: 100%; height: 10px; accent-color: var(--console-accent, #3264dc); }
</style>
