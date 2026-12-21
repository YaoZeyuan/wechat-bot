<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Empty as AEmpty, InputSearch as AInputSearch } from '@arco-design/web-vue'
import { api, type Conversation, type MonitoredGroup } from './api'
import ReaderRules from './ReaderRules.vue'
import GroupMonitoring from './GroupMonitoring.vue'
import TroubleshootingLink from './TroubleshootingLink.vue'

const route = useRoute()
const router = useRouter()
const groups = ref<MonitoredGroup[]>([])
const enabledCount = computed(() => groups.value.filter(group => group.enabled).length)
const listQuery = ref('')
const filter = ref('all')
const visibleGroups = computed(() => groups.value.filter(group =>
  (filter.value === 'all' || group.enabled === (filter.value === 'enabled')) &&
  [group.name, group.remark, group.original_name, group.group_id].some(value => value?.toLowerCase().includes(listQuery.value.trim().toLowerCase()))))
const candidates = ref<Conversation[]>([])
const query = ref('')
const appliedQuery = ref('')
const hasMore = ref(false)
const adding = ref(false)
const removing = ref<MonitoredGroup>()
const loading = ref(false)
const busy = ref(false)
const error = ref('')
const dialogError = ref('')
let disposed = false
let loadVersion = 0

function name(group: MonitoredGroup) { return group.remark || group.original_name || group.name }
async function load() {
  const version = ++loadVersion
  loading.value = true
  error.value = ''
  try {
    const result = await api.monitoredGroups()
    if (!disposed && version === loadVersion) groups.value = result
  } catch (cause) {
    if (!disposed && version === loadVersion) error.value = (cause as Error).message
  } finally {
    if (!disposed && version === loadVersion) loading.value = false
  }
}
async function search(append = false) {
  if (busy.value) return
  busy.value = true
  dialogError.value = ''
  if (!append) { candidates.value = []; hasMore.value = false; appliedQuery.value = query.value.trim() }
  try {
    const result = await api.conversations(appliedQuery.value, 'group', candidates.value.length)
    if (disposed) return
    candidates.value.push(...result.items)
    hasMore.value = result.has_more
  } catch (cause) {
    if (!disposed) dialogError.value = (cause as Error).message
  } finally { if (!disposed) busy.value = false }
}
function openAdd() { adding.value = true; query.value = ''; void search() }
async function addGroup(group: Conversation) {
  if (busy.value) return
  busy.value = true
  dialogError.value = ''
  try {
    const saved = await api.saveMonitoredGroup({ group_id: group.id, name: group.name, enabled: false })
    if (disposed) return
    groups.value = [...groups.value.filter(item => item.group_id !== saved.group_id), saved]
    adding.value = false
    await router.push({ path: '/group', query: { group: saved.group_id } })
  } catch (cause) {
    if (!disposed) dialogError.value = (cause as Error).message
  } finally { if (!disposed) busy.value = false }
}
async function remove() {
  const group = removing.value
  if (!group || busy.value) return
  busy.value = true
  dialogError.value = ''
  try {
    await api.deleteMonitoredGroup(group.group_id)
    if (disposed) return
    removing.value = undefined
    await load()
  } catch (cause) {
    if (!disposed) dialogError.value = (cause as Error).message
  } finally { if (!disposed) busy.value = false }
}
watch(() => route.query.group, id => { if (!id) void load() })
onMounted(() => { if (!route.query.group) void load() })
onUnmounted(() => { disposed = true; loadVersion++ })
</script>

<template>
  <ReaderRules v-if="route.query.group" />
  <main v-else class="console-page groups-page">
    <header class="console-page-heading">
      <div><h1>群机器人</h1><p>选择一个群，管理它的插件和监听状态。</p></div>
      <a-button type="primary" :disabled="loading || !!error" @click="openAdd">添加并配置群</a-button>
    </header>
    <div class="group-columns">
      <section class="group-workspace" aria-labelledby="group-list-heading">
        <header class="list-heading"><h2 id="group-list-heading">已配置的群 <span>{{ groups.length }}</span></h2><a-button size="small" :loading="loading" @click="load">刷新列表</a-button></header>
        <div v-if="groups.length" class="list-toolbar">
          <a-input-search v-model="listQuery" placeholder="查找已配置的群" aria-label="查找已配置的群" allow-clear />
          <div class="group-filters" aria-label="群状态筛选"><button v-for="item in [{ id: 'all', name: '全部' }, { id: 'enabled', name: '已启用' }, { id: 'paused', name: '已暂停' }]" :key="item.id" :class="{ selected: filter === item.id }" :aria-pressed="filter === item.id" @click="filter = item.id">{{ item.name }}</button></div>
        </div>
        <a-alert v-if="error" type="error">{{ error }} <a-button type="text" @click="load">重试</a-button>
          <TroubleshootingLink area="group-config" :detail="error" />
        </a-alert>
        <div v-else-if="loading && !groups.length" class="empty-state" role="status"><span class="loading-bar"></span><p>正在读取群配置…</p></div>
        <div v-else-if="!groups.length" class="empty-state"><h3>还没有配置群机器人</h3><p>添加的群默认暂停，配置插件后即可启用。</p><a-button type="primary" @click="openAdd">添加第一个群</a-button><RouterLink to="/history">查看聊天记录 →</RouterLink></div>
        <ul v-else-if="visibleGroups.length" class="group-list">
          <li v-for="group in visibleGroups" :key="group.group_id">
            <span class="group-avatar" aria-hidden="true">{{ name(group).slice(0, 1) }}</span>
            <div class="identity"><RouterLink :to="{ path: '/group', query: { group: group.group_id } }"><strong>{{ name(group) }}</strong></RouterLink><small :title="group.group_id">{{ group.group_id }}</small></div>
            <span class="group-status" :class="{ enabled: group.enabled }"><i aria-hidden="true"></i>{{ group.enabled ? '已启用' : '已暂停' }}</span>
            <RouterLink class="configure-link" :to="{ path: '/group', query: { group: group.group_id } }">配置机器人 →</RouterLink>
            <a-button size="small" type="text" status="danger" :aria-label="'删除' + name(group) + '的配置'" @click="dialogError = ''; removing = group">删除</a-button>
          </li>
        </ul>
        <div v-else class="empty-state"><a-empty description="没有匹配的群" /><a-button @click="listQuery = ''; filter = 'all'">清空筛选</a-button></div>
        <footer class="list-footer">切换读取账号后，请核对本机共用的群配置。<RouterLink to="/rules">全局配置 →</RouterLink></footer>
      </section>
      <GroupMonitoring controls :enabled-count="error ? 0 : enabledCount" />
    </div>
    <a-modal :visible="adding" title="添加并配置群" :footer="false" :closable="!busy" :esc-to-close="!busy" :mask-closable="false" @cancel="!busy && (adding = false)">
      <p class="dialog-intro">从当前读取账号的群聊中选择。新群先保持暂停，不会立即开始处理消息。</p>
      <a-input-search v-model="query" placeholder="搜索群名或群 ID" aria-label="搜索可添加的群" search-button :disabled="busy" @search="search()" />
      <a-alert v-if="dialogError" type="error">{{ dialogError }} <a-button type="text" :disabled="busy" @click="search()">重试</a-button>
        <TroubleshootingLink area="group-config" :detail="dialogError" />
      </a-alert>
      <p v-if="busy && !candidates.length" class="dialog-intro" role="status">正在读取群聊…</p>
      <ul class="candidate-list">
        <li v-for="group in candidates" :key="group.id"><span class="group-avatar" aria-hidden="true">{{ group.name.slice(0, 1) }}</span><div class="identity"><strong>{{ group.name }}</strong><small>{{ group.id }}</small></div><a-button size="small" :disabled="busy || groups.some(item => item.group_id === group.id)" @click="addGroup(group)">{{ groups.some(item => item.group_id === group.id) ? '已添加' : '添加并配置' }}</a-button></li>
      </ul>
      <a-empty v-if="!busy && !dialogError && !candidates.length" description="没有匹配的群聊，试试其他名称" />
      <a-button v-if="hasMore" :loading="busy" @click="search(true)">加载更多</a-button>
    </a-modal>
    <a-modal :visible="!!removing" title="删除群配置" :ok-loading="busy" :ok-button-props="{ status: 'danger' }" :closable="!busy" :esc-to-close="!busy" :mask-closable="false" ok-text="删除群配置" @ok="remove" @cancel="!busy && (removing = undefined)">
      <p>删除「{{ removing && name(removing) }}」后，该群的插件设置、触发规则和监听进度都会清空。重新添加时会使用默认设置。</p><p class="dialog-intro">仅暂停使用时，请进入群配置选择“暂停此群”。</p><a-alert v-if="dialogError" type="error">{{ dialogError }}</a-alert>
    </a-modal>
  </main>
</template>

<style scoped>
.group-columns {
  display: grid;
  grid-template-columns: minmax(0, 1.8fr) minmax(280px, .85fr);
  align-items: start;
  gap: 16px;
}
.group-workspace { min-width: 0; background: white; border: 1px solid var(--console-border); border-radius: 12px; overflow: hidden; }
.list-heading, .list-toolbar, .list-footer { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.list-heading { padding: 18px 20px; }
.list-heading h2 { display: flex; align-items: center; gap: 8px; margin: 0; }
.list-heading h2 span { color: var(--console-muted); font-size: 13px; font-weight: 500; font-variant-numeric: tabular-nums; }
.list-toolbar { padding: 0 20px 16px; flex-wrap: wrap; }
.list-toolbar :deep(.arco-input-search) { flex: 1 1 175px; min-width: 0; max-width: 280px; }
.group-filters { display: inline-flex; gap: 2px; padding: 3px; background: var(--console-canvas); border-radius: 8px; }
.group-filters button { padding: 4px 8px; border: 0; border-radius: 5px; background: transparent; color: var(--console-muted); font-size: 12px; white-space: nowrap; }
.group-filters button.selected { background: white; color: var(--console-accent); font-weight: 650; box-shadow: 0 1px 3px #173d351c; }
.group-list, .candidate-list { list-style: none; padding: 0; margin: 0; }
.group-list li { display: grid; grid-template-columns: 36px minmax(68px, 1fr) auto auto auto; align-items: center; gap: 12px; padding: 15px 20px; border-top: 1px solid var(--console-border); }
.group-list li:hover { background: var(--console-canvas); }
.group-avatar { width: 36px; height: 36px; flex: none; display: grid; place-items: center; border-radius: 9px; color: var(--console-accent); background: color-mix(in srgb, var(--console-accent) 11%, white); font-weight: 650; }
.identity { min-width: 0; flex: 1; overflow-wrap: anywhere; }
.identity a { color: var(--console-ink); }
.identity small { display: block; margin-top: 2px; color: var(--console-muted); font-size: 12px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.group-status { display: inline-flex; align-items: center; gap: 6px; color: var(--console-muted); font-size: 12px; white-space: nowrap; }
.group-status.enabled { color: var(--console-accent); }
.group-status i { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.configure-link { color: var(--console-accent); font-size: 13px; white-space: nowrap; }
.empty-state { min-height: 180px; display: grid; justify-items: center; align-content: center; gap: 10px; padding: 20px; text-align: center; }
.empty-state h3 { margin: 0; }
.empty-state p { margin: 0; color: var(--console-muted); }
.empty-state > a { font-size: 13px; }
.loading-bar { height: 4px; width: 56px; border-radius: 4px; background: var(--console-accent); }
.list-footer { flex-wrap: wrap; border-top: 1px solid var(--console-border); background: var(--console-canvas); padding: 12px 20px; color: var(--console-muted); font-size: 12px; }
.candidate-list { margin-top: 12px; max-height: 360px; overflow: auto; }
.candidate-list li { display: flex; gap: 12px; align-items: center; padding: 12px 0; }
.candidate-list li + li { border-top: 1px solid var(--console-border); }
.dialog-intro { color: var(--console-muted); font-size: 13px; }
@media (max-width: 1050px) {
  .group-columns { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 600px) {
  .group-list li { grid-template-columns: 36px minmax(0, 1fr) auto; gap: 5px 10px; padding: 12px 14px; }
  .group-avatar { grid-row: span 2; align-self: start; }
  .configure-link { justify-self: start; }
  .group-list li > .arco-btn { justify-self: end; }
  .list-heading, .list-toolbar, .list-footer { padding-inline: 14px; }
  .list-toolbar :deep(.arco-input-search) { max-width: none; }
}
</style>
