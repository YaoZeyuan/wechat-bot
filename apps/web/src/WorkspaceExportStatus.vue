<script setup lang="ts">
import { computed, ref } from 'vue'
import { dshExportGuidance, hasDshFileSave, isDshWorkbench } from './dshWorkbench'
import TroubleshootingLink from './TroubleshootingLink.vue'
import WorkspaceExportSave from './WorkspaceExportSave.vue'
import { cancelChatExport, canCancelChatExport, exportDownloadUrl, exportFileTypes, ExportRequestError, momentsImageProgress, type ChatExport } from './workspaceExports'

const props = defineProps<{ job: ChatExport; accountRef: string; showDownloadGuidance?: boolean }>()
const emit = defineEmits<{ updated: [job: ChatExport] }>()
const cancelling = ref(false)
const cancelError = ref('')
const cancelRequestId = ref<string>()
const countFormat = new Intl.NumberFormat('zh-CN')
const count = computed(() => countFormat.format(props.job.count))
const moments = computed(() => props.job.kind === 'moments')
const momentsHtml = computed(() => moments.value && props.job.format === 'html')
const images = computed(() => momentsImageProgress(props.job))
const processingImages = computed(() => images.value && props.job.image_progress?.phase !== 'done')
const unit = computed(() => props.job.kind === 'roster' ? '人' : moments.value ? '条动态' : '条消息')
const area = computed(() => props.job.kind === 'roster' ? (props.job.session_id ? 'members-export' : 'contacts-export')
  : moments.value ? 'moments-export' : 'history-export')
const fileType = computed(() => exportFileTypes[props.job.format])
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
  <div class="export-status">
    <template v-if="job.status === 'queued' || job.status === 'running'">
      <p v-if="!processingImages" role="status">
        <template v-if="job.status === 'queued'">排队中</template>
        <template v-else-if="momentsHtml">
          {{ percentage === 100 ? '正在打包 ZIP' : '正在整理动态与图片' }} · 已处理 {{ count }}<template v-if="total !== undefined"> / {{ total }}</template> 条动态
        </template>
        <template v-else-if="total === undefined && moments">已处理 {{ count }} 条动态</template>
        <template v-else-if="job.format === 'folder'">已写入 {{ count }} 条消息</template>
        <template v-else-if="total === undefined">正在统计消息总数</template>
        <template v-else>
          已处理 {{ count }} / {{ total }} {{ unit }} · {{ percentage }}%
          <span v-if="percentage === 100"> · 正在生成 {{ fileType.label }}</span>
        </template>
      </p>
      <progress v-if="!images" aria-label="导出进度" :value.attr="percentage" max="100"></progress>
    </template>
    <template v-else-if="job.status === 'cancelling' || job.status === 'cancelled'">
      <strong role="status">{{ job.status === 'cancelling' ? '正在取消导出' : '导出已取消' }}</strong>
      <p v-if="job.status === 'cancelling'">正在结束当前操作，可关闭此窗口。</p>
      <p v-if="momentsHtml && job.missing_media_unit === 'image'">本次 ZIP 已取消生成，已缓存的图片可供下次导出使用。</p>
      <p v-if="job.count">已处理 {{ count }} {{ unit }}。</p>
    </template>
    <a-alert v-else-if="job.status === 'failed'" type="error">
      <strong>导出失败</strong>
      <span v-if="job.error"> · {{ job.error }}</span>
      <TroubleshootingLink :area="area" :detail="job.error || ''" :session-id="job.session_id" :export-job="job" />
    </a-alert>
    <template v-else-if="job.status === 'completed'">
      <strong role="status">已导出 {{ count }} {{ unit }}</strong>
      <p v-if="job.missing_media && momentsHtml && job.missing_media_unit === 'image'">有 {{ countFormat.format(job.missing_media) }} 张图片未能收录到 ZIP。</p>
      <p v-else-if="job.missing_media">{{ moments ? '部分媒体没有可用链接。' : '有 ' + countFormat.format(job.missing_media) + ' 条消息保留了媒体缺失提示。' }}</p>
    </template>
    <section v-if="images" class="image-progress" aria-label="导出图片">
      <div class="image-progress-heading" role="status">
        <strong>{{ images.title }}</strong>
        <span v-if="images.remaining">{{ images.remaining }}</span>
      </div>
      <progress v-if="images.meter" aria-label="图片下载进度" :value.attr="images.meter.value" :max="images.meter.max"
        :aria-valuetext="[images.title, images.remaining, images.detail].filter(Boolean).join('，')"></progress>
      <p v-if="images.detail" class="image-progress-detail">{{ images.detail }}</p>
    </section>
    <p v-if="job.status === 'running' && job.image_progress?.phase === 'downloading' && images && job.count" class="image-progress-detail">
      已处理 {{ count }}<template v-if="total !== undefined"> / {{ total }}</template> 条动态
    </p>
    <a-button v-if="canCancelChatExport(job)" html-type="button" size="small" :loading="cancelling" @click="cancel">取消导出</a-button>
    <template v-if="job.status === 'completed'">
      <WorkspaceExportSave v-if="job.format === 'folder'" :job-id="job.id" :account-ref="accountRef" :format="job.format" />
      <a v-else-if="!isDshWorkbench" :href="exportDownloadUrl(job, accountRef)" download>下载 {{ fileType.label }}</a>
      <WorkspaceExportSave v-else-if="hasDshFileSave || !showDownloadGuidance"
        :job-id="job.id" :account-ref="accountRef" :format="job.format" />
      <p v-else class="download-guidance">{{ dshExportGuidance }}</p>
      <p v-if="momentsHtml">解压后打开 total.html 浏览全部动态。</p>
      <p v-else-if="job.format === 'html' && job.kind !== 'annual'">解压后打开 index.html 即可离线浏览。</p>
    </template>
  </div>
  <a-alert v-if="cancelError" type="error" role="alert">{{ cancelError }}
    <TroubleshootingLink :area="area" :detail="cancelError" :request-id="cancelRequestId" :session-id="job.session_id" :export-job="job" />
  </a-alert>
</template>

<style scoped>
.export-status { display: grid; gap: 8px; justify-items: start; }
.export-status p { margin: 0; }
.download-guidance { color: var(--color-text-2); }
.export-status progress { width: 100%; height: 10px; accent-color: var(--console-accent, #3264dc); }
.image-progress { display: grid; gap: 5px; width: 100%; min-width: 0; font-variant-numeric: tabular-nums; }
.image-progress-heading { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 2px 12px; }
.image-progress-heading span, .image-progress-detail { font-size: 13px; color: var(--color-text-2); }
</style>
