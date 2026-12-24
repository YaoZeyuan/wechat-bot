<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'
import { Select as ASelect } from '@arco-design/web-vue'
import { api, type Conversation } from './api'
import { readerContextError, readerContextLoaded, selectedReaderAccount } from './readerContext'
import { requestAgent, type AgentEvent, type AgentSnapshot } from './agentBridge'
import AgentQuotePicker from './AgentQuotePicker.vue'

const accountRef = computed(() => selectedReaderAccount.value?.account_ref)
const groups = ref<Conversation[]>([])
const group = ref<Conversation>()
const groupId = computed(() => group.value?.id)
const pickingQuote = ref(false)
const quote = ref<{ messageId: string; summary: string }>()
watch(groupId, () => {
  pickingQuote.value = false
  quote.value = undefined
}, { flush: 'sync' })
const groupError = ref('')
const loadingGroups = ref(false)
const hasMore = ref(false)
const members = ref<Awaited<ReturnType<typeof api.groupMembers>>>([])
const memberId = ref('')
const memberError = ref('')
const loadingMembers = ref(false)
const text = ref('你怎么看我？')
const memberOptions = computed(() => members.value.map(m => ({
  label: [m.group_nickname || m.name, m.remark, m.id].filter(Boolean).join(' · '), value: m.id,
})))
const groupOptions = computed(() => groups.value.map(g => ({ label: g.name || g.id, value: g.id })))
function selectGroup(value: unknown) {
  group.value = groups.value.find(g => g.id === value)
}
const member = computed(() => members.value.find(m => m.id === memberId.value))
const message = (error: unknown) => error instanceof Error ? error.message : String(error)
let searchId = 0
let memberRequest = 0
let keyword = ''
let disposed = false

async function search(q = '', append = false) {
  const account = accountRef.value
  if (!account) return
  const id = ++searchId
  loadingGroups.value = true
  groupError.value = ''
  keyword = q.trim()
  if (!append) { groups.value = []; hasMore.value = false }
  try {
    const page = await api.conversations(keyword, 'group', groups.value.length, account)
    if (id !== searchId) return
    groups.value.push(...page.items)
    hasMore.value = page.has_more
  } catch (error) {
    if (id === searchId) groupError.value = message(error)
  } finally {
    if (id === searchId) loadingGroups.value = false
  }
}

async function loadMembers() {
  const id = ++memberRequest
  memberId.value = ''
  members.value = []
  memberError.value = ''
  loadingMembers.value = !!groupId.value
  if (!groupId.value) return
  try {
    const list = await api.groupMembers(groupId.value, accountRef.value)
    if (id === memberRequest) members.value = list
  } catch (error) {
    if (id === memberRequest) memberError.value = message(error)
  } finally {
    if (id === memberRequest) loadingMembers.value = false
  }
}
watch(groupId, loadMembers, { flush: 'sync' })

type Round = AgentSnapshot & { group: string; speaker: string; question: string; quote?: string; ordinal: number }
const labels = { running: '运行中', completed: '已完成', failed: '失败', cancelled: '已取消' }
const phases: Record<string, string> = {
  input: '模拟输入', context_query: '预读历史', context: '自动带入', mcp: '主动查询',
  tool_call: '工具调用', tool: '工具返回', model: '模型选择', dialogue_budget: '自由对话预算',
  model_request: '模型请求', model_response: '模型输出', skills: '可用 Skill', skill: '选中 Skill', error: '错误',
}
const toolResults: Record<string, string> = {
  find_group_members: '群成员检索结果',
  search_group_messages: '群消息检索结果',
  summarize_group_messages: '群消息统计结果',
  read_query_result: '分段读取结果',
}
function phaseLabel(event: AgentEvent) {
  if (event.comparison) return 'MCP 原始结果'
  if (event.phase === 'context') return '自动带入模型'
  if (event.phase === 'tool' && event.tool) {
    if (event.tool.startsWith('query_group_')) return '工具返回给模型'
    if (Object.hasOwn(toolResults, event.tool)) return toolResults[event.tool]
  }
  return phases[event.phase] || event.phase
}

function comparisonLabel({ before, after }: NonNullable<AgentEvent['comparison']>) {
  const change = before ? Math.round((before - after) * 100 / before) : 0
  const percent = change === 0 ? '' : `（${change > 0 ? '减少' : '增加'} ${Math.abs(change)}%）`
  return `${before.toLocaleString('zh-CN')} 字 → 模型 ${after.toLocaleString('zh-CN')} 字${percent}`
}

const rounds = ref<Round[]>([])
const selected = ref(0)
const shown = computed(() => rounds.value[selected.value])
const running = computed(() => rounds.value[0]?.status === 'running' ? rounds.value[0] : undefined)
const starting = ref(false)
const cancelling = ref(false)
const runError = ref('')
const pollError = ref('')
const busy = computed(() => !!running.value || starting.value)
const canStart = computed(() => !busy.value && !!group.value && !!member.value && !!text.value.trim())
let timer: number | undefined
let ordinal = 0

const logBox = ref<HTMLTextAreaElement>()
const logText = ref('')
const logNotice = ref('')
const savingLog = ref(false)
watch(shown, () => {
  logText.value = ''
  logNotice.value = ''
}, { flush: 'sync' })

function jsonl(round: AgentSnapshot) {
  const { runId, events, status, queried, reply, error } = round
  const lines = events.map(event => JSON.stringify({ runId, ...event }))
  lines.push(JSON.stringify({ runId, phase: 'snapshot', status, queried, reply, error }))
  return lines.join('\n') + '\n'
}

function toggleLog(round: Round) {
  logText.value = logText.value ? '' : jsonl(round)
  logNotice.value = ''
}

async function copyLog(round: Round) {
  const content = jsonl(round)
  if (logText.value) logText.value = content
  try {
    await window.navigator.clipboard.writeText(content)
    if (shown.value === round) logNotice.value = `已复制第 ${round.ordinal} 轮日志`
  } catch {
    if (shown.value !== round) return
    logText.value = content
    logNotice.value = '剪贴板不可用，按 Ctrl+C 复制下方已选中的日志。'
    await nextTick()
    logBox.value?.select()
  }
}

async function exportLog(round: Round) {
  if (savingLog.value) return
  savingLog.value = true
  logNotice.value = ''
  try {
    const content = jsonl(round)
    if (logText.value) logText.value = content
    const file = new Blob([content], { type: 'application/x-ndjson' })
    const { status } = await requestAgent('export', { runId: round.runId, file })
    if (shown.value === round) {
      logNotice.value = { saved: '日志已保存', requested: '已请求下载日志', cancelled: '已取消保存' }[status]
    }
  } catch (error) {
    if (shown.value === round) logNotice.value = '导出失败，' + message(error)
  } finally {
    savingLog.value = false
  }
}

async function poll(round: Round) {
  pollError.value = ''
  try {
    const result = await requestAgent('poll', { runId: round.runId, after: round.events.at(-1)?.seq ?? 0 })
    if (running.value !== round) return
    round.events.push(...result.events)
    round.status = result.status
    round.reply = result.reply
    round.error = result.error
    round.queried = result.queried
    if (result.status === 'running') timer = window.setTimeout(() => void poll(round), 650)
    else cancelling.value = false
  } catch (error) {
    if (running.value === round) pollError.value = message(error)
  }
}

async function start() {
  if (!canStart.value || !group.value || !member.value || !accountRef.value) return
  const quoted = quote.value
  const input = {
    accountRef: accountRef.value, groupId: group.value.id, memberId: member.value.id,
    memberName: member.value.group_nickname || member.value.name || member.value.id, text: text.value.trim(),
    ...(quoted && { quotedMessageId: quoted.messageId }),
  }
  const title = group.value.name || group.value.id
  starting.value = true
  runError.value = ''
  try {
    const { runId } = await requestAgent('start', input)
    if (disposed || accountRef.value !== input.accountRef) {
      void requestAgent('cancel', { runId }).catch(() => undefined)
      return
    }
    rounds.value.unshift({
      runId, status: 'running', events: [], queried: false, ordinal: ++ordinal,
      group: title, speaker: input.memberName, question: input.text, quote: quoted?.summary,
    })
    rounds.value.length = Math.min(2, rounds.value.length)
    selected.value = 0
    void poll(rounds.value[0]!)
  } catch (error) {
    if (accountRef.value === input.accountRef) runError.value = message(error)
  } finally {
    starting.value = false
  }
}

async function cancel() {
  const round = running.value
  if (!round || cancelling.value) return
  cancelling.value = true
  runError.value = ''
  try {
    await requestAgent('cancel', { runId: round.runId })
    if (running.value === round && pollError.value) void poll(round)
  } catch (error) {
    if (running.value === round) {
      runError.value = message(error)
      cancelling.value = false
    }
  }
}

function clearRun() {
  window.clearTimeout(timer)
  if (running.value) void requestAgent('cancel', { runId: running.value.runId }).catch(() => undefined)
  rounds.value = []
  selected.value = 0
  cancelling.value = false
  runError.value = pollError.value = ''
}
watch(accountRef, account => {
  clearRun()
  searchId++
  groups.value = []
  group.value = undefined
  groupError.value = ''
  if (account) void search()
}, { immediate: true, flush: 'sync' })
onUnmounted(() => {
  disposed = true
  clearRun()
})
</script>

<template>
  <main class="console-page agent-debug">
    <header class="console-page-heading">
      <div><h1>Agent 调试</h1><p>模拟群成员 @ 机器人，回复仅在此处预览。每轮独立运行，重新读取本地 Skill。</p></div>
    </header>
    <p v-if="readerContextError" class="message error" role="alert">{{ readerContextError }}</p>
    <p v-else-if="!readerContextLoaded" role="status">正在读取微信账号…</p>
    <p v-else-if="!accountRef">请先在 <RouterLink to="/setup">账号与读取</RouterLink> 选择可读取的微信账号。</p>
    <div v-else class="debug-layout">
      <form class="console-panel" @submit.prevent="start">
        <h2>模拟提问</h2>
        <label for="debug-group">群聊</label>
        <a-select id="debug-group" :model-value="groupId" placeholder="搜索群名或群 ID" allow-search
          :disabled="busy" :loading="loadingGroups" :filter-option="false" :options="groupOptions"
          @search="search" @update:model-value="selectGroup" />
        <p v-if="groupError" class="error" role="alert">{{ groupError }} <button type="button" @click="search(keyword)">重试</button></p>
        <button v-else-if="hasMore" type="button" class="more" :disabled="loadingGroups || busy" @click="search(keyword, true)">加载更多群聊</button>
        <label for="debug-member">提问者</label>
        <a-select id="debug-member" v-model="memberId" allow-search :loading="loadingMembers" :options="memberOptions"
          :disabled="busy || !groupId || loadingMembers" :placeholder="groupId ? '搜索群成员昵称或 ID' : '请先选择群聊'" />
        <p v-if="memberError" class="error" role="alert">{{ memberError }} <button type="button" @click="loadMembers">重试</button></p>
        <p v-else-if="groupId && !loadingMembers && !members.length" class="hint">本群暂无可选成员。</p>
        <div class="composer-header">
          <label for="debug-text">模拟消息</label>
          <button type="button" :disabled="busy || !groupId" aria-haspopup="dialog" @click="pickingQuote = true">
            {{ quote ? '更换引用' : '引用群消息' }}
          </button>
        </div>
        <div v-if="quote" class="quote">
          <button type="button" :disabled="busy" @click="quote = undefined">取消引用</button>
          {{ quote.summary }}
        </div>
        <div class="composer">
          <span>@机器人</span>
          <textarea id="debug-text" v-model="text" rows="4" maxlength="4000" placeholder="输入群友的问题" :disabled="busy" />
        </div>
        <div class="actions">
          <a-button type="primary" html-type="submit" :loading="starting" :disabled="!canStart">{{ rounds.length ? '再运行一轮' : '运行' }}</a-button>
          <a-button v-if="running" :loading="cancelling" @click="cancel">取消运行</a-button>
        </div>
        <p v-if="runError" class="error" role="alert">{{ runError }}</p>
        <p v-if="pollError" class="error" role="alert">{{ pollError }} <button v-if="running" type="button" @click="poll(running)">重新连接</button></p>
      </form>
      <section class="console-panel results" aria-label="调试结果">
        <div class="result-header">
          <h2>运行结果</h2>
          <div v-if="rounds.length > 1" class="rounds" aria-label="切换运行记录">
            <button v-for="(round, i) in rounds" :key="round.runId" :aria-pressed="i === selected" @click="selected = i">
              第 {{ round.ordinal }} 轮
            </button>
          </div>
        </div>
        <p v-if="!shown" class="sub">运行后可查看回复、模型请求和工具调用。此页保留最近两轮，离开时清空。</p>
        <article v-else :key="shown.runId">
          <p class="sub">{{ shown.group }} · {{ shown.speaker }} · 第 {{ shown.ordinal }} 轮</p>
          <p v-if="shown.quote" class="quote">引用 · {{ shown.quote }}</p>
          <p class="question">@机器人 {{ shown.question }}</p>
          <div class="outcome" aria-live="polite">
            <strong>{{ labels[shown.status] }}</strong>
            <span v-if="shown.status === 'completed'" class="tag" :class="shown.queried ? 'ok' : 'neutral'">
              {{ shown.queried ? '已主动查询历史' : '未主动查询历史' }}
            </span>
            <p v-if="shown.reply" class="answer">{{ shown.reply }}</p>
            <p v-if="shown.error" class="error">{{ shown.error }}</p>
          </div>
          <div class="trace-bar">
            <h3>运行轨迹</h3>
            <button type="button" :aria-pressed="!!logText" @click="toggleLog(shown)">
              {{ logText ? '查看轨迹' : '查看 JSONL' }}
            </button>
            <button type="button" @click="copyLog(shown)">复制 JSONL</button>
            <button type="button" :disabled="savingLog" @click="exportLog(shown)">{{ savingLog ? '保存中…' : '导出 JSONL' }}</button>
          </div>
          <p v-if="logNotice" role="status" class="sub">{{ logNotice }}</p>
          <p v-if="logText && shown.status === 'running'" class="sub">当前显示打开时的快照。复制或导出会同步最新进度。</p>
          <textarea v-if="logText" ref="logBox" class="jsonl" aria-label="当前轮 JSONL 日志" readonly wrap="off"
            spellcheck="false" :value="logText" />
          <ol v-else>
            <li v-for="event in shown.events" :key="event.seq">
              <details>
                <summary>
                  <span class="stage">{{ phaseLabel(event) }}</span>
                  {{ event.summary }}
                  <small v-if="event.durationMs != null">{{ event.durationMs }} ms</small>
                  <span v-if="event.comparison" class="comparison" title="比较消息 JSON 的字符数，不代表输入 token 用量">
                    {{ comparisonLabel(event.comparison) }}
                  </span>
                </summary>
                <pre>{{ JSON.stringify(event, null, 2) }}</pre>
              </details>
            </li>
          </ol>
        </article>
      </section>
    </div>
    <AgentQuotePicker v-if="pickingQuote && group && accountRef" :account-ref="accountRef" :group="group"
      @select="quote = $event" @close="pickingQuote = false" />
  </main>
</template>

<style scoped>
.agent-debug { container-type: inline-size; }
.debug-layout { display: grid; gap: 16px; align-items: start; }
@container (min-width: 780px) {
  .debug-layout { grid-template-columns: minmax(270px, 1fr) minmax(0, 2fr); }
}
form { display: grid; gap: 8px; }
label { font-weight: 550; font-size: 13px; }
label:not(:first-of-type) { margin-top: 8px; }
.actions, .result-header, .rounds, .outcome { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.actions { margin-top: 10px; }
h2 { margin: 0; }
.trace-bar { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin: 20px 0 8px; }
.trace-bar h3 { margin: 0 auto 0 0; font-size: 14px; }
.trace-bar button { color: var(--console-accent); background: transparent; font-size: 13px; padding: 4px; }
.trace-bar button:disabled { cursor: wait; opacity: .6; }
.jsonl { box-sizing: border-box; width: 100%; height: 340px; padding: 12px; resize: vertical;
  font: 12px/1.6 Consolas, monospace; background: var(--console-canvas); border: 1px solid var(--console-border); }
.result-header { margin-bottom: 16px; justify-content: space-between; }
.rounds button, .more, .error button { background: transparent; color: var(--console-accent); padding: 4px 8px; font-size: 13px; }
.rounds button[aria-pressed=true], .composer span { background: var(--console-tint); color: var(--console-accent); }
.more { justify-self: start; }
.composer-header { display: flex; align-items: center; justify-content: space-between; margin-top: 8px; }
.composer-header button, .quote button { background: transparent; color: var(--console-accent); font-size: 13px; padding: 3px; }
.composer-header button:disabled, .quote button:disabled { color: var(--console-muted); cursor: not-allowed; }
.quote { margin: 0; padding: 8px 10px; background: var(--console-hover); border-left: 3px solid var(--console-accent);
  color: var(--console-muted); font-size: 13px; line-height: 1.6; overflow-wrap: anywhere; }
.quote button { float: right; margin-left: 6px; }
.composer { border: 1px solid var(--console-border); border-radius: 8px; padding: 10px; }
.composer span { display: inline-block; font-size: 12px; padding: 2px 6px; border-radius: 4px; }
.composer textarea { width: 100%; margin: 6px 0 0; padding: 0; border: 0; }
.question, .error, .answer, .sub, summary, pre { overflow-wrap: anywhere; white-space: pre-wrap; }
.question { margin: 5px 0 12px; }
.outcome { padding: 12px 15px; background: var(--console-hover); border-radius: 8px; }
.answer, .error { margin: 0; width: 100%; }
.error { color: #a32d2d; }
ol { margin: 0; padding-left: 24px; }
li { border-top: 1px solid var(--console-border); padding: 10px 0; }
summary { cursor: pointer; }
.stage { margin-right: 6px; font-size: 12px; color: var(--console-accent); }
small { color: var(--console-muted); }
.comparison { display: block; margin-top: 4px; font-size: 12px; color: var(--console-muted); font-variant-numeric: tabular-nums; }
pre { max-height: 340px; overflow: auto; padding: 12px; background: var(--console-canvas); font-size: 12px; }
</style>
