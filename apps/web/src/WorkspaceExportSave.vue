<script setup lang="ts">
import { computed, ref } from 'vue'
import { hasDshFileSave } from './dshWorkbench'
import { exportDownloadUrl, type ChatExport } from './workspaceExports'
import { saveWorkspaceFile, workspaceFileSaveProgress } from './workspaceFileSave'

const props = defineProps<{ jobId: string; accountRef: string; format: ChatExport['format'] }>()
const progress = computed(() => workspaceFileSaveProgress(props.jobId, props.accountRef))
const folder = computed(() => props.format === 'folder')
const downloadAddress = computed(() => folder.value ? '' : new URL(
  exportDownloadUrl({ id: props.jobId, format: props.format }, props.accountRef), window.location.href,
).href)
const copied = ref<boolean>()

function selectAddress(event: FocusEvent) {
  (event.currentTarget as HTMLInputElement).select()
}

async function copyAddress() {
  try {
    await navigator.clipboard.writeText(downloadAddress.value)
    copied.value = true
  } catch {
    copied.value = false
  }
}
</script>

<template>
  <div v-if="hasDshFileSave" class="file-save">
    <a-button
      html-type="button" type="outline" size="small" :loading="progress?.status === 'pending'"
      @click="saveWorkspaceFile(jobId, accountRef)"
    >{{ progress?.status === 'pending' ? '正在保存' : folder ? '保存文件夹' : '保存文件' }}</a-button>
    <span v-if="progress?.status === 'saved'" class="save-result" role="status">
      <template v-if="folder && progress.path">文件夹已保存到 {{ progress.path }}</template>
      <template v-else>{{ folder ? '文件夹已保存。' : '文件已保存。' }}</template>
    </span>
    <span v-else-if="progress?.status === 'cancelled'" role="status">已取消保存。</span>
    <span v-else-if="progress?.status === 'failed'" role="alert">{{ progress.detail }}</span>
  </div>
  <p v-else-if="folder" role="status">请在 DSH 工作台打开导出记录，选择保存位置。</p>
  <details v-if="!folder && (!hasDshFileSave || progress?.status === 'failed')" class="download-fallback">
    <summary>用系统浏览器下载</summary>
    <p>在系统浏览器地址栏粘贴下载地址。</p>
    <div class="download-address">
      <input aria-label="下载地址" :value="downloadAddress" readonly @focus="selectAddress">
      <a-button html-type="button" size="small" @click="copyAddress">复制下载地址</a-button>
    </div>
    <p v-if="copied !== undefined" role="status">{{ copied ? '下载地址已复制。' : '请选择地址并手动复制。' }}</p>
  </details>
</template>

<style scoped>
.file-save { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.file-save [role="status"] { color: var(--color-text-2); }
.save-result { min-width: 0; overflow-wrap: anywhere; }
.file-save [role="alert"] { color: rgb(var(--danger-6)); }
.download-fallback { width: 100%; min-width: 0; color: var(--color-text-2); }
.download-fallback summary { width: fit-content; cursor: pointer; color: var(--console-accent); }
.download-fallback p { margin: 6px 0; }
.download-address { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.download-address input { flex: 1 1 200px; min-width: 0; max-width: 100%; padding: 4px 6px; border: 1px solid var(--color-border-2); border-radius: 4px; color: inherit; background: var(--color-bg-2); }
</style>
