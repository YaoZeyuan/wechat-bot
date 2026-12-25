<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { Message } from '@arco-design/web-vue'
import { readerImageUrl } from './api'
import { isDshWorkbench, isDshWorkbenchPanel, requestDshDocs } from './dshWorkbench'
import { localReaderAvatar, readerContextError, readerContextLoaded, refreshReaderContext, selectedReaderAccount } from './readerContext'
import ConsoleIcon from './ConsoleIcon.vue'

const route = useRoute()
const hostedDocs = 'https://wechat-bot.yaozeyuan.online/'
const docsUrl = isDshWorkbench ? hostedDocs : import.meta.env.VITE_DOCS_URL || hostedDocs
const docsTarget = !isDshWorkbench && 'wechatDesktop' in window ? '_blank' : undefined
let openingDocs = false
async function openProjectDocs(event: MouseEvent) {
  if (!isDshWorkbench) return
  event.preventDefault()
  if (openingDocs) return
  openingDocs = true
  try {
    await requestDshDocs('project')
  } catch (error) {
    Message.error(error instanceof Error ? error.message : '无法打开项目文档。')
  } finally {
    openingDocs = false
  }
}
const sections = [
  { label: '工作区', items: [
    { path: '/history', label: '聊天记录', icon: 'chat' },
    { path: '/moments', label: '我的朋友圈', icon: 'moments' },
    ...(isDshWorkbenchPanel ? [{ path: '/year-end-letter', label: '岁末来信', icon: 'letter' }] : []),
    { path: '/group', label: '群机器人', icon: 'groups' },
    { path: '/troubleshooting', label: '排障指南', icon: 'help' },
  ] },
  { label: '设置', items: [
    { path: '/setup', label: '账号与读取', icon: 'account' },
    { path: '/rules', label: '全局配置', icon: 'settings' },
    { path: '/plugins', label: '插件管理', icon: 'plugins' },
    ...(isDshWorkbenchPanel ? [{ path: '/service', label: '服务控制', icon: 'device' }] : []),
  ] },
  { label: '调试工具', items: [
    ...(isDshWorkbenchPanel ? [{ path: '/agent-debug', label: 'Agent 调试', icon: 'robot' }] : []),
    { path: '/sender', label: '发送调试', icon: 'send' },
    { path: '/sender-history', label: '发送记录', icon: 'logs' },
    { path: '/runtime-logs', label: '运行日志', icon: 'activity' },
    { path: '/wireless-debug', label: '设备连接', icon: 'device' },
  ] },
]
const toolsOpen = ref(false)
const menuOpen = ref(false)
const menuButton = ref<HTMLButtonElement>()
const mainContent = ref<HTMLElement>()
const sidebar = ref<HTMLElement>()
const compactQuery = window.matchMedia(isDshWorkbenchPanel ? '(max-width: 520px)' : '(max-width: 760px)')
const compactLayout = ref(compactQuery.matches)
const isTool = computed(() => sections[2]!.items.some(item => item.path === route.path))
const title = computed(() => sections.flatMap(section => section.items).find(item => item.path === route.path)?.label || '工作台')
watch(title, value => { document.title = value + ' · wechat-bot' }, { immediate: true })
const avatarFailed = ref(false)
const accountAvatar = computed(() => route.path === '/moments' ? localReaderAvatar(selectedReaderAccount.value) : selectedReaderAccount.value?.avatar_url)
const accountName = computed(() => selectedReaderAccount.value?.nickname || selectedReaderAccount.value?.wechat_id || '已选择账号')
const accountLabel = computed(() => readerContextError.value ? '账号状态待确认' : !readerContextLoaded.value ? '正在确认账号' : selectedReaderAccount.value ? accountName.value : '准备读取账号')
function closeMenu() {
  if (!menuOpen.value) return
  menuOpen.value = false
  menuButton.value?.focus()
}
function onMenuFocusOut(event: FocusEvent) {
  if (event.relatedTarget instanceof Node && !sidebar.value?.contains(event.relatedTarget)) menuOpen.value = false
}
function onLayoutChange(event: MediaQueryListEvent) {
  compactLayout.value = event.matches
  menuOpen.value = false
}
function refreshAccount(fresh = false) { void refreshReaderContext(fresh).catch(() => undefined) }
function onVisible() {
  if (document.hidden) return
  refreshAccount(true)
}
watch(() => route.path, () => {
  if (menuOpen.value) void nextTick(() => mainContent.value?.focus({ preventScroll: true }))
  menuOpen.value = false
  if (isTool.value) toolsOpen.value = true
  refreshAccount()
})
watch(accountAvatar, () => { avatarFailed.value = false })
onMounted(() => {
  toolsOpen.value = isTool.value
  refreshAccount()
  document.addEventListener('visibilitychange', onVisible)
  compactQuery.addEventListener('change', onLayoutChange)
})
onUnmounted(() => {
  document.removeEventListener('visibilitychange', onVisible)
  compactQuery.removeEventListener('change', onLayoutChange)
})
</script>

<template>
  <div class="admin-layout" :class="{ 'compact-layout': compactLayout, 'dsh-workbench-panel': isDshWorkbenchPanel }">
    <a class="skip-link" href="#main-content">跳到主要内容</a>
    <aside ref="sidebar" class="sidebar" @keydown.esc="closeMenu" @focusout="onMenuFocusOut">
      <RouterLink to="/" class="brand" aria-label="wechat-bot 工作台首页">
        <img class="brand-mark" src="/favicon.svg?v=bookmark" width="32" height="32" alt=""><span>wechat-bot</span>
      </RouterLink>
      <button ref="menuButton" class="menu-toggle" type="button" aria-controls="workspace-navigation" :aria-expanded="menuOpen" :aria-label="menuOpen ? '收起导航' : '页面导航'" @click="menuOpen = !menuOpen">
        <ConsoleIcon :name="menuOpen ? 'close' : 'menu'" /><span>{{ menuOpen ? '收起' : '导航' }}</span>
      </button>
      <nav id="workspace-navigation" :class="{ 'menu-open': menuOpen }" aria-label="工作台导航">
        <section v-for="section in sections" :key="section.label" class="nav-section">
          <button v-if="section.label === '调试工具'" class="nav-heading tools-toggle" type="button" :aria-expanded="toolsOpen" aria-controls="debug-navigation" @click="toolsOpen = !toolsOpen">
            {{ section.label }}<ConsoleIcon name="arrow" :class="{ expanded: toolsOpen }" />
          </button>
          <p v-else class="nav-heading">{{ section.label }}</p>
          <div v-show="section.label !== '调试工具' || toolsOpen" :id="section.label === '调试工具' ? 'debug-navigation' : undefined" class="nav-items">
            <RouterLink v-for="item in section.items" :key="item.path" :to="item.path" @click="item.path === route.path && closeMenu()"><ConsoleIcon :name="item.icon" /><span>{{ item.label }}</span></RouterLink>
          </div>
        </section>
      </nav>
      <div class="sidebar-footer">
        <a class="docs-link" :href="docsUrl" :target="docsTarget" rel="noopener noreferrer" aria-label="项目文档" @click="openProjectDocs"
          :title="isDshWorkbench ? '在系统浏览器中打开项目文档' : '项目文档'"><ConsoleIcon name="book" /><span>项目文档</span><ConsoleIcon class="external-icon" name="external" /></a>
        <RouterLink class="account-control" to="/setup" :aria-label="accountLabel + '，管理读取账号'" :title="readerContextError || accountLabel + ' · 管理读取账号'">
          <img v-if="accountAvatar && !avatarFailed" :src="readerImageUrl(accountAvatar)" alt="" referrerpolicy="no-referrer" @error="avatarFailed = true">
          <span v-else class="account-monogram">{{ selectedReaderAccount ? accountName.slice(0, 1) : '＋' }}</span>
          <span class="account-copy"><small>{{ readerContextError ? '连接状态' : '当前读取账号' }}</small><strong>{{ accountLabel }}</strong></span>
          <ConsoleIcon class="account-arrow" name="arrow" />
        </RouterLink>
      </div>
    </aside>
    <div v-if="menuOpen" aria-hidden="true" class="menu-scrim" @click="closeMenu"></div>
    <div ref="mainContent" id="main-content" class="admin-content" tabindex="-1"><RouterView /></div>
  </div>
</template>

<style scoped>
.admin-layout {
  --workspace-header-height: 0px;
  --sidebar-width: 188px;
  --rail-surface: #173d35;
  --rail-ink: #f2f6ef;
  --rail-muted: #a7c1b5;
  --rail-divider: #3a5b51;
  display: grid;
  grid-template-columns: var(--sidebar-width) minmax(0, 1fr);
  min-height: 100dvh;
  background: var(--console-canvas);
}
.sidebar {
  position: sticky;
  top: 0;
  height: 100dvh;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--rail-surface);
  color: var(--rail-ink);
  z-index: 5;
}
.sidebar :is(a, button):focus-visible { outline: 2px solid #b1e3ce; outline-offset: -2px; }
.sidebar a:hover { text-decoration: none; }
.brand { display: flex; align-items: center; gap: 9px; padding: 23px 19px 24px; color: var(--rail-ink); font-size: 18px; font-weight: 700; line-height: 1.2; letter-spacing: -.55px; }
.brand-mark { display: block; flex: none; width: 32px; height: 32px; }
nav { flex: 1; min-height: 0; padding: 0 12px 18px; overflow-y: auto; scrollbar-width: thin; scrollbar-color: #48685d transparent; }
.nav-section + .nav-section { margin-top: 22px; }
.nav-heading { display: flex; align-items: center; margin: 0; padding: 0 11px 8px; color: var(--rail-muted); font-size: 11px; font-weight: 600; line-height: 1.5; letter-spacing: .7px; }
.nav-items { display: grid; gap: 3px; }
.nav-items a, .docs-link { display: flex; align-items: center; gap: 10px; min-height: 38px; padding: 7px 11px; color: #e3ede6; border-radius: 7px; font-size: 13px; }
.nav-items svg, .docs-link svg { flex: none; width: 17px; height: 17px; }
.nav-items a:hover, .docs-link:hover, .account-control:hover, .menu-toggle:hover { color: white; background: #2b5146; }
.nav-items a.router-link-exact-active { background: #d9efdf; color: #173f32; font-weight: 650; }
.tools-toggle { width: 100%; justify-content: space-between; background: none; border: none; }
.tools-toggle:hover { color: white; }
.tools-toggle svg { width: 12px; height: 12px; }
.tools-toggle svg.expanded { transform: rotate(90deg); }
.sidebar-footer { padding: 8px 12px max(13px, env(safe-area-inset-bottom)); border-top: 1px solid var(--rail-divider); }
.docs-link { color: #c7d9ce; font-size: 12px; }
.docs-link .external-icon { margin-left: auto; width: 12px; height: 12px; }
.account-control { display: flex; align-items: center; gap: 9px; margin-top: 4px; padding: 8px; border-radius: 8px; color: var(--rail-ink); }
.account-control img, .account-monogram { flex: none; width: 33px; height: 33px; border-radius: 8px; object-fit: cover; }
.account-monogram { display: grid; place-items: center; color: #254a3b; background: #cee2c8; font-size: 14px; font-weight: 600; }
.account-copy { flex: 1; min-width: 0; }
.account-copy small { display: block; color: var(--rail-muted); font-size: 10px; line-height: 1.45; }
.account-copy strong { display: block; color: var(--rail-ink); font-size: 13px; font-weight: 600; line-height: 1.5; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.account-arrow { width: 13px; height: 13px; color: var(--rail-muted); }
.admin-content { min-width: 0; outline: none; }
.skip-link { position: fixed; top: -80px; left: 12px; z-index: 1001; padding: 9px 14px; background: white; color: #164e3b; border-radius: 6px; }
.skip-link:focus { top: 8px; }
.menu-toggle, .menu-scrim { display: none; }
@media (max-width: 1050px) {
  .admin-layout { --sidebar-width: 158px; }
  .dsh-workbench-panel { --sidebar-width: 146px; }
  .brand { padding-inline: 13px; font-size: 16px; }
  nav { padding-inline: 8px; }
  .sidebar-footer { padding-inline: 8px; }
}
.compact-layout {
  --workspace-header-height: 58px;
  display: block;
  .sidebar { height: var(--workspace-header-height); display: grid; grid-template-columns: max-content 1fr auto; align-items: center; padding: 0 10px 0 15px; }
  .brand { padding: 0; font-size: 16px; }
  .brand-mark { width: 29px; height: 29px; }
  .menu-toggle { justify-self: start; display: inline-flex; align-items: center; justify-content: center; gap: 5px; min-width: 40px; height: 40px; margin-left: 8px; padding: 0 8px; color: var(--rail-ink); font-size: 12px; background: transparent; }
  .menu-toggle svg { width: 17px; height: 17px; }
  nav { display: none; position: absolute; top: 100%; inset-inline: 0; max-height: calc(100dvh - var(--workspace-header-height)); padding: 8px 14px 14px; background: var(--rail-surface); box-shadow: 0 8px 16px #152e241c; }
  nav.menu-open { display: block; }
  .nav-section + .nav-section { margin-top: 13px; }
  .nav-items { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .nav-items a { min-height: 42px; }
  .sidebar-footer { display: flex; align-items: center; gap: 2px; border: none; padding: 0; }
  .docs-link, .account-control { display: grid; place-items: center; width: 40px; height: 40px; padding: 0; margin: 0; }
  .docs-link svg { width: 19px; height: 19px; }
  .account-control img, .account-monogram { width: 30px; height: 30px; }
  .docs-link span, .docs-link .external-icon, .account-copy, .account-arrow { display: none; }
  .menu-scrim { display: block; position: fixed; inset: var(--workspace-header-height) 0 0; background: #0e241d40; z-index: 4; }
}
@media (max-width: 339px) { .menu-toggle span { display: none; } }
</style>
