import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { createAutomationDatabase, inheritedSettings, storedModel } from '../automation/automation-config.js'
import { environmentSettings } from '../main.js'
import { RuntimeLogService } from '../observability/runtime-logs.js'
import { ReaderState } from '../reader/reader-state.js'
import { closeAllMessageConnections } from '../reader/sqlcipher-reader.js'
import { boundedInt, boundedText, ReaderError } from '../shared/input.js'
import { atomicReport, buildAutomaticTrial, generateTrialResult, trialSampleInput, trialTranscript,
  type ReportModel } from './report-previews.js'

const HELP = [
  '生成群聊审判 HTML 预览。',
  'pnpm --filter @wechat-bot/server preview:trial --sample',
  'pnpm --filter @wechat-bot/server preview:trial --group 群ID [--hours N] [--limit N]',
  '',
  '  --sample   使用合成示例生成预览，不调用模型',
  '  --group    从已选择的本地账号读取指定群聊，使用已配置的审判模型',
  '  --hours    覆盖审判时间范围，1 到 24 小时',
  '  --limit    覆盖消息数量上限，1 到 5,000 条',
  '  不指定 --sample 或 --group 时，使用已配置的审判模型处理合成示例。',
  '  输出位于服务数据目录的 chat-trial-preview/index.html。',
].join('\n')

const sampleModel: ReportModel = async (_settings, prompt, options) => {
  if (options.json) {
    return { answer: JSON.stringify({ verdicts: [{ uid: 'U02', notify_content: '@U02 使用侮辱性措辞，构成人身攻击。' }] }),
      model: '示例处罚书记官', seconds: 1 }
  }
  return prompt.startsWith('【群规】')
    ? { answer: '@U02 的发言构成人身攻击。', model: '示例法官', seconds: 2 }
    : { answer: '提醒 @U02 就事论事。', model: '示例书记官', seconds: 1 }
}

async function main() {
  const { values } = parseArgs({
    options: {
      sample: { type: 'boolean' }, group: { type: 'string' }, hours: { type: 'string' },
      limit: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) {
    console.log(HELP)
    return
  }
  if (values.sample && values.group !== undefined) throw new ReaderError(422, '--sample 和 --group 只能选择一个。')
  const rangeHours = values.hours === undefined ? undefined : boundedInt(values.hours, '--hours', 1, 24, true)
  const rangeLimit = values.limit === undefined ? undefined : boundedInt(values.limit, '--limit', 1, 5000, true)
  const group = values.group === undefined ? '' : boundedText(values.group, '--group', 256)
  if (group && !/^[^\s]+@chatroom$/.test(group)) throw new ReaderError(422, '无效的群聊 ID')
  const server = environmentSettings()
  const { dataDir } = server
  const { settings, model } = createAutomationDatabase(dataDir)(db => ({
    settings: inheritedSettings(db, group, 'chat_trial'), model: storedModel(db, 'trial'),
  }))
  const logs = new RuntimeLogService(dataDir)
  const progress = (message: string) => console.error(message)
  try {
    let input = trialSampleInput()
    if (group) {
      const hours = rangeHours ?? boundedInt(settings.trial_hours, '审判小时数', 1, 24)
      const limit = rangeLimit ?? boundedInt(settings.trial_limit, '审判消息数', 1, 5000)
      const now = Math.floor(Date.now() / 1000)
      const reader = new ReaderState(server).selected()
      const rows = reader.history(group, { offset: 0, limit, startSeconds: now - hours * 3600, endSeconds: now + 1 }).items
      if (!rows.length) throw new ReaderError(422, '指定范围内没有群聊记录')
      input = trialTranscript(rows.reverse())
    } else {
      settings.trial_auto_warn = values.sample === true
    }
    const result = values.sample
      ? await generateTrialResult(input, settings, model, sampleModel, progress)
      : await buildAutomaticTrial(input, dataDir, settings, randomUUID(), progress, undefined, logs)
    const directory = join(dataDir, 'chat-trial-preview')
    atomicReport(join(directory, 'index.html'), result.html)
    const outcome = join(directory, 'index.json')
    if (settings.trial_auto_warn) atomicReport(outcome, JSON.stringify({ complete: result.complete, warnings: result.warnings }, null, 2))
    else rmSync(outcome, { force: true })
    console.log(join(directory, 'index.html'))
  } finally {
    closeAllMessageConnections()
    await logs.onApplicationShutdown()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void main().catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException)?.code
    console.error(error instanceof ReaderError ? error.message : code?.startsWith('ERR_PARSE_ARGS')
      ? '预览参数无效，请用 --help 查看用法。' : '无法生成审判预览，请检查所选账号、审判模型和数据目录。')
    process.exitCode = 1
  })
}
