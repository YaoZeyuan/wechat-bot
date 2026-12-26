import { createApp } from 'vue'
import { createRouter, createWebHistory } from 'vue-router'
import { Alert, Button, Layout, Modal, Tabs, Tag } from '@arco-design/web-vue'
import '@arco-design/web-vue/dist/arco.css'
import './style.css'
import App from './App.vue'
import ReaderSetup from './ReaderSetup.vue'
import ReaderRules from './ReaderRules.vue'
import GroupConfiguration from './GroupConfiguration.vue'
import AdminLayout from './AdminLayout.vue'
import ChatHistory from './ChatHistory.vue'
import PluginCatalog from './PluginCatalog.vue'
import SenderHistory from './SenderHistory.vue'
import WirelessDebug from './WirelessDebug.vue'
import WorkspaceEntry from './WorkspaceEntry.vue'
import WorkspaceService from './WorkspaceService.vue'
import { initializeDshWorkbench, isDshWorkbenchPanel } from './dshWorkbench'

initializeDshWorkbench()

if (window.location.pathname === '/history-check') {
  createApp(ReaderSetup, { standalone: true }).use(Button).use(Alert).use(Modal).mount('#app')
} else {
  const router = createRouter({
    history: createWebHistory(),
    routes: [
      { path: '/', component: WorkspaceEntry },
      { path: '/sender', component: App },
      { path: '/sender-history', component: SenderHistory },
      { path: '/runtime-logs', component: () => import('./RuntimeLogs.vue') },
      { path: '/wireless-debug', component: WirelessDebug },
      { path: '/setup', component: ReaderSetup },
      { path: '/service', component: WorkspaceService, beforeEnter: () => isDshWorkbenchPanel || '/history' },
      { path: '/agent-debug', component: () => import('./AgentDebug.vue'), beforeEnter: () => isDshWorkbenchPanel || '/history' },
      { path: '/history', component: ChatHistory },
      { path: '/moments', component: () => import('./MyMoments.vue') },
      { path: '/year-end-letter', component: () => import('./YearEndLetter.vue'), beforeEnter: () => isDshWorkbenchPanel || '/history' },
      { path: '/troubleshooting', component: () => import('./TroubleshootingGuide.vue') },
      { path: '/rules', component: ReaderRules, beforeEnter: to =>
        typeof to.query.group === 'string' ? { path: '/group', query: { group: to.query.group } } : true },
      { path: '/group', component: GroupConfiguration },
      { path: '/plugins', component: PluginCatalog },
    ],
  })
  createApp(AdminLayout).use(router).use(Layout).use(Tabs).use(Tag).use(Button).use(Alert).use(Modal).mount('#app')
}
