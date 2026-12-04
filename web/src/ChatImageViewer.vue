<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ConsoleIcon from './ConsoleIcon.vue'

const props = defineProps<{ source: string; index: number; count: number }>()
const emit = defineEmits<{ close: []; step: [direction: -1 | 1] }>()
const dialog = ref<HTMLDialogElement>()
const failed = ref(false)

watch(() => [props.source, props.index], () => { failed.value = false }, { flush: 'sync' })
onMounted(() => dialog.value?.showModal())
onBeforeUnmount(() => dialog.value?.close())

function close() {
  dialog.value?.close()
}

function step(direction: -1 | 1) {
  const target = props.index + direction
  if (target >= 0 && target < props.count) emit('step', direction)
}
</script>

<template>
  <Teleport to="body">
    <dialog ref="dialog" class="chat-image-viewer" aria-label="聊天图片预览"
      @close="emit('close')" @click.self="close"
      @keydown.left.prevent="step(-1)" @keydown.right.prevent="step(1)">
      <button type="button" class="viewer-control viewer-close" aria-label="关闭图片预览" autofocus @click="close">
        <ConsoleIcon name="close" />
      </button>
      <template v-if="count > 1">
        <button type="button" class="viewer-control viewer-previous" aria-label="上一张"
          :aria-disabled="index === 0" @click="step(-1)">
          <ConsoleIcon name="arrow" />
        </button>
        <button type="button" class="viewer-control viewer-next" aria-label="下一张"
          :aria-disabled="index === count - 1" @click="step(1)">
          <ConsoleIcon name="arrow" />
        </button>
        <span class="viewer-position" aria-live="polite">{{ index + 1 }} / {{ count }}</span>
      </template>
      <img v-if="!failed" :key="index + ':' + source" :src="source" alt="聊天图片" @error="failed = true" />
      <p v-else role="status" class="viewer-error">这张图片暂时无法打开</p>
    </dialog>
  </Teleport>
</template>

<style scoped>
.chat-image-viewer {
  position: fixed; inset: 0; width: 100%; height: 100%; max-width: none; max-height: none;
  box-sizing: border-box; margin: 0; padding: 54px clamp(50px, 8vw, 84px);
  border: 0; background: transparent; color: white; overflow: hidden;
}
.chat-image-viewer[open] { display: grid; grid-template: minmax(0, 1fr) / minmax(0, 1fr); place-items: center; }
.chat-image-viewer::backdrop { background: rgb(12 22 19 / 86%); }
.chat-image-viewer img { max-width: 100%; max-height: 100%; min-height: 0; object-fit: contain; }
.viewer-control {
  position: absolute; display: grid; place-items: center; width: 42px; height: 42px;
  padding: 0; border: 1px solid #fff4; border-radius: 50%;
  background: #15251fed; color: white; cursor: pointer;
}
.viewer-control:not([aria-disabled="true"]):hover { background: #213d33; }
.viewer-control:focus-visible { outline: 2px solid #9ee0b7; outline-offset: 3px; }
.viewer-control[aria-disabled="true"] { opacity: .36; cursor: default; }
.viewer-control svg { width: 21px; height: 21px; }
.viewer-close { inset: 9px 10px auto auto; }
.viewer-previous, .viewer-next { top: 50%; transform: translateY(-50%); }
.viewer-previous { left: 6px; }
.viewer-previous svg { transform: rotate(180deg); }
.viewer-next { right: 6px; }
.viewer-position {
  position: absolute; bottom: 12px; left: 50%; transform: translateX(-50%);
  padding: 4px 10px; border-radius: 99px; background: #15251fed; font-variant-numeric: tabular-nums;
}
.viewer-error { margin: 0; text-align: center; }
</style>
