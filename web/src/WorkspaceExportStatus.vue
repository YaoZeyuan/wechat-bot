<script setup lang="ts">
import { computed, ref } from 'vue'
import TroubleshootingLink from './TroubleshootingLink.vue'
import { chatDownloadUrl, type ChatExport } from './workspaceExports'

const props = defineProps<{ job: ChatExport; accountRef: string }>()
const countFormat = new Intl.NumberFormat('zh-CN')
const count = computed(() => countFormat.format(props.job.count))
const total = computed(() => props.job.total_count == null ? undefined : countFormat.format(props.job.total_count))
const percentage = computed(() => {
  const { count, total_count: total } = props.job
  if (total == null) return undefined
  return count >= total ? 100 : Math.floor(count / total * 100)
})
const directory = computed(() => props.job.path?.replace(/[/\\]index\.html$/i, '') || '')
const copied = ref(false)
const copyError = ref(false)

async function copyDirectory() {
  try {
    await navigator.clipboard.writeText(directory.value)
    copied.value = true
    copyError.value = false
  } catch {
    copyError.value = true
  }
}
</script>

<template>
  <div v-if="job.status === 'queued' || job.status === 'running'" class="export-status">
    <p role="status">
      <template v-if="job.status === 'queued'">排队中</template>
      <template v-else-if="total === undefined">正在统计消息总数</template>
      <template v-else>
        已写入 {{ count }} / {{ total }} 条消息 · {{ percentage }}%
        <span v-if="percentage === 100"> · 正在生成文件</span>
      </template>
    </p>
    <progress aria-label="导出进度" :value.attr="percentage" max="100"></progress>
  </div>
  <a-alert v-else-if="job.status === 'failed'" type="error">
    <strong>导出失败</strong>
    <span v-if="job.error"> · {{ job.error }}</span>
    <TroubleshootingLink area="history-export" :detail="job.error || ''" :session-id="job.session_id" />
  </a-alert>
  <div v-else class="export-status">
    <strong role="status">已导出 {{ count }} 条消息</strong>
    <p v-if="job.missing_media">有 {{ countFormat.format(job.missing_media) }} 条消息保留了媒体缺失提示。</p>
    <a v-if="job.format === 'txt'" :href="chatDownloadUrl(job.id, accountRef)">下载 TXT</a>
    <template v-else-if="directory">
      <p>在文件管理器中打开保存目录，再打开 index.html。</p>
      <code class="export-directory">{{ directory }}</code>
      <a-button html-type="button" size="small" @click="copyDirectory">{{ copied ? '已复制目录' : '复制目录' }}</a-button>
      <p v-if="copyError" role="status">请选中文本后复制保存目录。</p>
    </template>
  </div>
</template>

<style scoped>
.export-status { display: grid; gap: 8px; justify-items: start; }
.export-status p { margin: 0; }
.export-status progress { width: 100%; height: 10px; accent-color: var(--console-accent, #3264dc); }
.export-directory { display: block; overflow-wrap: anywhere; user-select: all; }
</style>
