<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { downloadRoster, ExportRequestError } from './workspaceExports'
import TroubleshootingLink from './TroubleshootingLink.vue'

const props = defineProps<{ accountRef: string; groupId?: string }>()
const busy = ref(false)
const error = ref('')
const requestId = ref<string>()
let request: AbortController | undefined

function cancel() {
  request?.abort()
  error.value = ''
  requestId.value = undefined
  busy.value = false
}

watch(() => [props.accountRef, props.groupId], cancel)
onBeforeUnmount(cancel)

async function exportCsv() {
  if (!props.accountRef || busy.value) return
  const scope = request = new AbortController()
  busy.value = true
  error.value = ''
  try {
    await downloadRoster(props.accountRef, props.groupId, scope.signal)
  } catch (cause) {
    if (!scope.signal.aborted) {
      error.value = cause instanceof Error ? cause.message : String(cause)
      requestId.value = cause instanceof ExportRequestError ? cause.requestId : undefined
    }
  } finally {
    if (!scope.signal.aborted) busy.value = false
  }
}
</script>

<template>
  <div class="roster-export">
    <a-button :disabled="!accountRef" :loading="busy" size="small" @click="exportCsv">
      {{ groupId ? '导出群成员 CSV' : '导出联系人 CSV' }}
    </a-button>
    <span v-if="error" role="alert">{{ error }}
      <TroubleshootingLink :area="groupId ? 'members-export' : 'contacts-export'" :detail="error" :session-id="groupId" :request-id="requestId" />
    </span>
  </div>
</template>

<style scoped>
.roster-export { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.roster-export span { color: rgb(var(--danger-6)); }
</style>
