<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch } from 'vue'
import { dateTime, errorText, letterStatus, requestLetter, type LetterTask } from './letterBridge'
import LetterJournal from './LetterJournal.vue'
import LetterSources from './LetterSources.vue'
import LetterCoverage from './LetterCoverage.vue'

const props = defineProps<{ accountRef: string; task: LetterTask; readOnly?: boolean }>()
const emit = defineEmits<{ refresh: [] }>()
const selected = ref<'trace' | 'note' | 'letter'>(props.task.status === 'completed' ? 'letter' : 'trace')
const tabs = { letter: '信', note: '笔记与草稿', trace: '运行轨迹' } as const
const pending = ref(false)
const failure = ref('')
const loading = ref(false)
const completed = shallowRef<LetterTask>()
const life = new AbortController()
const amounts = computed(() => Object.entries(props.task.coverage ?? {}).sort(([a], [b]) => a.localeCompare(b)))
const coverageOpen = ref(false)
const scanning = computed(() => {
  const { queue, scannedSessions, scopeCount, selectedCount, sampled, status } = props.task
  if (status === 'completed') return false
  if (queue) return queue.succeeded < queue.total
  return scannedSessions < scopeCount && !selectedCount && !sampled
})
const recheck = computed(() => !!props.task.queue?.failed && props.task.status !== 'completed')
const resumeText = computed(() => recheck.value ? '补查失败会话并继续' : '从上次进度继续')
const selectedTotal = computed(() => props.task.selectedCount ?? props.task.indexed)
const retrySeconds = computed(() => {
  const wait = props.task.reading?.retryAfterMs ?? 0
  return props.task.status === 'running' && wait > 0 ? Math.ceil(wait / 1000) : 0
})
const progress = computed(() => scanning.value
  ? { done: props.task.queue?.succeeded ?? props.task.scannedSessions, total: props.task.queue?.total ?? props.task.scopeCount, label: '已查完会话' }
  : { done: props.task.read, total: selectedTotal.value, label: '模型已读本人发言' })
const currentSession = computed(() => {
  const { currentSession, scopeCount, scannedSessions, status } = props.task
  if (!scanning.value || props.task.queue || status !== 'running') return
  return Math.min(scopeCount, currentSession ?? scannedSessions + 1)
})
const oldLetter = computed(() => props.task.status === 'completed' && !props.task.queue)
function duration(ms: number) {
  const seconds = Math.floor(ms / 1000)
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(value => String(value).padStart(2, '0')).join(':')
}
const count = (n: number) => n.toLocaleString('zh-CN')

onUnmounted(() => life.abort())
async function control(action: 'pause' | 'resume') {
  if (pending.value || props.readOnly) return
  pending.value = true
  failure.value = ''
  try {
    await requestLetter(props.accountRef, action, { id: props.task.id }, life.signal)
    if (!life.signal.aborted) emit('refresh')
  } catch (error) {
    if (!life.signal.aborted) failure.value = errorText(error)
  } finally {
    pending.value = false
  }
}

async function loadLetter() {
  loading.value = true
  failure.value = ''
  try {
    const detail = await requestLetter(props.accountRef, 'detail', { id: props.task.id, type: 'note', limit: 1 }, life.signal)
    if (!life.signal.aborted) completed.value = detail.task
  } catch (error) {
    if (!life.signal.aborted) failure.value = errorText(error)
  } finally {
    loading.value = false
  }
}
watch(() => props.task.status, status => {
  if (status === 'completed') void loadLetter()
}, { immediate: true })
</script>

<template>
  <section class="console-panel progress">
    <div class="state">
      <h2>{{ task.year }} 年的信</h2>
      <span class="badge" :class="task.status === 'failed' ? 'warn' : 'ok'">{{ letterStatus[task.status] }}</span>
      <span>{{ task.stage }}</span>
      <template v-if="!readOnly">
        <a-button v-if="task.status === 'running'" :loading="pending" @click="control('pause')">暂停</a-button>
        <a-button v-else-if="task.status !== 'completed'" type="primary" :loading="pending" @click="control('resume')">{{ resumeText }}</a-button>
      </template>
    </div>
    <p class="muted">{{ task.model }} · {{ dateTime(task.startedAt) }} 启动 · {{ dateTime(task.updatedAt) }} 更新</p>
    <p v-if="task.error" class="error" role="alert">{{ task.error }}</p>
    <p v-if="readOnly && (task.status === 'paused' || task.status === 'failed')" class="muted">可查阅已保存的笔记、执行记录和资料缺口。</p>
    <p v-else-if="recheck && task.status !== 'running'" class="attention" role="status">还有 {{ count(task.queue!.failed) }} 个会话待补查。展开下方「资料覆盖和缺口」查看原因，继续后将保留已查完的会话，补查成功后再写信。</p>
    <p v-else-if="task.status === 'paused' || task.status === 'failed'" class="muted">进度已保存在本机。请核对电脑微信读取账号和 DSH 模型，从上次进度继续。</p>
    <p v-if="failure" class="error" role="alert">{{ failure }} <button v-if="task.status === 'completed'" class="link" @click="loadLetter">重读来信</button></p>
    <div class="stats">
      <span v-if="task.elapsedMs != null">累计运行 <strong>{{ duration(task.elapsedMs) }}</strong></span>
      <span v-if="task.status === 'running' && task.recentRate != null && scanning">最近读取 <strong>{{ task.recentRate.toLocaleString('zh-CN', { maximumFractionDigits: 1 }) }} 条/秒</strong></span>
      <span>已查候选记录 <strong>{{ count(task.scanned) }} 条</strong></span>
      <span>已识别本人发言 <strong>{{ count(task.indexed) }} 条</strong></span>
    </div>
    <div v-if="task.reading" class="queue" role="status">
      <div class="stats">
        <b>模型精读</b>
        <span>已完成 <strong>{{ count(task.reading.completed) }} / {{ count(task.reading.total) }} 批</strong></span>
        <span>进行中 <strong>{{ count(task.reading.active) }}</strong></span>
        <span>等待 <strong>{{ count(task.reading.queued) }}</strong></span>
        <span :class="{ attention: task.reading.failed }">待重试 <strong>{{ count(task.reading.failed) }}</strong></span>
      </div>
      <div class="stats">
        <span>当前并发上限 <strong>{{ count(task.reading.limit) }} 批</strong></span>
        <span>最大并发 <strong>{{ count(task.reading.max) }} 批</strong></span>
        <span v-if="retrySeconds" class="attention">模型限流，约 {{ count(retrySeconds) }} 秒后重试</span>
      </div>
    </div>
    <div v-if="task.lookup" class="queue" role="status" aria-live="polite">
      <div class="stats">
        <b>模型补查</b>
        <span>完成 <strong>{{ count(task.lookup.succeeded) }} / {{ count(task.lookup.total) }}</strong></span>
        <span>执行中 <strong>{{ count(task.lookup.running) }}</strong></span>
        <span>排队 <strong>{{ count(task.lookup.queued) }}</strong></span>
        <span v-if="task.lookup.failed">失败 <strong>{{ count(task.lookup.failed) }}</strong></span>
      </div>
    </div>
    <div v-if="task.queue" class="queue">
      <div class="stats">
        <b>本次会话</b>
        <span>已查完 <strong>{{ count(task.queue.succeeded) }} / {{ count(task.queue.total) }}</strong></span>
        <span>检查中 <strong>{{ count(task.queue.running) }}</strong></span>
        <span>排队 <strong>{{ count(task.queue.queued) }}</strong></span>
        <span :class="{ error: task.queue.failed }">失败 <strong>{{ count(task.queue.failed) }}</strong></span>
        <span v-if="task.queue.cancelled">本轮已取消 <strong>{{ count(task.queue.cancelled) }}</strong></span>
      </div>
      <div class="stats">
        <b>本机 MCP 查询</b>
        <span>执行中 <strong>{{ count(task.queue.active) }} / {{ count(task.queue.limit) }}</strong></span>
        <span>排队 <strong>{{ count(task.queue.queueDepth) }}</strong></span>
      </div>
    </div>
    <div v-if="!scanning || !task.queue" class="stats material">
      <span v-if="currentSession">正在检查第 {{ count(currentSession) }} 个会话</span>
      <span v-if="!scanning && task.selectedCount != null">本机入选 <strong>{{ count(task.selectedCount) }} 条</strong></span>
      <span>{{ progress.label }} <strong>{{ count(progress.done) }} / {{ count(progress.total) }}</strong></span>
      <span v-if="!scanning && !task.reading && task.totalBatches">已读批次 <strong>{{ count(task.batches) }} / {{ count(task.totalBatches) }}</strong></span>
    </div>
    <progress v-if="progress.total" :max="progress.total" :value="progress.done" :aria-label="progress.label" />
    <p v-if="scanning" class="muted">进度条按查到最后一页的会话计数。大群还在翻页时，已查候选记录会先增加。</p>
    <p v-if="oldLetter" class="muted">这封旧信的资料覆盖只保留了汇总数据。信稿和原来的运行轨迹仍可回看。</p>
    <details class="coverage" @toggle="coverageOpen = ($event.target as HTMLDetailsElement).open">
      <summary>资料覆盖和缺口 · {{ task.months.length }} 个月有记录<span v-if="task.sampled"> · 精选阅读</span><span v-if="task.gaps.length"> · {{ task.gaps.length }} 项提示</span></summary>
      <p class="muted">纳入 {{ count(task.scopeCount) }} 个会话，排除 {{ count(task.excludedCount) }} 个。已查完 {{ count(task.queue?.succeeded ?? task.scannedSessions) }} 个会话。</p>
      <p class="muted">按月统计本机已识别的本人发言，包括未入选的记录。身份不明的记录单独统计。本人发出的媒体缺少可读正文时，保留类型和位置。</p>
      <dl><div v-for="[month, n] in amounts" :key="month"><dt>{{ month }}</dt><dd>{{ count(n) }} 条</dd></div></dl>
      <ul v-if="task.gaps.length"><li v-for="(gap, i) in task.gaps" :key="i">{{ gap }}</li></ul>
      <p v-else-if="!scanning" class="muted">当前已处理范围内暂无缺口记录。</p>
      <LetterCoverage v-if="coverageOpen && task.queue" :account-ref="accountRef" :task="task" />
    </details>
  </section>
  <section class="console-panel content" aria-label="写信记录">
    <nav aria-label="查看内容">
      <button v-for="(label, key) in tabs" :key="key" :aria-pressed="selected === key" @click="selected = key">
        {{ label }}<span v-if="key === 'letter' && task.status === 'completed'"> · 已写好</span>
      </button>
    </nav>
    <template v-if="selected === 'letter'">
      <article v-if="completed?.letter">
        <p class="body">{{ completed.letter }}</p>
        <details v-if="completed.refs?.length" class="sources">
          <summary>这封信从哪里来 · {{ completed.refs.length }} 项出处</summary>
          <p class="muted">点开 M 编号，回看对应的微信消息、时间和聊天位置。</p>
          <LetterSources :id="task.id" :account-ref="accountRef" :refs="completed.refs" />
        </details>
      </article>
      <p v-else-if="loading" role="status">正在打开来信…</p>
      <p v-else-if="!failure" class="muted">写好后，信会留在这里。可以先翻翻笔记与草稿，看看哪些事情让它改了主意。</p>
    </template>
    <LetterJournal v-else :key="selected" :type="selected" :account-ref="accountRef" :task="task" />
  </section>
</template>

<style scoped>
.progress { margin-bottom: 16px; }
h2 { margin: 0; }
.state, .stats, nav { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; }
.state .arco-btn { margin-left: auto; }
.stats { color: var(--console-muted); font-size: 13px; column-gap: 28px; margin-top: 16px; }
.stats strong { color: var(--console-ink); font-weight: 600; margin-left: 4px; font-variant-numeric: tabular-nums; }
.material { margin-top: 6px; }
.queue { margin: 14px 0; padding: 10px 12px; background: var(--console-canvas); border-radius: 7px; }
.queue .stats { margin: 0; column-gap: 16px; }
.queue .stats + .stats { margin-top: 6px; }
.queue b { font-weight: 600; min-width: 6em; color: var(--console-ink); }
.queue .error strong, .queue .attention strong { color: inherit; }
.attention { color: #854f0b; }
progress { display: block; width: 100%; height: 7px; border: none; accent-color: var(--console-accent); margin-top: 9px; }
.coverage { margin-top: 14px; font-size: 13px; }
.coverage ul { color: #854f0b; padding-inline-start: 22px; }
dl { display: grid; gap: 6px; grid-template-columns: repeat(auto-fit, minmax(94px, 1fr)); margin-block: 10px; }
dl div { padding: 6px 10px; background: var(--console-canvas); border-radius: 6px; }
dt { font-size: 12px; color: var(--console-muted); }
dd { margin: 0; font-variant-numeric: tabular-nums; }
nav { border-bottom: 1px solid var(--console-border); gap: 0 18px; }
nav button { color: var(--console-muted); font-size: 14px; border: 0; border-bottom: 2px solid transparent; background: transparent; padding: 8px 0; border-radius: 0; }
nav button[aria-pressed=true] { font-weight: 600; color: var(--console-accent); border-bottom-color: currentColor; }
nav button span { color: var(--console-accent); font-size: 12px; }
article { max-width: 43em; margin: 0 auto; padding: clamp(12px, 3vw, 40px) 0; font-size: 16px; }
.body { font-family: Georgia, 'Songti SC', SimSun, serif; white-space: pre-wrap; line-height: 2.05; color: #23342e; }
.sources { font-size: 14px; color: var(--console-accent); margin-top: 24px; padding-top: 15px; border-top: 1px solid var(--console-border); }
</style>
