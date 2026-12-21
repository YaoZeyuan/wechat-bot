<script setup lang="ts">
import { ref, watch } from 'vue'
import { api, readerImageUrl, requestIdOf, type UserPlugin, type UserPluginPreview } from './api'
import TroubleshootingLink from './TroubleshootingLink.vue'

const props = defineProps<{ groupId: string }>()
const items = ref<UserPlugin[]>([])
const issues = ref<{ directory: string; error: string }[]>([])
const account = ref('')
const directory = ref('')
const error = ref('')
const errorArea = ref('group-config')
const requestId = ref<string>()

function showError(cause: unknown, area = 'group-config') {
  error.value = cause instanceof Error ? cause.message : String(cause)
  errorArea.value = area
  requestId.value = requestIdOf(cause)
}
const busy = ref(false)
const configText = ref('')
const trigger = ref('')
const plugin = ref<UserPlugin>()
const result = ref<UserPluginPreview>()
let previewId = ''
let generation = 0

async function load() {
  const now = ++generation
  busy.value = true
  error.value = ''
  items.value = []
  account.value = ''
  plugin.value = undefined
  result.value = undefined
  try {
    const accounts = await api.localReaderAccounts()
    if (now !== generation) return
    const ref = accounts.selected?.account_ref
    if (!ref) throw new Error('请先选择本机读取账号。')
    const list = await api.userPlugins(props.groupId, ref)
    if (now !== generation) return
    account.value = ref
    items.value = list.items
    issues.value = list.issues
    directory.value = list.directory
  } catch (cause) {
    if (now === generation) showError(cause)
  } finally {
    if (now === generation) busy.value = false
  }
}

function select(item: UserPlugin) {
  plugin.value = item
  configText.value = JSON.stringify(item.settings, null, 2)
  trigger.value = item.triggers[0] || ''
  previewId = crypto.randomUUID()
  error.value = ''
  result.value = undefined
}

async function save(enabled: boolean) {
  if (!plugin.value || !account.value || busy.value) return
  const now = generation
  try {
    const settings = JSON.parse(configText.value)
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('插件配置必须是 JSON 对象。')
    busy.value = true
    error.value = ''
    const next = { ...plugin.value, enabled, settings }
    await api.saveUserPlugin(props.groupId, account.value, next)
    if (now !== generation) return
    items.value = items.value.map(item => item.id === next.id ? next : item)
    select(next)
  } catch (cause) {
    if (now === generation) showError(cause)
  } finally {
    if (now === generation) busy.value = false
  }
}

async function preview() {
  if (!plugin.value || !account.value || !trigger.value.trim() || busy.value) return
  const now = generation
  busy.value = true
  error.value = ''
  result.value = undefined
  try {
    const response = await api.previewUserPlugin(props.groupId, account.value, plugin.value.id, trigger.value, previewId)
    if (now === generation) result.value = response
  } catch (cause) {
    if (now === generation) showError(cause, 'plugin-preview')
  } finally {
    if (now === generation) busy.value = false
  }
}

function download(path: string) {
  const resource = path.split('/').map(encodeURIComponent).join('/')
  return readerImageUrl(`/api/reader/user-plugins/preview-runs/${result.value?.run_id}/${resource}?${new URLSearchParams({ account_ref: account.value })}`)
}

watch(() => props.groupId, load, { immediate: true })
</script>

<template>
  <section class="plugins card" aria-labelledby="user-plugins-heading">
    <header><h2 id="user-plugins-heading">用户插件</h2><a-button :loading="busy" @click="load">刷新插件</a-button></header>
    <p v-if="directory" class="muted">安装目录 <code>{{ directory }}</code></p>
    <p v-if="error" role="alert">{{ error }}
      <TroubleshootingLink :area="errorArea" :detail="error" :request-id="requestId" :session-id="groupId" />
    </p>
    <p v-for="issue in issues" :key="issue.directory" role="alert">{{ issue.directory }} · {{ issue.error }}</p>
    <p v-if="!busy && !items.length && !error">将插件目录放入安装目录后刷新。仓库提供群聊回执示例。</p>
    <div v-if="items.length" class="catalog">
      <a-button v-for="item in items" :key="item.id" :type="plugin?.id === item.id ? 'primary' : 'outline'"
        :disabled="busy" @click="select(item)">{{ item.name }} · {{ item.enabled ? '已启用' : '已停用' }}</a-button>
    </div>
    <template v-if="plugin">
      <p class="muted">触发词 {{ plugin.triggers.join('、') }}</p>
      <label>插件配置 <textarea v-model="configText" rows="3" :disabled="busy" spellcheck="false" /></label>
      <div class="catalog">
        <a-button :loading="busy" @click="save(plugin.enabled)">保存配置</a-button>
        <a-button :loading="busy" @click="save(!plugin.enabled)">{{ plugin.enabled ? '停用本群插件' : '在本群启用' }}</a-button>
      </div>
      <form class="preview" @submit.prevent="preview">
        <label>模拟消息 <input v-model="trigger" maxlength="4000" required /></label>
        <a-button html-type="submit" type="primary" :loading="busy">运行预览</a-button>
      </form>
      <p class="muted">预览采用已保存的配置。生成的操作与文件可在此查看。</p>
    </template>
    <div v-if="result" class="output" aria-live="polite">
      <p v-if="!result.matched_trigger">未匹配触发词</p>
      <template v-else>
        <p>匹配 {{ result.matched_trigger }} · 生成 {{ result.operations.length }} 项操作</p>
        <ol v-if="result.operations.length">
          <li v-for="operation in result.operations" :key="operation.task_id">
            <span v-if="operation.type === 'text'" class="reply">{{ operation.text }}</span>
            <a v-else :href="download(operation.attachment.path)">{{ operation.attachment.name }} · {{ operation.attachment.bytes }} 字节</a>
          </li>
        </ol>
        <a :href="download('tasks.jsonl')">下载 JSONL 任务清单</a>
      </template>
    </div>
  </section>
</template>

<style scoped>
.plugins { padding: 18px 22px; }
header,.catalog,.preview { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
header { justify-content: space-between; }
h2,p { margin: 0; }
.muted { color: var(--console-muted, #687386); margin: 8px 0; }
.catalog,.preview,.output { margin: 12px 0; }
label { display: grid; gap: 4px; }
textarea,input { padding: 7px; border: 1px solid var(--color-border); border-radius: 6px; }
.preview { align-items: end; }
.preview label { flex: 1; min-width: 210px; }
.reply { white-space: pre-wrap; overflow-wrap: anywhere; }
code { overflow-wrap: anywhere; }
</style>
