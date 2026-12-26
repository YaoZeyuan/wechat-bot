<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch } from 'vue'
import { Dropdown, Doption } from '@arco-design/web-vue'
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
const defaultTop = '50'
const topOptions = ['10', '30', defaultTop, '100', '全部']
const topInput = ref(defaultTop)
const topError = ref('')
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

function selectTop(value = topInput.value) {
  if (submitting.value) return
  const text = value.trim()
  const count = text === '全部' ? sessions.value.length : Number(text)
  if (text !== '全部' && (!/^[0-9]+$/.test(text) || !Number.isSafeInteger(count) || count < 1)) {
    topError.value = '请输入正整数，或从下拉菜单选择「全部」。'
    return
  }
  topInput.value = text === '全部' ? text : String(count)
  topError.value = ''
  selected.value = new Set(sessions.value.filter(item => item.count > 0).slice(0, count).map(item => item.id))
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
  topInput.value = defaultTop
  topError.value = ''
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
      <div class="line">
        <h2 id="annual-scope">选择会话</h2>
        <RouterLink v-if="preview?.id" :to="{ path: '/runtime-logs', query: { source: 'business', event: 'sql.query', reference: preview.id, live: '1' } }">
          查看 SQL 记录
        </RouterLink>
      </div>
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
            <button class="link" type="button" :disabled="!selected.size" @click="selected.clear()">清空</button>
          </span>
        </div>
        <div class="ranking">
          <label for="annual-top">选取数量</label>
          <span class="rank-input">
            <input id="annual-top" v-model="topInput" type="text" inputmode="numeric" autocomplete="off"
              :aria-invalid="!!topError" :aria-describedby="topError ? 'annual-top-error' : undefined"
              @focus="($event.target as HTMLInputElement).select()" @input="topError = ''" @keydown.enter.prevent="selectTop()">
            <Dropdown trigger="click" position="br" @select="value => selectTop(String(value))">
              <button type="button" class="presets" aria-label="选择预设会话数量" aria-haspopup="menu">
                <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true">
                  <path d="M3 6l5 5 5-5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
              </button>
              <template #content>
                <Doption v-for="value in topOptions" :key="value" :value="value" class="rank-option">{{ value }}</Doption>
              </template>
            </Dropdown>
          </span>
          <a-button size="small" @click="selectTop()">按排名重选</a-button>
        </div>
        <p v-if="topError" id="annual-top-error" class="error" role="alert">{{ topError }}</p>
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
      <p v-else-if="exportRange !== 'preview'" class="muted">更换导出日期会保留已选会话和当年发言数排序。</p>
      <p>以所选日期内每条本人发言为起点，导出发言及其前文和引用上下文。重叠的消息只写一次。</p>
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
.ranking, .rank-input { display: flex; align-items: center; }
.ranking { flex-wrap: wrap; gap: 6px 10px; margin-top: 12px; font-size: 13px; }
.rank-input { border: 1px solid var(--console-border); border-radius: 6px; background: var(--console-surface, white); }
.rank-input:focus-within { border-color: var(--console-accent); box-shadow: 0 0 0 2px var(--console-tint); }
.rank-input input { width: 64px; border: 0; padding: 5px 8px; font: inherit; color: inherit; background: transparent; outline: none; }
.rank-option { min-width: 94px; }
.presets { display: grid; place-items: center; border: 0; padding: 0; width: 30px; height: 30px; border-radius: 5px; background: transparent; color: var(--console-accent); cursor: pointer; }
.presets:hover { background: var(--console-hover); }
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
