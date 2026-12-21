<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import { api } from './api'

type Defaults = { default_target: string; step_delay: number; dry_run: boolean }
const saved = ref<Defaults>()
const draft = ref<Defaults>({ default_target: '', step_delay: 0.6, dry_run: false })
const dirty = computed(() => saved.value !== undefined && (
  saved.value.default_target !== draft.value.default_target ||
  saved.value.step_delay !== draft.value.step_delay || saved.value.dry_run !== draft.value.dry_run))
const pending = ref(false)
const saving = ref(false)
const error = ref('')
const notice = ref('')
const summaryOpen = (event: Event) => (event.currentTarget as HTMLDetailsElement).open
const problem = (cause: unknown) => cause instanceof Error ? cause.message : String(cause)
function accept(config: Defaults) {
  const value = { default_target: config.default_target, step_delay: config.step_delay, dry_run: config.dry_run }
  saved.value = { ...value }; draft.value = value
}
async function load() {
  if (pending.value || saved.value) return
  pending.value = true; error.value = ''
  try { accept(await api.getConfig()) }
  catch (cause) { error.value = problem(cause) }
  finally { pending.value = false }
}
async function save() {
  if (!saved.value || saving.value || !dirty.value || !Number.isFinite(draft.value.step_delay) || draft.value.step_delay < 0) return
  saving.value = true; notice.value = ''; error.value = ''
  try { accept((await api.patchConfig({ ...draft.value })).config); notice.value = '发送默认设置已保存。' }
  catch (cause) { error.value = problem(cause) }
  finally { saving.value = false }
}
function leave(event: BeforeUnloadEvent) {
  if (dirty.value || saving.value) { event.preventDefault(); event.returnValue = '' }
}
onBeforeRouteLeave(() => !saving.value && (!dirty.value || window.confirm('发送默认设置尚未保存。放弃更改并离开？')))
onMounted(() => window.addEventListener('beforeunload', leave))
onUnmounted(() => window.removeEventListener('beforeunload', leave))
</script>

<template>
  <details class="console-panel sender-options" @toggle="summaryOpen($event) && load()">
    <summary>发送默认设置 <small v-if="dirty">未保存</small></summary>
    <p class="helper">用于采用本机默认配置的发送调用。本页任务使用上方核对的收件人和执行方式。</p>
    <p v-if="pending" role="status">正在读取配置…</p>
    <p v-if="error" class="bad" role="alert">{{ error }} <button v-if="!saved" class="ghost" type="button" @click="load">重试读取</button></p>
    <form v-if="saved" @submit.prevent="save">
      <fieldset :disabled="saving">
        <label>默认目标<input v-model="draft.default_target" /></label>
        <label>每步延时（秒）<input v-model.number="draft.step_delay" required type="number" step="any" min="0" /></label>
        <label class="inline"><input v-model="draft.dry_run" type="checkbox" /> 默认使用演练模式</label>
      </fieldset>
      <p v-if="notice && !dirty" role="status">{{ notice }}</p>
      <button class="primary" :disabled="saving || !dirty">{{ saving ? '保存中…' : '保存默认设置' }}</button>
    </form>
  </details>
</template>

<style scoped>
.sender-options { margin-top: 12px; min-width: 0; }
.sender-options summary { cursor: pointer; font-weight: 600; }
.sender-options summary small { margin-left: 8px; font-weight: 400; color: #925600; }
.sender-options .helper,.sender-options label { font-size: 13px; color: var(--console-muted); }
.sender-options fieldset { display: grid; gap: 12px 20px; grid-template-columns: repeat(2,minmax(0,1fr)); max-width: 700px; padding: 0; margin: 16px 0; border: 0; }
.sender-options .inline { grid-column: 1 / -1; display: flex; align-items: center; gap: 6px; }
.sender-options .bad { font-size: 13px; color: #a32d2d; }
@media(max-width: 620px) { .sender-options fieldset { grid-template-columns: 1fr; } }
</style>
