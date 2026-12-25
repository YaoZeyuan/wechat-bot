<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef } from 'vue'
import { dateTime, errorText, requestLetter, type LetterEvent, type LetterSource } from './letterBridge'

const props = defineProps<{ accountRef: string; id: string; refs: string[] }>()
const dialog = ref<HTMLDialogElement>()
const trail = ref<string[]>([])
const found = shallowRef<LetterEvent>()
const pending = ref(false)
const error = ref('')
const source = computed(() => found.value?.type === 'source' ? found.value.data : undefined)
const note = computed(() => found.value?.type === 'note' ? found.value.data : undefined)
let active: AbortController | undefined

function person(item: LetterSource, who?: string) {
  if (!who) return ''
  const profile = item.people?.[who]
  return profile?.currentRemark || profile?.currentGroupNickname || profile?.nickname || who
}
function conversation(item: LetterSource) {
  const chat = item.conversation
  return chat?.currentRemark || chat?.title || person(item, chat?.peer) || item.sessionId
}

async function open(history: string[]) {
  const ref = history.at(-1)
  if (!ref) return
  active?.abort()
  const controller = active = new AbortController()
  error.value = ''
  found.value = undefined
  pending.value = true
  trail.value = history
  if (!dialog.value?.open) dialog.value?.showModal()
  try {
    const result = await requestLetter(props.accountRef, 'detail', {
      id: props.id, type: ref.startsWith('M') ? 'source' : 'note', ref,
    }, controller.signal)
    if (controller.signal.aborted) return
    found.value = result.events.find(row => row.ref === ref)
    if (!found.value) error.value = '当前来信中找不到这项记录。'
  } catch (e) {
    if (!controller.signal.aborted) error.value = errorText(e)
  } finally {
    if (!controller.signal.aborted) pending.value = false
  }
}
function close() {
  active?.abort()
  found.value = undefined
  trail.value = []
}
onUnmounted(close)
</script>

<template>
  <div v-if="refs.length" class="references">
    <button v-for="id in refs" :key="id" class="link" type="button" @click="open([id])">{{ id }}</button>
    <dialog ref="dialog" aria-label="回看原话与笔记" @close="close">
      <div class="heading">
        <button v-if="trail.length > 1" type="button" class="link" @click="open(trail.slice(0, -1))">← 上一条</button>
        <strong>{{ trail.at(-1) }}</strong>
        <a-button @click="dialog?.close()">关闭</a-button>
      </div>
      <p v-if="pending" role="status">正在查找出处…</p>
      <p v-else-if="error" class="error" role="alert">{{ error }} <button class="link" @click="open(trail)">重试</button></p>
      <template v-else-if="source">
        <h3>{{ conversation(source) }}</h3>
        <p class="muted">{{ dateTime(source.time) }} · {{ source.mine ? '我' : person(source, source.author) || '未知发言人' }} · {{ source.source }}</p>
        <blockquote>{{ source.text }}</blockquote>
        <p class="muted">会话 {{ source.sessionId }} · 消息 {{ source.messageId }}</p>
        <details><summary>查看完整记录与人物资料</summary><pre>{{ JSON.stringify(source, null, 2) }}</pre></details>
      </template>
      <template v-else-if="note">
        <h3>{{ note.title }}</h3>
        <p class="note">{{ note.text }}</p>
        <p v-if="note.next">下一步　{{ note.next }}</p>
        <div class="references">
          <button v-for="id in note.refs" :key="id" class="link" :disabled="trail.includes(id)" @click="open([...trail, id])">{{ id }}</button>
        </div>
      </template>
    </dialog>
  </div>
</template>

<style scoped>
.references, .heading { display: flex; align-items: center; gap: 6px 12px; flex-wrap: wrap; }
.references { margin-top: 6px; }
.references .link { font-family: Consolas, monospace; }
dialog { color: var(--console-ink); width: min(94vw, 650px); max-height: 82vh; padding: 20px; border: 1px solid var(--console-border); border-radius: 12px; overflow-wrap: anywhere; }
dialog::backdrop { background: #10251f55; }
.heading { border-bottom: 1px solid var(--console-border); padding-bottom: 12px; }
.heading strong { margin-right: auto; }
blockquote, .note { white-space: pre-wrap; }
blockquote { margin: 16px 0; background: var(--console-canvas); border-left: 3px solid var(--console-accent); padding: 14px; line-height: 1.9; }
</style>
