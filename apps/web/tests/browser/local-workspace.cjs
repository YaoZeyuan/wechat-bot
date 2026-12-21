// Read-only acceptance against the running workbench. Outputs counts and timing only.
const assert = require('node:assert/strict')
const path = require('node:path')
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core')
const origin = 'http://127.0.0.1:8133'
const timeout = 90000
let stage = '确认服务'

async function run() {
  const location = await fetch(origin + '/api/workspace/location')
  assert.ok(location.ok && !location.headers.has('x-fixture-only'))
  const root = (await location.json()).repository_path
  assert.equal(path.resolve(root), path.resolve(__dirname, '../../../..'))
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE, headless: true })
  try {
    const context = await browser.newContext({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai', viewport: { width: 1366, height: 768 } })
    let writes = 0
    await context.route(/^https?:/, route => {
      const request = route.request()
      if (new URL(request.url()).origin !== origin) return route.abort()
      if (!['GET', 'HEAD'].includes(request.method())) { writes++; return route.abort() }
      return route.continue()
    })
    const page = await context.newPage()
    page.setDefaultTimeout(timeout)
    const responseFor = pathname => page.waitForResponse(r => new URL(r.url()).pathname === pathname)
    const listResponse = responseFor('/api/reader/history/conversations')
    stage = '当前账号与群列表'
    const started = Date.now()
    await page.goto(origin + '/history?kind=group')
    const list = await listResponse
    assert.equal(list.status(), 200)
    const group = page.locator('.conversation').first()
    await group.waitFor()
    console.log('PASS 群列表首屏', await page.locator('.conversation').count(), '项，耗时', Date.now() - started, 'ms')
    const historyResponse = () => responseFor('/api/reader/history/messages')
    stage = '读取已有群聊'
    const ready = historyResponse()
    const beforeRead = Date.now()
    if (process.env.LOCAL_GROUP_ID) {
      await page.goto(origin + '/history?' + new URLSearchParams({ kind: 'group', session: process.env.LOCAL_GROUP_ID }))
    } else await group.click()
    const latest = await ready
    if (!latest.ok()) {
      const detail = String((await latest.json()).detail || '')
      console.log('读取返回', latest.status(), /逐库密钥|分库/.test(detail) ? '分库读取提示' : '服务错误')
      throw Error()
    }
    const recent = await latest.json()
    assert.ok(recent.items?.length)
    await page.locator('.message-row').first().waitFor({ state: 'attached' })
    console.log('PASS 真实聊天首批', recent.items.length, '条，提示', (recent.warnings || []).length, '项，耗时', Date.now() - beforeRead, 'ms')
    const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' })
    const date = day.format(new Date(recent.items[0].timestampMs))
    stage = '同一天的日期查询'
    await page.getByRole('button', { name: '筛选消息', exact: true }).click()
    await page.getByLabel('开始日期').fill(date)
    await page.getByLabel('结束日期').fill(date)
    const queried = historyResponse()
    await page.getByRole('button', { name: '定位消息', exact: true }).click()
    const filtered = await queried
    assert.equal(filtered.status(), 200)
    const matches = (await filtered.json()).items
    assert.ok(matches.length && matches.every(item => day.format(new Date(item.timestampMs)) === date))
    await page.getByRole('button', { name: '消息筛选，已应用条件' }).waitFor()
    console.log('PASS 按真实消息日期筛选', matches.length, '条均在选定日期')

    for (const [name, endpoint, expected] of [
      ['导出联系人 CSV', 'contacts', '联系人'], ['导出群成员 CSV', 'group-members', '成员'],
    ]) {
      stage = name
      if (endpoint === 'group-members') await page.getByLabel('更多会话操作').click()
      const response = responseFor('/api/reader/exports/' + endpoint)
      const download = page.waitForEvent('download')
      await page.getByRole('button', { name, exact: true }).click()
      const result = await response
      assert.ok(result.ok())
      const file = await download
      try {
        assert.ok(file.suggestedFilename().includes(expected) && file.suggestedFilename().endsWith('.csv'))
        const contents = await result.body()
        assert.ok(contents.length > 3 && contents.toString('utf8').trim().split(/\r?\n/).length > 1)
        console.log('PASS', name, '下载含表头和数据')
      } finally { await file.delete() }
    }
    assert.equal(writes, 0)
    console.log('PASS 浏览器写请求与主动刷新扫描请求均为 0')
  } finally { await browser.close() }
}

run().catch(error => {
  // Browser exceptions may include private selectors, URLs and file names.
  console.error('未通过：' + stage + '（' + error.name + '）')
  process.exitCode = 1
})
