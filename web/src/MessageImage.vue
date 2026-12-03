<script setup lang="ts">
import { ref, watch } from 'vue'
import { readerImageUrl, type ReaderImage } from './api'

const props = defineProps<{ image: ReaderImage }>()
const failed = ref(false)
const labels = {
  original: '原图', preview: '预览图', thumbnail: '缩略图', missing: '图片文件缺失',
  locked: '图片需要密钥', unsupported: '暂不支持此图片格式', local: '本地图片',
}
watch(() => props.image, () => { failed.value = false })
</script>

<template>
  <div class="message-image">
    <small>{{ labels[image.status] }}<template v-if="image.detail"> · {{ image.detail }}</template></small>
    <template v-if="image.url">
      <p v-if="failed" class="image-error" role="status">图片载入失败，请刷新消息。</p>
      <a v-else :href="readerImageUrl(image.url)" target="_blank" rel="noopener noreferrer">
        <img :src="readerImageUrl(image.url)" :alt="labels[image.status]" loading="lazy" @error="failed = true" />
      </a>
    </template>
  </div>
</template>

<style scoped>
.message-image { white-space: normal; }
.message-image small { color: var(--color-text-3, #56657b); }
.message-image img { display: block; max-width: min(320px, 100%); max-height: 240px; margin-top: 6px; border-radius: 6px; }
.image-error { margin: 6px 0 0; color: var(--color-danger-6, #b42318); }
</style>
