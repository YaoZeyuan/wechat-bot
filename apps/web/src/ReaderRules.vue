<script setup lang="ts">
import { Switch as ASwitch, Card as ACard, Modal, Message } from '@arco-design/web-vue'
import OrderAdmins from './OrderAdmins.vue'
import PluginSettings from './PluginSettings.vue'
import AiChatSettings from './AiChatSettings.vue'
import SummaryPreview from './SummaryPreview.vue'
import RobotAccount from './RobotAccount.vue'
import GlobalAiConfig from './GlobalAiConfig.vue'
import GroupMonitoring from './GroupMonitoring.vue'
import WorkspaceUserPlugins from './WorkspaceUserPlugins.vue'
import TroubleshootingLink from './TroubleshootingLink.vue'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute } from 'vue-router'
import { api, type GroupPlugin, type MonitoredGroup } from './api'

const route = useRoute()
const isGroupPage = computed(() => route.path === '/group')
const groupId = computed(() => typeof route.query.group === 'string' ? route.query.group : '')
const historyLink = computed(() => {
  const back = route.query.returnTo
  return typeof back === 'string' && /^\/history(?:[?#]|$)/.test(back) ? back : { path: '/history', query: { session: groupId.value } }
})
const busy = ref(false)
const loading = ref(false)
const error = ref('')
const notice = ref('')
const monitored = ref<MonitoredGroup[]>([])
const currentGroup = computed(() => monitored.value.find(group => group.group_id === groupId.value))
const groupName = computed(() => currentGroup.value?.remark || currentGroup.value?.original_name || currentGroup.value?.name || '群机器人')
const enabledCount = computed(() => monitored.value.filter(group => group.enabled).length)
const monitoring = ref<Awaited<ReturnType<typeof api.readerStatus>>>()
const switching = ref(false)
const activePlugin = ref('')
const plugins = ref<GroupPlugin[]>([])
const pluginError = ref('')
const pluginsLoading = ref(false)
const detailPlugin = computed(() => plugins.value.find(plugin => plugin.id === activePlugin.value))
const dirtyForms = ref<Record<string, boolean>>({})
const busyForms = ref<Record<string, boolean>>({})
const hasDirtyForm = computed(() => Object.values(dirtyForms.value).some(Boolean))
const hasBusyForm = computed(() => Object.values(busyForms.value).some(Boolean))
let disposed = false
let loadVersion = 0
let pluginVersion = 0
let leavePrompt: Promise<boolean> | undefined
const sections = computed(() => {
  const result = new Map<string, GroupPlugin[]>()
  const sorted = [...plugins.value].sort((a, b) => (b.order ?? 0) - (a.order ?? 0) || a.name.localeCompare(b.name, 'zh-CN'))
  for (const plugin of sorted) {
    const name = plugin.group || '其他'
    if (!result.has(name)) result.set(name, [])
    result.get(name)!.push(plugin)
  }
  return result
})

async function allowLeave() {
  if (hasBusyForm.value) { Message.info('正在保存或生成结果，请稍候。'); return false }
  if (!hasDirtyForm.value) return true
  if (!leavePrompt) leavePrompt = new Promise<boolean>(resolve => {
    Modal.confirm({ title: '还有未保存的更改', content: '离开后，本次尚未保存的参数会丢失。你可以继续编辑并保存，或放弃更改。',
      okText: '放弃更改', cancelText: '继续编辑', okButtonProps: { status: 'danger' },
      onOk: () => { resolve(true) }, onCancel: () => { resolve(false) } })
  }).finally(() => { leavePrompt = undefined })
  return leavePrompt
}
async function closePlugin() { if (await allowLeave()) activePlugin.value = '' }
onBeforeRouteLeave(allowLeave)
onBeforeRouteUpdate((to, from) => to.query.group !== from.query.group || to.query.plugin !== from.query.plugin ? allowLeave() : true)
function beforeUnload(event: BeforeUnloadEvent) {
  if (hasDirtyForm.value || hasBusyForm.value) { event.preventDefault(); event.returnValue = '' }
}
function updatePlugin(updated: GroupPlugin) { plugins.value = plugins.value.map(item => item.id === updated.id ? updated : item) }
async function loadPlugins(id: string) {
  const request = ++pluginVersion
  pluginsLoading.value = true
  pluginError.value = ''
  try {
    const result = await api.groupPlugins(id)
    if (!disposed && request === pluginVersion) plugins.value = result
  } catch (cause) {
    if (!disposed && request === pluginVersion) pluginError.value = (cause as Error).message
  } finally { if (!disposed && request === pluginVersion) pluginsLoading.value = false }
}
async function load() {
  if (!isGroupPage.value) return
  const request = ++loadVersion
  loading.value = true
  error.value = ''
  try {
    const result = await api.monitoredGroups()
    if (!disposed && request === loadVersion) monitored.value = result
  } catch (cause) {
    if (!disposed && request === loadVersion) error.value = (cause as Error).message
  } finally { if (!disposed && request === loadVersion) loading.value = false }
}
watch(groupId, () => {
  notice.value = ''
  monitored.value = []
  void load()
}, { immediate: true })
watch(() => route.query.plugin, id => { activePlugin.value = typeof id === 'string' ? id : '' })
watch(() => currentGroup.value?.group_id, id => {
  pluginVersion++
  plugins.value = []
  pluginError.value = ''
  dirtyForms.value = {}
  busyForms.value = {}
  activePlugin.value = typeof route.query.plugin === 'string' ? route.query.plugin : ''
  if (id) void loadPlugins(id)
})
async function togglePlugin(plugin: GroupPlugin, enabled: boolean) {
  if (switching.value) return
  const id = groupId.value
  switching.value = true
  pluginError.value = ''
  try {
    const updated = await api.saveGroupPlugin(id, plugin.id, enabled)
    if (!disposed && groupId.value === id) updatePlugin(updated)
  } catch (cause) {
    if (!disposed && groupId.value === id) pluginError.value = (cause as Error).message
  } finally { if (!disposed) switching.value = false }
}
async function toggleGroup() {
  const group = currentGroup.value
  if (!group || busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    const saved = await api.saveMonitoredGroup({ group_id: group.group_id, name: group.name, enabled: !group.enabled })
    if (disposed || groupId.value !== group.group_id) return
    monitored.value = monitored.value.map(item => item.group_id === saved.group_id ? { ...item, enabled: saved.enabled } : item)
    notice.value = saved.enabled
      ? monitoring.value?.enabled === true ? '本群已启用，将参与全局监听。'
        : monitoring.value?.enabled === false ? '本群已启用；全局监听尚未启动。'
          : '本群已启用；全局监听状态暂不可确认，请刷新运行状态。'
      : '本群已暂停，配置保留。已生成的发送任务可能继续执行。'
  } catch (cause) {
    if (!disposed && groupId.value === group.group_id) error.value = (cause as Error).message
  } finally { if (!disposed) busy.value = false }
}
onMounted(() => window.addEventListener('beforeunload', beforeUnload))
onUnmounted(() => { disposed = true; loadVersion++; pluginVersion++; window.removeEventListener('beforeunload', beforeUnload) })
</script>

<template>
  <main :class="isGroupPage ? 'page rules-page' : 'console-page global-rules'">
    <template v-if="!isGroupPage">
      <header class="console-page-heading"><div><h1>全局配置</h1><p>机器人身份和模型连接独立保存，供本机各群共用。</p></div><RouterLink to="/group">管理群与监听 →</RouterLink></header>
      <div class="settings-sections">
        <RobotAccount @dirty="dirtyForms.robot = $event" @busy="busyForms.robot = $event" />
        <GlobalAiConfig @dirty="dirtyForms.ai = $event" @busy="busyForms.ai = $event" />
      </div>
    </template>
    <template v-else>
      <RouterLink class="back-link" to="/group">← 返回群机器人</RouterLink>
      <header class="group-heading"><div class="group-title"><span class="group-avatar" aria-hidden="true">{{ groupName.slice(0, 1) }}</span><div><span class="section-label">群机器人配置</span><h1>{{ groupName }}</h1></div></div><RouterLink v-if="currentGroup" class="history-link" :to="historyLink">查看聊天记录 →</RouterLink></header>
      <a-alert v-if="error" type="error">{{ error }} <a-button type="text" :disabled="loading" @click="load">重试</a-button>
        <TroubleshootingLink area="group-config" :detail="error" :session-id="groupId" />
      </a-alert>
      <a-alert v-if="notice" type="success">{{ notice }}</a-alert>
      <div v-if="loading && !currentGroup" class="loading-panel" role="status">正在读取群配置…</div>
      <template v-else-if="currentGroup">
        <section class="group-state-panel">
          <div><span class="group-state" :class="{ enabled: currentGroup.enabled }"><i aria-hidden="true"></i>{{ currentGroup.enabled ? '本群已启用' : '本群已暂停' }}</span><p>{{ currentGroup.enabled ? '本群会在全局监听开启时处理新消息。' : '先查看下方插件配置，准备好后再启用。' }}</p></div>
          <a-button :type="currentGroup.enabled ? 'secondary' : 'primary'" :loading="busy" :disabled="!currentGroup.enabled && enabledCount >= 50" @click="toggleGroup">{{ currentGroup.enabled ? '暂停此群' : '启用此群' }}</a-button>
          <p v-if="!currentGroup.enabled && enabledCount >= 50" class="limit-notice">已启用 50 个群，请先在群列表中暂停其他群。</p>
          <p v-else-if="!currentGroup.enabled && monitoring?.enabled" class="limit-notice">全局监听已开启，启用本群后会按当前插件配置处理消息。</p>
        </section>
        <GroupMonitoring @status="monitoring = $event" />
        <WorkspaceUserPlugins :key="groupId" :group-id="groupId" />
        <section class="plugins-section" aria-labelledby="plugins-heading">
          <header class="plugins-heading"><div><h2 id="plugins-heading">本群插件</h2><p>插件开关和参数仅作用于本群。全局停用会覆盖本群开关。</p></div><RouterLink to="/plugins">管理全局插件 →</RouterLink></header>
          <a-alert v-if="pluginError" type="error">{{ pluginError }} <a-button type="text" :disabled="pluginsLoading" @click="loadPlugins(groupId)">重试</a-button>
            <TroubleshootingLink area="group-config" :detail="pluginError" :session-id="groupId" />
          </a-alert>
          <p v-if="pluginsLoading && !plugins.length" class="muted" role="status">正在读取插件…</p>
          <section v-for="[name, items] in sections" :key="name" class="plugin-category"><h3>{{ name }} <span>{{ items.length }}</span></h3><div class="plugin-cards">
            <a-card v-for="plugin in items" :key="plugin.id" class="plugin-card" :bordered="false">
              <div class="plugin-card-head"><strong>{{ plugin.name }}</strong><a-switch :model-value="plugin.enabled" :disabled="switching || plugin.global_enabled === false" :aria-label="plugin.name + '本群开关'" @change="value => togglePlugin(plugin, value === true)" /></div>
              <p>{{ plugin.description }}</p>
              <div class="plugin-card-foot"><span :class="plugin.global_enabled === false ? 'plugin-warning' : plugin.enabled ? 'plugin-enabled' : 'muted'">{{ plugin.global_enabled === false ? '全局已停用' : plugin.enabled ? '本群已开启' : '本群未开启' }}</span><a-button size="small" @click="activePlugin = plugin.id">配置</a-button></div>
            </a-card>
          </div></section>
        </section>
        <details class="group-diagnostics"><summary>群信息与配置说明</summary><dl><dt>群 ID</dt><dd>{{ currentGroup.group_id }}</dd><dt>微信原群名</dt><dd>{{ currentGroup.original_name || currentGroup.name }}</dd></dl><p>群及插件配置由本机共享，不随读取账号切换而自动隔离。切换账号后，请核对群和机器人身份。</p><RouterLink to="/rules">全局配置</RouterLink><RouterLink to="/sender-history">查看发送记录</RouterLink></details>
        <a-modal :visible="!!detailPlugin" :title="detailPlugin?.name" :footer="false" :mask-closable="false" :closable="!hasBusyForm" :esc-to-close="!hasBusyForm" :width="detailPlugin?.id === 'chat_trial' ? 'min(1040px, 95vw)' : 'min(720px, 94vw)'" @cancel="closePlugin">
          <template v-if="detailPlugin"><p class="plugin-scope">当前群：<strong>{{ groupName }}</strong></p><p class="muted">{{ detailPlugin.description }}</p><a-alert v-if="detailPlugin.global_enabled === false" type="warning">此插件已被全局停用，保存本群配置不会启动它。</a-alert>
            <template v-if="detailPlugin.id === 'agent_dialogue'">
              <p>使用 DSH 默认模型。启用本群和自由对话插件，启动全局监听后，群友可直接 @ 已配置的机器人账号提问。</p>
              <p>试发前，在<RouterLink to="/rules">全局配置</RouterLink>核对机器人账号，在<RouterLink to="/sender">发送调试</RouterLink>验证发送手机。开启「默认使用演练模式」时，自动回复会停在发送前。</p>
              <RouterLink to="/sender-history">查看发送记录 →</RouterLink>
            </template>
            <PluginSettings v-if="detailPlugin.fields?.length" :key="groupId + ':' + detailPlugin.id" :plugin="detailPlugin" :group-id="groupId" @saved="updatePlugin" @dirty="dirtyForms.parameters = $event" @busy="busyForms.parameters = $event" />
            <OrderAdmins v-if="detailPlugin.id === 'group_order'" :key="groupId" :group-id="groupId" :plugin="detailPlugin" @saved="updatePlugin" @dirty="dirtyForms.admins = $event" @busy="busyForms.admins = $event" />
            <AiChatSettings v-if="detailPlugin.id === 'ai_chat'" :key="groupId" :group-id="groupId" @dirty="dirtyForms.routes = $event" @busy="busyForms.routes = $event" />
            <SummaryPreview v-if="detailPlugin.id === 'chat_summary'" :group-id="groupId" />
            <p v-if="hasDirtyForm" class="unsaved-note" role="status">有未保存的更改，请保存后再离开。</p>
          </template>
        </a-modal>
      </template>
      <section v-else-if="!error" class="loading-panel"><h2>还没有这个群的配置</h2><p>从群列表添加群，或返回聊天记录选择目标群。</p><RouterLink to="/group">返回群列表 →</RouterLink></section>
    </template>
  </main>
</template>

<style scoped>
.settings-sections { display:grid; grid-template-columns:minmax(240px,.8fr) minmax(0,1.2fr); gap:18px; align-items:start; }
.global-rules .console-page-heading a { align-self:center; font-weight:550; }
.settings-sections :deep(.console-panel > header) { padding-bottom:14px; margin-bottom:16px; border-bottom:1px solid var(--console-border); }
.settings-sections :deep(.console-panel > header p) { margin-bottom:0; }
@media(max-width:940px) { .settings-sections { grid-template-columns:minmax(0,1fr); } }
.rules-page { display: grid; gap: 22px; }.rules-page .card { margin: 0; min-width: 0; }.page-heading p,.muted { color: var(--console-muted, #687386); }.page-heading p { margin: 8px 0 0; }.section-label { display: block; color: var(--console-muted, #687386); font-size: 11px; font-weight: 600; letter-spacing: .05em; margin-bottom: 6px; }.settings-guide { display: flex; align-items: center; justify-content: space-between; gap: 20px; padding: 22px 24px; background: #f0f4fc; border: 1px solid #dce6f8; border-radius: 12px; }.settings-guide h2 { margin: 0; font-size: 15px; }.settings-guide p { margin: 5px 0 0; color: var(--console-muted, #687386); font-size: 13px; }.settings-guide a { white-space: nowrap; font-size: 13px; }.back-link { font-size: 12px; color: var(--console-muted, #687386); justify-self: start; }.group-heading { display: flex; align-items: center; justify-content: space-between; gap: 16px; }.group-title { display: flex; align-items: center; gap: 16px; min-width: 0; }.group-title h1 { overflow-wrap: anywhere; font-size: 26px; }.group-avatar { width: 52px; height: 52px; flex: 0 0 52px; border-radius: 14px; border: 1px solid var(--console-border); color: var(--console-accent); background: var(--console-tint); display: grid; place-items: center; font-size: 22px; font-weight: 600; }.history-link { white-space: nowrap; font-size: 13px; }
.group-state-panel { padding: 22px 24px; border: 1px solid var(--console-border); background: #fff; border-radius: 14px; display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap; }.group-state { display: inline-flex; align-items: center; gap: 8px; font-size: 15px; font-weight: 600; color: #748095; }.group-state.enabled { color: #12805c; }.group-state i { width: 8px; height: 8px; border-radius: 50%; background: currentColor; }.group-state-panel p { margin: 8px 0 0; color: var(--console-muted, #687386); font-size: 13px; }.group-state-panel .limit-notice { flex-basis: 100%; border-top: 1px solid var(--console-border); padding-top: 12px; margin-top: 0; color: #956719; }
.plugins-heading { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin: 6px 0 24px; }.plugins-heading h2 { margin: 0; font-size: 19px; }.plugins-heading p { color: var(--console-muted, #687386); font-size: 13px; margin: 6px 0 0; }.plugins-heading a { white-space: nowrap; font-size: 12px; }.plugin-category + .plugin-category { margin-top: 26px; }.plugin-category h3 { margin: 0 0 12px; font-size: 13px; color: #526078; font-weight: 600; }.plugin-category h3 span { font-size: 11px; font-weight: 400; margin-left: 6px; color: #8a94a3; }.plugin-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 260px), 1fr)); gap: 14px; }.plugin-card { border: 1px solid var(--console-border); border-radius: 12px; background: #fff; }.plugin-card :deep(.arco-card-body) { padding: 20px; }.plugin-card-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }.plugin-card p { color: var(--console-muted, #687386); font-size: 13px; min-height: 3.4em; line-height: 1.7; margin: 12px 0 18px; }.plugin-card-foot { display: flex; align-items: center; justify-content: space-between; border-top: 1px solid #edf0f4; padding-top: 14px; gap: 12px; }.plugin-card-foot span { font-size: 12px; }.plugin-warning { color: #a76a15; }.plugin-enabled { color: #12805c; }.plugin-scope { background: var(--console-hover); color: #65748a; padding: 10px 14px; border-radius: 8px; font-size: 12px; }.plugin-scope strong { color: var(--console-ink); }.unsaved-note { color: #9a6a14; font-size: 12px; margin: 14px 0 0; }.loading-panel { background: #fff; border: 1px solid var(--console-border); border-radius: 14px; padding: 48px 24px; text-align: center; color: var(--console-muted, #687386); }.loading-panel h2 { color: var(--console-ink); }.group-diagnostics { border-top: 1px solid var(--console-border); padding-top: 18px; color: var(--console-muted, #687386); font-size: 12px; }.group-diagnostics summary { cursor: pointer; }.group-diagnostics dl { display: grid; grid-template-columns: auto 1fr; gap: 10px; }.group-diagnostics dd { margin: 0; overflow-wrap: anywhere; }.group-diagnostics p { line-height: 1.7; }.group-diagnostics a + a { margin-left: 20px; }
@media (max-width: 650px) { .group-heading,.plugins-heading,.settings-guide { align-items: flex-start; flex-direction: column; }.group-title h1 { font-size: 22px; } }
</style>
