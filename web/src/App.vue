<script setup lang="ts">
import TroubleshootingLink from './TroubleshootingLink.vue'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import { api, type Conversation } from './api'
import { readerIdentity, selectedReaderAccount } from './readerContext'
import { rememberSenderDraft, takeSenderDraft, type GroupMember as Member, type TargetKind as Kind } from './senderDraft'
import SenderOptions from './SenderOptions.vue'

type Job = Awaited<ReturnType<typeof api.senderJob>>
type Part = { type: 'text'; text: string; mentions?: { username: string; group_nickname: string; remark?: string }[]; mention_position?: 'start' | 'end' } | { type: 'image' | 'file'; asset_id: string }
const targetTypes: Record<Kind, string> = { file_helper: '文件传输助手', contact: '联系人', group: '群聊' }
const restored = takeSenderDraft(readerIdentity(selectedReaderAccount.value))
const kind = ref<Kind>(restored?.kind ?? 'file_helper')
const selected = ref<Conversation | undefined>(restored?.selected)
const phoneName = ref(restored?.phoneName ?? '')
const query = ref(restored?.query ?? '')
const hits = ref<Conversation[]>([])
const loadingHits = ref(false)
const hasMore = ref(false)
const lookupError = ref('')
let lookupVersion = 0
let appliedQuery = ''
const body = ref(restored?.body ?? '')
const files = ref<File[]>(restored?.files ?? [])
const uploadError = ref('')
const members = ref<Member[]>(restored?.members ?? [])
const mentionedIds = ref<string[]>(restored?.mentionedIds ?? [])
const position = ref<'end' | 'start'>(restored?.position ?? 'end')
const memberOpen = ref(false)
const memberError = ref('')
const loadingMembers = ref(false)
const membersFor = ref(restored?.members.length ? restored.selected?.id : '')
let memberVersion = 0
const dryRun = ref(restored?.dryRun ?? false)
const connected = ref<boolean | null>(null)
const deviceError = ref('')
const checking = ref(false)
const submitting = ref(false)
const status = ref('')
const taskName = ref('')
const jobId = ref('')
const steps = ref<string[]>([])
const error = ref('')
const screen = ref('')
const screenOpen = ref(false)
const screenError = ref('')
const loadingScreen = ref(false)
const legacyProgress = ref<string[]>([])
let screenVersion = 0
let timer: number | undefined
let liveTimer: number | undefined
let disposed = false
let keepDraftForDeviceSetup = false
const problem = (cause: unknown) => cause instanceof Error ? cause.message : String(cause)
const name = computed(() => kind.value === 'file_helper' ? targetTypes.file_helper : phoneName.value.trim())
const count = computed(() => files.value.length + Number(!!body.value.trim()))
const selectedMembers = computed(() => members.value.filter(m => mentionedIds.value.includes(m.id)))
const taskLabels: Record<string, string> = { preparing: '正在准备', queued: '排队中', running: '执行中', completed: '已完成', failed: '执行失败', uncertain: '待核对', unknown: '结果待确认', upload_failed: '附件上传失败' }
const itemLabels: Record<string, string> = { pending: '未执行', checked: '演练通过', sent: '已发送', uncertain: '待核对', failed: '失败' }
const canSubmit = computed(() => !submitting.value && connected.value === true && count.value > 0 && count.value <= 20 &&
  (kind.value === 'file_helper' || (!!selected.value && !!name.value)) && (!mentionedIds.value.length || !!body.value.trim()))

async function search(append = false) {
  const version = ++lookupVersion
  lookupError.value = ''
  if (!append) { appliedQuery = query.value.trim(); hits.value = []; hasMore.value = false }
  if (kind.value === 'file_helper') { loadingHits.value = false; return }
  loadingHits.value = true
  try {
    const page = await api.conversations(appliedQuery, kind.value === 'group' ? 'group' : 'private', append ? hits.value.length : 0)
    if (version === lookupVersion) { hits.value.push(...page.items); hasMore.value = page.has_more }
  } catch (cause) { if (version === lookupVersion) lookupError.value = problem(cause) }
  finally { if (version === lookupVersion) loadingHits.value = false }
}
function choose(item?: Conversation) {
  selected.value = item
  phoneName.value = item?.name ?? ''
  memberVersion++; members.value = []; mentionedIds.value = []; memberOpen.value = false
  membersFor.value = ''; memberError.value = ''; loadingMembers.value = false
}
watch([kind, () => readerIdentity(selectedReaderAccount.value)], ([, account], [, previousAccount]) => {
  if (previousAccount && previousAccount !== account) {
    body.value = ''; files.value = []; uploadError.value = ''; dryRun.value = false
  }
  choose(); query.value = ''; void search()
}, { flush: 'sync' })
async function loadMembers() {
  const id = selected.value?.id
  if (kind.value !== 'group' || !id || membersFor.value === id || loadingMembers.value) return
  const version = ++memberVersion
  loadingMembers.value = true; memberError.value = ''
  try {
    const result = await api.groupMembers(id)
    if (version === memberVersion) { members.value = result; membersFor.value = id }
  } catch (cause) { if (version === memberVersion) memberError.value = problem(cause) }
  finally { if (version === memberVersion) loadingMembers.value = false }
}
function toggleMembers() {
  memberOpen.value = !memberOpen.value
  if (memberOpen.value) void loadMembers()
}
function pickFiles(event: Event) {
  const input = event.target as HTMLInputElement
  const added = Array.from(input.files ?? [])
  input.value = ''
  uploadError.value = ''
  for (const file of added) {
    if (!/\.(png|jpe?g|txt|pdf)$/i.test(file.name) || !file.size || file.size > 20 * 1024 * 1024) {
      uploadError.value = '请选择非空的 PNG、JPEG、TXT 或 PDF，每个文件最多 20 MB。'
      return
    }
  }
  if (files.value.length + added.length > 20) { uploadError.value = '每个任务最多 20 条文字和附件。'; return }
  files.value.push(...added)
}
async function checkDevice() {
  if (checking.value) return
  checking.value = true
  try { connected.value = (await api.senderStatus()).connected; deviceError.value = '' }
  catch (cause) { connected.value = null; deviceError.value = problem(cause) }
  finally { checking.value = false }
}
function closeScreen() {
  screenOpen.value = false; screenVersion++; loadingScreen.value = false
  if (screen.value) URL.revokeObjectURL(screen.value)
  screen.value = ''; screenError.value = ''
}
async function capture() {
  if (loadingScreen.value || disposed) return
  screenOpen.value = true; loadingScreen.value = true; screenError.value = ''
  const version = ++screenVersion
  try {
    const blob = await api.senderScreen()
    if (disposed || version !== screenVersion) return
    if (screen.value) URL.revokeObjectURL(screen.value)
    screen.value = URL.createObjectURL(blob)
  } catch (cause) { if (version === screenVersion) screenError.value = problem(cause) }
  finally { if (version === screenVersion) loadingScreen.value = false }
}
function showJob(result: Job) {
  status.value = result.status
  steps.value = [...result.steps]
  if (!['running', 'queued'].includes(result.status))
    steps.value.push(...result.items.map((item, index) => '第 ' + (index + 1) + ' 条 · ' + (itemLabels[item] ?? item)))
}
async function send() {
  if (!canSubmit.value) return
  const recipient = { kind: kind.value, name: name.value, id: selected.value?.id ?? 'filehelper' }
  const text = body.value
  const attachments = [...files.value]
  const mode = dryRun.value ? 'dry_run' : 'send'
  const mentions = selectedMembers.value.map(m => ({
    username: m.original_name || m.group_nickname || m.name,
    group_nickname: m.group_nickname || m.original_name || m.name,
    ...(m.remark ? { remark: m.remark } : {}),
  }))
  const mentionPosition = position.value
  const account = readerIdentity(selectedReaderAccount.value)
  submitting.value = true; error.value = ''; jobId.value = ''; steps.value = []; status.value = 'preparing'
  taskName.value = recipient.name + ' · ' + (mode === 'dry_run' ? '演练' : '实际发送')
  liveTimer = window.setInterval(() => { if (screenOpen.value && !document.hidden) void capture() }, 1000)
  try {
    const messages: Part[] = []
    for (const file of attachments) {
      steps.value.push('上传附件 · ' + file.name)
      const id = crypto.randomUUID()
      await api.uploadSenderAsset(id, file)
      if (disposed) return
      messages.push({ type: /\.(png|jpe?g)$/i.test(file.name) ? 'image' : 'file', asset_id: id })
    }
    if (recipient.kind !== 'file_helper' && readerIdentity(selectedReaderAccount.value) !== account)
      throw new Error('读取账号已切换，请重新选择收件人。')
    if (text.trim()) messages.push({ type: 'text', text, ...(mentions.length ? { mentions, mention_position: mentionPosition } : {}) })
    jobId.value = crypto.randomUUID()
    let result = await api.submitSenderJob({ version: 1, request_id: jobId.value, mode, target: recipient, messages })
    while (!disposed) {
      showJob(result)
      if (result.status !== 'queued' && result.status !== 'running') break
      await new Promise(resolve => window.setTimeout(resolve, 500))
      if (disposed) return
      result = await api.senderJob(jobId.value)
    }
  } catch (cause) {
    status.value = jobId.value ? 'unknown' : 'failed'
    error.value = problem(cause)
  } finally { submitting.value = false; window.clearInterval(liveTimer) }
}
onBeforeRouteLeave(to => {
  keepDraftForDeviceSetup = to.path === '/wireless-debug' && !submitting.value
})
onUnmounted(() => {
  if (keepDraftForDeviceSetup) {
    rememberSenderDraft({
      account: readerIdentity(selectedReaderAccount.value), kind: kind.value, selected: selected.value,
      phoneName: phoneName.value, query: query.value, body: body.value, files: files.value,
      members: members.value, mentionedIds: mentionedIds.value, position: position.value, dryRun: dryRun.value,
    })
  }
  disposed = true
  lookupVersion++
  memberVersion++
  window.clearInterval(timer)
  window.clearInterval(liveTimer)
  closeScreen()
})
onMounted(() => {
  if (restored && kind.value !== 'file_helper') void search()
  void checkDevice()
  void api.senderProgress().then(result => { legacyProgress.value = result.steps }).catch(() => {})
  timer = window.setInterval(() => { if (!document.hidden && !submitting.value) void checkDevice() }, 5000)
})
</script>

<template>
  <main class="console-page sender-page">
    <header class="console-page-heading">
      <div><h1>发送调试</h1><p>选择收件人，在测试手机上演练或发送消息。</p></div>
      <RouterLink to="/sender-history">查看发送记录 →</RouterLink>
    </header>
    <div class="sender-grid">
      <section class="console-panel editor">
        <h2>收件人</h2>
        <fieldset class="choice-row" :disabled="submitting"><legend class="sr">收件人类型</legend>
          <label v-for="(label, value) in targetTypes" :key="value">
            <input v-model="kind" type="radio" name="recipient-kind" :value="value" /><span>{{ label }}</span>
          </label>
        </fieldset>
        <div v-if="kind !== 'file_helper'" class="lookup">
          <form class="search-line" @submit.prevent="search()">
            <input v-model="query" aria-label="查找会话" placeholder="按昵称、备注或账号查找" :disabled="submitting" />
            <button class="ghost" :disabled="submitting || loadingHits">查找</button>
          </form>
          <p v-if="lookupError" class="bad" role="alert">
            {{ lookupError }} <button type="button" class="text-btn" @click="search()">重试</button>
            <TroubleshootingLink area="sender-debug" :detail="lookupError" />
          </p>
          <label v-if="hits.length || selected">目标会话
            <select :value="selected?.id ?? ''" :disabled="submitting || loadingHits" @change="choose(hits.find(item => item.id === ($event.target as HTMLSelectElement).value))">
              <option value="">选择{{ targetTypes[kind] }}</option>
              <option v-if="selected && !hits.some(item => item.id === selected?.id)" :value="selected.id">{{ selected.name }}</option>
              <option v-for="item in hits" :key="item.id" :value="item.id">{{ item.name }} · {{ item.id }}</option>
            </select>
          </label>
          <p v-if="loadingHits" role="status">正在读取会话…</p>
          <p v-else-if="!hits.length && !lookupError">没有找到匹配的会话。</p>
          <button v-if="hasMore" type="button" class="text-btn" :disabled="loadingHits || submitting" @click="search(true)">加载更多会话</button>
          <label v-if="selected">手机端会话名称<input v-model="phoneName" :disabled="submitting" maxlength="256" /></label>
        </div>
        <hr />
        <h2><label for="debug-body">消息内容</label></h2>
        <textarea id="debug-body" v-model="body" rows="5" :disabled="submitting" maxlength="262144" placeholder="输入要发送的文字，也可以只添加附件" />
        <div v-if="kind === 'group' && selected" class="member-tools">
          <button type="button" class="text-btn" :aria-expanded="memberOpen" :disabled="submitting" @click="toggleMembers">@ 群成员<span v-if="mentionedIds.length">（{{ mentionedIds.length }}）</span></button>
          <div v-if="memberOpen" class="mentions">
            <p v-if="loadingMembers" role="status">正在读取群成员…</p>
            <p v-else-if="memberError" class="bad">
              {{ memberError }} <button class="text-btn" @click="loadMembers">重试</button>
              <TroubleshootingLink area="sender-debug" :detail="memberError" />
            </p>
            <p v-else-if="!members.length">当前群没有可读取的成员。</p>
            <fieldset v-else class="member-list" :disabled="submitting"><legend class="sr">选择要提醒的成员，最多 10 位</legend>
              <label v-for="m in members" :key="m.id"><input v-model="mentionedIds" type="checkbox" :value="m.id" :disabled="!mentionedIds.includes(m.id) && mentionedIds.length >= 10" /> {{ m.name }}<small>{{ m.remark || m.original_name }}</small></label>
            </fieldset>
            <label v-if="mentionedIds.length">@ 位置<select v-model="position" :disabled="submitting"><option value="end">正文之后</option><option value="start">正文之前</option></select></label>
          </div>
        </div>
        <div class="attach-head"><label for="debug-files">附件</label><small>PNG、JPEG、TXT、PDF，每个最多 20 MB</small></div>
        <input id="debug-files" type="file" multiple accept=".png,.jpg,.jpeg,.txt,.pdf" :disabled="submitting" @change="pickFiles" />
        <p v-if="uploadError" class="bad" role="alert">{{ uploadError }}</p>
        <ul v-if="files.length" class="file-list"><li v-for="(file, index) in files" :key="index"><span>{{ file.name }}</span>
          <button type="button" class="text-btn" :aria-label="'移除 ' + file.name" :disabled="submitting" @click="files.splice(index, 1)">移除</button></li></ul>
      </section>
      <aside class="sender-side">
        <section class="console-panel check-panel"><h2>核对任务</h2>
          <dl><div><dt>收件人</dt><dd>{{ name || '待选择' }}</dd></div>
            <div><dt>消息</dt><dd>{{ body.trim() ? body.length + ' 字文本' : '无文本' }} · {{ files.length }} 个附件</dd></div>
            <div v-if="mentionedIds.length"><dt>@ 成员</dt><dd>{{ selectedMembers.map(m => m.name).join('、') }}</dd></div>
          </dl>
          <p v-if="files.length && body.trim()" class="muted">附件按列表顺序发送，随后发送文字。</p>
          <fieldset class="choice-row modes" :disabled="submitting"><legend>执行方式</legend>
            <label><input v-model="dryRun" type="radio" name="send-mode" :value="true" /><span>仅演练</span></label>
            <label><input v-model="dryRun" type="radio" name="send-mode" :value="false" /><span>实际发送</span></label>
          </fieldset>
          <p class="muted">{{ dryRun ? '演练会操作手机上的微信，并停在发送确认之前。' : '提交后，手机会向所选会话发送上述内容。' }}</p>
          <div class="device-line"><span role="status" :class="{ connected }">{{ connected === null ? '设备状态待确认' : connected ? '发送设备已连接' : '发送设备未连接' }}</span>
            <button type="button" class="text-btn" :disabled="checking || submitting" @click="checkDevice">{{ checking ? '检查中…' : '刷新' }}</button></div>
          <p v-if="deviceError" class="bad">
            {{ deviceError }}
            <TroubleshootingLink area="sender-debug" :detail="deviceError" />
          </p>
          <RouterLink v-if="connected !== true" to="/wireless-debug">前往设备连接 →</RouterLink>
          <p v-if="count > 20 || (mentionedIds.length && !body.trim())" class="bad">{{ count > 20 ? '每个任务最多 20 条文字和附件。' : '请填写要和 @ 成员一起发送的正文。' }}</p>
          <button class="primary submit" type="button" :disabled="!canSubmit" @click="send">{{ submitting ? '任务处理中…' : dryRun ? '开始演练' : '实际发送' }}</button>
        </section>
        <section class="console-panel task-panel"><h2>任务进度</h2>
          <template v-if="status">
            <div class="progress-heading"><strong class="job-caption">{{ taskName }}</strong><strong role="status" :data-state="status">{{ taskLabels[status] || status }}</strong></div>
            <p v-if="error" class="bad" role="alert">
              {{ error }}
              <TroubleshootingLink area="sender-debug" :detail="error" />
            </p>
            <p v-if="status === 'uncertain' || status === 'unknown'" class="muted">请先核对手机会话和发送记录，再决定是否重发。</p>
            <ol v-if="steps.length" class="step-list"><li v-for="(step, i) in steps" :key="i">{{ step }}</li></ol>
            <RouterLink v-if="jobId" :to="{ path: '/sender-history', query: { job: jobId } }">查看任务记录 →</RouterLink>
          </template>
          <p v-else class="muted">提交后可在此查看执行步骤。</p>
          <details v-if="!status && legacyProgress.length"><summary>最近一次调试步骤</summary><ol class="step-list"><li v-for="(step,i) in legacyProgress" :key="i">{{ step }}</li></ol></details>
          <hr />
          <div class="screen-actions"><span>手机画面</span>
            <button type="button" class="text-btn" :disabled="connected !== true || loadingScreen" @click="capture">{{ loadingScreen ? '读取中…' : screenOpen ? '刷新截图' : '查看截图' }}</button>
            <button v-if="screenOpen" type="button" class="text-btn" @click="closeScreen">关闭</button></div>
          <p v-if="screenError" class="bad">
            {{ screenError }}
            <TroubleshootingLink area="sender-debug" :detail="screenError" />
          </p>
          <img v-if="screen" class="phone-shot" :src="screen" alt="发送设备当前画面" />
        </section>
      </aside>
    </div>
    <SenderOptions />
  </main>
</template>

<style scoped>
.sender-grid { display: grid; grid-template-columns: minmax(0, 1.5fr) minmax(265px, .85fr); align-items: start; gap: 16px; margin-bottom: 16px; }
.sender-side { display: grid; gap: 16px; min-width: 0; }
.sender-page h2 { margin-bottom: 14px; }
.editor,.check-panel,.task-panel { min-width: 0; }
hr { border: 0; border-top: 1px solid var(--console-border); margin: 20px 0; }
.choice-row,.member-list { min-width: 0; display: flex; flex-wrap: wrap; gap: 6px; margin: 0; padding: 0; border: 0; }
.choice-row label { position: relative; display: inline-flex; cursor: pointer; }
.choice-row input,.sr { position: absolute; width: 1px; height: 1px; padding: 0; margin: 0; overflow: hidden; clip-path: inset(50%); }
.choice-row span { display: block; padding: 6px 12px; border: 1px solid var(--console-border); border-radius: 6px; color: var(--console-muted); font-size: 13px; }
.choice-row input:checked + span { background: color-mix(in srgb, var(--console-accent) 8%, white); border-color: var(--console-accent); color: var(--console-accent); font-weight: 600; }
.choice-row input:focus-visible + span { outline: 2px solid var(--console-accent); outline-offset: 2px; }
.choice-row:disabled { opacity: .65; }
.modes legend { margin-bottom: 8px; font-weight: 600; font-size: 13px; }
.lookup,.mentions { display: grid; gap: 10px; margin-top: 12px; }
.lookup label,.mentions label,.screen-actions { font-size: 13px; }
.search-line { display: flex; gap: 6px; }
.search-line input { min-width: 0; margin: 0; }
.search-line button { flex: none; }
.member-tools { margin-top: 8px; }
.member-list { display: grid; max-height: 180px; overflow: auto; }
.member-list label { display: flex; align-items: center; gap: 6px; }
.member-list small,.attach-head small,.muted,.job-caption { color: var(--console-muted); }
.attach-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 12px; margin: 18px 0 7px; }
.attach-head label { font-weight: 600; }
input[type=file] { max-width: 100%; font: inherit; font-size: 12px; }
input::file-selector-button { cursor: pointer; padding: 6px 10px; border: 1px solid var(--console-border); border-radius: 6px; margin-right: 9px; background: white; color: var(--console-ink); }
.editor textarea { min-height: 144px; resize: vertical; }
.editor input[type=file] { width: 100%; padding: 12px; border: 1px dashed var(--console-border); border-radius: 8px; background: var(--console-canvas); }
.file-list { list-style: none; padding: 0; }
.file-list li,.device-line,.screen-actions { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }
.file-list li { padding: 6px 0; border-bottom: 1px solid var(--console-border); overflow-wrap: anywhere; }
.device-line { align-items: center; border-top: 1px solid var(--console-border); padding-top: 12px; margin-top: 12px; font-size: 13px; }
.device-line [role=status] { display: flex; align-items: center; gap: 6px; font-weight: 600; }
.device-line [role=status]::before { content: ''; width: 7px; height: 7px; border-radius: 50%; background: var(--console-muted); }
.device-line .connected::before { background: var(--console-accent); }
.screen-actions { justify-content: flex-start; flex-wrap: wrap; }
.screen-actions > span { margin-right: auto; font-weight: 600; }
.text-btn { padding: 2px; border: 0; border-radius: 3px; background: transparent; color: var(--console-accent); font: inherit; font-size: 13px; justify-self: start; }
dl { margin: 0 0 16px; padding: 8px 12px; border-radius: 8px; background: var(--console-canvas); }
dl > div { display: flex; gap: 12px; justify-content: space-between; align-items: baseline; margin: 5px 0; }
dt,.muted,.job-caption { font-size: 13px; }
dt { color: var(--console-muted); flex: none; }
dd { margin: 0; overflow-wrap: anywhere; text-align: right; }
.muted { margin: 8px 0; }
.bad { margin: 8px 0; color: #a32d2d; font-size: 13px; overflow-wrap: anywhere; }
.submit { display: block; width: 100%; margin-top: 16px; }
.progress-heading { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
.progress-heading .job-caption { color: var(--console-ink); overflow-wrap: anywhere; }
.progress-heading [role=status] { color: var(--console-accent); font-size: 13px; }
.progress-heading [data-state=failed], .progress-heading [data-state=uncertain] { color: #8e501c; }
.step-list { max-height: 280px; overflow: auto; padding-left: 24px; overflow-wrap: anywhere; font-size: 13px; }
.step-list li { margin: 4px 0; }
.phone-shot { display: block; margin: 12px auto 0; max-width: 100%; max-height: 58vh; border-radius: 8px; }
@media(max-width: 840px) { .sender-grid { grid-template-columns: minmax(0, 1fr); } }
</style>
