import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const name = 'wechat-group-chat-scripted-model'
export const inject = ['llm']

const bundledLlm = join(dirname(process.execPath),
  'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-llm/lib/index.js')
const { LlmAdapter } = await import(pathToFileURL(bundledLlm).href)

function nextCall(tools, previousResults) {
  if (tools.has('submit_trial_result')) {
    if (!previousResults) return ['read_trial_group_history', { limit: 10 }]
    return ['submit_trial_result', { status: 'ok', summary: '脚本模型已读取合成群历史。', findings: [] }]
  }
  if (tools.has('submit_dialogue_intent')) {
    return ['submit_dialogue_intent', { route: 'direct', summary: '直接回复固定测试内容' }]
  }
  if (tools.has('submit_group_reply')) {
    return ['submit_group_reply', { status: 'ok', reply: '脚本模型的测试回复。', evidenceIds: [] }]
  }
  if (tools.has('submit_member_profile')) {
    return ['submit_member_profile', {
      summary: '脚本模型的测试档案。', topics: ['合成测试'], style: '',
      activityPeriods: [], publicViews: [], interactions: [], evidenceIds: [],
      reply: '脚本模型已建立档案。',
    }]
  }
  if (tools.has('submit_memory_reply')) {
    return ['submit_memory_reply', { reply: '脚本模型已读取档案。', evidenceIds: [] }]
  }
  throw new Error('脚本模型没有收到预期的群聊工具')
}

class VerificationAdapter extends LlmAdapter {
  async resolveModel(provider, model) {
    return { provider, id: model, name: model, inputModalities: ['text', 'image'] }
  }

  async *stream(options) {
    const tools = new Set(options.tools?.map(tool => tool.name))
    const previousResults = options.messages.filter(message => message.role === 'tool').length
    const userBlocks = options.messages.filter(message => message.role === 'user').flatMap(message => message.content)
    if (userBlocks.some(block => block.type === 'text' && block.text.startsWith('图片证据：'))
      && !userBlocks.some(block => block.type === 'image')) {
      throw new Error('脚本模型没有收到已标记的图片证据')
    }
    const [name, args] = nextCall(tools, previousResults)
    const id = `verify-${previousResults + 1}`
    const argumentsJson = JSON.stringify(args)
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: argumentsJson }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: argumentsJson } }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

export function apply(ctx) {
  ctx.llm.registerAdapter(['group-chat-fixture'], new VerificationAdapter())
}
