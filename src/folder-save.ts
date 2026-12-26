import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, realpath, rmdir, stat, unlink } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'

function within(root: string, path: string) {
  const child = relative(root, path)
  return !isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep)
}

function isExists(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'EEXIST'
}

async function reserve(parent: string, name: string) {
  for (let suffix = 1; suffix <= 999; suffix++) {
    const target = join(parent, suffix === 1 ? name : name + ' (' + suffix + ')')
    try {
      await mkdir(target, { mode: 0o700 })
      return target
    } catch (error) {
      if (!isExists(error)) throw error
    }
  }
  throw new Error('目标目录同名项过多')
}

export function isSaveDirectory(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && !/[\p{Cc}]/u.test(value) && isAbsolute(value)
}

export async function copyExportFolder(source: { path: string; filename: string }, directory: string, check: () => void) {
  const parent = await realpath(directory)
  if (!(await stat(parent)).isDirectory() || within(source.path, parent) || await realpath(source.path) !== source.path) {
    throw new Error('导出或目标目录不可用')
  }
  const entries = await readdir(source.path, { withFileTypes: true })
  if (!entries.some(entry => entry.name === '导出索引.txt') || entries.some(entry =>
    !entry.isFile() || !/^[^<>:"/\\|?*\p{Cc}]+\.txt$/u.test(entry.name))) {
    throw new Error('导出文件夹缺少索引或包含无效文件')
  }

  check()
  const target = await reserve(parent, source.filename)
  const identity = await lstat(target)
  const keepTarget = async () => {
    const current = await lstat(target)
    if (current.isDirectory() && current.dev === identity.dev && current.ino === identity.ino
        && await realpath(target) === target) return
    throw new Error('目标目录已变化')
  }
  const copied: string[] = []
  try {
    for (const entry of entries) {
      check()
      await keepTarget()
      const input = join(source.path, entry.name)
      if (await realpath(input) !== input || !(await lstat(input)).isFile()) throw new Error('导出文件已变化')
      const output = join(target, entry.name)
      await copyFile(input, output, constants.COPYFILE_EXCL)
      copied.push(output)
    }
    await keepTarget()
    check()
    return target
  } catch (error) {
    // Only clean up files written into the directory still owned by this copy.
    try {
      await keepTarget()
      for (const output of copied) await unlink(output)
      await rmdir(target)
    } catch { /* Leave a changed destination for the user to inspect. */ }
    throw error
  }
}
