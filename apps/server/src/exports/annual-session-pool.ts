import { fork } from 'node:child_process'
import { ReaderError } from '../shared/input.js'
import type { AnnualWorkerInput } from './annual-export-worker.js'
import type { SessionLane, SessionEvent, SessionReply, SessionRequest, SessionWorkerInput } from './annual-session-worker.js'

type Pending = {
  id: number; emit: (event: SessionEvent) => void
  resolve: (count: number) => void; reject: (error: unknown) => void
}

export function openSessionLane(input: AnnualWorkerInput): SessionLane {
  const workerData: SessionWorkerInput = {
    account: input.account, databasePath: input.databasePath, manifestPath: input.manifestPath,
  }
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^WECHAT_BOT_/i.test(name) && name.toUpperCase() !== 'NODE_OPTIONS'))
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  const worker = fork(new URL('./annual-session-worker.js', import.meta.url), ['--annual-session-io'], {
    execPath: process.execPath, execArgv: [], env, windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced',
  })
  const interrupted = () => new ReaderError(502, '年度聊天导出进程已中断，请重新导出')
  let pending: Pending | undefined
  let failure: unknown
  let ticket = 0
  let closing = false
  let terminating = false
  function fail(error: unknown) {
    failure ??= error
    pending?.reject(error)
    pending = undefined
  }
  const exited = new Promise<void>(resolve => {
    worker.once('close', () => {
      closing = true
      fail(interrupted())
      resolve()
    })
  })
  worker.on('error', () => fail(interrupted()))
  worker.once('disconnect', () => { if (!closing) fail(interrupted()) })
  worker.on('message', (reply: SessionReply) => {
    if (closing) return
    if (reply.type === 'error' && reply.id === undefined) {
      fail(new ReaderError(502, reply.message))
      return
    }
    const task = pending
    if (!task || reply.id !== task.id) return
    switch (reply.type) {
      case 'event':
        try { task.emit(reply.event) } catch (error) { fail(error) }
        break
      case 'complete':
        pending = undefined
        task.resolve(reply.count)
        break
      case 'error':
        fail(new ReaderError(502, reply.message))
        break
    }
  })
  try {
    worker.send({ type: 'init', input: workerData } satisfies SessionRequest, error => { if (error) fail(interrupted()) })
  } catch { fail(interrupted()) }
  return {
    async run(work, emit, signal) {
      signal.throwIfAborted()
      if (failure || closing || pending) throw failure ?? interrupted()
      return new Promise<number>((resolve, reject) => {
        const id = ++ticket
        pending = { id, emit, resolve, reject }
        try {
          worker.send({ type: 'run', id, work } satisfies SessionRequest, error => { if (error) fail(interrupted()) })
        }
        catch (error) { fail(error) }
      })
    },
    async close(force) {
      // A cancellation can interrupt a graceful close. Always wait for exit.
      if (force && !terminating) {
        terminating = true
        closing = true
        if (worker.exitCode == null && worker.signalCode == null) worker.kill()
      } else if (!closing) {
        closing = true
        try { worker.send({ type: 'close' } satisfies SessionRequest, error => { if (error) worker.kill() }) }
        catch { worker.kill() }
      }
      await exited
    },
  }
}
