<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { requestDshService, watchDshService, type DshServiceState } from './dshService'

const state = ref<DshServiceState>()
const pending = ref<'status' | 'stop'>()
const error = ref('')
const busy = computed(() => pending.value !== undefined || state.value?.status === 'stopping')
const statusLabel = computed(() => pending.value === 'stop' || state.value?.status === 'stopping'
  ? '正在停止' : state.value?.status === 'running' ? '运行中' : error.value ? '状态待确认' : '正在确认')
let replyTimer: number | undefined
let unwatch: (() => void) | undefined

function send(action: 'status' | 'stop') {
  pending.value = action
  error.value = ''
  requestDshService(action)
  replyTimer = window.setTimeout(() => {
    pending.value = undefined
    error.value = '暂时未收到 DSH 服务状态，请刷新状态后再试。'
  }, 5000)
}

onMounted(() => {
  unwatch = watchDshService(next => {
    window.clearTimeout(replyTimer)
    state.value = next
    pending.value = undefined
    error.value = next.error ?? ''
  })
  send('status')
})

onUnmounted(() => {
  window.clearTimeout(replyTimer)
  unwatch?.()
})
</script>

<template>
  <main class="page service-page">
    <header class="console-page-heading"><h1>服务控制</h1></header>
    <section class="console-panel" aria-label="本机服务">
      <p class="service-status" role="status"><span :class="{ online: state?.status === 'running' && pending !== 'stop' }" aria-hidden="true"></span>{{ statusLabel }}</p>
      <dl v-if="state" class="service-details">
        <div><dt>监听端口</dt><dd>{{ state.requestedPort || '自动分配' }}</dd></div>
        <div><dt>本机地址</dt><dd>{{ state.url }}</dd></div>
      </dl>
      <p v-if="error" class="message error" role="alert">{{ error }}</p>
      <div class="service-actions">
        <a-button v-if="error || !state" :loading="pending === 'status'" :disabled="pending === 'stop'" @click="send('status')">刷新状态</a-button>
        <a-button type="primary" status="danger" :disabled="busy || !state" @click="send('stop')">停止服务</a-button>
      </div>
    </section>
  </main>
</template>

<style scoped>
.service-page { max-width: 920px; }
.service-status { display: flex; align-items: center; gap: 8px; margin: 0; font-weight: 650; }
.service-status span { width: 9px; height: 9px; border-radius: 50%; background: #88978e; }
.service-status span.online { background: var(--console-accent); }
.service-details { display: grid; gap: 10px; margin: 18px 0; }
.service-details div { display: grid; grid-template-columns: 5em 1fr; gap: 10px; }
.service-details dt { color: var(--console-muted); }
.service-details dd { min-width: 0; margin: 0; overflow-wrap: anywhere; }
.service-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 18px; }
</style>
