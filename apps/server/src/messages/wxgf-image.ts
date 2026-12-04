import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_INPUT = 64 * 1024 * 1024
const MAX_PIXELS = 32_000_000
const CACHE_BYTES = 24 * 1024 * 1024
const CACHE_ENTRIES = 48
const VPS = Buffer.from([0, 0, 1, 0x40, 1])
const JPEG_START = Buffer.from([255, 216, 255])
const JPEG_END = Buffer.from([255, 217])
const WINDOWS_DECODER = '@seankit/ffmpeg-win32-x64'
const WINDOWS_DECODER_SHA256 = '3256173f3f8bffd7df12227c68adf68025edb1832273a9530688a7bb1ed8edec'
const cache = new Map<string, Buffer>()
let cacheBytes = 0

function packageDirectory(require: NodeJS.Require) {
  return dirname(require.resolve(WINDOWS_DECODER + '/package.json'))
}

export async function verifyPackagedWxgfDecoder(serverDirectory: string, distributionRoot = serverDirectory) {
  const require = createRequire(join(serverDirectory, 'package.json'))
  const root = realpathSync(distributionRoot)
  const directory = packageDirectory(require)
  const binary = join(directory, 'bin', 'ffmpeg.exe')
  for (const path of [binary, join(directory, 'LICENSE'), join(directory, 'BUILDINFO.json')]) {
    const canonical = realpathSync(path)
    const child = relative(root, canonical)
    if (isAbsolute(child) || child === '..' || child.startsWith('..' + sep) || !statSync(canonical).isFile()) {
      throw new Error('打包后的 FFmpeg 文件不在发行目录内')
    }
  }
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(binary)) hash.update(chunk)
  if (hash.digest('hex') !== WINDOWS_DECODER_SHA256) throw new Error('打包后的 FFmpeg 与锁定发布件的 SHA-256 不符')
  return binary
}

function decoderPath() {
  const configured = process.env.WECHAT_BOT_FFMPEG
  if (configured && isAbsolute(configured)) return configured
  const bundled = fileURLToPath(new URL(
    '../../assets/tools/' + (process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'), import.meta.url,
  ))
  if (existsSync(bundled)) return bundled
  if (process.platform === 'win32' && (process.arch === 'x64' || process.arch === 'arm64')) {
    try {
      const binary = join(packageDirectory(createRequire(import.meta.url)), 'bin', 'ffmpeg.exe')
      if (existsSync(binary)) return binary
    } catch { /* an unpackaged installation may provide a system decoder */ }
  }
  return 'ffmpeg'
}

function decodeHevc(frame: Buffer, width: number, height: number) {
  const result = spawnSync(decoderPath(), [
    '-hide_banner', '-nostdin', '-loglevel', 'error',
    '-protocol_whitelist', 'pipe', '-max_pixels', String(MAX_PIXELS),
    '-threads', '1', '-f', 'hevc', '-i', 'pipe:0',
    '-map', '0:v:0', '-frames:v', '1', '-vf', 'crop=' + width + ':' + height + ':0:0:exact=1',
    '-threads', '1', '-c:v', 'mjpeg', '-q:v', '2', '-f', 'image2pipe', 'pipe:1',
  ], { input: frame, timeout: 6_000, windowsHide: true, maxBuffer: CACHE_BYTES, stdio: ['pipe', 'pipe', 'ignore'] })
  return result.status === 0 ? result.stdout : undefined
}

export function decodeWxgfImage(data: Buffer, decode = decodeHevc): Buffer | undefined {
  if (data.length < 12 || data.length > MAX_INPUT || data.toString('ascii', 0, 4) !== 'wxgf') return undefined
  const header = data[4], width = data.readUInt16BE(7), height = data.readUInt16BE(9)
  if (header < 11 || header >= data.length || !width || !height || width * height > MAX_PIXELS) return undefined
  const frame = data.indexOf(VPS, header)
  if (frame < 0 || data.indexOf(VPS, frame + VPS.length) >= 0) return undefined
  const key = createHash('sha256').update(data).digest('hex')
  const existing = cache.get(key)
  if (existing) {
    cache.delete(key)
    cache.set(key, existing)
    return existing
  }
  let jpeg: Buffer | undefined
  try { jpeg = decode(data.subarray(frame), width, height) } catch { return undefined }
  if (!jpeg?.subarray(0, 3).equals(JPEG_START) || !jpeg.subarray(-2).equals(JPEG_END)) return undefined
  if (jpeg.length <= CACHE_BYTES) {
    while (cache.size >= CACHE_ENTRIES || cacheBytes + jpeg.length > CACHE_BYTES) {
      const oldest = cache.keys().next().value!
      cacheBytes -= cache.get(oldest)!.length
      cache.delete(oldest)
    }
    cache.set(key, jpeg)
    cacheBytes += jpeg.length
  }
  return jpeg
}
