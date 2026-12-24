<script setup lang="ts">
import TroubleshootingLink from './TroubleshootingLink.vue'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { api, type SenderAiLog, type SenderHistoryItem } from './api'

const route = useRoute()
const router = useRouter()
const records = ref<SenderHistoryItem[]>([])
const selected = ref<SenderHistoryItem>()
const detail = ref<Awaited<ReturnType<typeof api.senderJob>>>()
const logs = ref<SenderAiLog[]>([])
const logsOpen = ref(false)
const health = ref<Awaited<ReturnType<typeof api.senderHealth>>>()
const offset = ref(0)
const listBusy = ref(false), detailBusy = ref(false), logsBusy = ref(false), healthBusy = ref(false)
const listError = ref(''), detailError = ref(''), logsError = ref(''), healthError = ref('')
const preparingPhone = ref(false), preparePhoneError = ref('')
const alert = ref(''), retryError = ref('')
const retryTarget = ref<SenderHistoryItem>(), retrying = ref(false)
let listVersion = 0, detailVersion = 0, aiVersion = 0, alive = true
let pollTimer: number | undefined
const PAGE_SIZE = 50
const AI_SOURCES = ['ai_chat', 'chat_summary', 'member_review', 'chat_trial']
const sources: Record<string, string> = {
  chat_trial: '审判', chat_trial_delivery: '审判投递', manual: '手动发送', fixed_reply: '测试', daily_activity: '活跃日榜',
  total_activity: '活跃总榜', total_lurkers: '潜水总榜', activity_stats: '活跃统计',
  agent_dialogue: '自由对话', ai_chat: 'AI 问答', self_intro: '自我介绍', member_review: '群友评价',
  group_order: '秩序管理', chat_summary: '聊天梳理', retry: '重试发送',
}
const statuses: Record<string, string> = { queued: '排队中', running: '执行中', completed: '已完成', failed: '失败', uncertain: '待核对' }
const dependencies = { adb: 'ADB 连接', sender: '发送服务', screen: '手机屏幕', talkback: 'TalkBack', bridge: '无障碍通道', wechat: '微信控件' }
const checks = { ready: '就绪', unknown: '未确认', failed: '异常' }
const date = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium' })
const clock = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23',
})
const hasModel = computed(() => !!selected.value && AI_SOURCES.includes(selected.value.source))
const canRetry = computed(() => !!selected.value && !!detail.value && !['queued', 'running'].includes(detail.value.status)
  && selected.value.source !== 'chat_trial_delivery'
  && (selected.value.source !== 'chat_trial' || (detail.value.trial_resumable && detail.value.status === 'failed')))
const htmlReport = computed(() => selected.value?.source === 'chat_trial'
  && (detail.value?.reports?.includes('trial-html') ?? detail.value?.steps.includes('HTML 报告已生成，正在发送到原群')))
const pdfReport = computed(() => selected.value?.source === 'chat_summary'
  && (detail.value?.reports?.includes('pdf') ?? detail.value?.steps.includes('PDF 已就绪，等待手机发送')))
const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause)
function stepTime(index: number) {
  const start = detail.value?.step_times_ms?.[index], end = detail.value?.step_times_ms?.[index + 1]
  return start == null ? '' : clock.format(start) + (end == null || end < start ? '' : ' · ' + ((end - start) / 1000).toFixed(3) + ' 秒')
}

async function loadHealth() {
  if (healthBusy.value || preparingPhone.value) return
  healthBusy.value = true
  healthError.value = ''
  try { health.value = await api.senderHealth() }
  catch (cause) { health.value = undefined; healthError.value = errorText(cause) }
  finally { healthBusy.value = false }
}
async function preparePhone() {
  if (preparingPhone.value || healthBusy.value || health.value?.adb?.status !== 'ready') return
  preparingPhone.value = true
  preparePhoneError.value = ''
  try { await api.prepareSenderDevice() }
  catch (cause) { preparePhoneError.value = errorText(cause) }
  finally {
    preparingPhone.value = false
    void loadHealth()
  }
}
async function loadLogs() {
  const record = selected.value
  if (!record || !logsOpen.value || logsBusy.value) return
  const attempt = ++aiVersion
  logsBusy.value = true
  logsError.value = ''
  try {
    const result = await api.senderHistoryAi(record.id)
    if (attempt === aiVersion) logs.value = result
  } catch (cause) {
    if (attempt === aiVersion) logsError.value = errorText(cause)
  } finally {
    if (attempt === aiVersion) logsBusy.value = false
  }
}
function setLogsOpen(open: boolean) {
  if (open === logsOpen.value) return
  logsOpen.value = open
  if (open) {
    void loadLogs()
  } else {
    aiVersion++
    logs.value = []
    logsError.value = ''
    logsBusy.value = false
  }
}
function clearDetail() {
  detailVersion++
  setLogsOpen(false)
  selected.value = undefined
  detail.value = undefined
  detailError.value = ''
  detailBusy.value = false
}
async function select(record: SenderHistoryItem, background = false) {
  if (selected.value?.id !== record.id) clearDetail()
  const version = ++detailVersion
  const logsAtStart = aiVersion
  selected.value = record
  detailBusy.value = true
  if (!background) detailError.value = ''
  try {
    const result = await api.senderJob(record.id)
    if (version !== detailVersion) return
    detail.value = result
    detailError.value = ''
    const item = records.value.find(entry => entry.id === record.id)
    if (item) item.status = result.status
  } catch (cause) {
    if (version === detailVersion) detailError.value = errorText(cause)
  } finally {
    if (version === detailVersion) detailBusy.value = false
  }
  if (version === detailVersion && logsOpen.value && logsAtStart === aiVersion) await loadLogs()
}
async function load(page: number, wanted?: string, searchBoth = false) {
  const version = ++listVersion
  listBusy.value = true
  listError.value = ''
  try {
    let result = await api.senderHistory(page)
    if (version !== listVersion) return
    if (wanted && searchBoth && page === 0 && result.length === PAGE_SIZE && !result.some(record => record.id === wanted)) {
      const older = await api.senderHistory(PAGE_SIZE)
      if (version !== listVersion) return
      if (older.some(record => record.id === wanted)) { result = older; page = PAGE_SIZE }
    }
    records.value = result
    offset.value = page
    const current = wanted ? result.find(item => item.id === wanted) : result[0]
    if (current) void select(current)
    else {
      clearDetail()
      if (wanted) alert.value = '最近 100 条发送记录中未找到这项任务，可在列表中选择其他记录。'
    }
  } catch (cause) {
    if (version === listVersion) listError.value = errorText(cause)
  } finally {
    if (version === listVersion) listBusy.value = false
  }
}
const linkedJob = () => typeof route.query.job === 'string' ? route.query.job : undefined
function refresh() {
  const wanted = linkedJob() || selected.value?.id
  void load(linkedJob() ? 0 : offset.value, wanted, !!linkedJob())
}
function openRecord(record: SenderHistoryItem) {
  alert.value = ''
  if (linkedJob() === record.id) void select(record)
  else void router.replace({ query: { ...route.query, job: record.id } })
}
async function changePage(page: number) {
  alert.value = ''
  if (linkedJob()) await router.replace({ query: { ...route.query, job: undefined } })
  if (alive) void load(page)
}
watch(() => route.query.job, job => {
  if (typeof job !== 'string') return
  alert.value = ''
  const record = records.value.find(item => item.id === job)
  if (record) { listVersion++; listBusy.value = false; void select(record) }
  else { clearDetail(); void load(0, job, true) }
})
function openRetry() { retryError.value = ''; retryTarget.value = selected.value }
async function retry() {
  const target = retryTarget.value
  if (!target || retrying.value) return
  retrying.value = true
  retryError.value = ''
  try {
    const result = await api.retrySenderJob(target.id)
    if (!alive) return
    retryTarget.value = undefined
    if (linkedJob() !== result.request_id) await router.replace({ query: { ...route.query, job: result.request_id } })
    else await load(0, result.request_id, true)
    if (alive && linkedJob() === result.request_id && !alert.value) {
      alert.value = target.source === 'chat_trial' ? '续跑请求已提交。' : '重试任务已创建。'
    }
  } catch (cause) { retryError.value = errorText(cause) }
  finally { retrying.value = false }
}
onMounted(() => {
  void load(0, linkedJob(), true)
  pollTimer = window.setInterval(() => {
    const record = selected.value
    if (!document.hidden && record && !detailBusy.value && !logsBusy.value && !listBusy.value && !retrying.value
      && ['queued', 'running'].includes(detail.value?.status ?? record.status)) void select(record, true)
  }, 2500)
})
onUnmounted(() => { alive = false; listVersion++; clearDetail(); window.clearInterval(pollTimer) })
</script>

<template>
  <main class="console-page history-page">
    <header class="console-page-heading">
      <div><h1>发送记录</h1><p>可查询最近 100 条任务。</p></div>
      <a-button :loading="listBusy" @click="refresh">刷新记录</a-button>
    </header>
    <a-alert v-if="alert" role="status">{{ alert }}</a-alert>
    <div class="history-columns">
      <section class="console-panel task-list" aria-label="任务列表">
        <div class="section-head"><h2>最近任务</h2><small v-if="records.length">{{ offset + 1 }}–{{ offset + records.length }}</small></div>
        <a-alert v-if="listError" type="error" role="alert">
          记录读取失败 · {{ listError }} <a-button type="text" size="small" @click="refresh">重试</a-button>
          <TroubleshootingLink area="sender-history" :detail="listError" />
        </a-alert>
        <p v-if="listBusy && !records.length" class="empty" role="status">正在读取任务…</p>
        <div v-else-if="!records.length && !listError" class="empty"><strong>暂无发送记录</strong><p>任务创建后会出现在这里。</p><RouterLink to="/sender">前往发送调试</RouterLink></div>
        <ul v-if="records.length" class="record-list">
          <li v-for="record in records" :key="record.id">
            <button class="record" :aria-pressed="selected?.id === record.id" @click="openRecord(record)">
              <span class="record-head"><strong>{{ record.target.name }}</strong><span class="record-state" :data-state="record.status">{{ statuses[record.status] || record.status }}</span></span>
              <small>{{ sources[record.source] || record.source }}<template v-if="record.created_ms"> · {{ date.format(record.created_ms) }}</template></small>
            </button>
          </li>
        </ul>
        <div v-if="records.length || offset" class="pager">
          <a-button size="small" :disabled="listBusy || offset === 0" @click="changePage(0)">上一页</a-button>
          <span>第 {{ offset === 0 ? 1 : 2 }} 页</span>
          <a-button size="small" :disabled="listBusy || records.length < PAGE_SIZE || offset >= PAGE_SIZE" @click="changePage(PAGE_SIZE)">下一页</a-button>
        </div>
      </section>

      <article class="console-panel task-detail" aria-label="任务详情">
        <template v-if="selected">
          <div class="section-head detail-title"><h2>{{ selected.target.name }}</h2><span class="record-state" :data-state="detail?.status ?? selected.status">{{ statuses[detail?.status ?? selected.status] || selected.status }}</span></div>
          <p class="meta">{{ sources[selected.source] || selected.source }}<time v-if="selected.created_ms" :datetime="new Date(selected.created_ms).toISOString()"> · {{ date.format(selected.created_ms) }}</time></p>
          <p class="task-id">任务 ID <code>{{ selected.id }}</code></p>
          <p v-if="detailBusy && !detail" class="empty" role="status">正在读取任务详情…</p>
          <a-alert v-if="detailError" type="error" role="alert">
            任务详情读取失败 · {{ detailError }} <a-button type="text" size="small" @click="select(selected)">重试</a-button>
            <TroubleshootingLink area="sender-history" :detail="detailError" />
          </a-alert>
          <div v-if="htmlReport || pdfReport || canRetry" class="detail-tools">
            <a v-if="htmlReport" :href="api.senderHistoryTrialHtml(selected.id)" target="_blank" rel="noopener">打开审判报告（HTML） ↗</a>
            <a v-if="pdfReport" :href="api.senderHistoryPdf(selected.id)" target="_blank" rel="noopener">打开梳理报告（PDF） ↗</a>
            <a-button v-if="canRetry" size="small" :disabled="retrying || !!detailError" @click="openRetry">{{ selected.source === 'chat_trial' ? '续跑审判' : '重试任务' }}</a-button>
          </div>
          <section v-if="detail?.trigger_text" class="detail-part"><h3>触发消息</h3><p class="trigger">{{ detail.trigger_text }}</p></section>
          <details v-if="hasModel" :key="selected.id" class="model-details"
            @toggle="setLogsOpen(($event.currentTarget as HTMLDetailsElement).open)">
            <summary>模型调用<span v-if="logs.length"> · {{ logs.length }} 条</span></summary>
            <a-alert v-if="logsError" type="error">
              {{ logsError }} <a-button type="text" size="small" @click="loadLogs">重试</a-button>
              <TroubleshootingLink area="sender-history" :detail="logsError" />
            </a-alert>
            <p v-else-if="logsBusy && !logs.length" class="meta">正在读取模型日志…</p>
            <p v-else-if="!logs.length" class="meta">当前后端日志中没有这项任务的模型记录。</p>
            <ol v-if="logs.length" class="model-log">
              <li v-for="(entry, index) in logs" :key="index"><strong>{{ entry.msg }}</strong>
                <small>{{ [entry.provider, entry.model].filter(Boolean).join(' / ') }}<template v-if="entry.timestamp && Number.isFinite(Date.parse(entry.timestamp))"> · {{ clock.format(Date.parse(entry.timestamp)) }}</template><template v-if="entry.status"> · HTTP {{ entry.status }}</template><template v-if="entry.elapsed_seconds !== undefined"> · {{ entry.elapsed_seconds.toFixed(3) }} 秒</template></small>
                <details v-if="entry.request_body"><summary>查看请求</summary><small v-if="entry.url">{{ entry.url }}</small><pre>{{ entry.request_body }}</pre></details>
                <details v-if="entry.response_body"><summary>查看响应</summary><pre>{{ entry.response_body }}</pre></details>
              </li>
            </ol>
          </details>
          <section v-if="detail" class="detail-part">
            <div class="section-head"><h3>执行步骤</h3><small>{{ detail.steps.length }} 步</small></div>
            <p v-if="!detail.steps.length" class="meta">尚无操作步骤。</p>
            <ol v-else class="timeline">
              <li v-for="(step, index) in detail.steps" :key="index">
                <small v-if="stepTime(index)" title="耗时为到下一条日志的间隔">{{ stepTime(index) }}</small>
                <p>{{ step }}</p>
                <details v-if="detail.screens?.includes(index)"><summary>查看当时的手机画面</summary><img :src="api.senderHistoryScreen(selected.id, index)" :alt="'第 ' + (index + 1) + ' 步手机画面'" loading="lazy" /></details>
              </li>
            </ol>
          </section>
        </template>
        <div v-else class="empty"><h2>任务详情</h2><p>从任务列表中选择一条记录查看步骤。</p></div>
      </article>
    </div>

    <details class="console-panel environment" @toggle="($event.currentTarget as HTMLDetailsElement).open && loadHealth()">
      <summary>发送环境诊断</summary>
      <div class="section-head">
        <a-button size="small" :loading="preparingPhone" :disabled="healthBusy || health?.adb?.status !== 'ready'"
          @click="preparePhone">唤醒手机并启用 TalkBack</a-button>
        <RouterLink to="/wireless-debug">设备连接</RouterLink>
      </div>
      <a-alert v-if="preparePhoneError" type="error" role="alert">{{ preparePhoneError }}</a-alert>
      <p v-if="healthBusy" class="meta" role="status">正在读取诊断…</p>
      <a-alert v-else-if="healthError" type="error">
        {{ healthError }} <a-button type="text" size="small" @click="loadHealth">重试</a-button>
        <TroubleshootingLink area="sender-history" :detail="healthError" />
      </a-alert>
      <dl v-else class="health-grid"><div v-for="(label, key) in dependencies" :key="key"><dt>{{ label }}</dt><dd>{{ checks[health?.[key]?.status ?? 'unknown'] }}<small v-if="health?.[key]?.detail">{{ health[key]!.detail }}</small></dd></div></dl>
    </details>
    <a-modal :visible="!!retryTarget" :title="retryTarget?.source === 'chat_trial' ? '续跑审判' : '重试发送任务'" :ok-loading="retrying" :closable="!retrying" :mask-closable="!retrying" :esc-to-close="!retrying"
      :ok-text="retryTarget?.source === 'chat_trial' ? '确认续跑' : '创建并执行'" @ok="retry" @cancel="!retrying && (retryTarget = undefined)">
      <p>目标会话：<strong>{{ retryTarget?.target.name }}</strong></p>
      <p v-if="retryTarget?.source === 'chat_trial'">复用已完成的审判步骤。发送结果待核对时，暂停该成员的后续处理。</p>
      <p v-else>新任务将沿用原发送或演练模式，从第一条消息开始执行。已发送的内容可能重复送达，请先核对手机。</p>
      <a-alert v-if="retryError" type="error" role="alert">
        {{ retryError }}
        <TroubleshootingLink area="sender-history" :detail="retryError" />
      </a-alert>
    </a-modal>
  </main>
</template>

<style scoped>
.history-columns { display: grid; align-items: start; grid-template-columns: minmax(225px, .78fr) minmax(0, 1.65fr); gap: 16px; }
.task-list { padding: 0; overflow: hidden; }
.task-list > .section-head { padding: 16px 18px; border-bottom: 1px solid var(--console-border); }
.section-head, .pager, .record-head, .detail-tools { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.section-head h2, .section-head h3, .detail-part h3 { margin: 0; }
.section-head small, .meta, .record small, .pager, .timeline small, .model-log small, .health-grid dt {
  color: var(--console-muted);
  font-size: 12px;
}
.meta { margin: 7px 0; }
.task-id { display: flex; align-items: baseline; gap: 8px; color: var(--console-muted); font-size: 12px; margin: 0; }
.task-id code { min-width: 0; font-size: 11px; overflow-wrap: anywhere; }
.empty { text-align: center; color: var(--console-muted); padding: 24px 8px; }
.empty h2, .empty strong { color: var(--console-ink); }
.record-list, .timeline, .model-log { list-style: none; padding: 0; margin: 12px 0; }
.record-list { max-height: 65vh; overflow-y: auto; margin: 0; }
.record-list li + li { border-top: 1px solid var(--console-border); }
.record {
  width: 100%;
  text-align: start;
  border: 0;
  border-radius: 0;
  background: transparent;
  padding: 12px 18px;
  color: var(--console-ink);
  overflow-wrap: anywhere;
}
.record:hover { background: var(--console-canvas); }
.record[aria-pressed=true] { background: color-mix(in srgb, var(--console-accent) 9%, white); box-shadow: inset 3px 0 var(--console-accent); }
.record:focus-visible { outline-offset: -3px; }
.record-head { align-items: flex-start; }
.record-head strong { min-width: 0; }
.record small { display: block; margin-top: 3px; }
.record-state { flex: none; font-size: 12px; padding: 1px 8px; border-radius: 12px; color: var(--console-muted); background: var(--console-canvas); }
.record-state[data-state=completed] { color: #21654c; background: #e5f4ec; }
.record-state[data-state=failed] { color: #ae3434; background: #fcecec; }
.record-state[data-state=uncertain] { color: #86581b; background: #fff1d9; }
.record-state[data-state=running] { color: #1a5d77; background: #e5f2f4; }
.pager, .detail-part, .model-details { border-top: 1px solid var(--console-border); padding-top: 15px; }
.task-detail { min-width: 0; overflow-wrap: anywhere; }
.pager { padding: 10px 14px; }
.detail-part, .model-details, .detail-tools { margin-top: 17px; }
.detail-tools { justify-content: flex-start; flex-wrap: wrap; }
.detail-tools a { padding: 6px 12px; background: var(--console-accent); color: white; font-size: 13px; font-weight: 600; border-radius: 6px; }
.trigger, pre { white-space: pre-wrap; overflow-wrap: anywhere; background: var(--console-canvas); padding: 10px 12px; border-radius: 7px; }
.timeline li { position: relative; margin-left: 5px; padding: 0 0 17px 18px; border-left: 1px solid var(--console-border); }
.timeline li:last-child { border-color: transparent; padding-bottom: 0; }
.timeline li::before {
  content: '';
  position: absolute;
  top: 7px;
  left: -4px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--console-accent);
}
.timeline p { margin: 2px 0; white-space: pre-wrap; }
summary { cursor: pointer; }
.model-details > summary, .environment > summary { font-weight: 600; }
.model-details { padding: 10px 14px; background: var(--console-canvas); border: 1px solid var(--console-border); border-radius: 8px; }
.timeline details, .model-log details { font-size: 12px; color: var(--console-muted); margin-top: 6px; }
.model-log li { padding: 10px 12px; background: white; border-radius: 8px; margin-top: 7px; }
.model-log small, .health-grid small { display: block; }
pre { margin: 6px 0 0; max-height: 320px; overflow: auto; background: white; }
img { display: block; max-width: 100%; max-height: 60vh; margin-top: 8px; }
.health-grid { display: grid; grid-template-columns: repeat(auto-fit,minmax(135px, 1fr)); gap: 12px; }
.health-grid dd { margin: 4px 0; overflow-wrap: anywhere; }
.environment { margin-top: 16px; }
.environment > .section-head { margin-top: 10px; }
.detail-title h2 { min-width: 0; }

@media (max-width: 840px) {
  .history-columns { grid-template-columns: 1fr; }
  .record-list { max-height: min(30vh, 220px); }
  .pager { justify-content: flex-end; }
}
</style>
