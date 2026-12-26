<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch } from 'vue'
import { getAnnualPreview, startAnnualExport, startAnnualPreview, type AnnualPreview, type AnnualRange } from './annualExport'
import AnnualExportJobs from './AnnualExportJobs.vue'
import type { ChatExport } from './workspaceExports'

const props = defineProps<{ accountRef: string }>()
const currentYear = Number(new Intl.DateTimeFormat('en', { timeZone: 'Asia/Shanghai', year: 'numeric' }).format())
const exportRange = ref<AnnualRange | 'preview'>('preview')
const confirming = ref(false)
const previewRequested = ref(false)
const preview = shallowRef<AnnualPreview>()
const selected = ref(new Set<string>())
const search = ref('')
const onlySelected = ref(false)
const page = ref(0)
const previewError = ref('')
const submitError = ref('')
const submitting = ref(false)
const submitted = shallowRef<ChatExport>()
const pageSize = 25
const format = new Intl.NumberFormat('zh-CN')
const sessions = computed(() => preview.value?.sessions ?? [])
const matching = computed(() => {
  const keyword = search.value.trim().toLowerCase()
  return sessions.value.filter(item => (!onlySelected.value || selected.value.has(item.id)) &&
    (!keyword || item.name.toLowerCase().includes(keyword) || item.id.toLowerCase().includes(keyword)))
})
const pages = computed(() => Math.max(1, Math.ceil(matching.value.length / pageSize)))
const visible = computed(() => matching.value.slice(page.value * pageSize, (page.value + 1) * pageSize))
const pending = computed(() => previewRequested.value && !previewError.value &&
  preview.value?.status !== 'completed' && preview.value?.status !== 'failed')
const canSubmit = computed(() => !!selected.value.size && preview.value?.status === 'completed' && !submitting.value)
let scan: AbortController | undefined
let timer: ReturnType<typeof setTimeout> | undefined
let submission: AbortController | undefined

function stopPreview() {
  scan?.abort()
  clearTimeout(timer)
}

function selectTop() {
  selected.value = new Set(sessions.value.filter(item => item.count > 0).slice(0, 50).map(item => item.id))
}

function choose(id: string, checked: boolean) {
  if (checked) selected.value.add(id)
  else selected.value.delete(id)
}

function resetPreview() {
  stopPreview()
  previewRequested.value = false
  preview.value = undefined
  previewError.value = submitError.value = ''
  confirming.value = false
  exportRange.value = 'preview'
  search.value = ''
  onlySelected.value = false
  page.value = 0
  selected.value.clear()
}

async function refreshPreview() {
  if (pending.value || submitting.value) return
  resetPreview()
  previewRequested.value = true
  const controller = scan = new AbortController()
  const { signal } = controller
  const account = props.accountRef

  async function read(id?: string) {
    try {
      const result = id ? await getAnnualPreview(account, id, signal) : await startAnnualPreview(account, currentYear, signal)
      if (signal.aborted) return
      preview.value = result
      if (result.status === 'completed') selectTop()
      else if (result.status === 'failed') previewError.value = result.error || '无法统计会话发言。'
      else timer = setTimeout(() => void read(result.id), 1000)
    } catch (error) {
      if (!signal.aborted) previewError.value = error instanceof Error ? error.message : String(error)
    }
  }
  await read()
}

function openExport() {
  if (!canSubmit.value) return
  submitError.value = ''
  exportRange.value = 'preview'
  confirming.value = true
}

function closeExport() {
  if (!submitting.value) confirming.value = false
}

async function submit() {
  if (!confirming.value || !canSubmit.value || !preview.value) return
  const controller = submission = new AbortController()
  submitting.value = true
  submitError.value = ''
  try {
    const ids = sessions.value.filter(row => selected.value.has(row.id)).map(row => row.id)
    const time = exportRange.value === 'preview' ? undefined : exportRange.value
    const result = await startAnnualExport(props.accountRef, preview.value.id, ids, controller.signal, time)
    if (!controller.signal.aborted) {
      submitted.value = result
      confirming.value = false
    }
  } catch (error) {
    if (!controller.signal.aborted) submitError.value = error instanceof Error ? error.message : String(error)
  } finally {
    if (!controller.signal.aborted) submitting.value = false
  }
}

watch([search, onlySelected], () => { page.value = 0 }, { flush: 'sync' })
watch(pages, count => { page.value = Math.min(page.value, count - 1) }, { flush: 'sync' })
watch(() => props.accountRef, () => {
  submission?.abort()
  submitted.value = undefined
  submitting.value = false
  resetPreview()
}, { flush: 'sync' })
onUnmounted(() => { stopPreview(); submission?.abort() })
</script>

<template>
  <div class="annual-layout">
    <section class="console-panel" aria-labelledby="annual-scope">
      <h2 id="annual-scope">选择会话</h2>
      <p class="muted">按 {{ currentYear }} 年本人发言数排序，默认选中前 50 个会话。</p>
      <a-button v-if="!previewRequested" type="primary" @click="refreshPreview">统计当年发言数</a-button>
      <template v-else-if="pending">
        <p class="progress-label" role="status">{{ preview?.total ? '正在统计本人发言' : '正在准备会话清单' }}
          <span v-if="preview?.total"> · {{ preview.session_total == null ? '已查' : '已扫' }}
            {{ format.format(preview.checked) }} / {{ format.format(preview.total) }}
            {{ preview.session_total == null ? '个会话' : '个消息分库' }}
          </span>
          <span v-if="preview?.session_total != null"> · {{ format.format(preview.session_total) }} 个候选会话</span>
        </p>
        <progress v-if="preview?.total" :max="preview.total" :value="preview.checked"
          :aria-label="preview.session_total == null ? '统计会话进度' : '消息分库扫描进度'" />
      </template>
      <p v-else-if="previewError" class="error" role="alert">{{ previewError }}
        <button class="link" type="button" @click="refreshPreview">重新统计</button>
      </p>
      <p v-else-if="!sessions.length" class="muted">今年没有查到本人发言。
        <button class="link" type="button" @click="refreshPreview">重新统计</button>
      </p>
      <fieldset v-else :disabled="submitting">
        <div class="line controls">
          <span aria-live="polite">已选 <strong>{{ format.format(selected.size) }}</strong> / {{ format.format(sessions.length) }} 个会话</span>
          <span class="line">
            <button class="link" type="button" @click="refreshPreview">重新统计</button>
            <button class="link" type="button" @click="selectTop">重选前 50 个</button>
            <button class="link" type="button" :disabled="!selected.size" @click="selected.clear()">清空</button>
          </span>
        </div>
        <div class="line filter">
          <input v-model="search" type="search" placeholder="查找会话名或 ID" aria-label="查找会话名或 ID">
          <label><input v-model="onlySelected" type="checkbox"> 仅看已选</label>
        </div>
        <div class="line table-heading" aria-hidden="true">
          <span>会话 · {{ format.format(matching.length) }} 个</span><span>本人发言数 ↓</span>
        </div>
        <div class="sessions">
          <label v-for="item in visible" :key="item.id" class="session">
            <input type="checkbox" :checked="selected.has(item.id)" :disabled="!item.count"
              @change="choose(item.id, ($event.target as HTMLInputElement).checked)">
            <span class="conversation">{{ item.name || item.id }}<small>{{ item.kind === 'group' ? '群聊' : '单聊' }} · {{ item.id }}</small></span>
            <strong>{{ format.format(item.count) }}</strong>
          </label>
          <p v-if="!visible.length" class="muted">没有符合条件的会话。</p>
        </div>
        <div v-if="pages > 1" class="line pagination">
          <button class="link" type="button" :disabled="page === 0" @click="page--">上一页</button>
          <span>第 {{ page + 1 }} / {{ pages }} 页</span>
          <button class="link" type="button" :disabled="page >= pages - 1" @click="page++">下一页</button>
        </div>
      </fieldset>
      <div v-if="preview?.status === 'completed' && sessions.length" class="submit">
        <p class="muted">从每个会话的最后一次本人发言向前取对话，补入引用原文及上下文。本人发言数用于排序，导出的消息数以实际写入为准。</p>
        <a-button type="primary" :disabled="!canSubmit" @click="openExport">导出 TXT</a-button>
      </div>
    </section>
    <AnnualExportJobs :key="accountRef" :account-ref="accountRef" :submitted="submitted" />
    <a-modal :visible="confirming" title="确认导出 TXT" :footer="false" :mask-closable="!submitting"
      :esc-to-close="!submitting" :closable="!submitting" :width="'min(480px, 94vw)'" @cancel="closeExport">
      <p>已选 {{ format.format(selected.size) }} 个会话。</p>
      <label class="line export-range">导出时间范围
        <select v-model="exportRange" :disabled="submitting">
          <option value="preview">本次统计的当年范围</option>
          <option v-for="n in currentYear - 2011" :key="n" :value="currentYear - n">{{ currentYear - n }} 年</option>
          <option value="last365">最近 365 天</option>
        </select>
      </label>
      <p v-if="exportRange === 'preview' && preview?.scope" class="muted">{{ preview.scope }}</p>
      <p v-else-if="exportRange !== 'preview'" class="muted">排序和所选会话按当年统计结果保留。导出会在新时间范围内查找对话。</p>
      <p v-if="submitError" class="error" role="alert">{{ submitError }}</p>
      <div class="confirm-actions">
        <a-button :disabled="submitting" @click="closeExport">取消</a-button>
        <a-button type="primary" :loading="submitting" :disabled="!canSubmit" @click="submit">开始导出</a-button>
      </div>
    </a-modal>
  </div>
</template>

<style scoped>
.annual-layout { display: grid; gap: 16px; align-items: start; }
@container (min-width: 740px) {
  .annual-layout { grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); }
}
h2 { margin: 0; }
.line { display: flex; align-items: center; justify-content: space-between; gap: 6px 12px; flex-wrap: wrap; }
fieldset { min-width: 0; padding: 0; margin: 0; border: 0; }
.filter { margin-block: 12px; }
.filter input[type=search] { min-width: 120px; flex: 1; }
select, input[type=search] { color: inherit; font: inherit; padding: 7px 10px; border: 1px solid var(--console-border); background: var(--console-surface, white); border-radius: 6px; }
.filter label, .table-heading, .pagination { color: var(--console-muted); font-size: 13px; }
.table-heading { padding: 0 6px 7px; }
.sessions { border-block: 1px solid var(--console-border); }
.session { min-width: 0; display: flex; gap: 12px; align-items: center; padding: 8px 6px; cursor: pointer; }
.session:hover { background: var(--console-hover); }
.session + .session { border-top: 1px solid var(--console-hover); }
.conversation { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.conversation small { display: block; font-size: 11px; color: var(--console-muted); }
input[type=checkbox] { accent-color: var(--console-accent); }
.session strong, .progress-label, .pagination { font-variant-numeric: tabular-nums; }
.pagination { margin-top: 12px; }
.submit { margin-top: 18px; }
.export-range { margin-block: 12px; }
.confirm-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; }
progress { width: 100%; accent-color: var(--console-accent); }
</style>
