<script setup lang="ts">
import { computed, inject } from 'vue'
import { RouterLink, routerKey } from 'vue-router'
import { troubleshootingTarget } from './troubleshootingGuide'
import type { ChatExport } from './workspaceExports'

const props = defineProps<{ area: string; detail: string; traceId?: string; requestId?: string; sessionId?: string; exportJob?: ChatExport }>()
const router = inject(routerKey, null)
const target = computed(() => troubleshootingTarget(props.area, props.detail,
  { traceId: props.traceId, requestId: props.requestId, sessionId: props.sessionId, exportJob: props.exportJob }))
const href = computed(() => target.value.path + '?' + new URLSearchParams(target.value.query))
</script>

<template>
  <RouterLink v-if="router" class="guide-link" :to="target">查看排障指南</RouterLink>
  <a v-else class="guide-link" :href="href">查看排障指南</a>
</template>

<style scoped>
.guide-link { display: inline-flex; align-items: center; min-height: 28px; padding: 0 8px; border: 1px solid var(--console-border); border-radius: 5px; color: var(--console-accent); background: white; font-size: 12px; white-space: nowrap; vertical-align: middle; margin-inline-start: 6px; }
.guide-link:hover { background: var(--console-tint); text-decoration: none; }
.guide-link:focus-visible { outline: 2px solid var(--console-accent); outline-offset: 2px; }
</style>
