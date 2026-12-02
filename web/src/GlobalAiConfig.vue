<script setup lang="ts">
import TroubleshootingLink from './TroubleshootingLink.vue'
import { computed, onMounted, ref, watch } from 'vue'
import { api, type GlobalAiSettings } from './api'

const props = defineProps<{ trial?: boolean }>()
const emit = defineEmits<{ dirty: [boolean]; busy: [boolean] }>()
const settings = ref<GlobalAiSettings>()
const baseline = ref('')
const apiKey = ref('')
const originalKey = ref('')
const showKey = ref(false)
const loading = ref(false)
const saving = ref(false)
const error = ref('')
const saved = ref(false)
const dirty = computed(() => !!settings.value && (JSON.stringify(settings.value) !== baseline.value || apiKey.value !== originalKey.value))
watch(dirty, value => { emit('dirty', value); if (value) saved.value = false })
watch(saving, value => emit('busy', value), { flush: 'sync' })

function accept(result: GlobalAiSettings & { api_key?: string }) {
  const { api_key, ...publicFields } = result
  baseline.value = JSON.stringify(publicFields)
  settings.value = publicFields
  apiKey.value = originalKey.value = api_key ?? ''
  showKey.value = false
}
async function load() {
  loading.value = true
  error.value = ''
  try { accept(await (props.trial ? api.trialAi() : api.globalAi())) }
  catch (cause) { error.value = (cause as Error).message }
  finally { loading.value = false }
}
async function save() {
  if (!settings.value || !dirty.value || saving.value) return
  saving.value = true
  error.value = ''
  saved.value = false
  const { has_api_key, ...fields } = settings.value
  try {
    const result = await (props.trial ? api.saveTrialAi : api.saveGlobalAi)({
      ...fields, api_key: originalKey.value === apiKey.value ? '' : apiKey.value,
    })
    accept(result)
    saved.value = true
  } catch (cause) { error.value = (cause as Error).message }
  finally { saving.value = false }
}
onMounted(load)
</script>

<template>
  <section class="model-panel" :class="{ 'console-panel': !trial, 'trial-model': trial }" :aria-labelledby="trial ? 'trial-ai-heading' : 'global-ai-heading'">
    <header><h2 :id="trial ? 'trial-ai-heading' : 'global-ai-heading'">{{ trial ? '审判模型连接' : '默认模型连接' }}</h2>
      <p>{{ trial ? '各群的法官和书记官共用此接口。' : '群聊梳理及使用默认连接的插件共用此配置。' }}</p></header>
    <p v-if="loading" role="status">正在读取模型配置…</p>
    <div v-if="error" class="form-error" role="alert">
      {{ error }} <a-button v-if="!settings" type="text" @click="load">重新读取</a-button>
      <TroubleshootingLink :area="trial ? 'trial-model-config' : 'model-config'" :detail="error" />
    </div>
    <form v-if="settings" @submit.prevent="save">
      <fieldset :disabled="saving" class="ai-fields">
        <label>服务商
          <select v-model="settings.provider"><option value="deepseek">DeepSeek</option><option value="doubao">豆包</option><option value="compatible">OpenAI 兼容服务</option></select>
        </label>
        <label>{{ trial ? '审判默认模型 ID' : '模型 ID' }} <input v-model.trim="settings.model" maxlength="256" /></label>
        <label class="wide">API 地址 <input v-model.trim="settings.base_url" type="url" required placeholder="https://…" /></label>
        <div class="wide"><label>API Key
            <span class="key-control"><input v-model="apiKey" :type="showKey ? 'text' : 'password'" autocomplete="new-password" spellcheck="false"
              :placeholder="settings.has_api_key ? '已配置，留空保留现有密钥' : '可稍后填写'" />
            </span></label>
          <button v-if="apiKey" type="button" class="key-toggle" :aria-pressed="showKey" @click="showKey = !showKey">{{ showKey ? '隐藏密钥' : '显示密钥' }}</button>
        </div>
        <label v-if="!trial">深度思考
          <select v-model="settings.thinking"><option :value="null">服务商默认</option><option value="disabled">关闭</option><option value="enabled">开启</option></select>
        </label>
        <label>超时（秒） <input v-model.number="settings.timeout_seconds" type="number" min="0" step="any" max="600" required /></label>
        <details v-if="!trial" class="wide prompt"><summary>群聊梳理提示词</summary>
          <label>提示词内容<textarea v-model="settings.summary_prompt" rows="8" maxlength="16000" required /></label></details>
      </fieldset>
      <div class="form-actions"><a-button html-type="submit" type="primary" :loading="saving" :disabled="!dirty">{{ trial ? '保存审判连接' : '保存模型配置' }}</a-button>
        <span role="status">{{ dirty ? '有未保存的更改' : saved ? '模型配置已保存' : '' }}</span></div>
    </form>
  </section>
</template>

<style scoped>
h2 { margin: 0; font-size: 18px; } header p { margin: 6px 0 18px; }
header p,.form-actions span { color: var(--console-muted); font-size: 13px; line-height: 1.65; }
.ai-fields { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 14px 20px; padding: 0; margin: 0; border: 0; min-width: 0; }
label { display: block; font-size: 13px; font-weight: 550; min-width: 0; }
.wide { grid-column: 1 / -1; }
.key-control { display: block; }
.key-toggle { margin-top: 5px; padding: 2px 0; background: transparent; color: var(--console-accent); font-size: 12px; }
.prompt { border-top: 1px solid var(--console-border); padding-top: 14px; }
.prompt summary { cursor: pointer; font-size: 13px; }.prompt label { margin-top: 12px; }
.form-actions { display: flex; gap: 12px; align-items: center; margin-top: 18px; }
.form-error { margin: 12px 0; color: rgb(var(--danger-6)); }
.trial-model { margin-top: 22px; border-top: 1px solid var(--console-border); padding-top: 20px; }
@media(max-width:650px) { .ai-fields { grid-template-columns:minmax(0,1fr); } }
</style>
