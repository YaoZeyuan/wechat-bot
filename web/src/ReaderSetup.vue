<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { RouterLink } from 'vue-router'
import { api, readerImageUrl, type LocalReaderAccount, type RecentReaderMessage } from './api'
import { readerIdentity, refreshReaderContext, selectedReaderAccount, setReaderAccount } from './readerContext'
import { clearHistoryWorkspace } from './historyWorkspaceState'
import MessageImage from './MessageImage.vue'
import ConsoleIcon from './ConsoleIcon.vue'

const props = defineProps<{ standalone?: boolean }>()
const accounts = ref<LocalReaderAccount[]>([])
const activeAccount = ref<LocalReaderAccount | null>(null)
const busy = ref<'accounts' | 'keys' | 'select' | 'recent' | 'stopping' | ''>('accounts')
const accountError = ref('')
const note = ref('')
const messages = ref<RecentReaderMessage[]>([])
const warnings = ref<string[]>([])
const previewError = ref('')
const checked = ref(false)
const failedAvatars = ref(new Set<string>())
const switchTarget = ref<LocalReaderAccount | null>(null)
const switchError = ref('')
const helpOpen = ref(false)
const startedAt = ref(Date.now())
const now = ref(Date.now())
let clock: number | undefined
let disposed = false
const elapsed = computed(() => Math.max(0, Math.floor((now.value - startedAt.value) / 1000)))
const canBrowse = computed(() => checked.value && !previewError.value && !!activeAccount.value)
const stage = computed(() => busy.value === 'accounts' ? '发现本地账号' : busy.value === 'keys' ? '准备读取数据' : busy.value === 'recent' ? '验证聊天记录' : busy.value === 'stopping' ? '等待监听结束' : '切换读取账号')
const statusTitle = computed(() => busy.value ? stage.value : canBrowse.value ? warnings.value.length ? '数据部分可用' : '可以开始浏览了' : previewError.value ? '聊天记录暂时无法读取' : activeAccount.value ? '准备读取数据' : '选择你的读取账号')
const statusDescription = computed(() => busy.value ? '准备过程只会展示实际阶段，请稍候。' : canBrowse.value ? '已完成最近消息查询。浏览聊天不需要连接手机。' : activeAccount.value ? '检查本地缓存与消息数据库，完成后即可进入工作区。' : '选择一个本地账号，查看它的聊天记录和群聊。')
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium', hour12: false })
function label(account: LocalReaderAccount) { return account.nickname?.trim() || account.wechat_id?.trim() || '未获取昵称' }
function begin(value: typeof busy.value) {
  if (!busy.value) startedAt.value = Date.now()
  busy.value = value
}
function selected(candidate: LocalReaderAccount) { return readerIdentity(candidate) === readerIdentity(activeAccount.value) }

async function readRecent(account: LocalReaderAccount) {
  begin('recent')
  checked.value = false
  previewError.value = ''
  warnings.value = []
  messages.value = []
  try {
    const result = await api.recentReaderMessages(5)
    if (disposed) return
    if (result.account !== account.account || (result.database_path && result.database_path !== account.database_path)) {
      throw new Error('读取账号已在其他页面变更，请刷新账号列表后重新确认。')
    }
    messages.value = result.items
    warnings.value = result.warnings ?? []
    checked.value = true
  } catch (error) {
    if (!disposed) previewError.value = (error as Error).message
  } finally {
    if (!disposed) busy.value = ''
  }
}

async function discoverAccounts(prepare: boolean | 'auto' = false, force = false) {
  begin('accounts')
  accountError.value = ''
  previewError.value = ''
  checked.value = false
  messages.value = []
  warnings.value = []
  failedAvatars.value.clear()
  note.value = ''
  const previousIdentity = readerIdentity(activeAccount.value ?? selectedReaderAccount.value)
  try {
    let result = await refreshReaderContext(true)
    if (disposed) return
    accounts.value = result.items
    if (previousIdentity && previousIdentity !== readerIdentity(result.selected)) clearHistoryWorkspace()
    activeAccount.value = result.selected
    note.value = result.note ?? ''
    const needsKeys = result.selected ? !result.selected.keys_available
      : result.items.some(candidate => candidate.current_login && !candidate.keys_available)
    if (result.items.length && (force || prepare === true || (prepare === 'auto' && needsKeys))) {
      busy.value = 'keys'
      try {
        const initialized = await api.refreshLocalReaderKeys(force)
        if (disposed) return
        result = await refreshReaderContext(true)
        if (disposed) return
        accounts.value = result.items
        activeAccount.value = result.selected
        note.value = [initialized.note, result.note].filter(Boolean).join(' ')
      } catch (error) {
        if (!disposed) accountError.value = (error as Error).message
      }
    }
    if (!disposed && result.selected?.keys_available) await readRecent(result.selected)
  } catch (error) {
    if (!disposed) accountError.value = (error as Error).message
  } finally {
    if (!disposed) busy.value = ''
  }
}

async function applySelection(candidate: LocalReaderAccount) {
  begin('select')
  const selection = await api.selectLocalReaderAccount(candidate)
  clearHistoryWorkspace()
  setReaderAccount(selection)
  if (disposed) return
  activeAccount.value = selection
  checked.value = false
  note.value = props.standalone ? '' : '读取账号已切换。群与插件配置是本机共享设置，请核对后再启动监听。'
  switchTarget.value = null
  if (selection.keys_available) await readRecent(selection)
  else {
    messages.value = []
    previewError.value = ''
    warnings.value = []
  }
}

async function chooseAccount(candidate: LocalReaderAccount) {
  if (busy.value || selected(candidate)) return
  begin('select')
  accountError.value = ''
  switchError.value = ''
  try {
    if (!props.standalone) {
      const status = await api.readerStatus()
      if (disposed) return
      if (status.enabled || status.running) {
        switchTarget.value = candidate
        return
      }
    }
    await applySelection(candidate)
  } catch (error) {
    if (!disposed) accountError.value = (error as Error).message
  } finally { if (!disposed) busy.value = '' }
}

async function stopAndSwitch() {
  const candidate = switchTarget.value
  if (!candidate || busy.value) return
  begin('stopping')
  switchError.value = ''
  try {
    let status = await api.setReaderStatus(false)
    const deadline = Date.now() + 20000
    while (status.running || status.enabled) {
      if (disposed) return
      if (Date.now() >= deadline) throw new Error('当前读取尚未结束，账号没有切换。请稍候再试。')
      await new Promise(resolve => window.setTimeout(resolve, 400))
      status = await api.readerStatus()
    }
    if (!disposed) await applySelection(candidate)
  } catch (error) {
    if (!disposed) switchError.value = (error as Error).message
  } finally { if (!disposed) busy.value = '' }
}

onMounted(() => {
  clock = window.setInterval(() => { now.value = Date.now() }, 1000)
  void discoverAccounts('auto')
})
onUnmounted(() => { disposed = true; window.clearInterval(clock) })
</script>

<template>
  <main class="page reader-setup">
    <header class="topbar">
      <div><span class="eyebrow">连接你的聊天数据</span><h1>账号与读取</h1><p class="sub">选择本地账号，准备数据，然后开始浏览。</p></div>
      <a-button :loading="busy === 'accounts'" :disabled="!!busy" @click="discoverAccounts()">刷新账号列表</a-button>
    </header>
    <div class="account-reminder"><span class="reminder-mark">!</span><span>请使用微信小号，不要使用日常主号。</span><button class="text-button" @click="helpOpen = !helpOpen">{{ helpOpen ? '收起说明' : '使用说明' }}</button></div>
    <section v-if="helpOpen" class="card usage-help">
      <h2>准备开始</h2>
      <p>查看聊天：在 Windows 微信登录测试小号，并等待本地数据准备完成。已有有效缓存时，也可浏览离线记录。</p>
      <p>机器人回复：还需要连接测试手机、配置发送服务和群插件，再到「群机器人」启动监听。读取账号、机器人身份和手机登录账号需要分别核对。</p>
      <p>服务无法连接时，在项目根目录运行 <code>uv run dev-server</code>。完整安装步骤见项目 README。</p>
      <RouterLink v-if="!standalone" to="/wireless-debug">前往设备连接 →</RouterLink>
    </section>
    <div class="setup-grid">
      <section class="card accounts-panel" :aria-busy="busy === 'accounts'">
        <header class="card-head"><h2>本地账号 <span class="count">{{ accounts.length }}</span></h2><span class="section-caption">保存在这台电脑上</span></header>
        <div v-if="busy === 'accounts' && !accounts.length" class="loading-accounts" role="status"><div v-for="index in 2" :key="index" class="skeleton-account"><span></span><div></div></div><p>正在查找账号…</p></div>
        <div v-else-if="!accounts.length" class="setup-empty">
          <span class="empty-symbol"><ConsoleIcon name="account" /></span>
          <h3>{{ accountError ? '暂时无法读取账号' : '还没有发现本地账号' }}</h3>
          <p>{{ accountError ? '检查服务与数据目录后重试。' : '在电脑微信登录测试小号后，刷新账号列表。' }}</p>
          <a-button :disabled="!!busy" @click="discoverAccounts()">重新查找</a-button>
        </div>
        <p v-if="accounts.length > 1 && !activeAccount" class="selection-hint">找到多个账号，请选择本次要读取的账号。</p>
        <ul v-if="accounts.length" class="account-list">
          <li v-for="candidate in accounts" :key="candidate.database_path" :class="{ selected: selected(candidate) }">
            <div class="account-main">
              <div class="account-avatar">
                <img v-if="candidate.avatar_url && !failedAvatars.has(candidate.avatar_url)" :src="readerImageUrl(candidate.avatar_url)" alt="" referrerpolicy="no-referrer" @error="failedAvatars.add(candidate.avatar_url)" />
                <span v-else>{{ candidate.nickname?.slice(0, 1) || '微' }}</span>
              </div>
              <div class="account-identity">
                <strong>{{ label(candidate) }}</strong>
                <span v-if="candidate.wechat_id?.trim()" class="wechat-id">{{ candidate.wechat_id.trim() }}</span>
                <span v-else class="wechat-id">{{ candidate.nickname ? '微信号暂未获取' : candidate.account }}</span>
                <div class="account-badges"><span v-if="candidate.current_login" class="login-tag">当前登录</span><span v-if="selected(candidate)" class="selected-tag">当前读取</span></div>
              </div>
              <span v-if="selected(candidate)" class="selection-check" aria-label="当前读取账号">✓</span>
              <a-button v-else size="small" :disabled="!!busy" @click="chooseAccount(candidate)">使用此账号</a-button>
            </div>
            <details class="account-details"><summary>账号详情</summary><dl><dt>内部 ID</dt><dd>{{ candidate.account }}</dd><dt>数据目录</dt><dd>{{ candidate.database_path }}</dd><dt>联系人库</dt><dd>{{ candidate.keys_available ? '已有可用密钥' : '尚未准备好' }}</dd></dl></details>
          </li>
        </ul>
        <details class="diagnostic"><summary>没有找到想要的账号？</summary><p>请先在电脑版微信登录对应账号。自定义数据目录可通过后端环境变量 <code>WECHAT_DATA_DIR</code> 指定，重启服务后刷新账号列表。</p><p>“当前登录”根据微信进程使用的数据文件判断；“当前读取”表示本工作台的选择。</p></details>
      </section>

      <section class="card preparation-panel" :aria-busy="!!busy">
        <span class="eyebrow">读取准备</span>
        <ol class="preparation-steps" aria-label="准备进度">
          <li :class="{ done: !!accounts.length, active: busy === 'accounts' }"><span>{{ accounts.length ? '✓' : '1' }}</span>发现账号</li>
          <li :class="{ done: canBrowse, active: !!activeAccount && !canBrowse }"><span>{{ canBrowse ? '✓' : '2' }}</span>准备数据</li>
          <li :class="{ done: canBrowse }"><span>{{ canBrowse ? '✓' : '3' }}</span>开始浏览</li>
        </ol>
        <div class="readiness" :class="{ ready: canBrowse, partial: canBrowse && warnings.length }">
          <span class="readiness-icon"><ConsoleIcon :name="canBrowse ? 'chat' : 'account'" /></span>
          <h2>{{ statusTitle }}</h2>
          <p>{{ statusDescription }}</p>
          <p v-if="busy" class="elapsed" role="status">{{ stage }} · 已等待 {{ elapsed }} 秒<span v-if="busy === 'keys'">，首次准备可能需要一分钟以上</span></p>
          <div v-if="!busy" class="readiness-actions">
            <RouterLink v-if="canBrowse && !standalone" to="/history" class="primary-link">进入聊天记录 <span aria-hidden="true">→</span></RouterLink>
            <a-button v-if="activeAccount && !canBrowse" type="primary" @click="discoverAccounts(true)">准备 / 重试读取</a-button>
            <a-button v-if="canBrowse" @click="readRecent(activeAccount!)">重新验证</a-button>
          </div>
        </div>
        <p v-if="accountError" class="message error" role="alert">{{ accountError }}</p>
        <p v-if="previewError" class="message error" role="alert">{{ previewError }}</p>
        <div v-if="warnings.length" class="partial-notice" role="status"><strong>有部分内容暂时不可用</strong><p v-for="warning in warnings" :key="warning">{{ warning }}</p></div>
        <p v-if="note" class="prepare-note" role="status">{{ note }}</p>
        <details v-if="checked" class="recent-check">
          <summary>最近消息验证 <span>{{ messages.length ? messages.length + ' 条已读取' : '查询成功，暂无消息' }}</span></summary>
          <ol v-if="messages.length" class="message-list">
            <li v-for="message in messages" :key="(message.session_id || message.session_hash) + '/' + message.source_message_id">
              <div class="message-head"><strong>{{ message.sender || '未知发送者' }}</strong><time>{{ dateFormat.format(message.timestamp_ms) }}</time></div>
              <div v-if="message.text" class="message-text">{{ message.text }}</div>
              <MessageImage v-if="message.image" :image="message.image" />
              <span v-else-if="!message.text" class="hint">{{ message.kind === 'text' ? '（空白文本）' : '（其他类型消息）' }}</span>
            </li>
          </ol>
        </details>
        <details class="diagnostic"><summary>读取诊断与恢复</summary><p>普通刷新会复用已保存的密钥。仅在读取仍失败时重新获取；不会重启或操作微信界面。</p><a-button :disabled="!!busy || !accounts.length" @click="discoverAccounts(true, true)">重新获取密钥</a-button></details>
      </section>
    </div>
    <p class="setup-footnote">群与插件配置由本机共享。切换账号后，请重新核对机器人身份和运行条件。</p>
    <a-modal :visible="!!switchTarget" title="停止监听并切换账号" ok-text="停止监听并切换" :ok-loading="!!busy" :closable="!busy" :mask-closable="false" :esc-to-close="!busy" :cancel-button-props="{ disabled: !!busy }" @ok="stopAndSwitch" @cancel="!busy && (switchTarget = null)">
      <p>切换到「{{ switchTarget && label(switchTarget) }}」前，需要停止全局监听并等待当前读取结束。</p>
      <p>切换后不会自动恢复监听。已生成的发送任务可能继续执行。</p>
      <p v-if="busy" role="status">{{ stage }} · 已等待 {{ elapsed }} 秒</p>
      <a-alert v-if="switchError" type="error">{{ switchError }}</a-alert>
    </a-modal>
  </main>
</template>

<style scoped>
.reader-setup { max-width: 1340px; }
.topbar .sub { margin-top: 8px; }
.topbar > .arco-btn { margin-top: 16px; }
.account-reminder { display: flex; align-items: center; gap: 10px; margin: 4px 0 24px; padding: 11px 14px; border: 1px solid #efe3c8; background: #fffaf0; border-radius: 8px; color: #8b6933; font-size: 12px; }
.reminder-mark { display: grid; place-items: center; width: 16px; height: 16px; flex-shrink: 0; border: 1px solid #c4a472; border-radius: 50%; font-weight: 700; font-size: 10px; }
.text-button { margin-left: auto; padding: 0; background: none; border: 0; color: #8b6933; font-size: 12px; white-space: nowrap; text-decoration: underline; text-underline-offset: 3px; }
.usage-help p { color: var(--console-muted); font-size: 13px; }
.setup-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.1fr); gap: 24px; align-items: start; }
.setup-grid > .card { padding: 24px; border-radius: 10px; }
.card-head { margin-bottom: 22px; }
.card-head h2 { margin: 0; font-size: 15px; }
.count { margin-left: 8px; padding: 1px 7px; border-radius: 5px; background: #f1f3f6; color: var(--console-muted); font-size: 11px; font-weight: 500; }
.section-caption { color: #929bab; font-size: 11px; }
.account-list { margin: 0; padding: 0; list-style: none; display: grid; gap: 12px; }
.account-list li { border: 1px solid var(--console-border); border-radius: 8px; padding: 16px; }
.account-list li.selected { border-color: #adc3f6; background: #fafbff; }
.account-main { display: flex; align-items: center; gap: 12px; }
.account-avatar { display: grid; place-items: center; width: 44px; height: 44px; border-radius: 10px; background: #edf1f8; color: #70819d; font-size: 19px; flex-shrink: 0; overflow: hidden; }
.account-avatar img { width: 100%; height: 100%; object-fit: cover; }
.account-identity { flex: 1; min-width: 0; }
.account-identity strong { display: block; font-size: 14px; overflow-wrap: anywhere; }
.wechat-id { display: block; color: var(--console-muted); font-size: 11px; margin-top: 2px; overflow-wrap: anywhere; }
.account-badges { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 6px; }
.account-badges span { font-size: 10px; padding: 1px 6px; border-radius: 4px; }
.login-tag { background: #edf5ef; color: #528368; }.selected-tag { background: #edf2ff; color: var(--console-accent); }
.selection-check { display: grid; place-items: center; width: 20px; height: 20px; border-radius: 50%; background: var(--console-accent); color: white; font-size: 12px; }
.account-details { margin: 12px 0 0 56px; color: #8a93a1; font-size: 11px; }
.account-details summary { cursor: pointer; width: fit-content; }
.account-details dl { margin: 10px 0 0; }.account-details dt { color: var(--console-muted); }.account-details dd { margin: 3px 0 9px; overflow-wrap: anywhere; }
.preparation-steps { display: flex; justify-content: space-between; list-style: none; padding: 12px 0 22px; margin: 0; border-bottom: 1px solid #edf0f4; gap: 8px; }
.preparation-steps li { display: flex; align-items: center; gap: 6px; font-size: 11px; color: #9ca5b3; }
.preparation-steps li span { display: grid; place-items: center; width: 20px; height: 20px; border: 1px solid #e2e7ef; border-radius: 50%; font-size: 10px; }
.preparation-steps .active { color: var(--console-accent); }.preparation-steps .active span { border-color: #a3bbef; background: #f1f5ff; }
.preparation-steps .done { color: #587c68; }.preparation-steps .done span { background: #edf6f0; border-color: #dbece1; }
.readiness { padding: 30px 0 18px; }.readiness-icon { display: grid; place-items: center; width: 42px; height: 42px; border-radius: 12px; background: #f1f3f7; color: #8391a7; margin-bottom: 18px; }
.readiness.ready .readiness-icon { background: #eef5f0; color: #548769; }.readiness.partial .readiness-icon { background: #fff5df; color: #ac8035; }
.readiness h2 { font-size: 20px; font-weight: 600; margin-bottom: 8px; }.readiness p { color: var(--console-muted); font-size: 12px; line-height: 1.8; margin: 0; }
.readiness .elapsed { margin-top: 14px; color: var(--console-accent); }.readiness-actions { display: flex; align-items: center; gap: 12px; margin-top: 24px; flex-wrap: wrap; }
.primary-link { display: inline-flex; gap: 20px; align-items: center; background: var(--console-accent); color: white; padding: 9px 16px; border-radius: 6px; font-size: 13px; font-weight: 500; }
.primary-link:hover { background: #2650b8; text-decoration: none; }
.prepare-note,.partial-notice { font-size: 12px; line-height: 1.7; color: var(--console-muted); }.partial-notice { padding: 12px; border-radius: 6px; background: #fff8ec; color: #946a2b; }.partial-notice p { margin: 4px 0; }
.recent-check { border-top: 1px solid var(--console-border); margin-top: 16px; padding-top: 16px; }
.recent-check summary { cursor: pointer; font-size: 12px; color: var(--console-muted); }.recent-check summary span { float: right; color: #8c97a7; font-size: 11px; }
.message-list { list-style: none; margin: 16px 0 0; padding: 0; max-height: 380px; overflow: auto; }.message-list li { padding: 12px 0; }.message-list li + li { border-top: 1px solid #edf0f4; }
.message-head { display: flex; justify-content: space-between; gap: 12px; font-size: 11px; flex-wrap: wrap; }.message-head time { color: #8a94a3; }.message-text { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12px; margin-top: 7px; }
.setup-empty { text-align: center; padding: 34px 8px; }.setup-empty h3 { font-size: 14px; font-weight: 500; margin: 14px 0 8px; }.setup-empty p { font-size: 12px; color: var(--console-muted); }.empty-symbol { display: inline-grid; place-items: center; width: 48px; height: 48px; border-radius: 12px; background: #f1f4f8; color: #9ca9ba; }
.selection-hint { color: var(--console-muted); font-size: 12px; }.setup-footnote { margin: 6px 0 0; color: #8a94a4; font-size: 11px; }
.loading-accounts p { color: var(--console-muted); font-size: 12px; }.skeleton-account { display: flex; align-items: center; gap: 14px; padding: 20px 10px; }.skeleton-account span { width: 44px; height: 44px; border-radius: 10px; background: #edf0f5; }.skeleton-account div { height: 30px; width: 55%; border-radius: 5px; background: #f1f3f7; }
@media (max-width: 1100px) { .setup-grid { gap: 16px; }.setup-grid > .card { padding: 18px; }.section-caption { display: none; }.account-main { flex-wrap: wrap; }.account-details { margin-left: 0; } }
@media (max-width: 880px) { .setup-grid { grid-template-columns: 1fr; }.topbar { flex-wrap: wrap; gap: 14px; }.account-main { flex-wrap: nowrap; } }
</style>
