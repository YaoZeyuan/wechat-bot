<script setup lang="ts">
import { ref, watch } from 'vue'
import { readerImageUrl, type ReaderImage } from './api'

const props = defineProps<{ image: ReaderImage; zoomable?: boolean }>()
const emit = defineEmits<{ preview: [] }>()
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
      <component v-else :is="zoomable ? 'button' : 'a'" class="image-trigger"
        :type="zoomable ? 'button' : undefined" :aria-label="zoomable ? '查看聊天图片' : undefined"
        :href="zoomable ? undefined : readerImageUrl(image.url)" :target="zoomable ? undefined : '_blank'"
        :rel="zoomable ? undefined : 'noopener noreferrer'" @click="zoomable && emit('preview')">
        <img :src="readerImageUrl(image.url)" :alt="labels[image.status]" loading="lazy" @error="failed = true" />
      </component>
    </template>
  </div>
</template>

<style scoped>
.message-image { white-space: normal; }
.message-image small { color: var(--color-text-3, #56657b); }
.image-trigger { display: block; width: fit-content; max-width: min(320px, 100%); margin-top: 6px; border-radius: 6px; }
button.image-trigger { padding: 0; border: 0; background: none; cursor: zoom-in; }
.image-trigger img { display: block; max-width: 100%; max-height: 240px; border-radius: inherit; }
.image-error { margin: 6px 0 0; color: var(--color-danger-6, #b42318); }
</style>
