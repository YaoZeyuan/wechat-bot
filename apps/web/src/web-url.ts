// Shared links in chat can point to external pages. Keep malformed URLs read-only.
export function webUrl(value?: string) {
  if (!value || !/^https?:\/\//i.test(value) || /[\\\x00-\x20\x7f]/.test(value)) return
  try {
    const url = new URL(value)
    if (!url.username && !url.password) return url
  } catch { return undefined }
}
