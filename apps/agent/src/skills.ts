import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'

export interface Skill {
  name: string
  description: string
  body: string
}

// 本地技能只需两行元数据。运行过程中始终使用本轮读取的同一份正文。
export async function loadSkills(root: string, signal: AbortSignal): Promise<Skill[]> {
  const entries = await readdir(root, { withFileTypes: true })
  const skills: Skill[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const path = join(root, entry.name, 'SKILL.md')
    let source: string
    try {
      source = await readFile(path, { encoding: 'utf8', signal })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    const lines = source.replace(/^\uFEFF/, '').split(/\r?\n/)
    const end = lines.indexOf('---', 1)
    const field = (key: string) => lines.slice(1, end)
      .find(line => line.startsWith(key + ':'))?.slice(key.length + 1).trim()
    const name = field('name')
    const description = field('description')
    const body = lines.slice(end + 1).join('\n').trim()
    if (lines[0] !== '---' || end < 0 || !name || !description || !body) {
      throw new Error(`${entry.name}/SKILL.md 需要用 --- 包围的 name、description 和 Markdown 正文`)
    }
    if (skills.some(skill => skill.name === name)) throw new Error(`Skill 名称重复：${name}`)
    skills.push({ name, description, body })
  }
  return skills
}
