const READ_ROUTES = new Set([
  '/', '/history-check', '/favicon.svg', '/api/health', '/api/reader/local-accounts',
  '/api/reader/local-account/check', '/api/reader/history/avatar', '/api/reader/text-emoji',
  '/api/reader/recent', '/api/reader/recent/image', '/api/reader/recent/forwarded-image', '/api/reader/recent/emoji',
  '/api/reader/recent/video-cover', '/api/reader/recent/location-map',
  '/api/reader/recent/link-cover', '/api/reader/recent/mini-program-cover',
])

export function verificationRoute(method: string, requestPath: string) {
  const path = requestPath.replace(/\/$/, '') || '/'
  if (method === 'GET' || method === 'HEAD') {
    return READ_ROUTES.has(path) || path.startsWith('/assets/') || /^\/api\/reader\/text-emoji\/[^/]+\.png$/.test(path)
  }
  if (method === 'POST') return path === '/api/reader/local-accounts/refresh' || path === '/api/reader/local-keys/refresh'
  return method === 'PUT' && path === '/api/reader/local-account'
}
