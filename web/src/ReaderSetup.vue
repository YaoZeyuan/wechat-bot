<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { RouterLink } from 'vue-router'
import { api, readerImageUrl, requestIdOf, type LocalReaderAccount, type RecentReaderMessage } from './api'
import { readerIdentity, refreshReaderContext, scanLocalAccounts, selectedReaderAccount, setReaderAccount } from './readerContext'
import { clearHistoryWorkspace } from './historyWorkspaceState'
import HistoryMessageBody from './HistoryMessageBody.vue'
import WorkspaceAvatar from './WorkspaceAvatar.vue'
import { isSystemMessage, withReaderDirection } from './messageTypes'
import ConsoleIcon from './ConsoleIcon.vue'
import TroubleshootingLink from './TroubleshootingLink.vue'

const props = defineProps<{ standalone?: boolean }>()
const accounts = ref<LocalReaderAccount[]>([])
const activeAccount = ref<LocalReaderAccount | null>(null)
const busy = ref<'accounts' | 'keys' | 'select' | 'check' | 'recent' | 'stopping' | ''>('accounts')
const accountError = ref('')
const note = ref('')
const messages = ref<RecentReaderMessage[]>([])
const previewRows = computed(() => messages.value.map(message => withReaderDirection(message, activeAccount.value)))
const warnings = ref<string[]>([])
const previewError = ref('')
const readinessError = ref('')
const readinessRequestId = ref<string>()
const previewRequestId = ref<string>()
const previewWarnings = ref<string[]>([])
const previewChecked = ref(false)
const refreshedAt = ref<string | null>(null)
const checked = ref(false)
const failedAvatars = ref(new Set<string>())
const switchTarget = ref<LocalReaderAccount | null>(null)
const switchError = ref('')
const helpOpen = ref(false)
const desktop = (window as Window & { wechatDesktop?: {
  chooseDatabaseDirectory: () => Promise<string | null>
  chooseKeyManifest: () => Promise<string | null>
} }).wechatDesktop
const supportsImport = ref(!!desktop)
const importing = ref(false)
const importAccount = ref('')
const importDirectory = ref('')
const importManifest = ref('')
const importError = ref('')
const startedAt = ref(Date.now())
const now = ref(Date.now())
let clock: number | undefined
let disposed = false
const elapsed = computed(() => Math.max(0, Math.floor((now.value - startedAt.value) / 1000)))
const canBrowse = computed(() => checked.value && !readinessError.value && !!activeAccount.value)
const stage = computed(() => busy.value === 'accounts' ? '加载本地账号' : busy.value === 'keys' ? '准备读取数据' : busy.value === 'check' ? '验证当前账号' : busy.value === 'recent' ? '读取最近消息' : busy.value === 'stopping' ? '等待监听结束' : '切换读取账号')
const statusTitle = computed(() => busy.value ? stage.value : canBrowse.value ? warnings.value.length ? '数据部分可用' : '可以开始浏览了' : readinessError.value ? '当前账号暂时无法读取' : activeAccount.value ? '准备读取数据' : '选择你的读取账号')
const statusDescription = computed(() => busy.value ? busy.value === 'recent' ? '最近消息需要查询多个消息库，可能比打开单个会话耗时更长。' : '准备过程只会展示实际阶段，请稍候。' : canBrowse.value ? '已验证当前账号的联系人和会话索引，可进入聊天。具体消息与图片在浏览时读取。' : activeAccount.value ? '只检查当前账号的本地数据，不扫描其他账号。' : '选择一个本地账号，查看它的聊天记录和群聊。')
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium', hour12: false })
function label(account: LocalReaderAccount) { return account.nickname?.trim() || account.wechat_id?.trim() || '未获取昵称' }
function recentMessageAuthor(message: RecentReaderMessage) {
  if (isSystemMessage(message)) return '系统消息'
  return withReaderDirection(message, activeAccount.value).direction === 'out' ? '我' : message.sender || '未知发送者'
}
function begin(value: typeof busy.value) {
  if (!busy.value) startedAt.value = Date.now()
  busy.value = value
}
function selected(candidate: LocalReaderAccount) { return readerIdentity(candidate) === readerIdentity(activeAccount.value) }
function confirmResult(account: LocalReaderAccount, result: { account: string; database_path?: string }) {
  if (result.account !== account.account || (result.database_path && result.database_path !== account.database_path)
    || readerIdentity(activeAccount.value) !== readerIdentity(account)
    || readerIdentity(selectedReaderAccount.value) !== readerIdentity(account)) {
    throw new Error('读取账号已在其他页面变更，请刷新账号列表后重新确认。')
  }
}

async function checkAccount(account: LocalReaderAccount) {
  begin('check')
  checked.value = false
  readinessError.value = ''
  warnings.value = []
  try {
    const result = await api.checkLocalReaderAccount()
    if (disposed) return
    confirmResult(account, result)
    if (!result.readable) throw new Error('当前账号的联系人或会话索引不可读，请重试读取。')
    warnings.value = result.warnings ?? []
    checked.value = true
    if (!account.keys_available) {
      const verified = { ...account, keys_available: true }
      activeAccount.value = verified
      accounts.value = accounts.value.map(item => readerIdentity(item) === readerIdentity(verified) ? verified : item)
      setReaderAccount(verified)
    }
  } catch (error) {
    if (!disposed) {
      readinessError.value = (error as Error).message
      readinessRequestId.value = requestIdOf(error)
    }
  } finally { if (!disposed) busy.value = '' }
}

async function readRecent(account: LocalReaderAccount) {
  if (busy.value || !activeAccount.value) return
  begin('recent')
  previewChecked.value = false
  previewError.value = ''
  previewWarnings.value = []
  messages.value = []
  try {
    const result = await api.recentReaderMessages(5)
    if (disposed) return
    confirmResult(account, result)
    messages.value = result.items
    previewWarnings.value = result.warnings ?? []
    previewChecked.value = true
  } catch (error) {
    if (!disposed) {
      previewError.value = (error as Error).message
      previewRequestId.value = requestIdOf(error)
    }
  } finally {
    if (!disposed) busy.value = ''
  }
}

async function discoverAccounts(prepare: boolean | 'auto' = false, force = false, scan = false) {
  if (busy.value && busy.value !== 'accounts') return
  begin('accounts')
  accountError.value = ''
  previewError.value = ''
  readinessError.value = ''
  checked.value = false
  previewChecked.value = false
  messages.value = []
  warnings.value = []
  previewWarnings.value = []
  failedAvatars.value.clear()
  note.value = ''
  const previousIdentity = readerIdentity(activeAccount.value ?? selectedReaderAccount.value)
  try {
    let result = await (scan ? scanLocalAccounts() : refreshReaderContext(true))
    if (disposed) return
    accounts.value = result.items
      supportsImport.value = !!desktop || !!result.key_import_supported
    if (previousIdentity && previousIdentity !== readerIdentity(result.selected)) clearHistoryWorkspace()
    activeAccount.value = result.selected
    note.value = result.note ?? ''
    refreshedAt.value = result.refreshed_at ?? null
    if (result.items.length && (force || prepare === true || (prepare === 'auto' && result.selected && !result.selected.keys_available))) {
      busy.value = 'keys'
      try {
        const initialized = await api.refreshLocalReaderKeys(force)
        if (disposed) return
        result = await refreshReaderContext(true)
        if (disposed) return
        accounts.value = result.items
        activeAccount.value = result.selected
        note.value = [initialized.note, result.note].filter(Boolean).join(' ')
        refreshedAt.value = result.refreshed_at ?? null
      } catch (error) {
        if (!disposed) accountError.value = (error as Error).message
      }
    }
    if (!disposed && result.selected) await checkAccount(result.selected)
  } catch (error) {
    if (!disposed) {
      accountError.value = (error as Error).message
      if (scan && activeAccount.value) await checkAccount(activeAccount.value)
    }
  } finally {
    if (!disposed) busy.value = ''
  }
}

async function applySelection(candidate: LocalReaderAccount) {
  begin('select')
  let preparationNote = ''
  let selection = await api.selectLocalReaderAccount(candidate)
  clearHistoryWorkspace()
  setReaderAccount(selection)
  if (disposed) return
  activeAccount.value = selection
  if (!selection.keys_available) {
    begin('keys')
    const initialized = await api.refreshLocalReaderKeys()
    preparationNote = initialized.note ?? ''
    const latest = await refreshReaderContext(true)
    selection = latest.selected ?? selection
    activeAccount.value = selection
    accounts.value = latest.items
    setReaderAccount(selection)
  }
  accounts.value = accounts.value.map(item => readerIdentity(item) === readerIdentity(selection) ? selection : item)
  checked.value = false
  readinessError.value = ''
  previewChecked.value = false
  messages.value = []
  previewError.value = ''
  previewWarnings.value = []
  warnings.value = []
  note.value = [preparationNote, props.standalone ? '' : '读取账号已切换。群与插件配置是本机共享设置，请核对后再启动监听。'].filter(Boolean).join(' ')
  switchTarget.value = null
  await checkAccount(selection)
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

function openImport() {
  importAccount.value = activeAccount.value?.account ?? ''
  importDirectory.value = activeAccount.value?.database_path ?? ''
  importManifest.value = ''
  importError.value = ''
  importing.value = true
}

async function chooseImportPath(kind: 'directory' | 'manifest') {
  importError.value = ''
  try {
    if (kind === 'manifest') {
      const path = await desktop?.chooseKeyManifest()
      if (path) importManifest.value = path
    } else {
      const path = await desktop?.chooseDatabaseDirectory()
      if (!path) return
      importDirectory.value = path
      let parts = path.split(/[\\/]/).filter(Boolean)
      if (parts.at(-1)?.toLowerCase() === 'db_storage') parts = parts.slice(0, -1)
      if (!importAccount.value) importAccount.value = (parts.at(-1) ?? '').replace(/^(wxid_.+)_[a-f0-9]{4}$/i, '$1')
    }
  } catch (error) {
    importError.value = (error as Error).message
  }
}

async function submitImport() {
  if (busy.value || !importAccount.value.trim() || !importDirectory.value.trim() || !importManifest.value.trim()) return
  begin('keys')
  importError.value = ''
  try {
    const account = await api.importLocalReaderAccount(importAccount.value.trim(), importDirectory.value.trim(), importManifest.value.trim())
    if (disposed) return
    clearHistoryWorkspace()
    setReaderAccount(account)
    activeAccount.value = account
    importing.value = false
    importManifest.value = ''
    busy.value = ''
    await discoverAccounts()
  } catch (error) {
    if (!disposed) importError.value = (error as Error).message
  } finally {
    if (!disposed) busy.value = ''
  }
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
      <div><h1>账号与读取</h1><p class="sub">选择本机账号，检查聊天记录的读取状态。</p></div>
      <a-button :loading="busy === 'accounts'" :disabled="!!busy" @click="discoverAccounts(false, false, true)"><template #icon><ConsoleIcon name="refresh" /></template>刷新账号列表</a-button>
    </header>
    <div class="account-reminder"><span class="reminder-mark">!</span><span>请使用微信小号，不要使用日常主号。</span><button class="text-button" @click="helpOpen = !helpOpen">{{ helpOpen ? '收起说明' : '使用说明' }}</button></div>
    <section v-if="helpOpen" class="card usage-help">
      <h2>准备开始</h2>
      <p>查看聊天：在 Windows 微信登录测试小号，并等待本地数据准备完成。已有有效缓存时，也可浏览离线记录。</p>
      <p>机器人回复：还需要连接测试手机、配置发送服务和群插件，再到「群机器人」启动监听。读取账号、机器人身份和手机登录账号需要分别核对。</p>
      <p v-if="supportsImport">首次准备数据会尝试读取当前登录账号的逐库密钥，并保存到本机供后续复用。也可选择数据目录和已有的逐库密钥 JSON 进行导入。</p>
      <p v-else>开发环境可在项目根目录运行 <code>pnpm dev:server</code>。完整安装步骤见项目 README。</p>
      <RouterLink v-if="!standalone" to="/wireless-debug">前往设备连接 →</RouterLink>
    </section>
    <div class="setup-grid">
      <section class="card accounts-panel" :aria-busy="busy === 'accounts'">
        <header class="card-head"><h2>本地账号 <span class="count">{{ accounts.length }}</span></h2><a-button v-if="supportsImport" size="small" :disabled="!!busy" @click="openImport">导入账号</a-button></header>
        <p class="cache-caption">手动刷新可更新账号资料与登录标记。<span v-if="refreshedAt">上次刷新 {{ dateFormat.format(new Date(refreshedAt)) }}</span></p>
        <div v-if="busy === 'accounts' && !accounts.length" class="loading-accounts" role="status"><div v-for="index in 2" :key="index" class="skeleton-account"><span></span><div></div></div><p>正在加载账号…</p></div>
        <div v-else-if="!accounts.length" class="setup-empty">
          <span class="empty-symbol"><ConsoleIcon name="account" /></span>
          <h3>{{ accountError ? '暂时无法读取账号' : '还没有发现本地账号' }}</h3>
          <p>{{ accountError ? '检查服务与数据目录后重试。' : supportsImport ? '选择数据目录和已有的逐库密钥清单。' : '在电脑微信登录测试小号后，刷新账号列表。' }}</p>
          <a-button v-if="!supportsImport" :disabled="!!busy" @click="discoverAccounts(false, false, true)">重新查找</a-button>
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
                <div class="account-badges"><span v-if="candidate.current_login" class="login-tag">上次检测登录</span><span v-if="selected(candidate)" class="selected-tag">当前读取</span></div>
              </div>
              <span v-if="selected(candidate)" class="selection-check" aria-label="当前读取账号">✓</span>
              <a-button v-else size="small" :disabled="!!busy" @click="chooseAccount(candidate)">使用此账号</a-button>
            </div>
            <details class="account-details"><summary>账号详情</summary><dl><dt>内部 ID</dt><dd>{{ candidate.account }}</dd><dt>数据目录</dt><dd>{{ candidate.database_path }}</dd><dt>联系人库</dt><dd>{{ candidate.keys_available ? '已有可用密钥' : '尚未准备好' }}</dd></dl></details>
          </li>
        </ul>
        <details v-if="!supportsImport" class="diagnostic"><summary>没有找到想要的账号？</summary><p>点击「刷新账号列表」重新发现本地账号，并更新昵称、头像和登录标记。自定义数据目录可通过后端环境变量 <code>WECHAT_DATA_DIR</code> 指定，重启服务后刷新账号列表。</p><p>“上次检测登录”是上次刷新时根据数据文件占用判断的结果，不代表实时在线；“当前读取”表示本工作台的选择。</p></details>
      </section>

      <section class="card preparation-panel" :aria-busy="!!busy">
        <h2 class="preparation-heading">读取准备</h2>
        <ol class="preparation-steps" aria-label="准备进度">
          <li :class="{ done: !!accounts.length, active: busy === 'accounts' }"><span>{{ accounts.length ? '✓' : '1' }}</span>发现账号</li>
          <li :class="{ done: canBrowse, active: !!activeAccount && !canBrowse }"><span>{{ canBrowse ? '✓' : '2' }}</span>准备数据</li>
          <li :class="{ done: canBrowse }"><span>{{ canBrowse ? '✓' : '3' }}</span>开始浏览</li>
        </ol>
        <div class="readiness" :class="{ ready: canBrowse, partial: canBrowse && warnings.length }">
          <span class="readiness-icon"><ConsoleIcon :name="canBrowse ? 'chat' : 'account'" /></span>
          <h3>{{ statusTitle }}</h3>
          <p>{{ statusDescription }}</p>
          <p v-if="busy" class="elapsed" role="status">{{ stage }} · 已等待 {{ elapsed }} 秒<span v-if="busy === 'keys'">，首次准备可能需要一分钟以上</span></p>
          <div v-if="!busy || busy === 'recent'" class="readiness-actions">
            <RouterLink v-if="canBrowse && !standalone" to="/history" class="primary-link">进入聊天记录 <span aria-hidden="true">→</span></RouterLink>
            <a-button v-if="activeAccount && !canBrowse && supportsImport" :disabled="!!busy" @click="openImport">导入密钥清单</a-button>
            <a-button v-if="activeAccount && !canBrowse" type="primary" :disabled="!!busy" @click="discoverAccounts(true)">准备 / 重试读取</a-button>
            <a-button v-if="canBrowse" :disabled="!!busy" @click="checkAccount(activeAccount!)">重新验证当前账号</a-button>
          </div>
        </div>
        <p v-if="accountError" class="message error" role="alert">{{ accountError }}
          <TroubleshootingLink v-if="!standalone" area="reader-prepare" :detail="accountError" />
        </p>
        <p v-if="readinessError" class="message error" role="alert">{{ readinessError }}
          <TroubleshootingLink v-if="!standalone" area="reader-check" :detail="readinessError" :request-id="readinessRequestId" />
        </p>
        <div v-if="warnings.length" class="partial-notice" role="status"><strong>有部分内容暂时不可用</strong><p v-for="warning in warnings" :key="warning">{{ warning }}</p></div>
        <p v-if="note" class="prepare-note" role="status">{{ note }}</p>
        <section v-if="activeAccount" class="recent-check">
          <div class="card-head"><h3>最近消息预览</h3><a-button size="small" :disabled="!!busy" :loading="busy === 'recent'" @click="readRecent(activeAccount!)">{{ previewChecked ? '重新读取最近消息' : '读取最近5条' }}</a-button></div>
          <p v-if="!previewChecked" class="hint">按需查询各消息库中的最近消息与图片，不影响进入聊天记录。</p>
          <p v-if="previewError" class="message error" role="alert">{{ previewError }}
            <TroubleshootingLink v-if="!standalone" area="reader-preview" :detail="previewError" :request-id="previewRequestId" />
          </p>
          <div v-if="previewWarnings.length" class="partial-notice" role="status">
            <p v-for="warning in previewWarnings" :key="warning">{{ warning }}
              <TroubleshootingLink v-if="!standalone" area="reader-preview" :detail="warning" />
            </p>
          </div>
          <details v-if="previewChecked">
          <summary>{{ messages.length ? messages.length + ' 条最近消息已读取' : '查询成功，暂无消息' }}</summary>
          <ol v-if="previewRows.length" class="message-list" aria-label="最近消息">
            <li v-for="message in previewRows" :key="(message.session_id || message.session_hash) + '/' + message.source_message_id"
              class="preview-row" :class="isSystemMessage(message) ? 'notice' : message.direction === 'out' ? 'outgoing' : 'incoming'">
              <WorkspaceAvatar v-if="!isSystemMessage(message)" :name="recentMessageAuthor(message)" :url="message.direction === 'out' ? activeAccount?.avatar_url || undefined : undefined" />
              <div class="preview-content">
                <div class="message-head"><strong :title="message.sender">{{ recentMessageAuthor(message) }}</strong><time>{{ dateFormat.format(message.timestamp_ms) }}</time></div>
                <HistoryMessageBody :message="message" recent />
              </div>
            </li>
          </ol>
          </details>
        </section>
        <details class="diagnostic"><summary>读取诊断与恢复</summary><p>刷新账号列表会更新账号资料与登录标记。当前账号读取失败时，可复用已保存密钥重试准备，或重新获取缺失密钥。</p><div class="row"><a-button :disabled="!!busy || !accounts.length" @click="discoverAccounts(true)">重试准备当前账号</a-button><a-button :disabled="!!busy || !accounts.length" @click="discoverAccounts(true, true)">重新获取密钥</a-button></div></details>
      </section>
    </div>
    <p class="setup-footnote">群与插件配置由本机共享。切换账号后，请重新核对机器人身份和运行条件。</p>
    <a-modal :visible="importing" title="导入本地账号" ok-text="导入并验证" :ok-loading="busy === 'keys'" :ok-button-props="{ disabled: !importAccount.trim() || !importDirectory.trim() || !importManifest.trim() }" :closable="!busy" :mask-closable="!busy" :esc-to-close="!busy" :cancel-button-props="{ disabled: !!busy }" @ok="submitImport" @cancel="!busy && (importing = false)">
      <div class="import-fields">
        <label for="import-account">账号 ID</label>
        <a-input id="import-account" v-model="importAccount" :disabled="!!busy" />
        <label for="import-directory">微信数据目录</label>
        <div class="import-path"><a-input id="import-directory" v-model="importDirectory" :disabled="!!busy" placeholder="账号目录或 db_storage 路径" /><a-button v-if="desktop" :disabled="!!busy" @click="chooseImportPath('directory')">选择目录</a-button></div>
        <label for="import-manifest">逐库密钥清单</label>
        <div class="import-path"><a-input id="import-manifest" v-model="importManifest" :disabled="!!busy" placeholder="已有逐库密钥 JSON 的路径" /><a-button v-if="desktop" :disabled="!!busy" @click="chooseImportPath('manifest')">选择文件</a-button></div>
        <a-alert v-if="importError" type="error">{{ importError }}</a-alert>
      </div>
    </a-modal>
    <a-modal :visible="!!switchTarget" title="停止监听并切换账号" ok-text="停止监听并切换" :ok-loading="!!busy" :closable="!busy" :mask-closable="false" :esc-to-close="!busy" :cancel-button-props="{ disabled: !!busy }" @ok="stopAndSwitch" @cancel="!busy && (switchTarget = null)">
      <p>切换到「{{ switchTarget && label(switchTarget) }}」前，需要停止全局监听并等待当前读取结束。</p>
      <p>切换后不会自动恢复监听。已生成的发送任务可能继续执行。</p>
      <p v-if="busy" role="status">{{ stage }} · 已等待 {{ elapsed }} 秒</p>
      <a-alert v-if="switchError" type="error">{{ switchError }}
        <TroubleshootingLink v-if="!standalone" area="reader-check" :detail="switchError" />
      </a-alert>
    </a-modal>
  </main>
</template>

<style scoped>
.reader-setup { max-width: 1280px; }
.topbar .sub { margin-top: 8px; }
.topbar { align-items: center; }
.topbar > .arco-btn { flex-shrink: 0; }
.topbar > .arco-btn svg { width: 15px; height: 15px; }
.account-reminder { display: flex; align-items: center; gap: 10px; margin: 0 0 18px; padding: 10px 14px; border: 1px solid #e7dcc3; background: #fffaf0; border-radius: 8px; color: #725322; font-size: 12px; }
.reminder-mark { display: grid; place-items: center; width: 16px; height: 16px; flex-shrink: 0; border: 1px solid #c4a472; border-radius: 50%; font-weight: 700; font-size: 10px; }
.text-button { margin-left: auto; padding: 0; background: none; border: 0; color: #8b6933; font-size: 12px; white-space: nowrap; text-decoration: underline; text-underline-offset: 3px; }
.usage-help p { color: var(--console-muted); font-size: 13px; }
.setup-grid { display: grid; grid-template-columns: minmax(0, .83fr) minmax(0, 1.17fr); gap: 18px; align-items: start; }
.setup-grid > .card { padding: clamp(16px, 2vw, 24px); border-radius: 12px; margin-bottom: 0; }
.card-head { margin-bottom: 12px; }
.accounts-panel .card-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.import-fields { display: grid; gap: 8px; }
.import-fields label:not(:first-child) { margin-top: 6px; }
.import-path { display: flex; gap: 8px; }
.card-head h2,.preparation-heading { margin: 0; font-size: 17px; }
.count { display: inline-block; vertical-align: middle; margin-left: 5px; padding: 1px 8px; border-radius: 12px; background: #eaf1e9; color: #395846; font-size: 12px; font-weight: 600; }
.cache-caption { margin: 0 0 16px; color: var(--console-muted); font-size: 12px; line-height: 1.6; }
.cache-caption span { display: block; }
.recent-check h3 { margin: 0; font-size: 13px; }
.account-list { margin: 0; padding: 0; list-style: none; display: grid; gap: 12px; }
.account-list li { border: 1px solid var(--console-border); border-radius: 8px; padding: 16px; }
.account-list li.selected { border-color: #9fc6ae; background: #eff7ef; }
.account-main { display: flex; align-items: center; gap: 12px; }
.account-avatar { display: grid; place-items: center; width: 44px; height: 44px; border-radius: 10px; background: #dceade; color: #345942; font-size: 19px; flex-shrink: 0; overflow: hidden; }
.account-avatar img { width: 100%; height: 100%; object-fit: cover; }
.account-identity { flex: 1; min-width: 0; }
.account-identity strong { display: block; font-size: 14px; overflow-wrap: anywhere; }
.wechat-id { display: block; color: var(--console-muted); font-size: 11px; margin-top: 2px; overflow-wrap: anywhere; }
.account-badges { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 6px; }
.account-badges span { font-size: 10px; padding: 1px 6px; border-radius: 4px; }
.login-tag { background: #e7eee7; color: #465d4f; }.selected-tag { background: #d2ead7; color: #235239; }
.selection-check { display: grid; place-items: center; width: 20px; height: 20px; border-radius: 50%; background: var(--console-accent); color: white; font-size: 12px; }
.account-details { margin: 12px 0 0 56px; color: var(--console-muted); font-size: 12px; }
.account-details summary { cursor: pointer; width: fit-content; }
.account-details dl { margin: 10px 0 0; }.account-details dt { color: var(--console-muted); }.account-details dd { margin: 3px 0 9px; overflow-wrap: anywhere; }
.preparation-steps { display: flex; list-style: none; padding: 14px 0 0; margin: 0; gap: 8px; }
.preparation-steps li { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--console-muted); }
.preparation-steps li:not(:last-child) { flex: 1; }
.preparation-steps li:not(:last-child)::after { content: ''; flex: 1; height: 1px; background: var(--console-border); }
.preparation-steps li span { display: grid; place-items: center; width: 20px; height: 20px; border: 1px solid var(--console-border); border-radius: 50%; font-size: 11px; }
.preparation-steps .active { color: var(--console-accent); }.preparation-steps .active span { border-color: #a7c6b1; background: #edf6ef; }
.preparation-steps .done { color: #396249; }.preparation-steps .done span { background: #dceee0; border-color: #cce1cf; }
.readiness { padding: 18px; margin: 20px 0 16px; border-radius: 9px; background: #f2f5f1; }
.readiness.ready { background: #edf6ee; }
.readiness.partial { background: #fbf6e9; }
.readiness-icon { display: grid; place-items: center; width: 34px; height: 34px; border-radius: 9px; background: white; color: #53705f; margin-bottom: 12px; }
.readiness.ready .readiness-icon { background: #eef5f0; color: #548769; }.readiness.partial .readiness-icon { background: #fff5df; color: #ac8035; }
.readiness h3 { font-size: 18px; font-weight: 650; margin: 0 0 6px; }.readiness p { color: var(--console-muted); font-size: 13px; line-height: 1.7; margin: 0; }
.readiness .elapsed { margin-top: 14px; color: var(--console-accent); }.readiness-actions { display: flex; align-items: center; gap: 12px; margin-top: 24px; flex-wrap: wrap; }
.primary-link { display: inline-flex; gap: 20px; align-items: center; background: var(--console-accent); color: white; padding: 9px 16px; border-radius: 6px; font-size: 13px; font-weight: 500; }
.primary-link:hover { background: #174e38; text-decoration: none; }
.prepare-note,.partial-notice { font-size: 12px; line-height: 1.7; color: var(--console-muted); }.partial-notice { padding: 12px; border-radius: 6px; background: #fff8ec; color: #946a2b; }.partial-notice p { margin: 4px 0; }
.recent-check { border-top: 1px solid var(--console-border); margin-top: 16px; padding-top: 16px; }
.recent-check summary { cursor: pointer; font-size: 12px; color: var(--console-muted); }.recent-check summary span { float: right; color: #8c97a7; font-size: 11px; }
.message-list { display: grid; gap: 16px; list-style: none; margin: 12px 0 0; padding: 14px 10px; max-height: 380px; overflow: auto; background: #f4f6f3; border-radius: 9px; }
.preview-row { --avatar-size: 29px; display: flex; align-items: flex-start; gap: 8px; min-width: 0; }
.preview-row.outgoing { flex-direction: row-reverse; }
.preview-content { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; min-width: 0; max-width: calc(100% - 37px); }
.outgoing .preview-content { align-items: flex-end; }
.preview-content :deep(.bubble) { max-width: 100%; }
.message-head { display: flex; align-items: baseline; gap: 4px 8px; flex-wrap: wrap; color: var(--console-muted); font-size: 11px; overflow-wrap: anywhere; }
.message-head strong { font-weight: 550; }
.outgoing .message-head { justify-content: flex-end; }
.preview-row.notice { justify-content: center; text-align: center; }
.notice .preview-content,.notice .message-head { align-items: center; justify-content: center; }
.notice :deep(.bubble) { color: var(--console-muted); border: 0; background: transparent; padding: 0; }
.setup-empty { text-align: center; padding: 34px 8px; }.setup-empty h3 { font-size: 14px; font-weight: 500; margin: 14px 0 8px; }.setup-empty p { font-size: 12px; color: var(--console-muted); }.empty-symbol { display: inline-grid; place-items: center; width: 48px; height: 48px; border-radius: 12px; background: #f1f4f8; color: #9ca9ba; }
.selection-hint { color: var(--console-muted); font-size: 12px; }.setup-footnote { margin: 14px 0 0; color: var(--console-muted); font-size: 12px; }
.loading-accounts p { color: var(--console-muted); font-size: 12px; }.skeleton-account { display: flex; align-items: center; gap: 14px; padding: 20px 10px; }.skeleton-account span { width: 44px; height: 44px; border-radius: 10px; background: #edf0f5; }.skeleton-account div { height: 30px; width: 55%; border-radius: 5px; background: #f1f3f7; }
@media (max-width: 1100px) { .setup-grid { gap: 16px; }.setup-grid > .card { padding: 18px; }.account-main { flex-wrap: wrap; }.account-details { margin-left: 0; } }
@media (max-width: 880px) { .setup-grid { grid-template-columns: 1fr; }.topbar { flex-wrap: wrap; gap: 14px; }.account-main { flex-wrap: nowrap; } }
</style>
