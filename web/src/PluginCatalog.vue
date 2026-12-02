<script setup lang="ts">
import TroubleshootingLink from './TroubleshootingLink.vue'
import GlobalAiConfig from './GlobalAiConfig.vue'
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute, useRouter } from 'vue-router'
import { InputSearch as AInputSearch, Switch as ASwitch, Input as AInput, Textarea as ATextarea, Modal, Message } from '@arco-design/web-vue'
import { IconRefresh } from '@arco-design/web-vue/es/icon'
import { api } from './api'

type CatalogEntry = Awaited<ReturnType<typeof api.pluginCatalog>>[number]
const route = useRoute()
const router = useRouter()
const plugins = ref<CatalogEntry[]>([])
const search = ref('')
const loading = ref(false)
const loadError = ref('')
const saveError = ref('')
const saving = ref(false)
const saved = ref(false)
const modelDirty = ref(false)
const modelBusy = ref(false)
const groupId = computed(() => typeof route.query.group === 'string' ? route.query.group : '')
const filtered = computed(() => {
  const term = search.value.trim().toLowerCase()
  return plugins.value.filter(plugin => [plugin.name, plugin.id, plugin.description, plugin.capability]
    .some(value => value.toLowerCase().includes(term)))
})
const categories = computed(() => {
  const groups = new Map<string, CatalogEntry[]>()
  for (const plugin of filtered.value) {
    const name = plugin.group || '其他插件'
    if (!groups.has(name)) groups.set(name, [])
    groups.get(name)!.push(plugin)
  }
  return groups
})
const active = computed(() => route.query.plugin
  ? plugins.value.find(plugin => plugin.id === route.query.plugin)
  : plugins.value[0])
function defaults(plugin?: CatalogEntry) {
  return {
    global_enabled: plugin?.global_enabled ?? true, enabled: plugin?.default_enabled ?? false,
    assistant_name: plugin?.assistant_name ?? '', intro_reply: plugin?.intro_reply ?? '',
    history_count: plugin?.history_count ?? 300, max_chars: plugin?.max_chars ?? 300,
    trial_hours: plugin?.trial_hours ?? 1, trial_limit: plugin?.trial_limit ?? 300,
    trial_cooldown: plugin?.trial_cooldown ?? 3, trial_prompt: plugin?.trial_prompt ?? '',
    trial_intro: plugin?.trial_intro ?? '', trial_summary: plugin?.trial_summary ?? '',
    trial_judges: plugin?.trial_judges ?? '', trial_clerk: plugin?.trial_clerk ?? 'qwen3.7-flash',
    trial_auto_warn: plugin?.trial_auto_warn ?? false, trial_warning_hours: plugin?.trial_warning_hours ?? 24,
  }
}
const draft = ref(defaults())
const dirty = computed(() => !!active.value && JSON.stringify(draft.value) !== JSON.stringify(defaults(active.value)))
const modified = computed(() => dirty.value || modelDirty.value)
const busy = computed(() => saving.value || modelBusy.value)
watch(active, plugin => {
  draft.value = defaults(plugin)
  saved.value = false
  saveError.value = ''
}, { immediate: true })
watch(() => active.value?.id, () => { modelDirty.value = false; modelBusy.value = false })
watch(dirty, value => { if (value) saved.value = false })

let prompt: Promise<boolean> | undefined
async function allowLeave() {
  if (busy.value) { Message.info('正在保存配置，请稍候。'); return false }
  if (!modified.value) return true
  if (!prompt) prompt = new Promise<boolean>(resolve => Modal.confirm({
    title: '还有未保存的更改', content: '离开将放弃正在编辑的插件设置。',
    okText: '放弃更改', cancelText: '继续编辑', okButtonProps: { status: 'danger' },
    onOk: () => { resolve(true) }, onCancel: () => { resolve(false) },
  })).finally(() => { prompt = undefined })
  return prompt
}
onBeforeRouteLeave(allowLeave)
onBeforeRouteUpdate((to, from) => to.query.plugin !== from.query.plugin ? allowLeave() : true)
function beforeUnload(event: BeforeUnloadEvent) {
  if (modified.value || busy.value) { event.preventDefault(); event.returnValue = '' }
}
function select(id: string) {
  if (id !== active.value?.id) void router.replace({ query: { ...route.query, plugin: id } })
}
async function load() {
  if (loading.value || modified.value || busy.value) return
  loading.value = true
  loadError.value = ''
  try {
    const entries = await api.pluginCatalog()
    if (!modified.value && !busy.value) plugins.value = entries
  }
  catch (cause) { loadError.value = (cause as Error).message }
  finally { loading.value = false }
}
async function save() {
  if (!active.value || !dirty.value || saving.value || loading.value) return
  const id = active.value.id
  saving.value = true
  saved.value = false
  saveError.value = ''
  try {
    const updated = await api.savePluginDefaults(id, { ...draft.value })
    plugins.value = plugins.value.map(plugin => plugin.id === id ? updated : plugin)
    await nextTick()
    saved.value = active.value?.id === id
  } catch (cause) { saveError.value = (cause as Error).message }
  finally { saving.value = false }
}
function setJudge(index: number, value: string) {
  const slots = draft.value.trial_judges.split('\n')
  slots[index] = value
  draft.value.trial_judges = slots.join('\n')
}
onMounted(() => { void load(); window.addEventListener('beforeunload', beforeUnload) })
onUnmounted(() => window.removeEventListener('beforeunload', beforeUnload))
</script>

<template>
  <main class="console-page plugin-page">
    <header class="console-page-heading">
      <div><h1>插件管理</h1><p>选择插件，设置启用范围与各群继承的默认参数。</p></div>
      <a-button :disabled="modified || busy" :loading="loading" @click="load"><template #icon><icon-refresh /></template>刷新目录</a-button>
    </header>
    <a-alert v-if="loadError" type="error">
      {{ loadError }} <a-button type="text" :disabled="loading || modified || busy" @click="load">重新读取</a-button>
      <TroubleshootingLink area="plugin-catalog" :detail="loadError" />
    </a-alert>
    <div class="catalog-layout">
      <section class="console-panel catalog" aria-labelledby="catalog-heading" :aria-busy="loading">
        <div class="catalog-title"><h2 id="catalog-heading">插件目录</h2><span>{{ plugins.length }}</span></div>
        <a-input-search v-model="search" placeholder="搜索名称或插件 ID" aria-label="搜索插件" allow-clear />
        <p v-if="loading && !plugins.length" role="status">正在读取插件…</p>
        <div v-else-if="!filtered.length && !loadError" class="empty-list">
          <p>{{ search ? '没有匹配的插件' : '尚未安装插件' }}</p>
          <a-button v-if="search" type="text" @click="search = ''">清空搜索</a-button>
        </div>
        <div v-if="categories.size" class="catalog-items">
          <section v-for="[group, items] in categories" :key="group" class="catalog-group">
            <h3>{{ group }}</h3>
            <ul><li v-for="plugin in items" :key="plugin.id">
              <button type="button" :aria-pressed="active?.id === plugin.id" @click="select(plugin.id)">
                <strong>{{ plugin.name }}</strong>
                <small :class="{ available: plugin.global_enabled !== false }">{{ plugin.global_enabled === false ? '已停用' : '已启用' }}</small>
              </button>
            </li></ul>
          </section>
        </div>
      </section>
      <section v-if="active" class="console-panel detail" aria-labelledby="plugin-name">
        <header class="plugin-title"><div><h2 id="plugin-name">{{ active.name }}</h2><p>{{ active.description }}</p></div>
          <RouterLink :to="{ path: '/group', query: groupId ? { group: groupId, plugin: active.id } : {} }">{{ groupId ? '返回本群配置' : '管理各群配置' }} →</RouterLink></header>
        <form @submit.prevent="save">
          <fieldset :disabled="saving || loading">
            <legend>启用范围</legend>
            <label class="switch-row"><span>全局启用<small>关闭后，所有群暂停使用此插件。</small></span>
              <a-switch v-model="draft.global_enabled" aria-label="全局启用" :disabled="saving || loading" />
            </label>
            <label class="switch-row"><span>群默认启用<small>未单独设置开关的群继承此值。</small></span>
              <a-switch v-model="draft.enabled" aria-label="群默认启用" :disabled="saving || loading" />
            </label>
          </fieldset>
          <fieldset v-if="active.fields?.length" :disabled="saving || loading" class="params">
            <legend>默认参数</legend>
            <p class="subtext">未保存本群参数的群使用这些值。</p>
            <div v-if="active.id === 'chat_trial'" class="models">
              <label v-for="slot in 3" :key="slot">法官 {{ slot }} 模型 ID
                <a-input :model-value="draft.trial_judges.split('\n')[slot - 1] ?? ''" :max-length="256" @update:model-value="value => setJudge(slot - 1, value)" />
              </label>
              <label>书记官模型 ID<a-input v-model="draft.trial_clerk" :max-length="256" /></label>
            </div>
            <label v-for="field in active.fields.filter(item => item.key !== 'trial_judges' && item.key !== 'trial_clerk')" :key="field.key" class="field">
              <span>{{ field.label }}</span>
              <a-switch v-if="field.key === 'trial_auto_warn'" v-model="draft.trial_auto_warn" :aria-label="field.label" />
              <input v-else-if="field.key === 'history_count' || field.key === 'max_chars' || field.key === 'trial_hours' || field.key === 'trial_limit' || field.key === 'trial_cooldown' || field.key === 'trial_warning_hours'"
                v-model.number="draft[field.key]" type="number" min="1" :max="field.max" required />
              <a-textarea v-else-if="field.type === 'textarea'" v-model="draft[field.key]" :max-length="field.max_length" :auto-size="{ minRows: 3, maxRows: 8 }" :placeholder="field.placeholder" />
              <a-input v-else v-model="draft[field.key]" :max-length="field.max_length" :placeholder="field.placeholder" />
              <small v-if="field.description" class="subtext">{{ field.description }}</small>
            </label>
          </fieldset>
          <div v-if="saveError" role="alert" class="form-error">
            {{ saveError }}
            <TroubleshootingLink area="plugin-defaults" :detail="saveError" />
          </div>
          <div class="actions"><a-button type="primary" html-type="submit" :disabled="!dirty || loading" :loading="saving">保存默认配置</a-button>
            <span role="status">{{ dirty ? '有未保存的更改' : saved ? '配置已保存' : '' }}</span></div>
        </form>
        <GlobalAiConfig v-if="active.id === 'chat_trial'" trial @dirty="modelDirty = $event" @busy="modelBusy = $event" />
        <details class="diagnostic"><summary>插件信息</summary><p>{{ active.id }} · v{{ active.version }}</p><p>{{ active.capability }}</p></details>
      </section>
      <div v-else-if="route.query.plugin && !loading && !loadError" class="console-panel">未找到此插件。请从目录选择可用插件。</div>
    </div>
  </main>
</template>

<style scoped>
.plugin-page { max-width:1280px; }
.catalog-layout { display:grid; grid-template-columns:minmax(218px, .43fr) minmax(0,1fr); align-items:start; gap:18px; }
.catalog,.detail { min-width:0; }
.catalog-title,.plugin-title,.actions,.switch-row { display:flex; align-items:center; justify-content:space-between; gap:12px; }
.catalog-title { justify-content:flex-start; gap:8px; margin-bottom:16px; }
h2 { margin:0; font-size:17px; } .catalog-title span { padding:1px 8px; border-radius:12px; color:#395846; font-size:12px; font-weight:600; background:#eaf1e9; }
.catalog-items { margin-top:16px; }
.catalog-group + .catalog-group { margin-top:18px; }
.catalog-group h3 { margin:0 0 6px; color:var(--console-muted); font-size:12px; font-weight:550; }
ul { margin:0; padding:0; list-style:none; }
li button { display:flex; width:100%; align-items:center; justify-content:space-between; gap:7px; padding:10px 11px; text-align:start; background:transparent; color:var(--console-ink); border:1px solid transparent; border-radius:7px; }
li button strong { overflow-wrap:anywhere; font-weight:550; }
li button:hover { background:#f3f6f1; } li button[aria-pressed="true"] { background:#e8f3e9; border-color:#c5dccb; color:#205439; }
li small { display:inline-flex; align-items:center; gap:4px; white-space:nowrap; font-size:11px; color:var(--console-muted); }
li small::before { content:''; width:5px; height:5px; border-radius:50%; background:#929ba8; } li small.available::before { background:#2f9074; }
.plugin-title { align-items:flex-start; border-bottom:1px solid var(--console-border); padding-bottom:17px; }
.plugin-title p,.subtext,.actions span,.empty-list,.switch-row small { font-size:13px; color:var(--console-muted); line-height:1.6; }
.plugin-title p { margin:5px 0 0; overflow-wrap:anywhere; }.plugin-title a { white-space:nowrap; font-size:13px; }
fieldset { margin:19px 0 0; padding:0; min-width:0; border:0; } legend { padding:0; font-size:15px; font-weight:600; }
.switch-row { padding:12px; background:#f5f7f3; }.switch-row:first-of-type { margin-top:10px; border-radius:8px 8px 0 0; }.switch-row:last-of-type { border-top:1px solid var(--console-border); border-radius:0 0 8px 8px; }.switch-row small { display:block; margin-top:3px; }
.subtext { margin:5px 0 10px; }.field { display:grid; gap:6px; margin:14px 0 0; }.field small { margin:0; }
.field input { margin:0; }.field .arco-switch { justify-self:start; }.field span,.models label { font-size:13px; }
.models { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:13px; margin:14px 0; }.models label { display:grid; gap:6px; }
.actions { justify-content:flex-start; flex-wrap:wrap; margin-top:20px; padding-top:16px; border-top:1px solid var(--console-border); }.form-error { margin-top:12px; color:rgb(var(--danger-6)); }
@media(min-width:851px) { .catalog { position:sticky; top:18px; display:flex; flex-direction:column; max-height:calc(100dvh - 36px); }.catalog-items { min-height:0; overflow:auto; } }
@media(max-width:850px) { .catalog-layout {grid-template-columns:minmax(0,1fr);} .catalog-items { max-height:260px; overflow:auto; }.catalog-group ul { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,175px),1fr)); gap:4px; } }
@media(max-width:600px) { .models {grid-template-columns:minmax(0,1fr);} .plugin-title {flex-wrap:wrap;} }
</style>
