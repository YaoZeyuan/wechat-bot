<script setup lang="ts">
import { computed } from 'vue'
import type { RecentReaderMessage } from './api'
import { messageSummaryLabel } from './messageTypes'
import TextWithEmoji from './TextWithEmoji.vue'

const props = defineProps<{ message: Pick<RecentReaderMessage, 'type_code' | 'kind' | 'text' | 'message_label'> }>()
const label = computed(() => messageSummaryLabel(props.message))
</script>

<template>
  <div><strong v-if="label">[{{ label }}]{{ message.text ? ' ' : '' }}</strong><TextWithEmoji :text="message.text || (message.kind === 'text' ? '（空白文本）' : '')" /></div>
</template>
