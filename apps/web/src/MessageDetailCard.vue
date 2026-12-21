<script setup lang="ts">
import { IconPhone, IconUser } from '@arco-design/web-vue/es/icon'
import type { MessageCardKind } from './api'

defineProps<{ kind: MessageCardKind; label?: string | null; text: string }>()

const cardTypes = {
  contact_card: { label: '名片', icon: IconUser },
  call: { label: '通话', icon: IconPhone },
}
</script>

<template>
  <div class="detail-card" :class="kind">
    <span class="detail-icon" aria-hidden="true">
      <component :is="cardTypes[kind].icon" />
    </span>
    <div class="detail-content">
      <strong>{{ label || cardTypes[kind].label }}</strong>
      <div v-if="text" class="detail-text">{{ text }}</div>
    </div>
  </div>
</template>

<style scoped>
.detail-card {
  --detail-accent: #285782;
  --detail-icon-surface: #e5eef8;
  display: flex;
  align-items: flex-start;
  gap: 11px;
  width: min(286px, 100%);
  padding: 11px 13px;
  border: 1px solid #dce5ee;
  border-radius: 8px;
  background: #f8fbff;
  color: #263649;
}
.detail-card.call { --detail-accent: #4d528d; --detail-icon-surface: #ebecfa; }
.detail-icon {
  flex: 0 0 32px;
  height: 32px;
  display: grid;
  place-items: center;
  border-radius: 8px;
  background: var(--detail-icon-surface);
  color: var(--detail-accent);
  font-size: 18px;
}
.detail-content { min-width: 0; overflow-wrap: anywhere; }
.detail-icon svg { width: 18px; height: 18px; }
.detail-content strong { color: var(--detail-accent); font-size: 12px; line-height: 1.5; }
.detail-text { margin-top: 2px; white-space: pre-wrap; font-size: 14px; line-height: 1.5; }
</style>
