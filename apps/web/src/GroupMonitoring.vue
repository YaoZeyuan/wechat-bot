<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate } from 'vue-router'
import { Message, Modal } from '@arco-design/web-vue'
import { api } from './api'
import TroubleshootingLink from './TroubleshootingLink.vue'

const props = withDefaults(defineProps<{ controls?: boolean; enabledCount?: number }>(), { controls: false, enabledCount: 0 })
const emit = defineEmits<{ status: [Awaited<ReturnType<typeof api.readerStatus>> | undefined] }>()
const status = ref<Awaited<ReturnType<typeof api.readerStatus>>>()
const device = ref<boolean | null>(null)
const statusError = ref('')
const actionError = ref('')
const notice = ref('')
const busy = ref(false)
const refreshing = ref(false)
const interval = ref<number | ''>(5)
const confirmedInterval = ref<number>()
let timer: number | undefined
let disposed = false
let version = 0
let leavePrompt: Promise<boolean> | undefined
const intervalDirty = computed(() => confirmedInterval.value !== undefined && interval.value !== confirmedInterval.value)
const state = computed(() => {
  if (statusError.value) return { label: '状态暂不可确认', tone: 'warning', detail: '暂时无法连接服务，请重新读取状态。' }
  if (!status.value) return { label: '正在读取状态', tone: 'neutral', detail: '正在确认后台监听与发送设备。' }
  if (!status.value.enabled) return { label: status.value.running ? '正在停止' : '监听已停止', tone: 'neutral', detail: status.value.running ? '等待当前读取结束，已生成的发送任务可能继续执行。' : '群配置仍然保留，聊天记录可以继续浏览。' }
  if (status.value.error) return { label: '读取异常', tone: 'warning', detail: status.value.error }
  if (!status.value.last_success_at) return { label: '等待本次读取', tone: 'pending', detail: '监听已开启，正在等待本次启动后的成功读取。' }
  return { label: '最近读取正常', tone: 'success', detail: status.value.running ? '正在读取新消息。' : `每 ${status.value.interval_seconds} 秒检查一次新消息。` }
})
const lastRead = computed(() => status.value?.last_success_at ? new Date(status.value.last_success_at).toLocaleString('zh-CN', { hour12: false }) : '本次尚无成功记录')

function applyStatus(value: Awaited<ReturnType<typeof api.readerStatus>> | undefined) {
  const preserveDraft = intervalDirty.value
  status.value = value
  if (value) {
    confirmedInterval.value = value.interval_seconds
    if (!preserveDraft) interval.value = value.interval_seconds
  }
  emit('status', value)
}

async function allowLeave() {
  if (!props.controls) return true
  if (busy.value) { Message.info('正在提交监听设置，请稍候。'); return false }
  if (!intervalDirty.value) return true
  if (!leavePrompt) leavePrompt = new Promise<boolean>(resolve => {
    Modal.confirm({ title: '读取间隔尚未保存', content: '离开后，本次修改的读取间隔会丢失。可以继续编辑并保存，或放弃更改。',
      okText: '放弃更改', cancelText: '继续编辑', okButtonProps: { status: 'danger' },
      onOk: () => { resolve(true) }, onCancel: () => { resolve(false) } })
  }).finally(() => { leavePrompt = undefined })
  return leavePrompt
}
onBeforeRouteLeave(allowLeave)
onBeforeRouteUpdate(allowLeave)
function beforeUnload(event: BeforeUnloadEvent) {
  if (props.controls && (intervalDirty.value || busy.value)) { event.preventDefault(); event.returnValue = '' }
}

async function refresh() {
  if (disposed || busy.value || refreshing.value) return
  refreshing.value = true
  const request = ++version
  await Promise.all([
    api.readerStatus().then(value => {
      if (disposed || request !== version || busy.value) return
      applyStatus(value)
      statusError.value = ''
    }).catch(cause => {
      if (disposed || request !== version || busy.value) return
      statusError.value = (cause as Error).message
      applyStatus(undefined)
    }),
    api.senderStatus().then(value => { if (!disposed && request === version) device.value = value.connected })
      .catch(() => { if (!disposed && request === version) device.value = null }),
  ])
  if (!disposed) refreshing.value = false
}

async function changeMonitoring(saveInterval = false) {
  if (busy.value || !status.value) return
  const seconds = interval.value
  if (saveInterval && (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 1 || seconds > 100)) {
    actionError.value = '读取间隔需为 1–100 的整数秒数。'
    return
  }
  const enabled = saveInterval ? status.value.enabled : !status.value.enabled
  busy.value = true
  version++
  actionError.value = ''
  notice.value = ''
  try {
    const next = await api.setReaderStatus(enabled, saveInterval ? Number(seconds) : undefined)
    if (disposed) return
    if (saveInterval) interval.value = next.interval_seconds
    applyStatus(next)
    statusError.value = ''
    notice.value = saveInterval ? '读取间隔已保存。' : enabled ? '监听已开启，等待新的读取结果。' : '已停止后续监听；已生成的发送任务可能继续执行。'
  } catch (cause) {
    if (!disposed) actionError.value = (cause as Error).message
  } finally {
    if (!disposed) busy.value = false
  }
}

function onVisibility() { if (!document.hidden) void refresh() }
onMounted(() => {
  void refresh()
  timer = window.setInterval(onVisibility, 5000)
  document.addEventListener('visibilitychange', onVisibility)
  window.addEventListener('beforeunload', beforeUnload)
})
onUnmounted(() => {
  disposed = true
  version++
  window.clearInterval(timer)
  document.removeEventListener('visibilitychange', onVisibility)
  window.removeEventListener('beforeunload', beforeUnload)
})
</script>

<template>
  <section id="monitoring" class="monitor-panel" aria-labelledby="monitor-heading">
    <header class="monitor-head">
      <h2 id="monitor-heading">{{ controls ? '全局监听' : '运行条件' }}</h2>
      <div class="monitor-actions">
        <a-button size="small" :loading="refreshing" :disabled="busy" @click="refresh">刷新状态</a-button>
        <a-button v-if="controls" :type="status?.enabled ? 'secondary' : 'primary'" :loading="busy"
          :disabled="!status || (!status.enabled && (!enabledCount || status.running))" @click="changeMonitoring()">
          {{ status?.enabled ? '停止监听' : '启动监听' }}
        </a-button>
        <RouterLink v-else to="/group#monitoring">管理全局监听 →</RouterLink>
      </div>
    </header>
    <div class="monitor-grid">
      <div class="monitor-cell">
        <span class="cell-label">消息读取</span>
        <strong class="state" :class="state.tone" role="status"><i aria-hidden="true"></i>{{ state.label }}</strong>
        <p>{{ state.detail }}</p>
        <TroubleshootingLink v-if="status?.enabled && status.error" area="reader-check" :detail="status.error" />
      </div>
      <div class="monitor-cell">
        <span class="cell-label">最近成功读取</span><strong class="read-time">{{ lastRead }}</strong>
        <p v-if="controls">已启用 {{ enabledCount }} / 50 个群</p><p v-else>群开关与全局监听共同决定是否处理消息。</p>
      </div>
      <div class="monitor-cell">
        <span class="cell-label">发送设备</span>
        <strong class="state" :class="device === true ? 'neutral' : 'warning'"><i aria-hidden="true"></i>{{ device === true ? '设备已连接' : device === false ? '设备未连接' : '设备状态待确认' }}</strong>
        <p>连接状态不代表已验证发送。<RouterLink to="/sender">查看发送诊断 →</RouterLink></p>
      </div>
    </div>
    <p v-if="statusError" class="status-error" role="alert">{{ statusError }}
      <TroubleshootingLink area="reader-check" :detail="statusError" />
    </p>
    <a-alert v-if="actionError" type="error">{{ actionError }}</a-alert>
    <p v-if="notice" class="action-notice" role="status">{{ notice }}</p>
    <template v-if="controls">
      <div class="monitor-foot">
        <p v-if="!enabledCount">先添加一个群，完成配置并启用，再启动监听。</p>
        <p v-else>启动后会处理所有已启用的群。恢复监听会继续处理暂停期间的新消息，可能产生回复。</p>
        <details class="interval-settings">
          <summary>读取间隔</summary>
          <form @submit.prevent="changeMonitoring(true)">
            <label for="poll-interval">每轮结束后等待</label>
            <input id="poll-interval" v-model.number="interval" type="number" min="1" max="100" required :disabled="!status || busy" />
            <span>秒</span><a-button size="small" html-type="submit" :disabled="!intervalDirty || busy || !status">保存</a-button>
          </form>
          <p v-if="intervalDirty" class="interval-unsaved" role="status">读取间隔尚未保存</p>
        </details>
      </div>
    </template>
  </section>
</template>

<style scoped>
.monitor-panel { container-type: inline-size; min-width: 0; border: 1px solid var(--console-border); border-radius: 12px; background: #fff; overflow: hidden; scroll-margin-top: calc(var(--workspace-header-height, 0px) + 12px); }
.monitor-head { display: flex; align-items: center; flex-wrap: wrap; justify-content: space-between; gap: 10px; padding: 16px 20px; }
h2 { margin: 0; font-size: 17px; }
.monitor-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.monitor-grid { display: grid; grid-template-columns: 1.15fr 1fr 1fr; padding: 0 20px 16px; }
.monitor-cell { min-width: 0; padding: 0 20px; border-left: 1px solid var(--console-border); }
.monitor-cell:first-child { padding-left: 0; border: 0; }
.monitor-cell:last-child { padding-right: 0; }
.cell-label { display: block; font-size: 12px; color: var(--console-muted, #687386); margin-bottom: 10px; }
.state { display: inline-flex; align-items: center; gap: 7px; font-size: 14px; font-weight: 600; }
.state i { width: 7px; height: 7px; border-radius: 50%; background: currentColor; flex-shrink: 0; }
.neutral { color: var(--console-muted); }.pending,.success { color: var(--console-accent); }.warning { color: #885711; }
.read-time { font-size: 13px; font-weight: 600; }
.monitor-cell p { margin: 8px 0 0; color: var(--console-muted, #687386); font-size: 12px; line-height: 1.7; overflow-wrap: anywhere; }
.monitor-foot { padding: 12px 20px; background: var(--console-canvas); border-top: 1px solid var(--console-border); display: flex; align-items: start; justify-content: space-between; gap: 14px; }
.monitor-foot p { font-size: 12px; color: var(--console-muted, #687386); margin: 0; max-width: 720px; }
.interval-settings { flex-shrink: 0; font-size: 12px; }
.interval-settings summary { cursor: pointer; color: var(--console-accent); padding: 1px 0; }
.interval-settings form { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; margin-top: 10px; }
.interval-settings input { width: 64px; margin: 0; padding: 4px 6px; }
.status-error,.action-notice { margin: 0 24px 16px; font-size: 13px; overflow-wrap: anywhere; }.status-error { color: #a32d2d; }.action-notice { color: #35634d; }
@container (max-width: 575px) {
  .monitor-grid { grid-template-columns: 1fr; gap: 12px; }
  .monitor-cell { display: grid; grid-template-columns: minmax(80px, auto) 1fr; align-items: baseline; gap: 4px 8px; padding: 0; border-left: 0; }
  .monitor-cell + .monitor-cell { border-top: 1px solid var(--console-border); padding-top: 12px; }
  .cell-label { margin: 0; }
  .monitor-cell p, .monitor-cell > a { grid-column: 1 / -1; margin-top: 0; }
  .monitor-foot { flex-wrap: wrap; gap: 8px; }
  .monitor-grid, .monitor-head, .monitor-foot { padding-inline: 16px; }
}
</style>
