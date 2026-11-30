<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { RouterLink } from 'vue-router'
import { api, readerImageUrl, type LocalReaderAccount, type RecentReaderMessage } from './api'
import MessageImage from './MessageImage.vue'

defineProps<{ standalone?: boolean }>()

const accounts = ref<LocalReaderAccount[]>([])
const activeAccount = ref<LocalReaderAccount | null>(null)
const busy = ref<'accounts' | 'keys' | 'select' | 'recent' | ''>('accounts')
const accountError = ref('')
const note = ref('')
const messages = ref<RecentReaderMessage[]>([])
const warnings = ref<string[]>([])
const previewError = ref('')
const failedAvatars = ref(new Set<string>())
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
})

async function readRecent(account: LocalReaderAccount) {
  busy.value = 'recent'
  previewError.value = ''
  warnings.value = []
  messages.value = []
  try {
    const result = await api.recentReaderMessages(5)
    if (result.account !== account.account || (result.database_path && result.database_path !== account.database_path)) {
      throw new Error('当前读取账号已变更，请重新查找账号。')
    }
    messages.value = result.items
    warnings.value = result.warnings ?? []
  } catch (error) {
    previewError.value = (error as Error).message
  } finally {
    busy.value = ''
  }
}

async function discoverAccounts(force = false) {
  busy.value = 'accounts'
  accountError.value = ''
  activeAccount.value = null
  accounts.value = []
  messages.value = []
  warnings.value = []
  previewError.value = ''
  failedAvatars.value.clear()
  note.value = ''
  try {
    let result = await api.localReaderAccounts()
    accounts.value = result.items
    activeAccount.value = result.selected
    note.value = result.note ?? ''
    const needsKeys = result.items.some(candidate => candidate.current_login && !candidate.keys_available)
      || (result.items.length > 0 && !result.items.some(candidate => candidate.keys_available))
    if (force || needsKeys) {
      busy.value = 'keys'
      try {
        const initialized = await api.refreshLocalReaderKeys(force)
        result = await api.localReaderAccounts()
        accounts.value = result.items
        activeAccount.value = result.selected
        note.value = [initialized.note, result.note].filter(Boolean).join(' ')
      } catch (error) {
        accountError.value = (error as Error).message
      }
    }
    if (result.selected) await readRecent(result.selected)
  } catch (error) {
    accountError.value = (error as Error).message
  } finally {
    busy.value = ''
  }
}

async function chooseAccount(candidate: LocalReaderAccount) {
  if (busy.value) return
  busy.value = 'select'
  accountError.value = ''
  try {
    const selection = await api.selectLocalReaderAccount(candidate)
    activeAccount.value = selection
    note.value = ''
    await readRecent(selection)
  } catch (error) {
    accountError.value = (error as Error).message
  } finally {
    busy.value = ''
  }
}

onMounted(() => discoverAccounts())
</script>

<template>
  <main class="page reader-setup">
    <header class="topbar">
      <h1>微信读取配置</h1>
      <RouterLink v-if="!standalone" to="/history">查看聊天记录</RouterLink>
    </header>
    <section class="card">
      <header class="card-head">
        <h2>本地账号</h2>
        <a-button :loading="busy === 'accounts' || busy === 'keys'" :disabled="!!busy" @click="discoverAccounts(true)">重新读取</a-button>
      </header>
      <p v-if="busy === 'accounts'" role="status">正在查找账号…</p>
      <p v-if="busy === 'keys'" role="status">正在读取已登录微信的账号资料，请保持微信登录。首次读取可能需要一分钟以上…</p>
      <p v-if="accountError" class="message error" role="alert">{{ accountError }}</p>
      <p v-if="note" role="status">{{ note }}</p>
      <p v-if="!busy && !accountError && !note && !accounts.length">未找到可以读取的本地账号。</p>
      <p v-if="!busy && !accounts.length" class="hint">
        如果微信数据保存在自定义目录，可通过后端环境变量 <code>WECHAT_DATA_DIR</code> 指定，再重新查找账号。
      </p>
      <p v-if="accounts.length > 1 && !activeAccount" role="status">找到多个账号，请选择要读取的账号。</p>
      <ul v-if="accounts.length" class="account-list">
        <li v-for="candidate in accounts" :key="candidate.database_path">
          <div class="account-avatar">
            <img v-if="candidate.avatar_url && !failedAvatars.has(candidate.avatar_url)"
                 :src="readerImageUrl(candidate.avatar_url)" alt="账号头像" width="48" height="48"
                 referrerpolicy="no-referrer" @error="failedAvatars.add(candidate.avatar_url)">
            <span v-else class="avatar-placeholder" role="img" aria-label="暂无头像" title="暂无头像"></span>
          </div>
          <div class="account-identity">
            <div class="account-title">
              <strong class="account-name">{{ candidate.nickname?.trim() || '未获取昵称' }}</strong>
              <span v-if="candidate.current_login" class="tag ok">当前登录</span>
            </div>
            <div v-if="candidate.wechat_id?.trim()" class="account-id">微信号 · {{ candidate.wechat_id.trim() }}</div>
            <div class="account-id">账号 ID · {{ candidate.account }}</div>
            <div class="account-path">{{ candidate.database_path }}</div>
          </div>
          <span v-if="candidate.database_path === activeAccount?.database_path" class="tag ok">已选择</span>
          <a-button v-else :disabled="!!busy" @click="chooseAccount(candidate)">使用此账号</a-button>
        </li>
      </ul>
    </section>

    <section v-if="activeAccount" class="card" :aria-busy="busy === 'recent'">
      <header class="card-head">
        <h2>最近 5 条消息</h2>
        <a-button :loading="busy === 'recent'" :disabled="!!busy" @click="readRecent(activeAccount)">刷新消息</a-button>
      </header>
      <p v-if="previewError" class="message error" role="alert">{{ previewError }}</p>
      <p v-for="warning in warnings" :key="warning" class="warn-text" role="status">{{ warning }}</p>
      <p v-if="busy === 'recent'" role="status">正在读取…</p>
      <p v-else-if="!previewError && !messages.length">没有可展示的消息。</p>
      <ol v-else-if="messages.length" class="message-list">
        <li v-for="message in messages" :key="(message.session_id || message.session_hash) + '/' + message.source_message_id">
          <div class="message-head">
            <strong>{{ message.sender || '未知发送者' }}</strong>
            <time>{{ dateFormat.format(message.timestamp_ms) }}</time>
          </div>
          <div class="session-id">{{ message.session_id ? '会话' : '会话哈希' }} {{ message.session_id || message.session_hash }}</div>
          <div v-if="message.text" class="message-text">{{ message.text }}</div>
          <MessageImage v-if="message.image" :image="message.image" />
          <span v-else-if="!message.text" class="hint">{{ message.kind === 'text' ? '（空白文本）' : '（其他类型消息）' }}</span>
        </li>
      </ol>
    </section>

  </main>
</template>

<style scoped>
.reader-setup { max-width: 980px; }
.reader-setup .topbar { align-items: baseline; flex-wrap: wrap; }
.account-list, .message-list { list-style: none; padding: 0; margin: 0; }
.account-list li, .message-list li { padding: 12px 0; }
.account-list li + li, .message-list li + li { border-top: 1px solid var(--console-border); }
.account-list li { display: grid; grid-template-columns: 48px minmax(0, 1fr) auto; align-items: center; gap: 12px; }
.account-avatar { display: grid; width: 48px; height: 48px; place-items: center; overflow: hidden; border-radius: 10px; background: #edf1f4; }
.account-avatar img { display: block; width: 100%; height: 100%; object-fit: cover; }
.avatar-placeholder { display: grid; justify-items: center; gap: 2px; }
.avatar-placeholder::before, .avatar-placeholder::after { content: ''; background: #98a4b2; }
.avatar-placeholder::before { width: 12px; height: 12px; border-radius: 50%; }
.avatar-placeholder::after { width: 23px; height: 10px; border-radius: 12px 12px 4px 4px; }
.account-identity { min-width: 0; overflow-wrap: anywhere; }
.account-title { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.account-name { display: block; margin-bottom: 2px; font-size: 16px; }
.account-id, .account-path, .session-id, time { font-size: 12px; color: #56657b; }
.account-path { margin-top: 1px; }
.message-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.session-id, .message-head, .message-text { overflow-wrap: anywhere; }
.message-head { flex-wrap: wrap; }
.message-text { white-space: pre-wrap; margin-top: 4px; }
</style>
