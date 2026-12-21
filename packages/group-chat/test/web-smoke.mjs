import assert from 'node:assert/strict'

const base = new URL(process.argv[2] || 'http://127.0.0.1:3088')
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname), '使用本机 DSH 验证页')
const api = '/group-chat/api'
const signal = AbortSignal.timeout(90_000)
const image = {
  mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAI0lEQVR4nGPU6UphIAUwkaSaYVQDcYCJSHVwMKqBGEByKAEAkXEBOoSxiBsAAAAASUVORK5CYII=',
}

async function request(path, body) {
  const options = body === undefined ? { signal } : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  }
  const response = await fetch(new URL(path, base), options)
  assert.equal(response.status, 200, path)
  return response
}

async function data(path, body) {
  return (await request(path, body)).json()
}

for (const mode of ['trial', 'dialogue', 'memory']) {
  const response = await request(`/group-chat/${mode}`)
  assert.match(response.headers.get('Content-Type'), /text\/html/)
  await response.arrayBuffer()
}

const { items: groups } = await data(`${api}/groups`)
const fixture = groups.find(group => group.source === 'fixture' && group.id === 'fixture@chatroom')
assert.ok(fixture, '找不到合成群服务')
const binding = { accountRef: fixture.accountRef, groupId: fixture.id, source: fixture.source }
const { items: members, botId } = await data(`${api}/members?${new URLSearchParams(binding)}`)
assert.ok(members.length >= 2 && botId)

async function run(mode, text, messages = []) {
  const result = await data(`${api}/run`, {
    ...binding, mode, text, messages,
    senderId: members[1].id, mentions: mode === 'trial' ? [] : [botId],
  })
  assert.equal(result.status, 'ok', JSON.stringify(result.trace))
  assert.ok(result.dshSessions.length)
  const log = await data(`${api}/runs/${result.runId}`)
  assert.equal(log.status, 'ok')
  assert.equal(log.detailAvailable, true)
  assert.ok(log.trace.some(event => event.phase === 'model_request'
    && event.details.some(block => block.label === '输入消息' && block.text.includes(text))))
  return result
}

const trial = await run('trial', '审判', [{ senderId: members[0].id, text: '测试发言', image }])
assert.equal(trial.result.missingImages, 0)
assert.ok(trial.trace.some(event => event.phase === 'mcp'))
assert.ok(trial.trace.some(event => event.tool === 'submit_trial_result' && event.status === 'ok'))
const call = trial.trace.find(event => event.phase === 'tool_call' && event.tool === 'read_trial_group_history')
assert.equal(JSON.parse(call.details[0].text).limit, 10)
const result = trial.trace.find(event => event.phase === 'tool' && event.callId === call.callId)
assert.ok(JSON.parse(result.details[0].text).items.length)
assert.ok(trial.trace.indexOf(call) < trial.trace.indexOf(result))
await run('dialogue', '请回复测试内容')
await run('memory', '分析一下我的发言特点')
const memory = await run('memory', '再说一下我的发言特点')
assert.equal(memory.result.memoryState, 'hit')
console.log('DSH Web 首版联调通过：三个页面、模拟图片、MCP 取证、结构化答复、档案复用及 JSONL 日志。')
