<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { readerImageUrl } from './api'
import { readerContextError, readerContextLoaded, refreshReaderContext, selectedReaderAccount } from './readerContext'
import ConsoleIcon from './ConsoleIcon.vue'

const route = useRoute()
const docsUrl = import.meta.env.VITE_DOCS_URL || 'http://127.0.0.1:8136/'
const sections = [
  { label: '工作区', items: [{ path: '/history', label: '聊天记录', icon: 'chat' }, { path: '/group', label: '群机器人', icon: 'groups' }, { path: '/troubleshooting', label: '排障指南', icon: 'book' }] },
  { label: '设置', items: [{ path: '/setup', label: '账号与读取', icon: 'account' }, { path: '/rules', label: '全局配置', icon: 'settings' }, { path: '/plugins', label: '插件管理', icon: 'plugins' }] },
  { label: '调试工具', items: [{ path: '/sender', label: '发送调试', icon: 'send' }, { path: '/sender-history', label: '发送记录', icon: 'logs' }, { path: '/runtime-logs', label: '运行日志', icon: 'activity' }, { path: '/wireless-debug', label: '设备连接', icon: 'device' }] },
]
const toolsOpen = ref(false)
const menuOpen = ref(false)
const menuButton = ref<HTMLButtonElement>()
const isTool = computed(() => sections[2]!.items.some(item => item.path === route.path))
const title = computed(() => sections.flatMap(section => section.items).find(item => item.path === route.path)?.label || '工作台')
watch(title, value => { document.title = value + ' · wechat-bot' }, { immediate: true })
const avatarFailed = ref(false)
const accountName = computed(() => selectedReaderAccount.value?.nickname || selectedReaderAccount.value?.wechat_id || '已选择账号')
const accountLabel = computed(() => readerContextError.value ? '账号状态待确认' : !readerContextLoaded.value ? '正在确认账号' : selectedReaderAccount.value ? accountName.value : '准备读取账号')
function closeMenu() {
  if (!menuOpen.value) return
  menuOpen.value = false
  menuButton.value?.focus()
}
function refreshAccount(fresh = false) { void refreshReaderContext(fresh).catch(() => undefined) }
function onVisible() {
  if (document.hidden) return
  refreshAccount(true)
}
watch(() => route.path, () => {
  menuOpen.value = false
  if (isTool.value) toolsOpen.value = true
  refreshAccount()
})
watch(() => selectedReaderAccount.value?.avatar_url, () => { avatarFailed.value = false })
onMounted(() => {
  toolsOpen.value = isTool.value
  refreshAccount()
  document.addEventListener('visibilitychange', onVisible)
})
onUnmounted(() => document.removeEventListener('visibilitychange', onVisible))
</script>

<template>
  <div class="admin-layout">
    <a class="skip-link" href="#main-content">跳到主要内容</a>
    <aside class="sidebar" @keydown.esc="closeMenu">
      <RouterLink to="/" class="brand"><span class="brand-mark"><ConsoleIcon name="chat" /></span><span>wechat-bot<small>群聊机器人工作台</small></span></RouterLink>
      <button class="menu-toggle" ref="menuButton" type="button" aria-controls="workspace-navigation" :aria-expanded="menuOpen" @click="menuOpen = !menuOpen">
        <ConsoleIcon name="menu" />{{ menuOpen ? '收起导航' : '页面导航' }}
      </button>
      <nav id="workspace-navigation" :class="{ 'menu-open': menuOpen }" aria-label="工作台导航">
        <section v-for="section in sections" :key="section.label" class="nav-section">
          <button v-if="section.label === '调试工具'" class="nav-heading tools-toggle" :aria-expanded="toolsOpen" @click="toolsOpen = !toolsOpen">{{ section.label }}<span>{{ toolsOpen ? '−' : '+' }}</span></button>
          <p v-else class="nav-heading">{{ section.label }}</p>
          <div v-show="section.label !== '调试工具' || toolsOpen" class="nav-items">
            <RouterLink v-for="item in section.items" :key="item.path" :to="item.path"><ConsoleIcon :name="item.icon" /><span>{{ item.label }}</span></RouterLink>
          </div>
        </section>
      </nav>
      <div class="sidebar-footer"><span class="local-dot"></span> 本机工作台 <small>账号数据保存在本机</small></div>
    </aside>
    <div class="admin-main">
      <header class="admin-header">
        <div class="breadcrumb"><span>工作台</span><span aria-hidden="true">/</span><strong>{{ title }}</strong></div>
        <div class="header-actions">
          <a class="docs-link" :href="docsUrl" target="_blank" rel="noopener noreferrer"><ConsoleIcon name="book" />项目文档</a>
          <RouterLink class="account-control" to="/setup" :title="readerContextError || '管理读取账号'">
            <img v-if="selectedReaderAccount?.avatar_url && !avatarFailed" :src="readerImageUrl(selectedReaderAccount.avatar_url)" alt="" referrerpolicy="no-referrer" @error="avatarFailed = true" />
            <span v-else class="account-monogram">{{ selectedReaderAccount ? accountName.slice(0, 1) : '＋' }}</span>
            <span><small>{{ readerContextError ? '连接状态' : '当前读取' }}</small><strong>{{ accountLabel }}</strong></span>
            <ConsoleIcon name="arrow" />
          </RouterLink>
        </div>
      </header>
      <div id="main-content" class="admin-content" tabindex="-1"><RouterView /></div>
    </div>
  </div>
</template>

<style scoped>
.admin-layout { min-height: 100dvh; display: flex; background: var(--console-canvas); }
.sidebar { position: sticky; top: 0; height: 100dvh; flex: 0 0 216px; display: flex; flex-direction: column; border-right: 1px solid var(--console-border); background: #fff; padding: 26px 16px 18px; overflow: auto; }
.brand { display: flex; align-items: center; gap: 11px; padding: 0 8px 28px; color: var(--console-ink); font-size: 18px; font-weight: 700; letter-spacing: -.4px; }
.brand small { display: block; margin-top: 3px; color: var(--console-muted); font-size: 11px; font-weight: 400; letter-spacing: .4px; }
.brand-mark { display: grid; place-items: center; width: 35px; height: 35px; background: var(--console-accent); color: white; border-radius: 10px; }
.brand-mark svg { width: 21px; height: 21px; }
.nav-section + .nav-section { margin-top: 25px; }
.nav-heading { color: #8791a0; font-size: 11px; font-weight: 600; letter-spacing: 1px; margin: 0 12px 9px; }
.nav-items { display: grid; gap: 4px; }
.nav-items a { display: flex; align-items: center; gap: 12px; padding: 10px 13px; border-radius: 7px; color: #5a6577; font-size: 14px; }
.nav-items svg { opacity: .8; }
.brand:hover, .nav-items a:hover, .account-control:hover { text-decoration: none; }
.nav-items a:hover { background: #f5f7fa; color: var(--console-ink); }
.nav-items a.router-link-exact-active { background: #edf2ff; color: var(--console-accent); font-weight: 600; }
.tools-toggle { display: flex; justify-content: space-between; align-items: center; width: calc(100% - 24px); padding: 0; background: none; border: 0; border-radius: 0; text-align: left; }
.tools-toggle span { font-size: 15px; }
.sidebar-footer { margin-top: auto; padding: 32px 12px 0; color: var(--console-muted); font-size: 12px; }
.sidebar-footer small { display: block; padding-left: 13px; color: #9ba4b2; font-size: 10px; }
.local-dot { display: inline-block; width: 6px; height: 6px; border-radius: 50%; background: #7e8ba0; margin-right: 4px; }
.admin-main { flex: 1; min-width: 0; }
.admin-header { height: 76px; display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 0 32px; border-bottom: 1px solid var(--console-border); background: white; }
.breadcrumb { display: flex; gap: 12px; align-items: center; color: #9aa3b1; font-size: 12px; }
.breadcrumb strong { color: #5b6779; font-weight: 500; }
.header-actions { display: flex; align-items: center; gap: 10px; min-width: 0; }
.docs-link { display: inline-flex; align-items: center; gap: 5px; font-size: 13px; color: var(--console-muted); }
.docs-link svg { width: 16px; }
.account-control { display: flex; align-items: center; gap: 10px; color: var(--console-ink); padding: 6px 8px; border-radius: 8px; min-width: 0; }
.account-control:hover { background: #f6f8fb; }
.account-control img,.account-monogram { width: 32px; height: 32px; border-radius: 9px; object-fit: cover; flex-shrink: 0; }
.account-monogram { display: grid; place-items: center; background: #ecf0f6; color: #6e7c94; }
.account-control small { display: block; font-size: 10px; color: var(--console-muted); }
.account-control strong { display: block; font-size: 12px; font-weight: 600; max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.account-control > svg { width: 13px; height: 13px; color: #9ba5b6; margin-left: 8px; }
.admin-content { min-width: 0; outline: none; }
.skip-link { position: fixed; top: -80px; left: 16px; z-index: 2000; padding: 12px 20px; background: white; border: 1px solid var(--console-accent); border-radius: 8px; }
.skip-link:focus { top: 12px; }
.menu-toggle { display: none; }
@media (max-width: 1000px) { .sidebar { flex-basis: 180px; padding-inline: 10px; } .admin-header { padding-inline: 20px; } .brand { font-size: 16px; gap: 8px; } }
@media (max-width: 760px) {
  .admin-layout { display: block; }
  .sidebar { position: static; height: auto; padding: 12px 16px; display: grid; grid-template-columns: 1fr auto; align-items: center; border: 0; border-bottom: 1px solid var(--console-border); }
  .brand { padding: 0; } .brand small,.sidebar-footer { display: none; }
  .menu-toggle { display: inline-flex; align-items: center; gap: 6px; background: white; border: 1px solid var(--console-border); padding: 6px 10px; color: var(--console-ink); }
  nav { display: none; grid-column: 1 / -1; padding-top: 14px; }
  nav.menu-open { display: block; }
  .nav-section + .nav-section { margin-top: 12px; }
  .nav-heading { margin: 0 8px 4px; } .nav-items { grid-template-columns: repeat(2,minmax(0,1fr)); }
  .nav-items a { padding: 8px; font-size: 13px; } .nav-items svg { width: 16px; }
  .admin-header { min-height: 62px; height: auto; padding: 10px 16px; flex-wrap: wrap; } .account-control strong { max-width: 125px; } .header-actions { flex-wrap: wrap; }
}
</style>
