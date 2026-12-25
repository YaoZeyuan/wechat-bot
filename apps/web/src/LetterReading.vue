<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch } from 'vue'
import { dateTime, errorText, letterStatus, requestLetter, type LetterTask } from './letterBridge'
import LetterJournal from './LetterJournal.vue'
import LetterSources from './LetterSources.vue'

const props = defineProps<{ accountRef: string; task: LetterTask }>()
const emit = defineEmits<{ refresh: [] }>()
const selected = ref<'trace' | 'note' | 'letter'>(props.task.status === 'completed' ? 'letter' : 'trace')
const tabs = { letter: '信', note: '笔记与草稿', trace: '运行轨迹' } as const
const pending = ref(false)
const failure = ref('')
const loading = ref(false)
const completed = shallowRef<LetterTask>()
const life = new AbortController()
const amounts = computed(() => Object.entries(props.task.coverage ?? {}).sort(([a], [b]) => a.localeCompare(b)))
const scanning = computed(() => props.task.scannedSessions < props.task.scopeCount)
const progress = computed(() => scanning.value
  ? { done: props.task.scannedSessions, total: props.task.scopeCount, label: '已检查会话' }
  : { done: props.task.batches, total: props.task.totalBatches, label: '已读批次' })
const count = (n: number) => n.toLocaleString('zh-CN')

onUnmounted(() => life.abort())
async function control(action: 'pause' | 'resume') {
  if (pending.value) return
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
      <a-button v-if="task.status === 'running'" :loading="pending" @click="control('pause')">暂停</a-button>
      <a-button v-else-if="task.status !== 'completed'" type="primary" :loading="pending" @click="control('resume')">从上次进度继续</a-button>
    </div>
    <p class="muted">{{ task.model }} · {{ dateTime(task.startedAt) }} 启动 · {{ dateTime(task.updatedAt) }} 更新</p>
    <p v-if="task.error" class="error" role="alert">{{ task.error }}</p>
    <p v-if="failure" class="error" role="alert">{{ failure }} <button v-if="task.status === 'completed'" class="link" @click="loadLetter">重读来信</button></p>
    <div class="stats">
      <span>{{ progress.label }} <strong>{{ count(progress.done) }} / {{ count(progress.total) }}</strong></span>
      <span>已读本人发言 <strong>{{ count(task.read) }} / {{ count(task.indexed) }}</strong></span>
      <span>有记录的月份 <strong>{{ task.months.length }}</strong></span>
    </div>
    <progress v-if="progress.total" :max="progress.total" :value="progress.done" :aria-label="progress.label" />
    <details class="coverage">
      <summary>资料覆盖和缺口 · 纳入 {{ task.scopeCount }} 个会话，排除 {{ task.excludedCount }} 个会话<span v-if="task.gaps.length">，{{ task.gaps.length }} 项提示</span></summary>
      <p class="muted">本机已检查 {{ count(task.scanned) }} 条记录，以下按月列出已识别的本人发言。</p>
      <dl><div v-for="[month, n] in amounts" :key="month"><dt>{{ month }}</dt><dd>{{ count(n) }} 条</dd></div></dl>
      <ul v-if="task.gaps.length"><li v-for="(gap, i) in task.gaps" :key="i">{{ gap }}</li></ul>
      <p v-else class="muted">当前已处理范围内暂无缺口记录。</p>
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
