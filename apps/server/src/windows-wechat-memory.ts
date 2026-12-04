import { basename, join } from 'node:path'
import koffi from 'koffi'
import { ReaderError } from './sqlcipher-reader.js'

const MAX_ADDRESS = 0x0000800000000000n
const COMMITTED = 0x1000
const READABLE = new Set([0x02, 0x04, 0x08, 0x20, 0x40, 0x80])
export type MemoryRegion = { address: bigint; size: bigint }
export type ReadonlyProcess = {
  read(address: bigint, size: number): Buffer
  regions(): MemoryRegion[]
  close(): void
}
export type WechatMemory = { processes(): number[]; open(pid: number): ReadonlyProcess }

export function windowsWechatMemory(deadline: number): WechatMemory {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    throw new ReaderError(422, '自动读取密钥需要 Windows x64 运行环境')
  }
  const library = koffi.load(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'kernel32.dll'))
  const open = library.func('void * __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)')
  const close = library.func('int __stdcall CloseHandle(void * handle)')
  const image = library.func('int __stdcall QueryFullProcessImageNameW(void * handle, uint32_t flags, void * name, void * size)')
  const read = library.func('int __stdcall ReadProcessMemory(void * handle, uint64_t address, void * data, size_t size, void * count)')
  const query = library.func('size_t __stdcall VirtualQueryEx(void * handle, uint64_t address, void * region, size_t size)')
  const snapshot = library.func('void * __stdcall CreateToolhelp32Snapshot(uint32_t flags, uint32_t pid)')
  const first = library.func('int __stdcall Process32FirstW(void * snapshot, void * entry)')
  const next = library.func('int __stdcall Process32NextW(void * snapshot, void * entry)')
  const check = () => {
    if (performance.now() >= deadline) throw new ReaderError(408, '本次读取已达到 90 秒上限，可以点击重新读取重试')
  }
  return {
    processes() {
      const handle = snapshot(0x02, 0)
      if (!handle || handle === -1n || handle === 0xffffffffffffffffn) throw new ReaderError(502, '无法查询 Windows 微信进程')
      try {
        const entry = Buffer.alloc(568)
        entry.writeUInt32LE(entry.length)
        const result: number[] = []
        for (let available = first(handle, entry); available; available = next(handle, entry)) {
          check()
          const name = entry.toString('utf16le', 44, 564).split('\0', 1)[0]!.toLowerCase()
          if (name === 'weixin.exe') result.push(entry.readUInt32LE(8))
        }
        return result
      } finally {
        close(handle)
      }
    },
    open(pid) {
      check()
      const handle = open(0x0010 | 0x0400, 0, pid)
      if (!handle) throw new ReaderError(403, '无法只读访问微信进程，请使用有读取权限的 Windows 用户运行工作台')
      const name = Buffer.alloc(65536)
      const length = Buffer.alloc(4)
      length.writeUInt32LE(name.length / 2)
      if (!image(handle, 0, name, length) || basename(name.toString('utf16le', 0, length.readUInt32LE() * 2)).toLowerCase() !== 'weixin.exe') {
        close(handle)
        throw new ReaderError(409, '微信进程已退出或发生变化，请重新读取')
      }
      let closed = false
      return {
        read(address, size) {
          check()
          if (closed || address < 0x10000n || address >= MAX_ADDRESS || size < 1 || size > 2 * 1024 * 1024) return Buffer.alloc(0)
          const data = Buffer.alloc(size)
          const count = Buffer.alloc(8)
          read(handle, address, data, size, count)
          const obtained = count.readBigUInt64LE()
          return obtained <= BigInt(size) ? data.subarray(0, Number(obtained)) : Buffer.alloc(0)
        },
        regions() {
          const entries: MemoryRegion[] = []
          const region = Buffer.alloc(48)
          for (let address = 0n; address < MAX_ADDRESS;) {
            check()
            if (!query(handle, address, region, region.length)) break
            const base = region.readBigUInt64LE(0)
            const size = region.readBigUInt64LE(24)
            if (region.readUInt32LE(32) === COMMITTED && READABLE.has(region.readUInt32LE(36))) entries.push({ address: base, size })
            if (base + size <= address) break
            address = base + size
          }
          return entries
        },
        close() {
          if (!closed) close(handle)
          closed = true
        },
      }
    },
  }
}

export function* memoryChunks(process: ReadonlyProcess, regions: MemoryRegion[]) {
  let tail = Buffer.alloc(0)
  let previousEnd = 0n
  const chunkSize = 2 * 1024 * 1024
  for (const region of regions) {
    for (let offset = 0n; offset < region.size; offset += BigInt(chunkSize)) {
      const address = region.address + offset
      const length = Number(region.size - offset < BigInt(chunkSize) ? region.size - offset : BigInt(chunkSize))
      const data = process.read(address, length)
      if (previousEnd !== address) tail = Buffer.alloc(0)
      if (data.length) {
        const combined = Buffer.concat([tail, data])
        yield { address: address - BigInt(tail.length), data: combined }
        tail = combined.subarray(-195)
      } else tail = Buffer.alloc(0)
      previousEnd = address + BigInt(data.length)
    }
  }
}
