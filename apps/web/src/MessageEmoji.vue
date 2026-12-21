<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { readerImageUrl, type ReaderEmoji } from './api'

const props = defineProps<{ emoji: ReaderEmoji }>()
const failed = ref(false)
const loaded = ref(false)
const attempt = ref(0)
const label = computed(() => props.emoji.label.trim() || '表情')
const original = computed(() => readerImageUrl(props.emoji.url))
const source = computed(() => attempt.value
  ? `${original.value}${original.value.includes('?') ? '&' : '?'}retry=${attempt.value}` : original.value)

function retry() {
  attempt.value++
  failed.value = loaded.value = false
}
watch(() => props.emoji.url, () => {
  attempt.value = 0
  failed.value = loaded.value = false
})
</script>

<template>
  <div class="message-emoji">
    <strong class="emoji-caption">[{{ label }}]</strong>
    <template v-if="failed || !emoji.url">
      <p class="emoji-error" role="status">{{ emoji.detail || '表情暂时无法读取，可能尚未缓存或资源地址已失效。' }}</p>
      <button v-if="emoji.url" class="emoji-retry" type="button" @click="retry">重试加载表情</button>
    </template>
    <template v-else>
      <a :href="original" target="_blank" rel="noopener noreferrer" :aria-label="`查看表情原图：${label}`">
        <img :key="source" :src="source" :alt="label" loading="lazy" decoding="async" referrerpolicy="no-referrer"
          @load="loaded = true" @error="failed = true" />
      </a>
      <small v-if="!loaded" class="emoji-loading" role="status">正在载入表情…</small>
    </template>
  </div>
</template>

<style scoped>
.message-emoji { white-space: normal; }
.emoji-caption { display: block; font-weight: 600; }
.message-emoji a { display: block; width: fit-content; max-width: 100%; margin-top: 8px; }
.message-emoji img { display: block; max-width: min(200px, 100%); max-height: 200px; object-fit: contain; border-radius: 4px; }
.emoji-loading { display: block; margin-top: 6px; color: var(--color-text-3, #56657b); }
.emoji-error { margin: 6px 0; color: var(--color-text-3, #56657b); font-size: 12px; }
.emoji-retry { border: 0; padding: 0; background: transparent; color: var(--console-accent, #3264dc); cursor: pointer; font: inherit; font-size: 12px; text-decoration: underline; text-underline-offset: 3px; }
</style>
