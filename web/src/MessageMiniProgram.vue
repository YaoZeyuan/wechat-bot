<script setup lang="ts">
import { computed, ref } from 'vue'
import { IconApps, IconFile } from '@arco-design/web-vue/es/icon'
import { readerImageUrl, type ReaderMiniProgram } from './api'

const props = defineProps<{ program: ReaderMiniProgram }>()
const failedCover = ref('')
const cover = computed(() => {
  const path = props.program.cover_url
  return path?.startsWith('/api/reader/recent/mini-program-cover?') ? readerImageUrl(path) : ''
})
</script>

<template>
  <div class="mini-card">
    <div v-if="program.name" class="mini-name">
      <span class="mini-avatar" aria-hidden="true">{{ program.name.slice(0, 1) }}</span>
      {{ program.name }}
    </div>
    <strong v-if="program.title" class="mini-title">{{ program.title }}</strong>
    <img v-if="cover && cover !== failedCover" :key="cover" class="mini-cover"
      :src="cover" :alt="program.title ? program.title + '的封面' : '小程序封面'"
      loading="lazy" referrerpolicy="no-referrer" @error="failedCover = cover" />
    <div v-else class="mini-preview" :class="{ 'docs-preview': program.name === '腾讯文档' }" aria-hidden="true">
      <IconFile v-if="program.name === '腾讯文档'" />
      <IconApps v-else />
    </div>
    <div class="mini-type">
      <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M5 11a3.3 3.3 0 1 0 4.5 3V6a3.3 3.3 0 1 1 4.7 3"/></svg>
      小程序
    </div>
  </div>
</template>

<style scoped>
.mini-card {
  width: min(296px, 100%);
  box-sizing: border-box;
  padding: 11px 7px 9px;
  border-radius: 7px;
  background: #ededf0;
  overflow-wrap: anywhere;
}
.mini-name, .mini-type { display: flex; align-items: center; gap: 5px; margin-inline: 5px; color: #757780; }
.mini-name { margin-bottom: 9px; font-size: 14px; line-height: 1.45; }
.mini-avatar {
  display: grid; place-items: center; flex: 0 0 23px; height: 23px;
  border-radius: 50%; background: #fff; color: #376aa4; font-size: 12px;
}
.mini-title { display: block; margin: 0 5px 9px; color: #202126; font-size: 16px; font-weight: 400; line-height: 1.4; }
.mini-cover { display: block; width: 100%; aspect-ratio: 5 / 4; object-fit: contain; border-radius: 4px; background: #f6f7f8; }
.mini-preview {
  display: grid; place-items: center; aspect-ratio: 5 / 4; border-radius: 4px;
  background: #edf0f6; color: #778aa9; font-size: 38px;
}
.docs-preview { background: #e5f6ef; color: #1a946e; }
.mini-preview > svg { display: block; width: 36px; height: 36px; }
.mini-type { margin-top: 8px; font-size: 14px; line-height: 1.5; white-space: nowrap; }
.mini-type > svg { display: block; flex: 0 0 14px; width: 14px; height: 14px; }
</style>
