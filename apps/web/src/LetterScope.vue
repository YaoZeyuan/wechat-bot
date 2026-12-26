<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch } from 'vue'
import { dateTime, errorText, requestLetter, type LetterPreview } from './letterBridge'
import ConsoleIcon from './ConsoleIcon.vue'

const props = defineProps<{ accountRef: string; busy: boolean }>()
const emit = defineEmits<{ created: [id: string] }>()
const currentYear = new Date().getFullYear()
const year = ref(currentYear)
const preview = shallowRef<LetterPreview>()
const omitted = ref(new Set<string>())
const search = ref('')
const kind = ref('all')
const page = ref(0)
const sample = ref('')
const confirmed = ref(false)
const pending = ref<'' | 'preview' | 'sample' | 'start'>('')
const failure = ref('')
const sampleError = ref('')
const pageSize = 30
const sessions = computed(() => preview.value?.sessions ?? [])
const chosen = computed(() => sessions.value.length - omitted.value.size)
const groupCount = computed(() => sessions.value.filter(s => s.kind === 'group' && !omitted.value.has(s.id)).length)
const matching = computed(() => {
  const keyword = search.value.trim().toLowerCase()
  return sessions.value.filter(s => (kind.value === 'all' || (kind.value === 'excluded' ? omitted.value.has(s.id) : s.kind === kind.value))
    && (!keyword || s.name.toLowerCase().includes(keyword) || s.id.toLowerCase().includes(keyword)))
})
const pages = computed(() => Math.max(1, Math.ceil(matching.value.length / pageSize)))
const visible = computed(() => matching.value.slice(page.value * pageSize, (page.value + 1) * pageSize))
const canSample = computed(() => !pending.value && chosen.value > 0)
const canStart = computed(() => confirmed.value && canSample.value && !props.busy && !!preview.value?.model)
let active: AbortController | undefined
onUnmounted(() => active?.abort())
watch([search, kind], () => { page.value = 0 })
watch(pages, count => { page.value = Math.min(page.value, count - 1) })

async function fetchPreview() {
  active?.abort()
  const controller = active = new AbortController()
  pending.value = 'preview'
  preview.value = undefined
  omitted.value.clear()
  page.value = 0
  search.value = ''
  kind.value = 'all'
  clearSample()
  try {
    const result = await requestLetter(props.accountRef, 'preview', { year: year.value }, controller.signal)
    if (!controller.signal.aborted) preview.value = result
  } catch (e) {
    if (!controller.signal.aborted) failure.value = errorText(e)
  } finally {
    if (!controller.signal.aborted) pending.value = ''
  }
}

function clearSample() {
  confirmed.value = false
  if (pending.value === 'sample') {
    active?.abort()
    pending.value = ''
  }
  sample.value = sampleError.value = failure.value = ''
}

function include(ids: string[], enabled: boolean) {
  clearSample()
  for (const id of ids) {
    if (enabled) omitted.value.delete(id)
    else omitted.value.add(id)
  }
}

function includeAll(enabled: boolean) {
  clearSample()
  omitted.value = enabled ? new Set() : new Set(sessions.value.map(item => item.id))
}

async function showSample() {
  if (!canSample.value || !preview.value) return
  const controller = active = new AbortController()
  pending.value = 'sample'
  sampleError.value = ''
  try {
    const result = await requestLetter(props.accountRef, 'sample', {
      year: year.value, excluded: [...omitted.value], scopeToken: preview.value.scopeToken,
    }, controller.signal)
    if (!controller.signal.aborted) sample.value = JSON.stringify(result.sample, null, 2) || '当前范围暂无可预览的样例。'
  } catch (e) {
    if (!controller.signal.aborted) sampleError.value = errorText(e)
  } finally {
    if (!controller.signal.aborted) pending.value = ''
  }
}

async function begin() {
  if (!canStart.value || !preview.value) return
  const controller = active = new AbortController()
  pending.value = 'start'
  failure.value = ''
  try {
    const { id } = await requestLetter(props.accountRef, 'start', {
      year: year.value, excluded: [...omitted.value], model: preview.value.model, scopeToken: preview.value.scopeToken,
    }, controller.signal)
    if (!controller.signal.aborted) emit('created', id)
  } catch (e) {
    if (!controller.signal.aborted) failure.value = errorText(e)
  } finally {
    if (!controller.signal.aborted) pending.value = ''
  }
}
watch(year, fetchPreview, { immediate: true, flush: 'sync' })
</script>

<template>
  <div class="setup">
    <section class="console-panel sessions">
      <div class="line">
        <h2>选择聊天记录</h2>
        <select v-model.number="year" aria-label="回顾年份" :disabled="pending === 'start'">
          <option v-for="n in currentYear - 2010" :key="n" :value="currentYear - n + 1">{{ currentYear - n + 1 }} 年</option>
        </select>
      </div>
      <p v-if="pending === 'preview'" role="status">正在核对本机记录与 DSH 模型…</p>
      <template v-else-if="preview">
        <p class="muted">从 {{ year }} 年 1 月 1 日至{{ year === currentYear ? '发起时刻' : dateTime(preview.until - 1) }}。取消勾选即可排除该会话，实际可读条数以运行时核对为准。</p>
        <fieldset :disabled="pending === 'start'">
          <div class="line scope-actions">
            <span aria-live="polite">已选 {{ chosen }} / {{ sessions.length }} 个会话</span>
            <span class="line">
              <button class="link" :disabled="!omitted.size" @click="includeAll(true)">全选全部会话</button>
              <button class="link" :disabled="!chosen" @click="includeAll(false)">清空选择</button>
            </span>
          </div>
          <div class="filter">
            <input v-model="search" type="search" placeholder="查找会话名或 ID" aria-label="查找会话名或 ID" />
            <select v-model="kind" aria-label="筛选会话">
              <option value="all">全部会话</option><option value="private">单聊</option><option value="group">群聊</option>
              <option value="excluded">已排除 ({{ omitted.size }})</option>
            </select>
          </div>
          <div class="line list-head">
            <span>匹配 {{ matching.length }} 个会话</span>
            <span class="line">
              <button class="link" :disabled="!visible.length" @click="include(visible.map(s => s.id), true)">选中本页</button>
              <button class="link" :disabled="!visible.length" @click="include(visible.map(s => s.id), false)">排除本页</button>
            </span>
          </div>
          <div class="list">
            <label v-for="item in visible" :key="item.id">
              <input type="checkbox" :checked="!omitted.has(item.id)" @change="include([item.id], omitted.has(item.id))">
              <span class="name">{{ item.name || item.id }}<small>{{ item.id }}</small></span>
              <span class="kind">{{ item.kind === 'private' ? '单聊' : '群聊' }}</span>
            </label>
            <p v-if="!visible.length" class="muted">{{ sessions.length ? '当前筛选下没有会话。' : '本机没有可选择的会话。' }}</p>
          </div>
          <div v-if="pages > 1" class="line pagination">
            <button class="link" :disabled="!page" @click="page--">上一页</button>
            <span>第 {{ page + 1 }} / {{ pages }} 页</span>
            <button class="link" :disabled="page + 1 >= pages" @click="page++">下一页</button>
          </div>
        </fieldset>
      </template>
      <p v-if="failure" class="error" role="alert">{{ failure }} <button :disabled="!!pending" class="link" @click="fetchPreview">刷新范围</button></p>
    </section>
    <section class="console-panel review">
      <h2>开始前核对</h2>
      <dl>
        <dt>阅读范围</dt><dd>{{ chosen }} 个会话，含 {{ chosen - groupCount }} 个单聊、{{ groupCount }} 个群聊</dd>
        <dt>已排除</dt><dd>{{ omitted.size }} 个会话</dd>
        <dt>DSH 模型</dt><dd>{{ preview?.model || '等待确认' }}</dd>
      </dl>
      <p>工作台会在本机查完所选会话，再从你的发言中挑选关键对话。选材时会兼顾不同月份和低频会话，减少大群中重复消息的影响。</p>
      <p>模型会收到精选发言、昵称、备注、联系人描述和群资料，也可能回查其他发言、回应与引用。使用远程模型时，这些内容将交给对应服务处理。</p>
      <button class="link" :disabled="!canSample" @click="showSample"><ConsoleIcon name="search" />{{ pending === 'sample' ? '正在读取…' : '预览本次输入样例' }}</button>
      <pre v-if="sample" tabindex="0">{{ sample }}</pre>
      <p v-if="sampleError" class="error" role="alert">{{ sampleError }}</p>
      <div class="confirm">
        <p>开始后可以离开页面，请保持 DSH 和工作台服务运行。遇到读取失败时，任务会停下来等你补查。</p>
        <label class="consent"><input v-model="confirmed" type="checkbox" :disabled="!chosen || pending === 'start'">
          我已核对 {{ year }} 年的 {{ chosen }} 个会话，同意交给上述模型写信
        </label>
        <a-button type="primary" :loading="pending === 'start'" :disabled="!canStart" @click="begin">开始写信</a-button>
        <p class="muted">{{ busy ? '已有任务正在写作，请稍后再开始。' : '只有你能在此页面发起写信。服务重启后，可从写信记录继续。' }}</p>
      </div>
    </section>
  </div>
</template>

<style scoped>
.setup { display: grid; gap: 18px; align-items: start; }
@container (min-width: 730px) {
  .setup { grid-template-columns: minmax(0, 1.4fr) minmax(290px, 1fr); }
}
h2 { margin: 0; }
p { margin: 12px 0; }
.line { display: flex; align-items: center; gap: 6px 12px; flex-wrap: wrap; justify-content: space-between; }
select, input[type=search] { font: inherit; padding: 7px 10px; color: var(--console-ink); background: white; border: 1px solid var(--console-border); border-radius: 6px; min-width: 0; max-width: 100%; }
fieldset { border: 0; padding: 0; margin: 0; min-width: 0; }
.filter { display: flex; gap: 8px; }
.scope-actions { margin-bottom: 10px; font-size: 13px; }
.filter input { flex: 1; min-width: 70px; }
.list-head, .pagination { font-size: 13px; color: var(--console-muted); margin-top: 12px; }
.list { margin-top: 6px; max-height: min(46vh, 470px); overflow: auto; border-block: 1px solid var(--console-border); }
label { display: flex; gap: 10px; align-items: center; padding: 10px 6px; cursor: pointer; }
label:hover { background: var(--console-hover); }
label + label { border-top: 1px solid var(--console-hover); }
input[type=checkbox] { accent-color: var(--console-accent); width: 16px; height: 16px; flex: none; }
.name { min-width: 0; flex: 1; overflow-wrap: anywhere; }
.name small { display: block; font-size: 12px; color: var(--console-muted); }
.kind { color: var(--console-muted); font-size: 12px; }
dl { display: grid; grid-template-columns: auto 1fr; gap: 9px 16px; }
dt { color: var(--console-muted); }
dd { margin: 0; font-weight: 550; }
.review { overflow-wrap: anywhere; }
.review .link { display: inline-flex; gap: 6px; align-items: center; }
.review .link svg { width: 16px; }
.confirm { border-top: 1px solid var(--console-border); padding-top: 18px; margin-top: 16px; }
.consent { padding: 0; margin-bottom: 12px; font-size: 13px; }
.confirm p { margin-bottom: 0; }
</style>
