// Port of the local-file derivation in server/image_keys.py.
// Original derivation is MIT-licensed ChatTrace. See docs/third-party/ChatTrace-LICENSE.txt.
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, readdirSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { ReaderError } from './sqlcipher-reader.js'

type Environment = { APPDATA?: string; LOCALAPPDATA?: string }
type Source = { account: string; root: string; ownerUsername(): string }
export type ImageKeys = { image_aes_key?: string; image_xor_key?: number }
export type DerivedImageKeys = Required<ImageKeys>
type Validator = (sample: Buffer, keys: DerivedImageKeys) => boolean

const V2 = Buffer.from([7, 8, 86, 50, 8, 7])
const MAX_SAMPLE_BYTES = 2 * 1024 * 1024
const failures = new Map<string, number>()

function accountName(account: string) {
  if (!/^(?!\.{1,2}$)[\w.-]{1,150}$/.test(account)) throw new ReaderError(422, '图片密钥的账号标识无效')
  return account
}

function contained(root: string, child: string) {
  const path = relative(root, child)
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
}

function children(root: string, path: string, directories: boolean) {
  try {
    const canonical = realpathSync(path)
    if (!contained(root, canonical)) return []
    return readdirSync(canonical, { withFileTypes: true })
      .filter(entry => directories ? entry.isDirectory() : entry.isFile())
      .map(entry => join(canonical, entry.name))
  } catch {
    return []
  }
}

export function candidateImageCodes(environment: Environment = process.env) {
  const codes = new Set<number>()
  for (const variable of ['APPDATA', 'LOCALAPPDATA'] as const) {
    if (!environment[variable]) continue
    let root: string
    try {
      root = realpathSync(join(environment[variable], 'Tencent', 'xwechat'))
    } catch {
      continue
    }
    const firstLevel = children(root, root, true)
    const radium = join(root, 'radium')
    const radiumChildren = children(root, radium, true)
    const folders = [root, ...firstLevel, ...radiumChildren,
      ...radiumChildren.flatMap(path => children(root, path, true))]
    for (const folder of folders) {
      for (const path of children(root, join(folder, 'kvcomm'), false)) {
        const match = /^key_(\d+)_.+\.statistic$/i.exec(basename(path))
        const value = match ? Number(match[1]) : 0
        if (Number.isInteger(value) && value > 0 && value <= 0xffff_ffff) codes.add(value)
      }
    }
  }
  return [...codes].sort((a, b) => a - b)
}

export function deriveImageKeys(code: number, owner: string): DerivedImageKeys {
  if (!Number.isInteger(code) || code < 1 || code > 0xffff_ffff) throw new RangeError('图片派生码超出有效范围')
  return {
    image_aes_key: createHash('md5').update(`${code}${owner}`, 'utf8').digest('hex').slice(0, 16),
    image_xor_key: code & 255,
  }
}

function readSample(root: string, path: string) {
  let handle: number | undefined
  try {
    const file = realpathSync(path)
    if (!contained(root, file)) return undefined
    handle = openSync(file, 'r')
    const info = fstatSync(handle)
    if (!info.isFile() || info.size < 15 || info.size > MAX_SAMPLE_BYTES) return undefined
    const header = Buffer.alloc(6)
    if (readSync(handle, header, 0, header.length, 0) !== 6 || !header.equals(V2)) return undefined
    const data = Buffer.alloc(info.size)
    return readSync(handle, data, 0, data.length, 0) === data.length ? data : undefined
  } catch {
    return undefined
  } finally {
    if (handle !== undefined) closeSync(handle)
  }
}

function imageSamples(databaseRoot: string) {
  const accountRoot = basename(databaseRoot).toLowerCase() === 'db_storage' ? dirname(databaseRoot) : databaseRoot
  let root: string
  try {
    root = realpathSync(join(accountRoot, 'msg', 'attach'))
  } catch {
    return []
  }
  const folders = children(root, root, true).flatMap(chat => children(root, chat, true))
    .sort((a, b) => basename(b).localeCompare(basename(a)))
  const samples: Buffer[] = []
  let examined = 0
  for (const folder of folders) {
    const files = children(root, join(folder, 'Img'), false).filter(path => path.endsWith('.dat'))
    const candidates = new Set([...files.filter(path => path.endsWith('_t.dat')).slice(0, 20), ...files.slice(0, 20)])
    for (const candidate of candidates) {
      if (++examined > 4000) return samples
      const sample = readSample(root, candidate)
      if (!sample) continue
      samples.push(sample)
      if (samples.length === 12) return samples
    }
  }
  return samples
}

function xorByte(raw: unknown) {
  if (typeof raw !== 'number' && typeof raw !== 'string') return undefined
  const text = String(raw).trim()
  const value = /^\d{1,3}$/.test(text) ? Number(text)
    : /^(?:0x)?[a-f\d]{1,2}$/i.test(text) ? Number.parseInt(text, 16) : -1
  return Number.isInteger(value) && value >= 0 && value <= 255 ? value : undefined
}

export function savedImageKeys(dataDir: string, account: string): ImageKeys {
  const root = resolve(dataDir)
  const path = join(root, accountName(account), 'image-keys.json')
  let data: unknown
  try {
    const canonical = realpathSync(path)
    if (canonical !== join(realpathSync(root), account, 'image-keys.json')) {
      throw new ReaderError(422, '图片密钥路径超出当前账号目录')
    }
    if (statSync(canonical).size > 32 * 1024) throw new Error()
    data = JSON.parse(readFileSync(canonical, 'utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    if (error instanceof ReaderError) throw error
    throw new ReaderError(502, '无法读取 image-keys.json，请检查图片 AES/XOR 密钥格式')
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ReaderError(502, '图片密钥格式无效')
  const value = data as Record<string, unknown>
  const result: ImageKeys = {}
  if (value.image_aes_key !== undefined && value.image_aes_key !== '') {
    if (typeof value.image_aes_key !== 'string' || !/^(?:[\x20-\x7e]{16}|[a-f\d]{32})$/i.test(value.image_aes_key)) {
      throw new ReaderError(502, '图片 AES 密钥格式无效')
    }
    result.image_aes_key = value.image_aes_key
  }
  if (value.image_xor_key !== undefined && value.image_xor_key !== '') {
    const xor = xorByte(value.image_xor_key)
    if (xor === undefined) throw new ReaderError(502, '图片 XOR 密钥格式无效')
    result.image_xor_key = xor
  }
  return result
}

function saveKeys(dataDir: string, account: string, keys: ImageKeys) {
  const accountPath = join(resolve(dataDir), accountName(account))
  let temporary: string | undefined
  let descriptor: number | undefined
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    const root = realpathSync(dataDir)
    mkdirSync(accountPath, { recursive: true, mode: 0o700 })
    const folder = realpathSync(accountPath)
    if (folder !== join(root, account)) throw new Error()
    temporary = join(folder, `image-keys.${randomUUID()}.tmp`)
    descriptor = openSync(temporary, 'wx', 0o600)
    writeFileSync(descriptor, JSON.stringify(keys, null, 2))
    fsyncSync(descriptor)
    closeSync(descriptor)
    descriptor = undefined
    renameSync(temporary, join(folder, 'image-keys.json'))
  } catch {
    throw new ReaderError(503, '图片密钥验证通过，但无法保存 image-keys.json，请检查目录权限')
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
    if (temporary) rmSync(temporary, { force: true })
  }
}

export function ensureImageKeys(source: Source, dataDir: string, validate: Validator,
  options: { environment?: Environment; force?: boolean } = {}): ImageKeys {
  const existing = savedImageKeys(dataDir, source.account)
  if (existing.image_aes_key && existing.image_xor_key !== undefined) return existing
  const identity = `${resolve(dataDir)}\0${source.account}\0${resolve(source.root)}`
  if (!options.force && performance.now() - (failures.get(identity) ?? -60_000) < 60_000) return existing
  const codes = candidateImageCodes(options.environment)
  const samples = codes.length ? imageSamples(source.root) : []
  const owner = samples.length ? source.ownerUsername() || source.account : source.account
  for (const code of codes) {
    const keys = deriveImageKeys(code, owner)
    if (!samples.some(sample => validate(sample, keys))) continue
    saveKeys(dataDir, source.account, { ...existing, ...keys })
    failures.delete(identity)
    return keys
  }
  failures.set(identity, performance.now())
  return existing
}
