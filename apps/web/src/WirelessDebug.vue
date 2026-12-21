<script setup lang="ts">
import TroubleshootingLink from './TroubleshootingLink.vue'
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { api, type WirelessStatus } from './api'
import type { DevicesResponse } from './types'

type Method = 'qr' | 'pair' | 'connect'
const methods: { value: Method; label: string }[] = [
  { value: 'qr', label: '扫码配对' }, { value: 'pair', label: '配对码' }, { value: 'connect', label: '直接连接' },
]
const method = ref<Method>('qr')
const pairAddress = ref(''), code = ref(''), connectAddress = ref('')
const inventory = ref<DevicesResponse>()
const pairedDevice = ref<WirelessStatus['device']>(null)
const deviceError = ref(''), actionError = ref(''), notice = ref('')
const busy = ref<'pair' | 'connect' | 'restart' | null>(null)
const checking = ref(false), restartOpen = ref(false), restartError = ref('')
const qrImage = ref(''), qrRunning = ref(false)
let qrAbort: AbortController | undefined
let alive = true, checkVersion = 0
const ready = computed(() => inventory.value?.devices.filter(device => device.state === 'device').length ?? 0)
const stateLabels: Record<string, string> = { device: '已连接', offline: '离线', unauthorized: '待授权' }
const statusLabel = computed(() => {
  if (checking.value && !inventory.value) return '正在检测设备'
  if (deviceError.value || !inventory.value) return '设备状态待确认'
  if (!inventory.value.adb) return '找不到 ADB'
  if (ready.value > 1) return '已连接多台设备'
  if (ready.value === 1) return '设备已连接'
  if (inventory.value.devices.some(device => device.state === 'unauthorized')) return '等待手机授权'
  return '设备未连接'
})
const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause)

async function checkDevices() {
  const version = ++checkVersion
  checking.value = true
  deviceError.value = ''
  try {
    const result = await api.devices()
    if (alive && version === checkVersion) inventory.value = result
  } catch (cause) {
    if (alive && version === checkVersion) {
      inventory.value = undefined
      deviceError.value = errorText(cause)
    }
  } finally {
    if (alive && version === checkVersion) checking.value = false
  }
}
function stopQr() {
  qrAbort?.abort()
  qrAbort = undefined
  qrRunning.value = false
  qrImage.value = ''
}
function changeMethod(next: Method) {
  if (busy.value || next === method.value) return
  stopQr()
  method.value = next
  code.value = ''
  actionError.value = notice.value = ''
}
function complete(result: WirelessStatus, pairing: boolean) {
  pairedDevice.value = result.device
  if (result.device) notice.value = '手机已通过无线调试连接。'
  else if (pairing) { method.value = 'connect'; notice.value = '配对成功。请填写无线调试主页面的连接地址。' }
  else notice.value = 'ADB 已接受连接请求。稍后可刷新设备状态。'
  void checkDevices()
}
async function showQr() {
  if (busy.value || qrRunning.value) return
  const controller = new AbortController()
  qrAbort = controller
  qrRunning.value = true
  actionError.value = notice.value = ''
  try {
    const qr = await api.createWirelessQr()
    if (controller.signal.aborted) return
    qrImage.value = qr.image
    const deadline = Date.now() + qr.expires_in * 1000
    while (!controller.signal.aborted && Date.now() < deadline) {
      const result = await api.pollWirelessQr(qr.id, controller.signal)
      if (controller.signal.aborted) return
      if (result.status === 'paired') { complete(result, true); return }
      await new Promise(resolve => window.setTimeout(resolve, 1500))
    }
    if (!controller.signal.aborted) notice.value = '二维码已过期，可以重新生成。'
  } catch (cause) {
    if (!controller.signal.aborted) actionError.value = cause instanceof DOMException && cause.name === 'TimeoutError'
      ? '后端响应超时，请重试生成二维码。' : errorText(cause)
  } finally {
    if (qrAbort === controller) stopQr()
  }
}
async function run(action: 'pair' | 'connect') {
  if (busy.value || qrRunning.value) return
  busy.value = action
  actionError.value = notice.value = ''
  try {
    const request = action === 'pair' ? api.pairWireless(pairAddress.value, code.value) : api.connectWireless(connectAddress.value)
    if (action === 'pair') code.value = ''
    const result = await request
    if (alive) complete(result, action === 'pair')
  } catch (cause) { if (alive) actionError.value = errorText(cause) }
  finally { if (alive) busy.value = null }
}
async function restart() {
  if (!restartOpen.value || busy.value || qrRunning.value) return
  busy.value = 'restart'
  restartError.value = ''
  try {
    await api.restartAdb()
    if (!alive) return
    restartOpen.value = false
    notice.value = 'ADB 已重启。'
    actionError.value = ''
    pairedDevice.value = null
    await checkDevices()
  } catch (cause) { if (alive) restartError.value = errorText(cause) }
  finally { if (alive) busy.value = null }
}
onMounted(() => { void checkDevices() })
onUnmounted(() => { alive = false; stopQr() })
</script>

<template>
  <main class="console-page device-page">
    <header class="console-page-heading">
      <div><h1>设备连接</h1><p>管理本机用于发送微信消息的 Android 手机。</p></div>
    </header>
    <div class="device-columns">
      <section class="console-panel device-state">
        <div class="inventory-head">
          <h2>当前设备</h2>
          <a-button size="small" :loading="checking" :disabled="!!busy" @click="checkDevices">刷新设备状态</a-button>
        </div>
        <p class="state" :class="{ ready: ready === 1, attention: ready > 1 }" role="status">{{ statusLabel }}</p>
        <a-alert v-if="deviceError" type="error" role="alert">
          {{ deviceError }} <a-button type="text" size="small" @click="checkDevices">重试</a-button>
          <TroubleshootingLink area="device-connection" :detail="deviceError" />
        </a-alert>
        <template v-if="inventory">
          <p v-if="inventory.hint" class="section-intro">{{ inventory.hint }}</p>
          <p v-else-if="ready > 1" class="section-intro">请仅保留一台发送手机的连接。使用无线连接时可拔掉 USB 数据线。</p>
          <p v-else-if="!ready && inventory.devices.some(device => device.state === 'unauthorized')" class="section-intro">解锁手机，允许这台电脑调试后刷新设备状态。</p>
          <p v-else-if="!ready" class="section-intro">可以通过 USB 或无线调试连接发送手机。</p>
          <ul v-if="inventory.devices.length" class="devices">
            <li v-for="item in inventory.devices" :key="item.serial"><span><strong>{{ item.model || (pairedDevice?.serial === item.serial && pairedDevice.model) || 'Android 设备' }}</strong><small>{{ item.serial }}</small></span><span>{{ stateLabels[item.state] ?? item.state }}</span></li>
          </ul>
          <RouterLink v-if="ready === 1" to="/sender">前往发送调试 →</RouterLink>
        </template>
      </section>
      <section class="console-panel wireless-panel">
        <h2>无线连接</h2>
        <p class="section-intro">让手机与电脑连接同一 Wi-Fi，在手机的「开发者选项」中打开「无线调试」。</p>
        <div class="method-picker" role="group" aria-label="无线连接方式">
          <button v-for="item in methods" :key="item.value" type="button" :aria-pressed="method === item.value"
            :disabled="!!busy" @click="changeMethod(item.value)">{{ item.label }}</button>
        </div>
        <a-alert v-if="actionError" type="error" role="alert">
          {{ actionError }}
          <TroubleshootingLink area="device-connection" :detail="actionError" />
        </a-alert>
        <a-alert v-if="notice" type="info" role="status">{{ notice }}</a-alert>
        <div v-if="method === 'qr'" class="method-content">
          <h3>使用二维码配对</h3>
          <p>在手机的「无线调试」中点「使用二维码配对设备」，扫描电脑上的配对码。</p>
          <div v-if="qrImage" class="qr-frame"><img :src="qrImage" alt="ADB 无线调试配对二维码" width="224" height="224" /></div>
          <p v-if="qrRunning" role="status">{{ qrImage ? '等待手机扫码，二维码有效期为 2 分钟。' : '正在生成配对二维码…' }}</p>
          <a-button v-if="!qrRunning" type="primary" :disabled="!!busy" @click="showQr">生成配对二维码</a-button>
          <a-button v-else @click="stopQr">取消等待</a-button>
        </div>
        <form v-else-if="method === 'pair'" class="method-content" @submit.prevent="run('pair')">
          <h3>输入手机配对码</h3>
          <p>点「使用配对码配对设备」，保持弹窗打开，填写弹窗中的配对地址和六位数字。</p>
          <label>配对地址<input v-model.trim="pairAddress" spellcheck="false" required placeholder="192.168.1.10:37123" :disabled="!!busy" /></label>
          <label>六位配对码<input v-model.trim="code" type="password" inputmode="numeric" autocomplete="off"
            maxlength="6" pattern="[0-9]{6}" required :disabled="!!busy" /></label>
          <a-button html-type="submit" type="primary" :loading="busy === 'pair'" :disabled="!!busy || !pairAddress || code.length !== 6">配对手机</a-button>
        </form>
        <form v-else class="method-content" @submit.prevent="run('connect')">
          <h3>连接已配对的手机</h3>
          <p>在手机「无线调试」主页面找到「IP 地址和端口」，填入当前的连接地址。</p>
          <label>连接地址<input v-model.trim="connectAddress" spellcheck="false" required placeholder="192.168.1.10:41234" :disabled="!!busy" /></label>
          <a-button html-type="submit" type="primary" :loading="busy === 'connect'" :disabled="!!busy || !connectAddress">连接手机</a-button>
        </form>
      </section>
      <section class="console-panel support">
        <h2>连接诊断</h2>
        <details><summary>通过 USB 连接</summary><p>在手机开发者选项中开启 USB 调试，使用支持数据传输的线缆连接电脑，解锁并允许此电脑调试，然后刷新设备状态。</p></details>
        <details><summary>配对成功但未发现设备</summary><p>确认两端仍在同一局域网，再使用无线调试主页面上的连接端口。手机重连网络后端口可能变化。</p></details>
        <details><summary>ADB 服务</summary><p v-if="inventory?.adb">当前路径 <code>{{ inventory.adb }}</code></p><p>重启 ADB 会暂时断开当前设备连接。</p>
          <a-button size="small" :disabled="!!busy || qrRunning" @click="restartError = ''; restartOpen = true">重启 ADB</a-button></details>
      </section>
    </div>
    <a-modal :visible="restartOpen" title="重启 ADB 服务" ok-text="确认重启" :ok-loading="busy === 'restart'"
      :closable="!busy" :mask-closable="!busy" :esc-to-close="!busy" :ok-button-props="{ status: 'danger' }" @ok="restart" @cancel="!busy && (restartOpen = false)">
      <p>重启会暂时断开正在使用的设备调试连接。无线设备可能需要重新连接。</p>
      <a-alert v-if="restartError" type="error">
        {{ restartError }}
        <TroubleshootingLink area="device-connection" :detail="restartError" />
      </a-alert>
    </a-modal>
  </main>
</template>

<style scoped>
.device-columns { display: grid; align-items: start; grid-template-columns: minmax(0, 1.5fr) minmax(245px, .8fr); gap: 16px; }
.device-state { grid-column: 1 / -1; }
.inventory-head { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
.device-page h2, .device-page h3 { margin: 0; }
.device-page h3 { font-size: 15px; }
.device-page .section-intro, .method-content p, .support p { color: var(--console-muted); margin: 6px 0; line-height: 1.65; }
.method-picker {
  display: inline-flex;
  max-width: 100%;
  gap: 3px;
  margin: 20px 0 12px;
  padding: 3px;
  background: var(--console-canvas);
  border-radius: 8px;
}
.method-picker button {
  flex: 1 1 auto;
  border: 0;
  white-space: nowrap;
  padding: 5px 12px;
  font-size: 13px;
  border-radius: 6px;
  color: var(--console-muted);
  background: transparent;
}
.method-picker button[aria-pressed=true] {
  color: var(--console-accent);
  background: white;
  box-shadow: 0 1px 4px #19233219;
  font-weight: 600;
}
.method-content { display: grid; justify-items: start; gap: 12px; padding-top: 12px; }
.method-content p { margin: 0; }
.method-content label { display: block; color: var(--console-ink); width: min(100%, 360px); font-size: 13px; }
.method-content label input { margin-top: 5px; font-size: 14px; }
.qr-frame { padding: 9px; border: 1px solid var(--console-border); border-radius: 10px; max-width: 100%; }
.qr-frame img { display: block; width: min(224px, 100%); height: auto; }
.state { display: inline-flex; align-items: center; gap: 8px; font-size: 14px; font-weight: 600; margin: 14px 0 0; color: var(--console-ink); }
.state::before { content: ''; width: 8px; height: 8px; background: var(--console-muted); border-radius: 50%; }
.state.ready::before { background: var(--console-accent); }
.state.attention::before { background: #be7d20; }
.device-state a { display: inline-block; margin-top: 12px; }
.devices { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr)); gap: 8px; padding: 0; list-style: none; margin: 12px 0 0; }
.devices li {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  align-items: center;
  border: 1px solid var(--console-border);
  border-radius: 8px;
  background: var(--console-canvas);
  padding: 10px 12px;
  font-size: 13px;
}
.devices small { display: block; color: var(--console-muted); overflow-wrap: anywhere; }
.devices li > span:first-child { min-width: 0; overflow-wrap: anywhere; }
.devices li > span:last-child { white-space: nowrap; color: var(--console-muted); }
.support details { border-top: 1px solid var(--console-border); margin-top: 10px; padding-top: 10px; }
.support details:first-of-type { margin-top: 14px; }
.support summary { cursor: pointer; font-weight: 500; }
.support p { font-size: 13px; overflow-wrap: anywhere; }

@media (max-width: 840px) {
  .device-columns { grid-template-columns: minmax(0, 1fr); }
}

@media (max-width: 450px) {
  .method-picker { display: flex; }
  .method-picker button { padding-inline: 6px; }
}
</style>
