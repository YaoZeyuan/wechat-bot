<script setup lang="ts">
import { computed } from 'vue'
import type { ForwardedRecord } from './api'
import { recordSummary, recordTitle } from './forwarded'

const props = defineProps<{ record: ForwardedRecord }>()
defineEmits<{ open: [] }>()
const title = computed(() => recordTitle(props.record))
const summary = computed(() => recordSummary(props.record))
</script>

<template>
  <button type="button" class="forward-card" aria-haspopup="dialog" :disabled="!record.forwarded?.length"
    :aria-label="'查看' + title" @click="$emit('open')">
    <strong>{{ title }}</strong>
    <span>{{ summary || '暂无可读的消息' }}</span>
    <small>聊天记录</small>
  </button>
</template>

<style scoped>
.forward-card {
  display: grid; grid-template-columns: minmax(0, 1fr); gap: 5px;
  box-sizing: border-box; width: 270px; max-width: 100%; padding: 11px 13px 9px;
  text-align: left; overflow-wrap: anywhere; line-height: 1.5;
  background: #fff; color: #171717; border: 1px solid #e5e7e6; border-radius: 7px;
}
.forward-card:not(:disabled):hover { background: #f8f9f8; }
.forward-card strong, .forward-card span { display: -webkit-box; -webkit-box-orient: vertical; overflow: hidden; }
.forward-card strong { font-size: 16px; line-height: 1.4; font-weight: 500; -webkit-line-clamp: 2; }
.forward-card span { color: #737373; font-size: 14px; white-space: pre-line; -webkit-line-clamp: 3; }
.forward-card small { margin-top: 6px; color: #767676; font-size: 12px; }
</style>
