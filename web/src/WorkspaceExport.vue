<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue'
import { dshExportGuidance, hasDshFileSave, isDshWorkbench } from './dshWorkbench'
import { submitExport } from './submittedExport'
import { type ExportFormat, type ExportRange } from './workspaceExports'
import TroubleshootingLink from './TroubleshootingLink.vue'
import WorkspaceExportStatus from './WorkspaceExportStatus.vue'

const props = defineProps<{ kind?: 'chat' | 'moments'; sessionId?: string; sessionName: string; accountRef: string }>()
const emit = defineEmits<{ close: []; tasks: [jobId?: string] }>()
const moments = props.kind === 'moments'
const range = ref<ExportRange>(moments ? 'all' : 'day')
const format = ref<ExportFormat>(moments ? 'markdown' : 'txt')
const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date())
const start = ref(today)
const end = ref(today)
const submission = shallowRef<ReturnType<typeof submitExport>>()
const job = computed(() => submission.value?.job)
const busy = computed(() => submission.value?.pending ?? false)
const completionHint = hasDshFileSave ? '可关闭此窗口。导出完成后将打开保存窗口，也可在「导出任务」中保存。'
  : isDshWorkbench ? '可关闭此窗口。导出完成后，' + dshExportGuidance
  : '可关闭此窗口。保持工作台打开，完成后将自动下载。'
const valid = computed(() => !!props.accountRef && (moments || !!props.sessionId)
  && (range.value !== 'custom' || (!!start.value && !!end.value && start.value <= end.value)))

function submit() {
  if (!busy.value && valid.value) submission.value = submitExport(props.accountRef, moments ? null : (props.sessionId ?? ''), format.value, range.value, start.value, end.value)
}
</script>

<template>
  <a-modal :visible="true" :title="moments ? '导出朋友圈' : '导出聊天记录'" :footer="false" :mask-closable="false" :esc-to-close="false" :width="'min(520px, 94vw)'" @cancel="emit('close')">
    <form class="export-fields" @submit.prevent="submit">
      <p>{{ sessionName }} · 北京时间</p>
      <label>格式
        <select v-model="format" :disabled="busy">
          <option v-if="moments" value="markdown">Markdown 纯文本</option>
          <option v-else value="txt">TXT 文本</option>
          <option value="html">{{ moments ? 'HTML 网页（ZIP，含图片）' : '离线 HTML（ZIP 压缩包）' }}</option>
        </select>
      </label>
      <p v-if="moments && format === 'html' && !job" class="export-hint">优先使用本机缓存，缺少的图片会在导出时尝试下载。</p>
      <label>时间范围
        <select v-model="range" :disabled="busy">
          <template v-if="moments">
            <option value="all">全部记录</option>
            <option value="year">最近 12 个月</option>
            <option value="halfyear">最近 6 个月</option>
            <option value="month">最近 1 个月</option>
            <option value="custom">自定义</option>
          </template>
          <template v-else>
            <option value="day">最近 1 天（今天）</option>
            <option value="week">最近 7 天</option>
            <option value="month">最近 1 个月</option>
            <option value="quarter">最近 3 个月</option>
            <option value="all">全部</option>
            <option value="custom">自选日期</option>
          </template>
        </select>
      </label>
      <div v-if="range === 'custom'" class="date-range">
        <label>开始日期 <input v-model="start" type="date" :max="end" required :disabled="busy"></label>
        <label>结束日期 <input v-model="end" type="date" :min="start" required :disabled="busy"></label>
      </div>
      <a-alert v-if="submission?.error" type="error">{{ submission.error }}
        <TroubleshootingLink :area="moments ? 'moments-export' : 'history-export'" :detail="submission.error" :session-id="sessionId" :request-id="submission.requestId" :export-job="job" />
      </a-alert>
      <a-alert v-else-if="!accountRef" type="warning">尚未选择读取账号。</a-alert>
      <p v-if="busy && !job" role="status">正在提交导出任务</p>
      <WorkspaceExportStatus v-if="job && (busy || !submission?.error)" :key="job.id" :job="job" :account-ref="accountRef"
        show-download-guidance @updated="submission?.updateJob($event)" />
      <p v-if="busy && job?.status !== 'cancelling'" class="export-hint">{{ completionHint }}</p>
      <div class="export-actions">
        <a-button v-if="accountRef && (job || submission?.error)" html-type="button" @click="emit('tasks', job?.id)">查看导出任务</a-button>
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
.export-actions { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 8px; }
.export-hint { color: var(--color-text-3); }
</style>
