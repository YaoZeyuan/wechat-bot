<script setup lang="ts">
import TroubleshootingLink from './TroubleshootingLink.vue'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { Select as ASelect } from '@arco-design/web-vue'
import { api } from './api'

const emit = defineEmits<{ dirty: [boolean]; busy: [boolean] }>()
const wxid = ref('')
const original = ref('')
const loading = ref(true)
const saving = ref(false)
const ready = ref(false)
const error = ref('')
const saved = ref(false)
const contacts = ref<Awaited<ReturnType<typeof api.robotContacts>>>([])
const searchError = ref('')
const lastSearch = ref('')
const searching = ref(false)
const dirty = computed(() => ready.value && wxid.value !== original.value)
const choices = computed(() => contacts.value.map(contact => ({
  value: contact.id,
  label: contact.remark || contact.nickname || contact.id,
})))
let searchVersion = 0
let disposed = false
watch(dirty, value => { emit('dirty', value); if (value) saved.value = false })
watch(saving, value => emit('busy', value), { flush: 'sync' })

async function search(q: string) {
  const version = ++searchVersion
  lastSearch.value = q
  searching.value = true
  searchError.value = ''
  try {
    const matches = await api.robotContacts(q.trim())
    if (disposed || version !== searchVersion) return
    const selected = contacts.value.find(contact => contact.id === wxid.value)
    contacts.value = selected && !matches.some(contact => contact.id === selected.id) ? [selected, ...matches] : matches
  } catch (cause) {
    if (!disposed && version === searchVersion) searchError.value = (cause as Error).message
  } finally {
    if (!disposed && version === searchVersion) searching.value = false
  }
}
async function load() {
  loading.value = true
  error.value = ''
  try {
    const result = await api.robotAccount()
    if (disposed) return
    wxid.value = original.value = result.wxid
    ready.value = true
    if (result.wxid) void search(result.wxid)
  } catch (cause) { if (!disposed) error.value = (cause as Error).message }
  finally { if (!disposed) loading.value = false }
}
async function save() {
  if (!dirty.value || saving.value) return
  saving.value = true
  error.value = ''
  try {
    const result = await api.saveRobotAccount(wxid.value)
    wxid.value = original.value = result.wxid
    saved.value = true
  } catch (cause) { error.value = (cause as Error).message }
  finally { saving.value = false }
}
onMounted(load)
onUnmounted(() => { disposed = true; searchVersion++ })
</script>

<template>
  <section class="console-panel identity-panel" aria-labelledby="identity-heading">
    <header><h2 id="identity-heading">机器人身份</h2>
      <p>选择负责发言的微信账号。群监听会跳过该账号的消息，避免机器人回复自己。</p></header>
    <p v-if="loading" role="status">正在读取机器人身份…</p>
    <div v-if="error" role="alert" class="form-error">
      {{ error }} <a-button v-if="!ready" type="text" @click="load">重新读取</a-button>
      <TroubleshootingLink area="robot-identity" :detail="error" />
    </div>
    <form v-if="ready" @submit.prevent="save">
      <label for="robot-contact">机器人账号</label>
      <a-select id="robot-contact" :model-value="wxid || undefined" :disabled="saving" allow-search allow-clear
        :filter-option="false" :loading="searching" placeholder="搜索联系人昵称、备注或微信 ID" aria-label="机器人账号"
        :options="choices" @search="search" @popup-visible-change="visible => visible && search('')"
        @update:model-value="value => { wxid = String(value ?? ''); saved = false }">
        <template #option="{ data }"><span>{{ data.label }}</span><small class="contact-id">{{ data.value }}</small></template>
      </a-select>
      <p v-if="wxid" class="identifier">微信 ID · {{ wxid }}</p>
      <div v-if="searchError" role="alert" class="form-error">
        联系人列表读取失败：{{ searchError }} <a-button type="text" @click="search(lastSearch)">重试</a-button> <RouterLink to="/setup">账号与读取</RouterLink>
        <TroubleshootingLink area="robot-identity" :detail="searchError" />
      </div>
      <div class="form-actions"><a-button type="primary" html-type="submit" :loading="saving" :disabled="!dirty">保存身份</a-button>
        <span role="status">{{ dirty ? '有未保存的更改' : saved ? '身份已保存' : '' }}</span></div>
    </form>
  </section>
</template>

<style scoped>
.identity-panel { min-width: 0; }
h2 { margin: 0; font-size: 18px; }
header p,.identifier,.form-actions span { color: var(--console-muted); font-size: 13px; }
header p { line-height: 1.65; margin: 6px 0 18px; }
form { max-width: 40rem; }
label { display: block; margin-bottom: 7px; font-size: 13px; font-weight: 550; }
.identifier,.contact-id { overflow-wrap: anywhere; }.identifier { margin: 6px 0 0; }
.contact-id { margin-inline-start: 8px; opacity:.75; }
.form-actions { display: flex; align-items: center; gap: 12px; margin-top: 18px; }
.form-error { color: rgb(var(--danger-6)); margin: 10px 0; }
</style>
