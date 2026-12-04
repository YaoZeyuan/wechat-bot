import { lookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest, type RequestOptions } from 'node:https'
import { isIP } from 'node:net'
import { ReaderError } from './input.js'

const MAX_BYTES = 16 * 1024 * 1024
type Address = { address: string; family: number }
type HttpResponse = { status: number; location?: string; data?: Buffer }

export type CdnTransport = (url: URL, address: Address, signal: AbortSignal) => Promise<HttpResponse>

export function publicCdnAddress(address: string) {
  if (isIP(address) === 4) {
    const [a, b, c] = address.split('.').map(Number)
    if ([0, 10, 127].includes(a) || a >= 224 || (a === 100 && b >= 64 && b <= 127)
        || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)) return false
    if ((a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99)))
        || (a === 198 && ([18, 19].includes(b) || b === 51 && c === 100)) || (a === 203 && b === 0 && c === 113)) return false
    return true
  }
  if (isIP(address) !== 6 || address.includes('%')) return false
  const canonical = new URL(`https://[${address}]`).hostname.slice(1, -1)
  const [a, b] = canonical.split(':').map(group => Number.parseInt(group || '0', 16))
  return a >= 0x2000 && a <= 0x3fff && a !== 0x2002 && a !== 0x3fff
    && !(a === 0x2001 && (b <= 0x1ff || b === 0xdb8))
}

export const pinnedCdnRequest: CdnTransport = (url, pinned, signal) => new Promise((resolve, reject) => {
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest
  const options: RequestOptions = {
    method: 'GET', signal, family: pinned.family, servername: url.hostname, agent: false,
    headers: { Accept: 'image/*', 'Accept-Encoding': 'identity' },
    lookup: (_hostname, _options, respond) => respond(null, pinned.address, pinned.family),
  }
  const outgoing = request(url, options, response => {
    const status = response.statusCode ?? 502
    const location = response.headers.location
    if (status !== 200) {
      response.destroy()
      resolve({ status, location })
      return
    }
    const size = response.headers['content-length']
    if ((size != null && (!/^\d+$/.test(size) || Number(size) > MAX_BYTES))
        || (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) {
      response.destroy()
      reject(new ReaderError(502, '腾讯 CDN 返回的图片响应不可用'))
      return
    }
    const chunks: Buffer[] = []
    let received = 0
    response.on('data', (part: Buffer) => {
      received += part.length
      if (received > MAX_BYTES) response.destroy(new ReaderError(502, '图片超过大小限制'))
      else chunks.push(part)
    })
    response.on('error', reject)
    response.on('end', () => {
      if (!received || size !== undefined && received !== Number(size)) reject(new ReaderError(502, '图片传输不完整'))
      else resolve({ status, data: Buffer.concat(chunks, received) })
    })
  })
  outgoing.on('error', reject)
  outgoing.end()
})

export const dnsLookup = (host: string) => lookup(host, { all: true, order: 'ipv4first' })
export type ResolveAddresses = typeof dnsLookup

export function abortable<T>(work: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const stopped = () => reject(signal.reason)
    if (signal.aborted) { stopped(); return }
    signal.addEventListener('abort', stopped, { once: true })
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stopped))
  })
}

export async function requestPublicCdn(url: URL, signal: AbortSignal, transport = pinnedCdnRequest, resolver = dnsLookup,
  connectTimeoutMs?: number) {
  signal.throwIfAborted()
  const addresses = await abortable(resolver(url.hostname), signal)
  if (!addresses.length || addresses.some(entry => entry.family !== isIP(entry.address) || !publicCdnAddress(entry.address))) {
    throw new ReaderError(502, '腾讯 CDN 解析结果不可用')
  }
  const requestSignal = connectTimeoutMs === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(connectTimeoutMs)])
  return abortable(transport(url, addresses[0], requestSignal), requestSignal)
}
