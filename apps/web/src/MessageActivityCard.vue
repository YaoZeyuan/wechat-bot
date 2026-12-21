<script setup lang="ts">
import { computed, ref } from 'vue'
import { isLocationShareEnd, readerImageUrl, type ActivityMessage } from './api'

const props = defineProps<{ message: ActivityMessage }>()
const failedMap = ref('')
const failedCover = ref('')

// Older workspace snapshots contain only the human-readable title and detail lines.
const lines = computed(() => props.message.text.trim().split(/\r?\n/))
const detail = computed(() => lines.value.slice(1).join('\n'))
const location = computed<ActivityMessage['location_card']>(() => props.message.location_card
  ?? (props.message.kind === 'location' ? { name: lines.value[0], address: detail.value } : null))
const gift = computed<ActivityMessage['gift_card']>(() => props.message.gift_card
  ?? (props.message.message_label === '微信礼物' ? { title: lines.value[0], description: detail.value } : null))
const music = computed<ActivityMessage['music_card']>(() => props.message.music_card
  ?? (props.message.message_label === '音乐' ? { title: lines.value[0], artist: detail.value } : null))
const mapUrl = computed(() => location.value?.map_url?.startsWith('/api/reader/recent/location-map?')
  ? readerImageUrl(location.value.map_url) : '')
const coverUrl = computed(() => music.value?.cover_url ? readerImageUrl(music.value.cover_url) : '')
const transfer = computed<ActivityMessage['transfer_card']>(() => {
  if (props.message.transfer_card) return props.message.transfer_card
  if (props.message.kind !== 'transfer') return null
  return /^[¥￥$€£]?\s*\d[\d,.]*\s*(元)?$/.test(lines.value[0])
    ? { amount: lines.value[0], note: detail.value }
    : { amount: '', note: props.message.text }
})
const songUrl = computed(() => {
  if (!music.value?.url) return undefined
  try {
    const url = new URL(music.value.url)
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.href
  } catch { /* Older records can contain an empty or partial share URL. */ }
  return undefined
})
</script>

<template>
  <div v-if="isLocationShareEnd(message)" class="share-ended">{{ message.text || '位置共享已经结束' }}</div>
  <div v-else-if="message.kind === 'location_share'" class="tailed share-start" :class="message.direction">
    <span>{{ message.text || '位置共享' }}</span>
    <svg viewBox="0 0 24 26" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">
      <path d="M21 10.7C21 17 12 24 12 24S3 17 3 10.7a9 9 0 0 1 18 0Z" /><circle cx="12" cy="10.5" r="3.3" />
    </svg>
  </div>
  <div v-else-if="location" class="tailed place-card" :class="message.direction">
    <div class="place-header">
      <strong :title="location.name">{{ location.name || '位置' }}</strong>
      <span v-if="location.address" :title="location.address">{{ location.address }}</span>
    </div>
    <div class="map-preview">
      <img v-if="mapUrl && mapUrl !== failedMap" :src="mapUrl" alt="位置地图预览"
        loading="lazy" referrerpolicy="no-referrer" @error="failedMap = mapUrl" />
      <div v-else class="map-missing">
        <svg viewBox="0 0 24 28" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
          <path d="M21 11c0 6-9 15-9 15S3 17 3 11a9 9 0 0 1 18 0Z" /><circle cx="12" cy="11" r="3" />
        </svg>
        <span>暂无地图预览</span>
      </div>
    </div>
  </div>
  <div v-else-if="transfer" class="tailed transfer-card" :class="message.direction">
    <div class="transfer-main">
      <svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true">
        <circle cx="24" cy="24" r="21.5" /><path d="m20 13-7 7h22m-7 15 7-7H13" stroke-linejoin="round" stroke-linecap="round" />
      </svg>
      <div class="transfer-copy">
        <strong v-if="transfer.title">{{ transfer.title }}</strong>
        <b v-if="transfer.amount">{{ transfer.amount }}</b>
        <span v-if="transfer.note">{{ transfer.note }}</span>
      </div>
    </div>
    <small class="card-footer">转账</small>
  </div>
  <div v-else-if="gift" class="tailed gift-card" :class="message.direction">
    <div class="gift-main">
      <svg viewBox="0 0 52 86" fill="none" aria-hidden="true">
        <path d="M26 39c-2-5-7-16-14-16-8 0-9 13 2 13h24c11 0 10-13 2-13-7 0-11 12-14 16Zm0 0c-4 6-8 11-14 15m14-15c4 6 8 11 14 15"
          stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
      <div class="gift-copy">
        <strong>{{ gift.title || '礼物' }}</strong>
        <span v-if="gift.description">{{ gift.description }}</span>
      </div>
    </div>
    <small class="card-footer">礼物</small>
  </div>
  <div v-else-if="music" class="music-card" :class="message.direction">
    <div class="song-body">
      <div class="album-cover">
        <img v-if="coverUrl && coverUrl !== failedCover" :src="coverUrl" alt="专辑封面"
          loading="lazy" referrerpolicy="no-referrer" @error="failedCover = coverUrl" />
        <span v-else class="missing-art" aria-label="暂无专辑封面" role="img">♫</span>
      </div>
      <div class="song-copy">
        <strong :title="music.title">{{ music.title || '音乐' }}</strong>
        <span v-if="music.artist" :title="music.artist">{{ music.artist }}</span>
      </div>
      <a v-if="songUrl" :href="songUrl" target="_blank" rel="noopener noreferrer" class="song-open"
        :aria-label="'打开音乐分享页 ' + music.title" title="打开音乐分享页"><span class="triangle" aria-hidden="true"></span></a>
      <span v-else class="song-sign" aria-hidden="true"><span class="triangle"></span></span>
    </div>
    <small v-if="music.source" class="music-source">
      <span class="source-note" :class="{ 'qq-music': music.source.replace(/\s/g, '') === 'QQ音乐' }" aria-hidden="true">♪</span>{{ music.source }}
    </small>
  </div>
</template>

<style scoped>
.tailed, .music-card {
  box-sizing: border-box;
  max-width: calc(100% - 12px);
  overflow-wrap: anywhere;
  line-height: 1.4;
}
.tailed {
  position: relative;
  margin-inline: 6px;
  background: var(--card-fill);
  border-radius: 5px;
}
.tailed.in::before, .tailed.out::before {
  content: '';
  position: absolute;
  top: 17px;
  width: 8px;
  height: 8px;
  background: var(--card-fill);
  transform: rotate(45deg);
}
.tailed.in::before { left: -4px; }
.tailed.out::before { right: -4px; }
.share-start {
  --card-fill: #fff;
  width: fit-content;
  display: flex;
  align-items: center;
  gap: 11px;
  padding: 10px 17px;
  color: #66736b;
  font-size: 18px;
}
.share-start.out { --card-fill: #98e96c; color: #497932; }
.share-start svg { width: 18px; height: 21px; flex-shrink: 0; }
.share-ended { width: 100%; text-align: center; color: #85898e; font-size: 14px; line-height: 1.6; }
.place-card { --card-fill: #fff; width: 272px; padding: 6px; }
.place-header { display: grid; gap: 4px; padding: 4px 6px 9px; }
.place-header strong, .place-header span, .song-copy strong, .song-copy span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.place-header strong { color: #17191a; font-size: 17px; font-weight: 500; }
.place-header span { color: #727579; font-size: 14px; }
.map-preview { aspect-ratio: 2.45; overflow: hidden; border-radius: 3px; background: #eff2ef; }
.map-preview img, .album-cover img { display: block; width: 100%; height: 100%; object-fit: cover; }
.map-missing { display: grid; place-content: center; justify-items: center; gap: 4px; height: 100%; color: #63776d; font-size: 11px; }
.map-missing svg { width: 22px; height: 26px; }
.transfer-card, .gift-card { width: 268px; min-height: 114px; display: flex; flex-direction: column; justify-content: space-between; }
.transfer-card { --card-fill: #fa9e3d; padding: 10px 11px 8px; color: #fff; }
.transfer-main, .gift-main { display: flex; gap: 9px; align-items: flex-start; }
.transfer-main svg { flex: 0 0 48px; width: 48px; height: 48px; }
.transfer-copy, .gift-copy { min-width: 0; display: grid; align-content: center; }
.transfer-copy { min-height: 48px; }
.transfer-copy strong { font-size: 16px; font-weight: 500; }
.transfer-copy b { font-size: 18px; font-weight: 600; }
.transfer-copy span, .gift-copy span { font-size: 14px; white-space: pre-line; }
.card-footer { margin-top: 6px; color: #fff; opacity: .86; font-size: 12px; line-height: 1.3; }
.gift-card {
  --card-fill: #1c427e;
  padding: 0 11px 9px;
  color: #f0d399;
  background-image: radial-gradient(1px 1px at 14px 15px, #ffffff45 55%, transparent 100%),
    radial-gradient(1px 1px at 40px 31px, #ffe0ab55 55%, transparent 100%);
  background-size: 67px 53px, 89px 61px;
}
.gift-main { align-items: center; gap: 13px; }
.gift-main svg {
  width: 52px; height: 85px; flex: 0 0 52px;
  background: linear-gradient(transparent, #eac98e 32%, #eac98e 70%, transparent) center / 3px 100% no-repeat;
}
.gift-copy { gap: 1px; }
.gift-copy strong { font-weight: 500; font-size: 18px; }
.gift-card .card-footer { margin-top: 1px; }
.music-card { width: 308px; margin-inline: 6px; }
.song-body {
  display: grid;
  grid-template-columns: 31.5% minmax(0, 1fr) 14%;
  align-items: center;
  overflow: hidden;
  border-radius: 5px;
  background: #8f9986;
  color: #fff;
}
.album-cover { aspect-ratio: 1; width: 100%; overflow: hidden; background: #6c7866; }
.missing-art { display: grid; place-items: center; height: 100%; font-size: 34px; color: #dfe6da; }
.song-copy { min-width: 0; padding-left: 9px; display: grid; gap: 3px; }
.song-copy strong { font-size: 16px; font-weight: 500; }
.song-copy span { font-size: 14px; color: #eeefe9; }
.song-open, .song-sign { display: grid; width: 100%; height: 100%; place-items: center; color: #fff; }
.song-open:focus-visible { outline: 2px solid #fff; outline-offset: -3px; }
.triangle { border-block: 7px solid transparent; border-left: 12px solid currentColor; }
.music-source { margin-top: 5px; display: flex; align-items: center; gap: 5px; font-size: 13px; color: #666b6e; }
.source-note { display: grid; place-items: center; width: 16px; height: 16px; border-radius: 3px; background: white; color: #39825a; font: bold 16px/1 sans-serif; }
.source-note.qq-music { color: #19ad70; background: radial-gradient(circle at 48% 54%, #ffe360 52%, white 55%); }
</style>
