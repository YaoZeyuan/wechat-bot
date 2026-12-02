<script setup lang="ts">
import { computed, ref } from 'vue'
import { readerImageUrl, type ReaderProfileCard } from './api'
import ConsoleIcon from './ConsoleIcon.vue'

const props = defineProps<{ card: ReaderProfileCard; label?: string | null }>()
const failedAvatar = ref('')
const avatar = computed(() => props.card.avatar_url ? readerImageUrl(props.card.avatar_url) : '')
</script>

<template>
  <div class="profile-card">
    <div class="identity">
      <span class="avatar" :class="{ personal: label === '个人名片' }" aria-hidden="true">
        <img v-if="avatar && avatar !== failedAvatar" :key="avatar" :src="avatar" alt=""
          loading="lazy" referrerpolicy="no-referrer" @error="failedAvatar = avatar" />
        <ConsoleIcon v-else name="account" />
      </span>
      <div v-if="card.name || card.subtitle" class="profile-text">
        <strong v-if="card.name">{{ card.name }}</strong>
        <small v-if="card.subtitle">{{ card.subtitle }}</small>
      </div>
    </div>
    <div class="profile-type">{{ label || '名片' }}</div>
  </div>
</template>

<style scoped>
.profile-card {
  box-sizing: border-box;
  width: min(296px, 100%);
  padding: 12px 12px 9px;
  border-radius: 7px;
  background: #ededf0;
  color: #202126;
}
.identity { display: flex; align-items: center; gap: 10px; }
.avatar {
  display: grid;
  place-items: center;
  flex: 0 0 48px;
  height: 48px;
  overflow: hidden;
  border-radius: 50%;
  background: #e5eef8;
  color: #315c83;
}
.avatar.personal { border-radius: 7px; }
.avatar img { display: block; width: 100%; height: 100%; object-fit: cover; }
.profile-text { display: grid; gap: 3px; min-width: 0; overflow-wrap: anywhere; }
.profile-text strong { font-size: 16px; font-weight: 400; line-height: 1.4; }
.profile-text small, .profile-type { font-size: 14px; line-height: 1.45; color: #757780; }
.profile-type { margin-top: 10px; }
</style>
