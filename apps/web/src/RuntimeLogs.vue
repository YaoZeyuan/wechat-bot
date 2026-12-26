<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { api } from './api'
import TroubleshootingLink from './TroubleshootingLink.vue'
import {
  annualEventTiming, annualQueryDetails, annualReadDetails, diagnosticPrompt, eventCount, eventReferences, formatAnnualDuration,
  type RuntimeLogDetail, type RuntimeLogEvent,
} from './runtimeDiagnostics'

const router = useRouter()
const route = useRoute()
const param = (name: string) => typeof route.query[name] === 'string' ? route.query[name] as string : ''
const selectedId = computed(() => param('event_id'))
const live = computed(() => param('live') === '1' && !!param('reference').trim())
const detailHeading = ref<HTMLElement>()
const listHeading = ref<HTMLElement>()
const listQuery = computed(() => {
  const { event_id, ...filters } = route.query
  return filters
})
const textFilters = ['source', 'level', 'module', 'event', 'reference', 'trace_id', 'operation_id'] as const
const filterKeys = [...textFilters, 'start', 'end', 'failed_only'] as const
const operationIdPattern = /^[a-f0-9]{32}$/
const applied = computed(() => {
  const params = new URLSearchParams()
  for (const key of filterKeys) if (param(key)) params.set(key, param(key))
  return params.toString()
})

function localInput(iso: string) {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 19)
}
function fromUrl() {
  return { source: param('source'), level: param('level'), module: param('module'), event: param('event'), reference: param('reference'),
    trace_id: param('trace_id'), operation_id: param('operation_id'),
    start: localInput(param('start')), end: localInput(param('end')), failures: param('failed_only') === 'true' }
}
const form = ref(fromUrl())
const events = ref<RuntimeLogEvent[]>([])
const liveRefreshing = computed(() => live.value && !events.value.some(event =>
  event.event === 'export_job' && ['completed', 'cancelled', 'failed'].includes(event.business_status ?? '')))
const cursor = ref<string | null>(null)
const listBusy = ref(false)
const listError = ref('')
const formError = ref('')
const recordingError = ref('')
const detail = ref<RuntimeLogDetail>()
const detailBusy = ref(false)
const detailError = ref('')
const copyStatus = ref<'idle' | 'copied' | 'manual'>('idle')
const payload = ref<{ text: string; next_offset: number | null; total_bytes: number }>()
const payloadOffset = ref(0)
const payloadBusy = ref(false)
const payloadError = ref('')
const payloadTrail = ref<number[]>([])
let listRequest: AbortController | undefined
let detailRequest: AbortController | undefined
let payloadRequest: AbortController | undefined
let liveTimer: ReturnType<typeof setTimeout> | undefined
let loadedOlder = false

function scheduleRefresh() {
  clearTimeout(liveTimer)
  if (liveRefreshing.value && !listBusy.value) liveTimer = setTimeout(() => void loadList('latest'), 3000)
}

async function loadList(mode: 'replace' | 'older' | 'latest' = 'replace') {
  if (mode !== 'replace' && listBusy.value) return
  if (mode === 'older' && !cursor.value) return
  clearTimeout(liveTimer)
  listRequest?.abort()
  const request = listRequest = new AbortController()
  const params = new URLSearchParams(applied.value)
  if (mode === 'older') params.set('cursor', cursor.value!)
  if (mode === 'replace') {
    loadedOlder = false
    cursor.value = null
    events.value = []
  }
  listBusy.value = true
  if (mode !== 'latest') {
    listError.value = ''
    recordingError.value = ''
  }
  try {
    const page = await api.runtimeLogs(params, request.signal)
    if (request.signal.aborted) return
    if (mode === 'older') {
      const seen = new Set(events.value.map(event => event.id))
      events.value = [...events.value, ...page.items.filter(event => !seen.has(event.id))]
      loadedOlder = true
    } else if (mode === 'latest' && loadedOlder) {
      const seen = new Set(page.items.map(event => event.id))
      events.value = [...page.items, ...events.value.filter(event => !seen.has(event.id))]
    } else events.value = page.items
    if (mode !== 'latest' || !loadedOlder) cursor.value = page.next_cursor
    listError.value = ''
    recordingError.value = page.recording_error || ''
  } catch (error) {
    if (!request.signal.aborted) listError.value = error instanceof Error ? error.message : '日志读取失败'
  } finally {
    if (!request.signal.aborted) {
      listBusy.value = false
      scheduleRefresh()
    }
  }
}
function refreshLogs() {
  if (live.value) void loadList('latest')
  else {
    void loadList()
    void loadDetail()
  }
}
async function loadDetail() {
  detailRequest?.abort()
  const request = detailRequest = new AbortController()
  const id = selectedId.value
  detail.value = undefined
  payloadRequest?.abort()
  payload.value = undefined
  payloadOffset.value = 0
  payloadTrail.value = []
  payloadError.value = ''
  payloadBusy.value = false
  copyStatus.value = 'idle'
  detailError.value = ''
  detailBusy.value = !!id
  if (!id) return
  try {
    const result = await api.runtimeLog(id, request.signal)
    if (!request.signal.aborted) detail.value = result
  } catch (error) {
    if (!request.signal.aborted) detailError.value = error instanceof Error ? error.message : '事件详情读取失败'
  } finally { if (!request.signal.aborted) detailBusy.value = false }
}
function applyFilters(reset = false) {
  formError.value = ''
  const query: Record<string, string> = {}
  if (!reset) {
    const values = { ...form.value, operation_id: form.value.operation_id.trim().toLowerCase() }
    if (values.operation_id) {
      if (!operationIdPattern.test(values.operation_id)) { formError.value = '请输入完整的 32 位业务操作编号。'; return }
      values.source = 'business'
    }
    for (const key of textFilters) {
      if (values[key].trim()) query[key] = values[key].trim()
    }
    for (const key of ['start', 'end'] as const) {
      if (values[key]) query[key] = new Date(values[key]).toISOString()
    }
    if (query.start && query.end && query.start > query.end) { formError.value = '结束时间需晚于或等于开始时间。'; return }
    if (values.failures) query.failed_only = 'true'
  }
  if (reset) form.value = { source: '', level: '', module: '', event: '', reference: '', trace_id: '', operation_id: '', start: '', end: '', failures: false }
  if (new URLSearchParams(query).toString() === applied.value) void loadList(live.value ? 'latest' : 'replace')
  if (live.value && query.reference) query.live = '1'
  void router.push({ path: '/runtime-logs', query })
}
watch(applied, () => { form.value = fromUrl(); formError.value = ''; void loadList() }, { immediate: true })
watch(live, scheduleRefresh)
watch(selectedId, () => { void loadDetail() }, { immediate: true })
watch(selectedId, async id => {
  await nextTick()
  if (window.matchMedia?.('(max-width: 760px)').matches) {
    (id ? detailHeading : listHeading).value?.focus()
  }
})
onUnmounted(() => { clearTimeout(liveTimer); listRequest?.abort(); detailRequest?.abort(); payloadRequest?.abort() })

const visibleDetail = computed(() => detail.value?.event.id === selectedId.value ? detail.value : undefined)
const eventList = computed(() => events.value.map(item => ({ item, timing: annualEventTiming(item) })))
const detailTiming = computed(() => visibleDetail.value && annualEventTiming(visibleDetail.value.event))
const selectedSql = computed(() => visibleDetail.value?.event.event.startsWith('sql.query.') ?? false)
const sqlPair = computed(() => {
  const event = visibleDetail.value?.event
  if (!selectedSql.value || !event?.operation_id || !operationIdPattern.test(event.operation_id)) return
  const query: Record<string, string> = { source: 'business', event: 'sql.query', operation_id: event.operation_id }
  const reference = event.job_id || param('reference')
  if (reference) {
    query.reference = reference
    if (live.value) query.live = '1'
  }
  return { path: '/runtime-logs', query }
})
const jsonUrl = computed(() => new URL(api.runtimeLogUrl(selectedId.value), window.location.href).href)
const payloadUrl = computed(() => jsonUrl.value + '/payload')
const prompt = computed(() => {
  if (!visibleDetail.value) return ''
  const href = router.resolve({ path: '/runtime-logs', query: { event_id: selectedId.value } }).href
  return diagnosticPrompt(visibleDetail.value, new URL(href, window.location.href).href, jsonUrl.value)
})
async function copyPrompt() {
  const id = selectedId.value
  if (!prompt.value) return
  try {
    await navigator.clipboard.writeText(prompt.value)
    if (selectedId.value === id) copyStatus.value = 'copied'
  } catch { if (selectedId.value === id) copyStatus.value = 'manual' }
}
async function loadPayload(offset = 0, direction: 'next' | 'back' | '' = '') {
  payloadRequest?.abort()
  const request = payloadRequest = new AbortController()
  payloadBusy.value = true
  payloadError.value = ''
  try {
    const response = await fetch(payloadUrl.value + '?' + new URLSearchParams({ offset: String(offset) }), {
      signal: request.signal, cache: 'no-store',
    })
    const body = await response.json()
    if (!response.ok) throw new Error(body.detail || '业务原文读取失败')
    if (request.signal.aborted) return
    if (direction === 'next') payloadTrail.value.push(payloadOffset.value)
    if (direction === 'back') payloadTrail.value.pop()
    payloadOffset.value = offset
    payload.value = body
  } catch (error) {
    if (!request.signal.aborted) payloadError.value = error instanceof Error ? error.message : '业务原文读取失败'
  } finally {
    if (!request.signal.aborted) payloadBusy.value = false
  }
}
function eventLink(id: string) { return { path: '/runtime-logs', query: { ...route.query, event_id: id } } }
function formatTime(iso: string | null) {
  if (!iso) return '时间未知'
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString('zh-CN', { hour12: false })
}
</script>

<template>
  <main class="console-page runtime-page">
    <header class="console-page-heading">
      <div><h1>运行日志</h1><p>{{ liveRefreshing ? '正在自动更新此任务的日志。' : '按事件查看本机服务的运行情况，定位故障发生的步骤。' }}</p></div>
      <button class="ghost" type="button" :disabled="listBusy" @click="refreshLogs">刷新日志</button>
    </header>
    <form class="console-panel filters" aria-label="日志筛选" @submit.prevent="applyFilters()">
      <label>来源<select v-model="form.source"><option value="">运行摘要</option><option value="business">业务记录</option></select></label>
      <label>级别<select v-model="form.level"><option value="">全部级别</option>
        <option v-for="level in ['debug','info','warning','error','critical']" :key="level" :value="level">{{ level.toUpperCase() }}</option></select></label>
      <div class="filter-actions"><label class="check"><input v-model="form.failures" type="checkbox" />仅看异常</label>
        <button class="primary" type="submit">筛选</button><button type="button" class="ghost" @click="applyFilters(true)">重置</button></div>
      <details class="advanced" :open="!!(param('module') || param('event') || param('reference') || param('trace_id') || param('operation_id') || param('start') || param('end'))">
        <summary>更多条件<span>请求链路、模块、事件与时间</span></summary>
        <div class="advanced-fields">
      <label>请求链路 trace_id<input v-model="form.trace_id" placeholder="输入完整 32 位链路编号" maxlength="32" /></label>
      <label>业务操作 operation_id<input v-model="form.operation_id" placeholder="输入完整 32 位操作编号" maxlength="32" /></label>
      <label>模块<input v-model="form.module" placeholder="例如 ai_chat" maxlength="100" /></label>
      <label>事件名<input v-model="form.event" placeholder="例如 ai_chat_request" maxlength="100" /></label>
      <label>任务 job_id<input v-model="form.reference" placeholder="可选，输入完整任务编号" maxlength="100" /></label>
      <label>开始时间<input v-model="form.start" type="datetime-local" step="1" /></label>
      <label>结束时间<input v-model="form.end" type="datetime-local" step="1" /></label>
        </div>
      </details>
      <p v-if="formError" class="error" role="alert">{{ formError }}</p>
    </form>
    <div class="log-columns" :class="{ 'event-open': selectedId }">
      <section class="console-panel list-panel" aria-labelledby="event-list">
        <div class="section-title"><h2 id="event-list" ref="listHeading" tabindex="-1">事件列表</h2><span v-if="events.length">已载入 {{ events.length }} 条</span></div>
        <p v-if="listError" class="error" role="alert">{{ listError }} <button type="button" class="ghost" @click="loadList(live ? 'latest' : 'replace')">重新读取</button>
          <TroubleshootingLink area="runtime-logs" :detail="listError" /></p>
        <p v-if="recordingError" class="error" role="status">近期有业务原文未写入。{{ recordingError }}</p>
        <p v-if="listBusy && !events.length" role="status">正在读取事件…</p>
        <p v-if="!listBusy && !events.length && !listError" class="empty">{{ applied ? '没有符合筛选条件的事件。' : '尚无运行日志。服务记录的事件会出现在这里。' }}</p>
        <ul v-if="events.length" class="event-list">
          <li v-for="{ item, timing } in eventList" :key="item.id"><RouterLink :to="eventLink(item.id)" :class="{ selected: selectedId === item.id }" :aria-current="selectedId === item.id ? 'true' : undefined">
            <div class="event-meta"><time :datetime="item.timestamp || undefined">{{ formatTime(item.timestamp) }}</time><span class="severity" :class="{ failed: item.failed }">{{ item.failed ? '异常 · ' : '' }}{{ item.level.toUpperCase() }}</span></div>
            <strong>{{ item.summary }}</strong><small>{{ item.module }} · {{ item.event }}</small>
            <small v-if="item.event === 'annual_export_query' && item.annual_query">
              会话 {{ item.annual_query.session_index }} / {{ item.annual_query.session_total }} · 第 {{ item.annual_query.query_index }} 次查询
            </small>
            <small v-if="(item.event === 'annual_export_progress' || item.event === 'annual_export_query') && item.count != null">处理数量 {{ eventCount(item) }}</small>
            <small v-if="timing" :title="timing.ms + ' ms'">
              {{ timing.label }} {{ timing.value }}<span v-if="item.total_during_ms != null"> · 累计 {{ formatAnnualDuration(item.total_during_ms) }}</span>
            </small>
            <small v-else-if="item.step_during_ms != null">单步 {{ item.step_during_ms }} ms<span v-if="item.total_during_ms != null"> · 累计 {{ item.total_during_ms }} ms</span></small>
            <small v-else-if="item.duration_ms != null">{{ item.event === 'http_request' ? 'HTTP 总耗时' : '耗时' }} {{ item.duration_ms }} ms</small>
            <small v-if="item.trace_id">trace_id {{ item.trace_id }}</small>
          </RouterLink></li>
        </ul>
        <button v-if="cursor && !listError" class="ghost load-more" :disabled="listBusy" @click="loadList('older')">{{ listBusy ? '读取中…' : '加载更早事件' }}</button>
      </section>
      <article class="console-panel detail-panel" aria-labelledby="event-detail">
        <RouterLink v-if="selectedId" class="return-events" :to="{ path: '/runtime-logs', query: listQuery }">‹ 返回事件列表</RouterLink>
        <div class="section-title"><h2 id="event-detail" ref="detailHeading" tabindex="-1">事件详情</h2>
          <button v-if="visibleDetail" class="primary" type="button" @click="copyPrompt">复制排障提示词</button></div>
        <p v-if="detailBusy" role="status">正在读取事件详情…</p>
        <p v-else-if="detailError" class="error" role="alert">{{ detailError }} <button class="ghost" type="button" @click="loadDetail">重新读取详情</button>
          <TroubleshootingLink area="runtime-logs" :detail="detailError" /></p>
        <template v-else-if="visibleDetail">
          <p v-if="copyStatus === 'copied'" role="status" class="copy-ok">提示词已复制，可粘贴到本机 WorkBuddy 或 Codex。</p>
          <p v-if="visibleDetail.recording_error" class="error" role="status">{{ visibleDetail.recording_error }}</p>
          <details v-if="copyStatus !== 'idle'" class="prompt-preview" :open="copyStatus === 'manual'">
            <summary>{{ copyStatus === 'manual' ? '请手动复制提示词' : '查看已复制的提示词' }}</summary>
            <textarea aria-label="排障提示词" readonly :value="prompt" rows="6" @focus="($event.target as HTMLTextAreaElement).select()" />
          </details>
          <h3>{{ visibleDetail.event.summary }}</h3>
          <div v-if="visibleDetail.event.event === 'annual_export_query' && visibleDetail.event.business_status === 'running'" class="query-wait">
            <p>记录时读取尚未返回，可以查看后续日志，或回到岁末来信取消仍在运行的导出。</p>
            <RouterLink to="/year-end-letter">返回岁末来信 →</RouterLink>
          </div>
          <dl class="facts">
            <dt>发生时间</dt><dd>{{ visibleDetail.event.timestamp || '时间未知' }}</dd>
            <dt>阶段</dt><dd>{{ visibleDetail.event.stage }}</dd>
            <dt>来源模块</dt><dd>{{ visibleDetail.event.module }}</dd>
            <dt>事件名</dt><dd><code>{{ visibleDetail.event.event }}</code></dd>
            <dt>日志级别</dt><dd>{{ visibleDetail.event.level.toUpperCase() }}{{ visibleDetail.event.failed ? ' · 异常' : '' }}</dd>
            <template v-if="visibleDetail.event.model"><dt>模型</dt><dd>{{ visibleDetail.event.model }}</dd></template>
            <template v-if="visibleDetail.event.error_type"><dt>错误类型</dt><dd>{{ visibleDetail.event.error_type }}</dd></template>
            <template v-if="visibleDetail.event.error_code"><dt>错误码</dt><dd><code>{{ visibleDetail.event.error_code }}</code></dd></template>
            <template v-if="visibleDetail.event.http_status != null"><dt>HTTP 状态</dt><dd>{{ visibleDetail.event.http_status }}</dd></template>
            <template v-if="visibleDetail.event.business_status"><dt>业务状态</dt><dd>{{ visibleDetail.event.business_status }}</dd></template>
            <template v-if="visibleDetail.event.count != null"><dt>处理数量</dt><dd>{{ eventCount(visibleDetail.event) }}</dd></template>
            <template v-for="metric in annualQueryDetails(visibleDetail.event)" :key="metric.label">
              <dt>{{ metric.label }}</dt><dd>{{ metric.value }}</dd>
            </template>
            <template v-for="metric in annualReadDetails(visibleDetail.event)" :key="metric.label">
              <dt>{{ metric.label }}</dt><dd>{{ metric.value }}</dd>
            </template>
            <template v-if="visibleDetail.event.request_bytes != null"><dt>请求正文长度</dt><dd>{{ visibleDetail.event.request_bytes }} 字节</dd></template>
            <template v-if="visibleDetail.event.response_bytes != null"><dt>响应正文长度</dt><dd>{{ visibleDetail.event.response_bytes }} 字节</dd></template>
            <template v-if="visibleDetail.event.duration_ms != null && visibleDetail.event.step_during_ms == null && visibleDetail.event.total_during_ms == null"><dt>耗时</dt><dd>{{ visibleDetail.event.duration_ms }} ms</dd></template>
            <template v-if="visibleDetail.event.step"><dt>读取步骤</dt><dd><code>{{ visibleDetail.event.step }}</code></dd></template>
            <template v-if="detailTiming"><dt>{{ detailTiming.label }}</dt><dd :title="detailTiming.ms + ' ms'">{{ detailTiming.value }}</dd></template>
            <template v-else-if="visibleDetail.event.step_during_ms != null"><dt>单步耗时</dt><dd>{{ visibleDetail.event.step_during_ms }} ms</dd></template>
            <template v-if="visibleDetail.event.total_during_ms != null"><dt>链路累计耗时</dt><dd>{{ detailTiming ? formatAnnualDuration(visibleDetail.event.total_during_ms) : visibleDetail.event.total_during_ms + ' ms' }}</dd></template>
            <template v-for="ref in eventReferences(visibleDetail.event)" :key="ref.label"><dt>{{ ref.label }}</dt><dd><code>{{ ref.value }}</code></dd></template>
          </dl>
          <div class="detail-links"><a :href="jsonUrl" target="_blank" rel="noopener noreferrer">打开只读 JSON ↗</a>
            <RouterLink v-if="sqlPair" :to="sqlPair">查看同一条 SQL 的请求和结果 →</RouterLink>
            <RouterLink v-if="visibleDetail.event.trace_id || visibleDetail.event.http_request_id" :to="{ path: '/runtime-logs', query: { trace_id: visibleDetail.event.trace_id || visibleDetail.event.http_request_id } }">查看完整链路 →</RouterLink>
            <RouterLink v-if="visibleDetail.event.trace_id || visibleDetail.event.http_request_id" :to="{ path: '/runtime-logs', query: { source: 'business', trace_id: visibleDetail.event.trace_id || visibleDetail.event.http_request_id } }">查看链路业务记录 →</RouterLink>
            <RouterLink v-if="visibleDetail.event.job_id && !selectedSql && !visibleDetail.event.event.startsWith('export_') && !visibleDetail.event.event.startsWith('annual_export_')" :to="{ path: '/sender-history', query: { job: visibleDetail.event.job_id } }">查看发送任务 →</RouterLink></div>
          <section v-if="visibleDetail.event.payload_bytes != null || visibleDetail.event.phase" class="related" aria-label="业务详情">
            <h3>业务详情</h3>
            <p v-if="selectedSql && visibleDetail.event.payload_bytes != null" class="empty">SQL 原文可能包含聊天内容。</p>
            <p v-if="visibleDetail.event.payload_bytes == null" class="empty">这条记录仅保留摘要。</p>
            <button v-else-if="!payload" type="button" class="ghost" :disabled="payloadBusy" @click="loadPayload()">{{ payloadBusy ? '读取中…' : '查看详情' }}</button>
            <p v-if="payloadError" class="error" role="alert">{{ payloadError }}</p>
            <template v-if="payload">
              <p><small>第 {{ payloadOffset + 1 }} 至 {{ payload.next_offset ?? payload.total_bytes }} 字节，共 {{ payload.total_bytes }} 字节</small></p>
              <pre class="payload-text">{{ payload.text }}</pre>
              <div class="detail-links">
                <button type="button" class="ghost" :disabled="payloadBusy || !payloadTrail.length" @click="loadPayload(payloadTrail[payloadTrail.length - 1], 'back')">上一段</button>
                <button v-if="payload.next_offset != null" type="button" class="ghost" :disabled="payloadBusy" @click="loadPayload(payload.next_offset, 'next')">下一段</button>
              </div>
            </template>
          </section>
          <section class="related"><h3>关联事件</h3>
            <p v-if="!visibleDetail.related.length" class="empty">当前保留的日志中，没有其他事件可通过已知编号关联。</p>
            <ul v-else><li v-for="item in visibleDetail.related" :key="item.id"><RouterLink :to="eventLink(item.id)">{{ item.summary }}</RouterLink> <small>{{ formatTime(item.timestamp) }}</small></li></ul>
          </section>
        </template>
        <p v-else class="empty">选择一条事件，查看诊断信息和关联任务。</p>
      </article>
    </div>
  </main>
</template>

<style scoped>
.filters { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); align-items:end; gap:12px 18px; margin-bottom:18px; }
.filters label,.prompt-preview { min-width:0; font-weight:550; font-size:13px; }
.filters input[type=datetime-local] { display:block; margin-top:6px; width:100%; min-width:0; border:1px solid #d1d5db; border-radius:8px; background:white; padding:8px; font:inherit; }
.filter-actions,.section-title,.detail-links,.event-meta { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
.filter-actions { grid-column:span 2; justify-content:flex-end; }
.check { display:inline-flex; gap:6px; align-items:center; margin-right:auto; }
.log-columns { display:grid; grid-template-columns:minmax(0,0.85fr) minmax(0,1.15fr); align-items:start; gap:18px; }
.section-title,.event-meta { justify-content:space-between; }
.section-title h2,.detail-panel h3 { margin:0; }
.section-title span,small,time,.empty { color:var(--console-muted); }
.section-title span,small,time,.severity { font-size:12px; }
.event-list { list-style:none; padding:0; margin:14px 0 0; max-height:65vh; overflow:auto; }
.event-list a { display:block; padding:10px; border-radius:8px; overflow-wrap:anywhere; color:var(--console-ink); }
.event-list a:hover,.event-list a:focus-visible { background:var(--console-hover); }
.event-list a.selected { background:var(--console-tint); box-shadow:inset 3px 0 var(--console-accent); }
.event-list strong,.event-list small { display:block; }
.event-list strong { margin:3px 0; }
.severity { color:#516173; }.severity.failed,.error { color:#9b3026; }
.load-more { margin-top:10px; width:100%; }
.detail-panel h3 { margin-top:18px; font-size:16px; overflow-wrap:anywhere; }
.query-wait { margin-top:12px; padding:10px 12px; border-radius:8px; background:var(--console-hover); }
.query-wait p { margin:0 0 4px; }
.facts { display:grid; grid-template-columns:max-content minmax(0,1fr); gap:7px 16px; margin:14px 0; }
.facts dt { color:var(--console-muted); }.facts dd { margin:0; overflow-wrap:anywhere; }
.detail-links,.related { border-top:1px solid var(--console-border); padding-top:12px; margin-top:14px; }
.related h3 { margin-top:0; }.related ul { padding-left:18px; }.related small { display:inline-block; }
.copy-ok { color:#0c6550; }
.payload-text { max-height:38vh; overflow:auto; white-space:pre-wrap; overflow-wrap:anywhere; padding:12px; background:var(--console-hover); border-radius:8px; }
.prompt-preview { margin-top:12px; }
.prompt-preview summary { cursor:pointer; }
.prompt-preview textarea { width:100%; margin-top:8px; }
.return-events { display:none; }
@media(max-width:760px) {
  .return-events { display:inline-block; margin-bottom:12px; }
  .event-open .list-panel, .log-columns:not(.event-open) .detail-panel { display:none; }
}
.filters .error { grid-column:1/-1; }
.advanced { grid-column:1/-1; min-width:0; border-top:1px solid var(--console-border); padding-top:8px; }
.advanced summary { cursor:pointer; color:var(--console-accent); font-weight:600; }
.advanced summary span { color:var(--console-muted); font-size:12px; margin-left:10px; font-weight:400; }
.advanced-fields { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,175px),1fr)); gap:12px; margin-top:12px; }
@media(max-width:960px) { .filters { grid-template-columns:repeat(2,minmax(0,1fr)); } .log-columns { grid-template-columns:minmax(0,1fr); } .event-list { max-height:40vh; } }
@media(max-width:550px) { .filters { gap:10px; } .filters label:has(input[type=datetime-local]) { grid-column:1/-1; } }
</style>
