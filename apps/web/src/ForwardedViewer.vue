<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { readerImageUrl, type ForwardedRecord } from './api'
import { recordPage } from './forwarded'
import ChatImageViewer from './ChatImageViewer.vue'
import ConsoleIcon from './ConsoleIcon.vue'
import MessageForwardCard from './MessageForwardCard.vue'
import MessageLinkCard from './MessageLinkCard.vue'
import TextWithEmoji from './TextWithEmoji.vue'
import WorkspaceAvatar from './WorkspaceAvatar.vue'

const props = defineProps<{ record: ForwardedRecord }>()
defineEmits<{ close: [] }>()
const dialog = ref<HTMLDialogElement>()
const backButton = ref<HTMLButtonElement>()
const pages = shallowRef([recordPage(props.record)])
const current = computed(() => pages.value.at(-1)!)
const openers: HTMLElement[] = []
const failed = ref(new Set<string>())
const imageIndex = ref(-1)
const image = computed(() => current.value.images[imageIndex.value])
const available = computed(() => current.value.images.flatMap((url, index) => failed.value.has(url) ? [] : [index]))
const position = computed(() => available.value.indexOf(imageIndex.value))

onMounted(() => dialog.value?.showModal())
onBeforeUnmount(() => dialog.value?.close())

function enter(record: ForwardedRecord) {
  openers.push(document.activeElement as HTMLElement)
  pages.value = [...pages.value, recordPage(record)]
  backButton.value?.focus()
}

function back() {
  if (pages.value.length === 1) return dialog.value?.close()
  pages.value = pages.value.slice(0, -1)
  const opener = openers.pop()
  void nextTick(() => opener?.focus({ preventScroll: true }))
}
</script>

<template>
  <Teleport to="body">
    <dialog ref="dialog" class="forward-viewer" :aria-label="current.title"
      @cancel.prevent="back" @close="$emit('close')" @click.self="dialog?.close()">
      <header class="forward-header">
        <button ref="backButton" type="button" aria-label="返回" autofocus @click="back"><ConsoleIcon name="back" /></button>
        <div aria-live="polite">
          <h2 :title="current.title">{{ current.title }}</h2>
          <span v-if="current.date">{{ current.date }}</span>
        </div>
        <button type="button" aria-label="关闭聊天记录" @click="dialog?.close()"><ConsoleIcon name="close" /></button>
      </header>
      <!-- Keep only the open path mounted to preserve each parent’s scroll position on return. -->
      <section v-for="(page, depth) in pages" v-show="page === current" :key="depth"
        class="forward-timeline" :aria-label="page.title" tabindex="0">
        <template v-for="(row, index) in page.rows" :key="index">
          <div v-if="row.newDay && page.date !== row.day" class="forward-day">{{ row.day }}</div>
          <article class="forward-entry">
            <WorkspaceAvatar v-if="row.showAvatar && row.entry.sender" :name="row.entry.sender" :url="row.avatar" />
            <div class="forward-body">
              <div v-if="row.entry.sender || row.clock" class="forward-meta">
                <span>{{ row.entry.sender }}</span><time>{{ row.clock }}</time>
              </div>
              <MessageForwardCard v-if="row.entry.forwarded?.length || row.entry.kind === 'record'"
                :record="row.entry" @open="enter(row.entry)" />
              <template v-else-if="row.image">
                <button v-if="row.source && !failed.has(row.source)" class="forward-image" type="button"
                  aria-label="放大图片" @click="imageIndex = row.imageIndex">
                  <img :src="readerImageUrl(row.source)" alt="聊天图片" loading="lazy" referrerpolicy="no-referrer"
                    @error="failed.add(row.source)" />
                </button>
                <span v-else class="forward-missing"><ConsoleIcon name="photo" />图片暂不可用</span>
                <p v-if="row.text"><TextWithEmoji :text="row.text" /></p>
              </template>
              <MessageLinkCard v-else-if="row.article" :link="row.article" />
              <component v-else-if="row.isLink" :is="row.link ? 'a' : 'div'" class="forward-link"
                :href="row.link" :target="row.link ? '_blank' : undefined" :rel="row.link ? 'noopener noreferrer' : undefined">
                <span class="forward-link-copy">
                  <span><TextWithEmoji :text="row.text" /></span>
                  <small v-if="row.description"><TextWithEmoji :text="row.description" /></small>
                </span>
                <img v-if="row.cover && !failed.has(row.cover)" :src="readerImageUrl(row.cover)" alt=""
                  loading="lazy" width="62" height="62" referrerpolicy="no-referrer" @error="failed.add(row.cover)" />
              </component>
              <p v-else><TextWithEmoji :text="row.text" /></p>
              <blockquote v-for="(quote, i) in row.entry.quotes" :key="i">
                <span v-if="quote.sender">{{ quote.sender }}：</span><TextWithEmoji :text="quote.text" />
              </blockquote>
            </div>
          </article>
        </template>
      </section>
    </dialog>
  </Teleport>
  <ChatImageViewer v-if="image && position >= 0" :source="readerImageUrl(image)" :index="position" :count="available.length"
    @step="imageIndex = available[position + $event] ?? -1" @close="imageIndex = -1" />
</template>

<style scoped>
.forward-viewer {
  position: fixed; inset: 0; margin: auto; padding: 0; overflow: hidden;
  width: min(500px, 95vw); height: min(790px, 91dvh); max-width: none; max-height: none;
  border: 0; border-radius: 14px; color: #191919; background: white; box-shadow: 0 12px 55px #0a1f1c26;
}
.forward-viewer[open] { display: grid; grid-template-rows: auto minmax(0, 1fr); }
.forward-viewer::backdrop { background: rgb(0 0 0 / 42%); }
.forward-header {
  display: grid; grid-template-columns: 42px minmax(0, 1fr) 42px; align-items: center;
  min-height: 62px; padding: 8px 6px; text-align: center;
}
.forward-header button { padding: 0; width: 40px; height: 40px; background: transparent; border: none; color: inherit; }
.forward-header button:hover { background: #f5f5f5; }
.forward-header svg { width: 23px; height: 23px; vertical-align: middle; }
.forward-header h2 { margin: 0; color: inherit; font-size: 17px; line-height: 1.45; font-weight: 550; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.forward-header span, .forward-day { color: #777; font-size: 12px; line-height: 1.5; }
.forward-timeline { padding: 0 16px 28px; overflow: auto; overscroll-behavior: contain; outline-offset: -2px; }
.forward-day { text-align: center; padding: 12px 0 0; }
.forward-entry {
  --avatar-size: 38px;
  display: grid; grid-template-columns: var(--avatar-size) minmax(0, 1fr); gap: 9px;
  padding-top: 14px; content-visibility: auto; contain-intrinsic-block-size: auto 92px;
}
.forward-entry .workspace-avatar { border-radius: 5px; }
.forward-body { grid-column: 2; padding-bottom: 13px; font-size: 16px; line-height: 1.55; overflow-wrap: anywhere; }
.forward-entry:not(:last-child) .forward-body { border-bottom: 1px solid #eee; }
.forward-meta { display: flex; justify-content: space-between; gap: 10px; color: #737373; font-size: 12px; margin-bottom: 3px; }
.forward-meta time { flex: none; max-width: 52%; color: #888; font-variant-numeric: tabular-nums; }
.forward-body p, .forward-body blockquote, .forward-link { white-space: pre-wrap; margin: 0; }
.forward-body blockquote { margin-top: 6px; border-left: 2px solid #ddd; color: #777; padding-left: 8px; font-size: 14px; }
.forward-image { display: block; max-width: 100%; background: none; border: 0; padding: 0; cursor: zoom-in; }
.forward-image img { display: block; max-width: min(100%, 42vw, 226px); max-height: 265px; object-fit: contain; }
.forward-missing { display: inline-flex; align-items: center; gap: 6px; padding: 12px; border-radius: 4px; background: #f6f6f6; color: #767676; font-size: 14px; }
.forward-link { display: flex; align-items: center; gap: 12px; box-sizing: border-box; width: min(292px, 100%);
  background: #f7f7f7; color: #191919; border-radius: 8px; padding: 12px;
  font-size: 16px; line-height: 1.45; text-decoration: none; }
a.forward-link:hover { background: #eee; text-decoration: none; }
.forward-link:focus-visible { outline: 2px solid #237055; outline-offset: 2px; }
.forward-link-copy { flex: 1; min-width: 0; }
.forward-link-copy > * { display: -webkit-box; -webkit-box-orient: vertical; overflow: hidden; -webkit-line-clamp: 2; }
.forward-link-copy > :only-child { -webkit-line-clamp: 3; }
.forward-link-copy small { color: #777; margin-top: 4px; font-size: 13px; }
.forward-link > img { flex: none; width: 62px; height: 62px; object-fit: cover; border-radius: 5px; }
.forward-body .forward-card { background: #f6f6f6; border: none; }
@media (max-width: 520px) {
  .forward-viewer { width: 100vw; height: 100dvh; border-radius: 0; }
  .forward-timeline { padding-inline: 15px; }
}
</style>
