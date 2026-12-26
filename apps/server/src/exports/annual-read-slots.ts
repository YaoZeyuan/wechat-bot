export const maxAnnualReadProcesses = 10
let reserved = 0
const waiting = new Set<() => void>()

function reserveWaiting() {
  for (const grant of waiting) {
    if (reserved >= maxAnnualReadProcesses) return
    grant()
  }
}

// Preview and export share one cap. Each caller gets the available portion
// in one reservation, so neither caller can hold slots while waiting for more.
export async function reserveAnnualReadSlots(maximum: number, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!Number.isSafeInteger(maximum) || maximum < 1) throw new RangeError('Invalid annual read process count')
  return new Promise<{ size: number; release: () => void }>((resolve, reject) => {
    const abort = () => {
      waiting.delete(grant)
      reject(signal.reason)
    }
    const grant = () => {
      signal.removeEventListener('abort', abort)
      waiting.delete(grant)
      const size = Math.min(maximum, maxAnnualReadProcesses - reserved)
      reserved += size
      let released = false
      resolve({
        size,
        release() {
          if (released) return
          released = true
          reserved -= size
          reserveWaiting()
        },
      })
    }
    waiting.add(grant)
    signal.addEventListener('abort', abort, { once: true })
    reserveWaiting()
  })
}
