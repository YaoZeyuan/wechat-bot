<script setup lang="ts">
import type { Conversation, ConversationFolder } from './api'
import { displayNickname } from './messageTypes'
import WorkspaceAvatar from './WorkspaceAvatar.vue'

defineProps<{ conversation: Conversation; active?: boolean; inside?: ConversationFolder }>()

function shortDate(value: number) {
  const date = new Date(value)
  const today = new Date()
  const time = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  if (date.toDateString() === today.toDateString()) return time
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  if (date.toDateString() === yesterday.toDateString()) return '昨天 ' + time
  return date.toLocaleDateString('zh-CN', {
    year: date.getFullYear() !== today.getFullYear() ? 'numeric' : undefined, month: '2-digit', day: '2-digit',
  })
}
</script>

<template>
  <button type="button" class="conversation" :class="{ active, pinned: conversation.pinned, member: inside }"
    :aria-pressed="inside ? undefined : !!active" :data-folder="conversation.folder"
    :data-session="conversation.folder ? undefined : conversation.id">
    <span v-if="conversation.folder" class="folder-icon" :class="conversation.folder" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="currentColor">
        <path v-if="conversation.folder === 'official'" d="M2 4c5 .8 9 3.5 9 8v8c-5-.8-9-3.5-9-8zm20 0c-5 .8-9 3.5-9 8v8c5-.8 9-3.5 9-8z" />
        <path v-else-if="conversation.folder === 'service'" d="M2 12 7 3l5 9 5-9 5 9-5 9-5-9-5 9Z" stroke="currentColor" stroke-linejoin="round" />
        <g v-else>
          <path d="M3 11a9 8 0 1 1 9 8 10 10 0 0 1-3-.5L5 20l1-3a8 8 0 0 1-3-6Z" />
          <circle cx="18" cy="18" r="4.6" stroke="#fff" stroke-width="1.4" />
          <path d="M16 18h4" stroke="#fff" stroke-width="1.4" stroke-linecap="round" />
        </g>
      </svg>
    </span>
    <WorkspaceAvatar v-else :class="{ round: inside && inside !== 'folded' }"
      :name="displayNickname(conversation.name)" :url="conversation.avatar_url" />
    <span class="conversation-label">
      <span class="conversation-heading">
        <strong :title="displayNickname(conversation.name)">{{ displayNickname(conversation.name) }}</strong>
        <svg v-if="conversation.pinned" class="pin" viewBox="0 0 16 16" role="img" aria-label="置顶">
          <path d="M5 2h6l-1 5 3 3H3l3-3ZM8 10v4" fill="none" stroke="currentColor" stroke-linejoin="round" stroke-linecap="round" stroke-width="1.4" />
        </svg>
        <time v-if="conversation.timestamp_ms" class="conversation-date" :title="new Date(conversation.timestamp_ms).toLocaleString('zh-CN')">
          {{ shortDate(conversation.timestamp_ms) }}
        </time>
      </span>
      <small v-if="conversation.summary">{{ conversation.summary }}</small>
      <small v-else-if="!conversation.folder && !inside">{{ conversation.kind === 'group' ? '群聊' : '联系人' }}</small>
    </span>
  </button>
</template>

<style scoped>
.conversation {
  --avatar-size: 39px;
  --secondary: #737982;
  display: flex; align-items: center; gap: 11px; width: 100%;
  padding: 12px 14px; border: 0; border-radius: 0;
  text-align: left; color: #1c2125; background: transparent; line-height: 1.45;
}
.conversation.pinned { background: #e6e7e9; }
.conversation:hover { background: #dee1e4; }
.conversation.active { --secondary: #e3fff1; color: white; background: #12a476; }
.conversation:focus-visible { outline-offset: -3px; }
.conversation.member { --avatar-size: 40px; gap: 12px; padding: 14px clamp(16px, 2.2vw, 30px); }
.member:hover { background: #ededef; }
.round { border-radius: 50%; }
.folder-icon { flex: none; display: grid; place-items: center; width: var(--avatar-size); height: var(--avatar-size); border-radius: 7px; background: #148cf3; color: #fff; }
.service { background: #0ba9fc; }
.folded { background: #fff; color: #ff9b36; }
.folder-icon svg { width: 65%; }
.folded svg { width: 76%; }
.conversation-label { flex: 1; min-width: 0; }
.conversation-heading { display: flex; align-items: center; gap: 5px; }
.conversation-label strong, .conversation-label small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.conversation-label strong { min-width: 0; font-size: 14px; font-weight: 500; }
.conversation-label small { margin-top: 2px; color: var(--secondary); font-size: 12px; }
.member strong { font-size: 15px; }
.member small { font-size: 13px; }
.pin { flex: none; width: 13px; color: var(--secondary); }
.conversation-date { flex: none; margin-left: auto; color: var(--secondary); font-size: 11px; font-variant-numeric: tabular-nums; }
</style>
