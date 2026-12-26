<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch } from 'vue'
import { selectedReaderAccount, readerContextError, readerContextLoaded } from './readerContext'
import { dateTime, errorText, letterStatus, requestLetter, type LetterTask } from './letterBridge'
import AnnualExport from './AnnualExport.vue'
import LetterReading from './LetterReading.vue'

const accountRef = computed(() => readerContextError.value ? undefined : selectedReaderAccount.value?.account_ref)
const accountName = computed(() => selectedReaderAccount.value?.nickname || selectedReaderAccount.value?.wechat_id || selectedReaderAccount.value?.account)
const view = ref<'annual' | 'archive'>('annual')
const tasks = shallowRef<LetterTask[]>([])
const active = ref('')
const listing = ref(false)
const notice = ref('')
const inProgress = computed(() => tasks.value.find(item => item.status === 'running'))
const current = computed(() => tasks.value.find(item => item.id === active.value))
let timer: number | undefined
let pending: AbortController | undefined

function stop() {
  pending?.abort()
  window.clearTimeout(timer)
}
async function refresh() {
  stop()
  const account = accountRef.value
  if (!account || view.value !== 'archive') return
  const controller = pending = new AbortController()
  listing.value = true
  notice.value = ''
  try {
    const { items } = await requestLetter(account, 'list', {}, controller.signal)
    if (controller.signal.aborted) return
    tasks.value = items
    active.value = current.value?.id || inProgress.value?.id || items[0]?.id || ''
  } catch (error) {
    if (!controller.signal.aborted) notice.value = errorText(error)
  } finally {
    if (!controller.signal.aborted) {
      listing.value = false
      if (inProgress.value && !notice.value) timer = window.setTimeout(() => refresh(), 3000)
    }
  }
}
watch(accountRef, () => {
  stop()
  tasks.value = []
  active.value = notice.value = ''
  listing.value = false
  void refresh()
}, { immediate: true, flush: 'sync' })
watch(view, () => {
  if (view.value === 'archive') void refresh()
  else stop()
}, { flush: 'sync' })
onUnmounted(stop)
</script>

<template>
  <main class="console-page letters">
    <header class="console-page-heading">
      <div><h1>岁末来信</h1><p>按当年发言数挑选会话，确认导出范围后在本机生成 TXT 文件。</p></div>
    </header>
    <p v-if="readerContextError" class="message error" role="alert">{{ readerContextError }}</p>
    <p v-else-if="!readerContextLoaded" role="status">正在读取微信账号…</p>
    <p v-else-if="!accountRef">请在 <RouterLink to="/setup">账号与读取</RouterLink> 选择可读取的微信账号。</p>
    <template v-else>
      <div class="account-summary line">
        <span>当前读取账号 <strong>{{ accountName }}</strong></span>
        <nav class="line" aria-label="岁末来信视图">
          <button class="view" type="button" :aria-pressed="view === 'annual'" @click="view = 'annual'">年度聊天导出</button>
          <button class="view" type="button" :aria-pressed="view === 'archive'" @click="view = 'archive'">历史来信</button>
        </nav>
      </div>
      <p v-if="view === 'archive' && selectedReaderAccount?.current_login === false" class="message warning" role="status">
        请在电脑微信登录 {{ accountName }}，再到 <RouterLink to="/setup">账号与读取</RouterLink> 核对当前读取账号。
      </p>
      <AnnualExport v-show="view === 'annual'" :key="accountRef" :account-ref="accountRef" />
      <template v-if="view === 'archive'">
        <div class="archive-intro line">
          <span>查看既有信稿、笔记和运行轨迹。</span>
          <label v-if="tasks.length" class="line">写信记录
            <select v-model="active">
              <option v-for="item in tasks" :key="item.id" :value="item.id">
                {{ item.year }} 年 · {{ item.localFallback ? '旧版来信' : letterStatus[item.status] }} · {{ dateTime(item.startedAt) }}
              </option>
            </select>
          </label>
        </div>
        <p v-if="notice" class="message error" role="alert">{{ notice }} <button class="link" type="button" @click="refresh">重试</button></p>
        <LetterReading v-if="current" :key="accountRef + current.id" :account-ref="accountRef" :task="current" read-only />
        <p v-else-if="!notice" role="status">{{ listing ? '正在读取历史来信…' : '当前账号暂无历史来信。' }}</p>
      </template>
    </template>
  </main>
</template>

<style scoped>
.letters { container-type: inline-size; max-width: 1250px; overflow-wrap: anywhere; }
.line { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; }
.account-summary { color: var(--console-muted); margin: 0 0 16px; justify-content: space-between; gap: 10px 20px; }
.archive-intro { margin-bottom: 12px; justify-content: space-between; color: var(--console-muted); }
.view { border: 0; background: transparent; border-radius: 6px; color: var(--console-muted); padding: 7px 10px; font: inherit; cursor: pointer; }
.view[aria-pressed=true] { color: var(--console-accent); font-weight: 600; background: var(--console-hover); }
strong { color: var(--console-ink); }
select { font: inherit; max-width: 100%; min-width: 0; color: var(--console-ink); padding: 7px 10px; border-radius: 6px; border: 1px solid var(--console-border); }
label { min-width: 0; max-width: 100%; }
.letters :deep(.muted) { color: var(--console-muted); font-size: 13px; }
.letters :deep(.error) { color: #9e3030; overflow-wrap: anywhere; }
.warning { background: #fff4da; color: #784600; }
.letters :deep(button.link) { color: var(--console-accent); font: inherit; font-size: 13px; background: transparent; padding: 3px 0; border: 0; }
.letters :deep(button.link:hover:not(:disabled)) { text-decoration: underline; text-underline-offset: 3px; }
.letters :deep(pre) { white-space: pre-wrap; overflow-wrap: anywhere; overflow-y: auto; max-height: 360px; padding: 14px; font: 12px/1.7 Consolas, monospace; background: var(--console-canvas); border-radius: 6px; }
.letters :deep(summary) { cursor: pointer; }
</style>
