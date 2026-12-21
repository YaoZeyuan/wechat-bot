<script setup lang="ts">
import { computed, ref } from 'vue'
import { readerImageUrl } from './api'

const props = defineProps<{ name: string; url?: string }>()
const failedUrl = ref('')
const source = computed(() => props.url ? readerImageUrl(props.url) : '')
</script>

<template>
  <span class="workspace-avatar" aria-hidden="true">
    <img v-if="source && source !== failedUrl" :key="source" :src="source" alt="" loading="lazy"
      referrerpolicy="no-referrer" @error="failedUrl = source" />
    <span v-else>{{ name.trim().match(/^./u)?.[0] || '·' }}</span>
  </span>
</template>

<style scoped>
.workspace-avatar { display: inline-grid; place-items: center; width: var(--avatar-size, 34px); height: var(--avatar-size, 34px); flex: 0 0 auto; overflow: hidden; border-radius: 8px; background: #e5ecf8; color: #455b86; font-weight: 600; }
.workspace-avatar img { display: block; width: 100%; height: 100%; object-fit: cover; }
</style>
