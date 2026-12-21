<script setup lang="ts">
import { ref, useId } from 'vue'
import { Message, Popover } from '@arco-design/web-vue'
import ConsoleIcon from './ConsoleIcon.vue'
import { isDshWorkbench, requestDshDocs } from './dshWorkbench'

const helpUrl = 'https://kf.qq.com/faq/161224mmmUju161224A3UVrE.html'
const helpId = useId()
const container = ref<HTMLElement>()
const trigger = ref<HTMLButtonElement>()
const open = ref(false)
let openingBrowser = false

function setHoverVisibility(visible: boolean) {
  if (visible || !container.value?.contains(document.activeElement)) open.value = visible
}

function closeWhenLeaving(event: FocusEvent) {
  if (!container.value?.contains(event.relatedTarget as Node | null)) open.value = false
}

function dismiss() {
  trigger.value?.focus()
  open.value = false
}

async function openHelp(event: MouseEvent) {
  if (!isDshWorkbench) return
  event.preventDefault()
  if (openingBrowser) return
  openingBrowser = true
  try {
    await requestDshDocs('chat-history')
  } catch (error) {
    Message.error(error instanceof Error ? error.message : '无法打开微信帮助文档。')
  } finally {
    openingBrowser = false
  }
}
</script>

<template>
  <div ref="container" class="chat-history-help" @focusout="closeWhenLeaving" @keydown.esc.stop.prevent="dismiss">
    <Popover :popup-visible="open" :popup-container="container" position="bottom"
      :content-style="{ maxWidth: 'min(320px, calc(100vw - 32px))' }"
      @update:popup-visible="setHoverVisibility">
      <button ref="trigger" type="button" class="workspace-help-trigger" aria-label="聊天记录说明"
        :aria-expanded="open" :aria-controls="open ? helpId : undefined" @focus="open = true" @click="open = true">
        <ConsoleIcon name="help" />
      </button>
      <template #content>
        <div :id="helpId" class="chat-history-help-copy">
          展示微信客户端中能读到的消息记录，可参考微信帮助文档
          <a :href="helpUrl" target="_blank" rel="noopener noreferrer" @click="openHelp">怎么使用微信 for Windows聊天记录备份恢复</a>，了解如何将手机端消息同步至电脑
        </div>
      </template>
    </Popover>
  </div>
</template>

<style scoped>
.chat-history-help { position: relative; flex: none; }
.chat-history-help-copy a { text-decoration: underline; text-underline-offset: 2px; }
</style>
