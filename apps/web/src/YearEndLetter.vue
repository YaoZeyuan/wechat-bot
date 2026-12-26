<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch } from 'vue'
import { selectedReaderAccount, readerContextError, readerContextLoaded } from './readerContext'
import { dateTime, errorText, letterStatus, requestLetter, type LetterTask } from './letterBridge'
import LetterScope from './LetterScope.vue'
import LetterReading from './LetterReading.vue'

const accountRef = computed(() => readerContextError.value ? undefined : selectedReaderAccount.value?.account_ref)
const accountName = computed(() => selectedReaderAccount.value?.nickname || selectedReaderAccount.value?.wechat_id || selectedReaderAccount.value?.account)
const tasks = shallowRef<LetterTask[]>([])
const active = ref('')
const creating = ref(false)
const listing = ref(false)
const notice = ref('')
const inProgress = computed(() => tasks.value.find(item => item.status === 'running'))
const running = computed(() => !!inProgress.value)
const current = computed(() => tasks.value.find(item => item.id === active.value))
let timer: number | undefined
let pending: AbortController | undefined

function stop() {
  pending?.abort()
  window.clearTimeout(timer)
}
async function refresh(selectId?: string) {
  stop()
  const account = accountRef.value
  if (!account) return
  const controller = pending = new AbortController()
  listing.value = true
  notice.value = ''
  try {
    const { items } = await requestLetter(account, 'list', {}, controller.signal)
    if (controller.signal.aborted) return
    tasks.value = items
    if (!creating.value) active.value = selectId || current.value?.id || inProgress.value?.id || items[0]?.id || ''
  } catch (error) {
    if (!controller.signal.aborted) notice.value = errorText(error)
  } finally {
    if (!controller.signal.aborted) {
      listing.value = false
      if (running.value && !notice.value) timer = window.setTimeout(() => refresh(), 3000)
    }
  }
}
function showProgress() {
  if (!inProgress.value) return
  creating.value = false
  active.value = inProgress.value.id
  void refresh(active.value)
}
function created(id: string) {
  creating.value = false
  active.value = id
  void refresh(id)
}
watch(accountRef, () => {
  tasks.value = []
  active.value = notice.value = ''
  creating.value = listing.value = false
  void refresh()
}, { immediate: true, flush: 'sync' })
onUnmounted(stop)
</script>

<template>
  <main class="console-page letters">
    <header class="console-page-heading">
      <div><h1>岁末来信</h1><p>从一年里说过的话、收到的回应中，写一封只给你看的信。只有本人能在本页发起写信。</p></div>
      <a-button v-if="inProgress && (creating || current?.id !== inProgress.id)" type="primary" @click="showProgress">
        查看写信进度
      </a-button>
      <a-button v-else-if="accountRef && current && !creating" :disabled="running" type="primary" @click="creating = true">写一封新信</a-button>
    </header>
    <p v-if="readerContextError" class="message error" role="alert">{{ readerContextError }}</p>
    <p v-else-if="!readerContextLoaded" role="status">正在读取微信账号…</p>
    <p v-else-if="!accountRef">请在 <RouterLink to="/setup">账号与读取</RouterLink> 选择可读取的微信账号。</p>
    <template v-else>
      <div class="account-summary line">
        <span>当前读取账号 <strong>{{ accountName }}</strong></span>
        <label v-if="tasks.length" class="line">写信记录
          <select :value="creating ? '' : active" @change="active = ($event.target as HTMLSelectElement).value; creating = !active">
            <option v-if="creating" value="">新的一封</option>
            <option v-for="item in tasks" :key="item.id" :value="item.id">
              {{ item.year }} 年 · {{ item.localFallback ? '旧版来信' : letterStatus[item.status] }} · {{ dateTime(item.startedAt) }}
            </option>
          </select>
        </label>
      </div>
      <p v-if="selectedReaderAccount?.current_login === false" class="message warning" role="status">
        电脑微信当前登录状态与读取账号可能不一致。请登录 {{ accountName }}，再到 <RouterLink to="/setup">账号与读取</RouterLink> 核对后继续。
      </p>
      <p v-if="notice" class="message error" role="alert">{{ notice }} <button class="link" @click="refresh()">重试</button></p>
      <LetterReading v-if="!creating && current" :key="accountRef + current.id" :account-ref="accountRef" :task="current" @refresh="refresh()" />
      <p v-else-if="!creating && listing" role="status">正在读取写信记录…</p>
      <LetterScope v-else-if="!notice" :key="accountRef" :account-ref="accountRef" :busy="running" @created="created" />
    </template>
  </main>
</template>

<style scoped>
.letters { container-type: inline-size; max-width: 1250px; overflow-wrap: anywhere; }
.line { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; }
.account-summary { color: var(--console-muted); margin: 0 0 16px; justify-content: space-between; gap: 10px 20px; }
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
