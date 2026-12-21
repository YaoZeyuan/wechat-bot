<script setup lang="ts">
import TroubleshootingLink from './TroubleshootingLink.vue'
import { onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { refreshReaderContext } from './readerContext'

const router = useRouter()
const error = ref('')
const busy = ref(false)
async function enter() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const result = await refreshReaderContext()
    if (router.currentRoute.value.path !== '/') return
    await router.replace(result.selected?.keys_available ? '/history' : '/setup')
  } catch (cause) { error.value = cause instanceof Error ? cause.message : String(cause) }
  finally { busy.value = false }
}
onMounted(enter)
</script>

<template>
  <main class="page entry-page">
    <section class="card entry-card">
      <span class="eyebrow">开始使用</span>
      <h1>{{ error ? '暂时无法连接工作台' : '正在准备工作区' }}</h1>
      <p class="sub">{{ error ? '请确认 API 服务已经启动，然后重新连接。' : '正在确认本地账号和已有读取配置。' }}</p>
      <div v-if="busy" class="entry-loader" role="status">正在检查账号…</div>
      <template v-if="error">
        <p class="message error" role="alert">{{ error }} <TroubleshootingLink area="general" :detail="error" /></p>
        <div class="row"><a-button type="primary" :loading="busy" @click="enter">重新连接</a-button><RouterLink to="/setup">进入账号与读取</RouterLink></div>
        <details class="diagnostic"><summary>服务启动说明</summary><p>在项目根目录运行 <code>uv run dev-server</code>，保持终端运行。前端默认连接本机 8000 端口。</p></details>
      </template>
    </section>
  </main>
</template>

<style scoped>
.entry-page { display: grid; place-items: center; min-height: 70vh; }
.entry-card { width: min(100%, 560px); padding: 36px; }
.entry-card h1 { margin: 12px 0; }
.entry-loader { padding: 28px 0; color: var(--console-muted); }
</style>
