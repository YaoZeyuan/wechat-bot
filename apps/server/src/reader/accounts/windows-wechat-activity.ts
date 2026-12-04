import { existsSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import koffi from 'koffi'
import { ReaderError } from '../../shared/input.js'
import type { DatabasePage } from './local-key-files.js'

export function activeWechatAccounts(pages: DatabasePage[]) {
  const active = new Set<string>()
  if (process.platform !== 'win32' || process.arch !== 'x64' || !pages.length) return active
  const system = join(process.env.SystemRoot || 'C:\\Windows', 'System32')
  const manager = koffi.load(join(system, 'rstrtmgr.dll'))
  const kernel = koffi.load(join(system, 'kernel32.dll'))
  const start = manager.func('uint32_t __stdcall RmStartSession(void * session, uint32_t flags, void * key)')
  const register = manager.func('uint32_t __stdcall RmRegisterResources(uint32_t session, uint32_t count, const char16_t ** files, uint32_t processes, void * process, uint32_t services, void * service)')
  const users = manager.func('uint32_t __stdcall RmGetList(uint32_t session, void * needed, void * count, void * processes, void * reasons)')
  const end = manager.func('uint32_t __stdcall RmEndSession(uint32_t session)')
  const open = kernel.func('void * __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)')
  const close = kernel.func('int __stdcall CloseHandle(void * handle)')
  const image = kernel.func('int __stdcall QueryFullProcessImageNameW(void * handle, uint32_t flags, void * name, void * size)')
  const times = kernel.func('int __stdcall GetProcessTimes(void * handle, void * created, void * ended, void * kernel, void * user)')
  const roots = new Map<string, string[]>()
  for (const page of pages) {
    const root = page.account.database_path
    const files = roots.get(root) ?? []
    const db = join(root, page.relative)
    for (const file of [db, db + '-wal', db + '-shm']) {
      if (!existsSync(file)) continue
      try {
        const resolved = realpathSync(file)
        const child = relative(root, resolved)
        if (!isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep)) files.push(resolved)
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
          throw new ReaderError(502, '无法查询微信数据文件使用状态，请检查目录访问权限')
        }
      }
    }
    roots.set(root, files)
  }
  for (const [root, files] of roots) {
    if (!files.length) continue
    const session = Buffer.alloc(4)
    if (start(session, 0, Buffer.alloc(66))) throw new ReaderError(502, '无法开始微信数据文件使用状态查询')
    const id = session.readUInt32LE()
    try {
      if (register(id, files.length, files, 0, null, 0, null)) throw new ReaderError(502, '无法登记微信数据文件使用状态查询')
      const needed = Buffer.alloc(4)
      const count = Buffer.alloc(4)
      const reasons = Buffer.alloc(4)
      let info: Buffer | null = null
      for (let attempt = 0; attempt < 4; attempt++) {
        const status = users(id, needed, count, info, reasons)
        if (status === 234) {
          const length = needed.readUInt32LE()
          if (!length || length > 4096) throw new ReaderError(502, '微信数据文件使用状态返回异常')
          info = Buffer.alloc(length * 668)
          count.writeUInt32LE(length)
          continue
        }
        if (status) throw new ReaderError(502, '无法查询微信数据文件当前使用者')
        for (let index = 0; info && index < count.readUInt32LE(); index++) {
          const offset = index * 668
          if (offset + 668 > info.length) break
          const handle = open(0x1000, 0, info.readUInt32LE(offset))
          if (!handle) continue
          try {
            const name = Buffer.alloc(65536)
            const size = Buffer.alloc(4)
            size.writeUInt32LE(32768)
            if (!image(handle, 0, name, size) || basename(name.toString('utf16le', 0, size.readUInt32LE() * 2)).toLowerCase() !== 'weixin.exe') continue
            const created = Buffer.alloc(8)
            if (times(handle, created, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8)) && created.equals(info.subarray(offset + 4, offset + 12))) active.add(root)
          } finally {
            close(handle)
          }
        }
        break
      }
    } finally {
      end(id)
    }
  }
  return active
}
