import { effectScope, reactive, watch } from 'vue'
import { selectedReaderAccount } from './readerContext'
import { hasDshFileSave, isDshWorkbench } from './dshWorkbench'
import { saveWorkspaceFile } from './workspaceFileSave'
import {
  exportDownloadUrl, ExportRequestError, getChatExport, isChatExportPending, startWorkspaceExport,
  type ChatExport, type ExportFormat, type ExportRange,
} from './workspaceExports'

// A submission owns its pending download even if its dialog closes.
export function submitExport(account: string, session: string | null, format: ExportFormat, range: ExportRange, start: string, end: string) {
  const state = reactive({ job: undefined as ChatExport | undefined, pending: true, error: '', requestId: undefined as string | undefined, updateJob: accept })
  const scope = effectScope(true)
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let revision = 0

  function stop() {
    clearTimeout(timer)
    controller.abort()
    scope.stop()
    state.pending = false
  }

  function accept(job: ChatExport) {
    if (controller.signal.aborted) return
    const previous = state.job
    if (previous && previous.id !== job.id) return
    revision++
    clearTimeout(timer)
    state.job = { ...job, request_id: job.request_id || previous?.request_id }
    state.error = ''
    state.requestId = undefined
    if (isChatExportPending(job)) {
      timer = setTimeout(() => void poll(job), 800)
      return
    }
    stop()
    if (job.status !== 'completed') return
    if (hasDshFileSave) {
      void saveWorkspaceFile(job.id, account)
    } else if (!isDshWorkbench) {
      const link = document.createElement('a')
      link.href = exportDownloadUrl(job, account)
      link.download = ''
      document.body.append(link)
      link.click()
      link.remove()
    }
  }

  function onFailure(cause: unknown, job?: ChatExport) {
    if (controller.signal.aborted) return
    const detail = cause instanceof Error ? cause.message : String(cause)
    state.requestId = cause instanceof ExportRequestError ? cause.requestId : undefined
    if (!job || cause instanceof ExportRequestError && [404, 409].includes(cause.status)) {
      state.error = detail
      stop()
      return
    }
    state.error = '暂时无法更新进度，正在重试。' + detail
    timer = setTimeout(() => void poll(job), 1600)
  }

  async function poll(job: ChatExport) {
    // Accepting a cancellation supersedes both successes and failures from an earlier poll.
    const atStart = revision
    try {
      const next = await getChatExport(job.id, account, controller.signal)
      if (revision === atStart) accept(next)
    } catch (cause) {
      if (revision === atStart) onFailure(cause, job)
    }
  }

  scope.run(() => watch(() => selectedReaderAccount.value?.account_ref, current => {
    if (current !== account) {
      state.job = undefined
      state.error = '读取账号已切换，请在当前账号重新导出。'
      stop()
    }
  }, { immediate: true, flush: 'sync' }))
  if (!controller.signal.aborted) {
    void startWorkspaceExport(account, session, format, range, start, end, controller.signal).then(accept, cause => onFailure(cause))
  }
  return state
}
