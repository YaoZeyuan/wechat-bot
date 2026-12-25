import assert from 'node:assert/strict'
import { mkdtempDisposableSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AutomationConfigController } from '../apps/server/dist/automation/automation-config.js'
import { tools } from '../apps/server/dist/mcp/tools.js'
import { loadSkills } from '../dist/agent/skills.js'

const handbook = page => readFileSync(join(import.meta.dirname, '../docs/pages', page + '.md'), 'utf8')

test('private writing has its own guide and stays outside the group skill list', async () => {
  const root = join(import.meta.dirname, '../dist/agent/skills')
  const signal = new AbortController().signal
  const personal = await loadSkills(join(root, '.private'), signal)
  const group = await loadSkills(root, signal)
  assert.ok(personal.some(item => item.name === '岁末来信'))
  assert.ok(group.every(item => item.name !== '岁末来信'))
  assert.ok(handbook('guide/features').includes('(./year-end-letter)'))
  assert.ok(handbook('guide/year-end-letter').includes('岁末来信'))
})

test('the feature index lists each built-in plugin by its current name and ID', t => {
  const folder = mkdtempDisposableSync(join(tmpdir(), 'workbench-handbook-'))
  t.after(() => folder.remove())
  const catalog = new AutomationConfigController({ dataDir: folder.path }).plugins()
  const index = handbook('guide/features')
  for (const { id, name } of catalog) {
    assert.ok(index.split('\n').some(row => row.includes(name) && row.includes('`' + id + '`')),
      `请在功能索引中更新 ${name} (${id})`)
  }
})

test('the Agent guide covers bundled skills and the MCP reference covers the public tools', async () => {
  const skills = await loadSkills(join(import.meta.dirname, '../apps/agent/skills'), new AbortController().signal)
  const agentGuide = handbook('guide/agent')
  for (const { name } of skills) assert.ok(agentGuide.includes(name), `请在 Agent 调试指南中介绍 ${name}`)

  const reference = handbook('tech/mcp-tools')
  const entries = [...reference.matchAll(/<!-- mcp-reference: (\w+) -->/g)].map(match => match[1])
  assert.deepEqual(entries.sort(), tools.map(tool => tool.name).sort(), '请同步 MCP 工具参考的参数表和示例')
})
