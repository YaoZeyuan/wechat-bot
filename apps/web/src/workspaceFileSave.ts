import { shallowReactive } from 'vue'
import { requestDshFileSave, type DshSaveResult } from './dshWorkbench'

type SaveProgress = DshSaveResult | { status: 'pending' } | { status: 'failed'; detail: string }

const recentSaves = shallowReactive(new Map<string, SaveProgress>())

export function workspaceFileSaveProgress(id: string, accountRef: string) {
  return recentSaves.get(accountRef + '/' + id)
}

export async function saveWorkspaceFile(id: string, accountRef: string) {
  const key = accountRef + '/' + id
  if (recentSaves.get(key)?.status === 'pending') return
  if (recentSaves.size >= 100) {
    for (const [previous, progress] of recentSaves) {
      if (progress.status === 'pending') continue
      recentSaves.delete(previous)
      break
    }
  }
  recentSaves.set(key, { status: 'pending' })
  try {
    recentSaves.set(key, await requestDshFileSave(id, accountRef))
  } catch (error) {
    recentSaves.set(key, {
      status: 'failed',
      detail: error instanceof Error ? error.message : '暂时无法打开 DSH 保存窗口。',
    })
  }
}
