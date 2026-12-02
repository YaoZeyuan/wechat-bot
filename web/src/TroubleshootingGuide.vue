<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { api } from './api'
import { troubleshootingGuide } from './troubleshootingGuide'

const route = useRoute()
const workspace = ref<Awaited<ReturnType<typeof api.workspaceLocation>>>()
const locationPending = ref(true)
const origin = window.location.origin
const guide = computed(() => troubleshootingGuide(route.query, { ...workspace.value, origin }))
const promptField = ref<HTMLTextAreaElement>()
const copyStatus = ref<'idle' | 'copied' | 'manual'>('idle')
const topics = [
  { issue: 'missing-shard', area: 'history-messages', label: '逐库密钥清单缺项' },
  { issue: 'manifest-mismatch', area: 'history-messages', label: '分库与清单不匹配' },
  { issue: 'account-changed', area: 'reader-check', label: '读取账号需要重新确认' },
  { issue: 'connection', area: 'general', label: '无法连接工作台服务' },
  { issue: 'plugin-timeout', area: 'plugin-preview', label: '插件执行超时' },
  { issue: 'generic', area: 'general', label: '其他工作台错误' },
]

watch(guide, () => { copyStatus.value = 'idle' })

const request = new AbortController()
async function loadWorkspace() {
  const timeout = setTimeout(() => { locationPending.value = false; request.abort() }, 5000)
  try {
    const location = await api.workspaceLocation(request.signal)
    if (!request.signal.aborted) workspace.value = location
  } catch {
    // Connection failures still need a prompt tied to the current workbench address.
  } finally {
    clearTimeout(timeout)
    if (!request.signal.aborted) locationPending.value = false
  }
}
onMounted(loadWorkspace)
onUnmounted(() => request.abort())

async function copyPrompt() {
  const selected = guide.value
  if (!selected || locationPending.value) return
  try {
    await navigator.clipboard.writeText(selected.prompt)
    if (guide.value === selected) copyStatus.value = 'copied'
  } catch {
    if (guide.value === selected) {
      promptField.value?.focus()
      promptField.value?.select()
      copyStatus.value = 'manual'
    }
  }
}
</script>

<template>
  <main class="console-page guide-page">
    <header class="console-page-heading">
      <div>
        <h1>排障指南</h1>
        <p>把排障提示词复制到 Codex 对话中，继续定位这次问题。</p>
      </div>
    </header>

    <template v-if="guide">
      <section class="console-panel issue-panel" aria-labelledby="issue-title">
        <h2 id="issue-title">{{ guide.title }}</h2>
        <p>{{ guide.explanation }}</p>
        <dl class="incident-info">
          <div><dt>发生在</dt><dd>{{ guide.area }}</dd></div>
          <div v-if="guide.shard"><dt>数据库</dt><dd><code>{{ guide.shard }}</code></dd></div>
          <div v-if="guide.seconds"><dt>超时配置</dt><dd>{{ guide.seconds }} 秒</dd></div>
          <div v-if="guide.session"><dt>群会话 ID</dt><dd><code>{{ guide.session }}</code></dd></div>
          <div v-if="guide.trace"><dt>HTTP 请求编号</dt><dd><code>{{ guide.trace }}</code></dd></div>
        </dl>
      </section>
      <section class="console-panel prompt-panel" aria-labelledby="prompt-title">
        <div class="prompt-header">
          <h2 id="prompt-title"><label for="troubleshooting-prompt">排障提示词</label></h2>
          <a-button type="primary" :disabled="locationPending" @click="copyPrompt">复制提示词</a-button>
        </div>
        <p v-if="locationPending" role="status">正在获取后端项目路径…</p>
        <textarea v-else id="troubleshooting-prompt" ref="promptField" readonly :value="guide.prompt" rows="12" spellcheck="false" />
        <p v-if="copyStatus === 'copied'" class="copy-feedback" role="status">已复制，可以粘贴到当前对话。</p>
        <p v-else-if="copyStatus === 'manual'" class="copy-feedback" role="status">已选中提示词，请手动复制。</p>
        <div class="guide-links">
          <RouterLink v-if="guide.historyLink" :to="guide.historyLink">返回聊天记录</RouterLink>
          <RouterLink v-if="guide.showAccount" to="/setup">账号与读取</RouterLink>
          <RouterLink :to="{ path: '/runtime-logs', query: guide.trace ? { reference: guide.trace } : {} }">查看运行日志</RouterLink>
          <RouterLink to="/troubleshooting">选择其他问题</RouterLink>
        </div>
      </section>
    </template>

    <section v-else class="console-panel topics-panel" aria-labelledby="topics-title">
      <h2 id="topics-title">选择要排查的问题</h2>
      <p>也可以从报错旁的「排障指南」进入，自动带上本次操作的诊断信息。</p>
      <ul>
        <li v-for="{ issue, area, label } in topics" :key="issue">
          <RouterLink :to="{ path: '/troubleshooting', query: { issue, area } }">{{ label }}</RouterLink>
        </li>
      </ul>
    </section>
  </main>
</template>

<style scoped>
.guide-page { max-width: 1100px; }
.issue-panel { margin-bottom: 16px; }
h2 { margin: 0; font-size: 17px; }
.issue-panel p, .topics-panel p { margin: 8px 0 0; color: var(--console-muted); }
.incident-info { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 210px), 1fr)); gap: 12px; margin: 16px 0 0; }
.incident-info div { min-width: 0; padding: 10px 12px; border-radius: 8px; background: var(--console-canvas); }
.incident-info dt { color: var(--console-muted); font-size: 12px; }
.incident-info dd { margin: 3px 0 0; overflow-wrap: anywhere; }
.incident-info code { padding: 0; background: transparent; }
.prompt-header { display: flex; align-items: center; flex-wrap: wrap; justify-content: space-between; gap: 10px; margin-bottom: 12px; }
textarea { display: block; width: 100%; min-height: 220px; padding: 12px; resize: vertical; border: 1px solid var(--console-border); border-radius: 7px; background: #fafbfd; color: var(--console-ink); font-family: inherit; font-size: 14px; line-height: 1.6; }
.copy-feedback { margin: 8px 0 0; color: var(--console-muted); }
.guide-links { display: flex; flex-wrap: wrap; gap: 10px 20px; margin-top: 14px; }
.topics-panel ul { display: grid; gap: 8px; margin: 14px 0 0; padding-left: 20px; }
</style>
