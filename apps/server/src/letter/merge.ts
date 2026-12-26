import { ReaderError } from '../shared/input.js'
import type { LetterStore, Checkpoint, Job } from './store.js'

const chars = (item: unknown) => JSON.stringify(item).length
const groupSize = 6
const maxReports = 50_000

function report(store: LetterStore, job: Job, entry: Checkpoint, batchNumbers: number[]) {
  const get = (id: string) => {
    const note = store.note(job, id)
    if (!note) throw new ReaderError(409, '第 ' + batchNumbers[0] + ' 批的阅读笔记缺失，请检查本机进度')
    return note
  }
  const note = get(entry.ref)
  return {
    batchNumber: batchNumbers[0]!, batchNumbers, ref: entry.ref, text: note.text,
    refs: note.refs, next: note.next, notes: entry.noteRefs.map(get),
    followUp: entry.followUp,
  }
}

type Report = ReturnType<typeof report>

// Every group keeps a pointer to the full handoff and each original note.
// Even an unusually verbose response cannot crowd a different month out.
function compact(row: Report) {
  if (chars(row) <= maxReports / groupSize) return row
  const notes = row.notes.map(({ ref, title, kind, text, refs }) => ({
    ref, title: title.slice(0, 80), kind, text: text.slice(0, 150), refs: refs.slice(0, 4),
  }))
  return { batchNumber: row.batchNumber, batchNumbers: row.batchNumbers, ref: row.ref,
    followUp: row.followUp, text: row.text.slice(0, 550), refs: row.refs, next: row.next?.slice(0, 200), notes, truncated: true }
}

export type MergeInput = {
  mergeLevel: 'annual' | 'group'
  group: number
  reports: Array<ReturnType<typeof compact>>
}

export function mergeInputs(store: LetterStore, job: Job): MergeInput[] {
  const all = Array.from({ length: job.summary.totalBatches }, (_, i) => {
    const entry = job.reports?.[i + 1]
    if (!entry) throw new ReaderError(409, '第 ' + (i + 1) + ' 批尚未精读，补齐后才能汇总')
    return report(store, job, entry, [i + 1])
  })
  if (chars(all) <= maxReports) return [{ mergeLevel: 'annual', reports: all, group: 0 }]
  const pending: MergeInput[] = []
  const reports = []
  for (let offset = 0; offset < all.length; offset += groupSize) {
    const group = offset / groupSize + 1
    const part = all.slice(offset, offset + groupSize)
    const entry = job.groups?.[group - 1]
    if (!entry) pending.push({ mergeLevel: 'group', reports: part.map(compact), group })
    else reports.push(compact(report(store, job, entry, part.map(row => row.batchNumber))))
  }
  if (pending.length) return pending
  return [{ mergeLevel: 'annual', reports, group: 0 }]
}

export function checks(reports: Job['followUp'][]) {
  // Take one lead from each batch before opening a second line of enquiry.
  const followUp: NonNullable<Job['followUp']> = {}
  for (const key of ['expand', 'openNotes', 'searches'] as const) {
    const seen = new Set<string>()
    for (const report of reports) {
      const first = report?.[key]?.[0]
      if (first === undefined) continue
      const id = JSON.stringify(first)
      if (seen.has(id)) continue
      seen.add(id)
      if (key === 'searches') {
        const terms = report?.searches?.[0]
        if (terms) (followUp.searches ??= []).push(terms)
      } else if (typeof first === 'string') (followUp[key] ??= []).push(first)
      if (seen.size >= (key === 'searches' ? 3 : 8)) break
    }
  }
  return followUp
}
