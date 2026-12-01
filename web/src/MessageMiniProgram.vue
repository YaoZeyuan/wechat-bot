<script setup lang="ts">
import { computed, ref } from 'vue'
import { IconApps, IconFile, IconLink } from '@arco-design/web-vue/es/icon'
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
    <div class="mini-type"><IconLink aria-hidden="true" />小程序</div>
  </div>
</template>

<style scoped>
.mini-card {
  width: min(296px, 100%);
  box-sizing: border-box;
  padding: 12px 10px 9px;
  border: 1px solid #e5e9ef;
  border-radius: 8px;
  background: #f8f9fb;
  overflow-wrap: anywhere;
}
.mini-name, .mini-type { display: flex; align-items: center; gap: 6px; margin-inline: 3px; color: #636e7f; }
.mini-name { margin-bottom: 9px; font-size: 12px; }
.mini-avatar {
  display: grid; place-items: center; flex: 0 0 18px; height: 18px;
  border-radius: 50%; background: #e2ebfa; color: #345fa7; font-size: 11px;
}
.mini-title { display: block; margin: 0 3px 9px; color: #202835; font-size: 15px; font-weight: 500; line-height: 1.5; }
.mini-cover { display: block; width: 100%; height: auto; border-radius: 5px; }
.mini-preview {
  display: grid; place-items: center; aspect-ratio: 16 / 9; border-radius: 5px;
  background: #edf0f6; color: #778aa9; font-size: 38px;
}
.docs-preview { background: #e5f6ef; color: #1a946e; }
.mini-type { margin-top: 9px; font-size: 12px; }
</style>
