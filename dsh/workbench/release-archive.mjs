import { create, list } from 'tar'

// pnpm can hard-link the same bytes into multiple dependency paths. DSH's
// installer needs the full contents at each path in the archive.
class NoHardLinkCache extends Map {
  set() { return this }
}

export function createReleaseArchive(payload, file) {
  create({
    cwd: payload,
    file,
    gzip: true,
    prefix: 'package',
    portable: true,
    strict: true,
    sync: true,
    linkCache: new NoHardLinkCache(),
  }, ['.'])

  let hasManifest = false
  let invalidPath
  list({
    file,
    strict: true,
    sync: true,
    onReadEntry(entry) {
      if (!entry.path.startsWith('package/') || !['File', 'Directory'].includes(entry.type)) {
        invalidPath ??= entry.path
      }
      if (entry.path === 'package/package.json' && entry.type === 'File') hasManifest = true
    },
  })
  if (invalidPath !== undefined) throw new Error(`TGZ 中的条目无法由 DSH 安装：${invalidPath}`)
  if (!hasManifest) throw new Error('TGZ 缺少插件清单 package/package.json')
}
