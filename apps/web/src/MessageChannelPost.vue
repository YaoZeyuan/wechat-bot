<script setup lang="ts">
import { computed, ref } from 'vue'
import { readerImageUrl, type ReaderChannelPost, type RecentReaderMessage } from './api'

type VideoMessage = Pick<RecentReaderMessage, 'video_card' | 'message_label' | 'direction' | 'text'>
const props = defineProps<{ post?: ReaderChannelPost; video?: VideoMessage }>()
const failedPosters = ref<string[]>([])
const cover = computed(() => {
  const urls = props.post ? [props.post.cover_url, props.post.thumbnail_url] : [props.video?.video_card?.cover_url]
  return urls.filter((url): url is string => !!url).map(readerImageUrl).find(url => !failedPosters.value.includes(url))
})
const duration = computed(() => {
  // Saved workspace labels used seconds or hh:mm:ss before the API exposed a duration.
  const legacy = props.video?.message_label?.match(/^视频\s*[:：]\s*(.+)$/)?.[1]
  const time = (props.video?.video_card?.duration || legacy || '').trim()
  if (!/^\d+(?::[0-5]\d){0,2}$/.test(time)) return ''
  const seconds = time.split(':').reduce((total, part) => total * 60 + Number(part), 0)
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return ''
  return String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0')
})

function coverFailed(event: Event) {
  const failedUrl = (event.currentTarget as HTMLImageElement).getAttribute('src')
  if (failedUrl) failedPosters.value.push(failedUrl)
}
</script>

<template>
  <figure v-if="post || cover" class="channel-post" :aria-label="post ? post.title || '视频号卡片' : video?.text || '视频'"
    :title="post?.title || undefined">
    <div class="channel-media">
      <img v-if="cover" :key="cover" :src="cover" :alt="post ? '视频号封面' : '视频封面'"
        loading="lazy" referrerpolicy="no-referrer" @error="coverFailed" />
      <span v-else-if="post" class="channel-placeholder">{{ post.title || '视频号' }}</span>
      <span class="play-symbol" aria-hidden="true"></span>
      <span v-if="post?.author" class="channel-author">
        <svg viewBox="0 0 22 18" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M11 10C8.5 5.5 4.8 1.1 2.5 1.6c-2.1.5-.8 8.9 1.1 12.2 1.7 3.1 3.4 1 7.4-5.5 3.6-5.8 6.7-8 8.2-6.1 1.8 2.3-.2 10.9-2.4 12.8-1.9 1.8-3.2-.7-5.8-5Z"/></svg>
        {{ post.author }}
      </span>
      <span v-if="video && duration" class="video-duration">{{ duration }}</span>
    </div>
    <figcaption v-if="video?.text">{{ video.text }}</figcaption>
  </figure>
  <div v-else-if="video" class="video-fallback" :class="{ outgoing: video.direction === 'out' }">
    <strong>{{ duration ? '[视频: ' + duration + ']' : '[视频]' }}</strong><template v-if="video.text"> {{ video.text }}</template>
  </div>
</template>

<style scoped>
.channel-post { width: min(222px, 100%); margin: 0; overflow: hidden; border-radius: 6px; }
.channel-media { position: relative; display: grid; place-items: center; aspect-ratio: 3 / 4; overflow: hidden; background: #dbe6f4; }
.channel-media img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
.channel-placeholder { position: absolute; inset: 10px 10px auto; color: #3e5979; font-size: 14px; overflow-wrap: anywhere; }
.play-symbol { z-index: 1; display: grid; place-items: center; width: 46px; height: 46px; border: 1.5px solid #fff; border-radius: 50%; background: #0003; }
.play-symbol::after { content: ''; margin-left: 3px; border-top: 9px solid transparent; border-bottom: 9px solid transparent; border-left: 15px solid white; }
.channel-author {
  position: absolute; right: 0; bottom: 0; left: 0; z-index: 1; padding: 15px 11px 9px;
  display: flex; align-items: center; gap: 6px; color: #fff; font-size: 14px;
  line-height: 1.4; overflow-wrap: anywhere; background: linear-gradient(transparent, #121419b8);
}
.channel-author svg { flex: 0 0 18px; width: 18px; height: 15px; }
.video-duration {
  position: absolute; bottom: 7px; right: 8px; z-index: 1;
  padding: 1px 5px; border-radius: 3px; color: #fff; background: #0009;
  font-size: 12px; line-height: 1.5; font-variant-numeric: tabular-nums;
}
figcaption { padding: 5px 0; color: #273345; font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; }
.video-fallback {
  width: fit-content; max-width: 100%; padding: 10px 13px; border: 1px solid #e8edf3;
  border-radius: 0 10px 10px; color: #273345; background: white;
  font-size: 13px; line-height: 1.7; white-space: pre-wrap; overflow-wrap: anywhere;
}
.video-fallback.outgoing { border-color: #dce7ff; border-radius: 10px 0 10px 10px; background: #eaf1ff; }
</style>
