// Adapted from server/wechat_keys.py and MIT-licensed wcdb-key-tool.
// See docs/third-party/wcdb-key-tool-LICENSE.txt.
import { pbkdf2Sync } from 'node:crypto'
import { verifyKey, type DatabasePage } from './local-key-files.js'
import { memoryChunks, windowsWechatMemory, type WechatMemory } from './windows-wechat-memory.js'
import { ReaderError } from '../../shared/input.js'

const CONFIG_NAME = Buffer.from('com.Tencent.WCDB.Config.Cipher')
const CONFIG_MASK = Buffer.from('d2c7442458020000004889442450488b450048844c2448488944254048584c24', 'hex')
const MAX_ADDRESS = 0x0000800000000000n
export type KeyCandidate = { key: Buffer; salt?: Buffer }

export function blobCandidates(blob: Buffer) {
  const decoded = Buffer.from(blob.map((byte, index) => byte ^ CONFIG_MASK[index % CONFIG_MASK.length]!))
  const candidates = new Map<string, KeyCandidate>()
  for (const value of [blob, decoded]) {
    for (const match of value.toString('latin1').matchAll(/[xX]'([0-9a-fA-F]{64,192})'/g)) {
      if (match[1]!.length % 2) continue
      const raw = Buffer.from(match[1]!, 'hex')
      for (let start = 0; start + 32 <= raw.length; start += 16) {
        const key = raw.subarray(start, start + 32)
        const salt = start + 48 <= raw.length ? raw.subarray(start + 32, start + 48) : undefined
        candidates.set(key.toString('hex') + ':' + (salt?.toString('hex') ?? ''), { key, salt })
      }
    }
  }
  return [...candidates.values()]
}

export function matchCandidates(candidates: KeyCandidate[], pages: DatabasePage[], found: Map<number, Buffer>, deadline: number) {
  for (const candidate of candidates) {
    if (performance.now() >= deadline) return
    for (const [index, page] of pages.entries()) {
      if (!found.has(index) && verifyKey(candidate.key, page.page)) found.set(index, candidate.key)
    }
  }
  for (const candidate of candidates) {
    if (performance.now() >= deadline) return
    const matching = pages.flatMap((page, index) => !found.has(index) && candidate.salt?.equals(page.page.subarray(0, 16)) ? [index] : [])
    if (!matching.length) continue
    const key = pbkdf2Sync(candidate.key, candidate.salt!, 256000, 32, 'sha512')
    for (const index of matching) if (verifyKey(key, pages[index]!.page)) found.set(index, key)
  }
}

export function scanWechatProcesses(pages: DatabasePage[], found: Map<number, Buffer>, deadline: number,
                                   memory: WechatMemory = windowsWechatMemory(deadline)) {
  const pids = memory.processes()
  if (!pids.length) throw new ReaderError(422, '未发现正在运行的 Windows 微信，请先登录微信后重新读取')
  const stats = { processes: pids.length, readable_processes: 0, cipher_objects: 0, note: '' }
  for (const pid of pids) {
    if (found.size === pages.length) break
    let instance: ReturnType<WechatMemory['open']> | undefined
    try {
      instance = memory.open(pid)
      stats.readable_processes++
      const regions = instance.regions()
      const needles = new Set<bigint>()
      const seen = new Set<string>()
      const accept = (bytes: Buffer) => {
        const candidates = blobCandidates(bytes).filter(candidate => {
          const identity = candidate.key.toString('hex') + ':' + (candidate.salt?.toString('hex') ?? '')
          if (seen.has(identity)) return false
          seen.add(identity)
          return true
        })
        matchCandidates(candidates, pages, found, deadline)
      }
      for (const { address, data } of memoryChunks(instance, regions)) {
        for (let position = data.indexOf(CONFIG_NAME); position >= 0; position = data.indexOf(CONFIG_NAME, position + 1)) {
          needles.add(address + BigInt(position))
        }
        for (const match of data.toString('latin1').matchAll(/[xX]'[0-9a-fA-F]{64,192}'/g)) accept(Buffer.from(match[0], 'latin1'))
        if (found.size === pages.length) return stats
      }
      const patterns = [...needles].map(address => {
        const data = Buffer.alloc(16)
        data.writeBigUInt64LE(address)
        data.writeBigUInt64LE(BigInt(CONFIG_NAME.length), 8)
        return data
      })
      const objects = new Set<bigint>()
      if (patterns.length) for (const { address, data } of memoryChunks(instance, regions)) {
        for (const pattern of patterns) {
          for (let position = data.indexOf(pattern); position >= 0; position = data.indexOf(pattern, position + 1)) {
            const node = instance.read(address + BigInt(position) - 0x10n, 0x50)
            const config = node.length >= 0x30 ? node.readBigUInt64LE(0x28) : 0n
            if (config < 0x10000n || config >= MAX_ADDRESS || objects.has(config)) continue
            objects.add(config)
            const object = instance.read(config + 0x88n, 0x28)
            if (object.length < 24) continue
            const pointer = object.readBigUInt64LE(8)
            const length = object.readBigUInt64LE(16)
            if (pointer < 0x10000n || pointer >= MAX_ADDRESS || length <= 0n || length > 4096n) continue
            const blob = instance.read(pointer, Number(length))
            if (blob.length === Number(length)) {
              stats.cipher_objects++
              accept(blob)
              if (found.size === pages.length) return stats
            }
          }
        }
      }
    } catch (error) {
      if (!(error instanceof ReaderError)) throw error
      stats.note ||= error.message
      if (performance.now() >= deadline) break
    } finally {
      instance?.close()
    }
  }
  if (!stats.readable_processes) throw new ReaderError(403, stats.note || '无法只读访问微信进程')
  return stats
}
