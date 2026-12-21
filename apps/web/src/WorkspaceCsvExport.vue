<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { downloadRoster, ExportRequestError, submitRosterExport } from './workspaceExports'
import { dshExportGuidance, hasDshFileSave, isDshWorkbench } from './dshWorkbench'
import TroubleshootingLink from './TroubleshootingLink.vue'
import WorkspaceExportSave from './WorkspaceExportSave.vue'
import { saveWorkspaceFile } from './workspaceFileSave'

const props = defineProps<{ accountRef: string; groupId?: string }>()
const busy = ref(false)
const error = ref('')
const readyJobId = ref('')
const requestId = ref<string>()
let request: AbortController | undefined

function cancel() {
  request?.abort()
  error.value = ''
  readyJobId.value = ''
  requestId.value = undefined
  busy.value = false
}

watch(() => [props.accountRef, props.groupId], cancel)
onBeforeUnmount(cancel)

async function exportCsv() {
  if (!props.accountRef || busy.value) return
  const { accountRef, groupId } = props
  const scope = request = new AbortController()
  busy.value = true
  error.value = ''
  readyJobId.value = ''
  requestId.value = undefined
  try {
    if (isDshWorkbench) {
      const job = await submitRosterExport(accountRef, groupId, scope.signal)
      if (scope.signal.aborted) return
      readyJobId.value = job.id
      if (hasDshFileSave) void saveWorkspaceFile(job.id, accountRef)
    } else {
      await downloadRoster(accountRef, groupId, scope.signal)
    }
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
    <template v-if="readyJobId">
      <span role="status">CSV 已生成。{{ hasDshFileSave ? '' : dshExportGuidance }}</span>
      <WorkspaceExportSave v-if="hasDshFileSave" :job-id="readyJobId" :account-ref="accountRef" format="csv" />
    </template>
    <span v-if="error" role="alert">{{ error }}
      <TroubleshootingLink :area="groupId ? 'members-export' : 'contacts-export'" :detail="error" :session-id="groupId" :request-id="requestId" />
    </span>
  </div>
</template>

<style scoped>
.roster-export { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.roster-export [role="status"] { color: var(--color-text-2); }
.roster-export [role="alert"] { color: rgb(var(--danger-6)); }
</style>
