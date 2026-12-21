// Run against the isolated preview_server.py and runtime-log-preview.mjs fixtures.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core')

const workbench = 'http://127.0.0.1:' + (process.env.FIXTURE_PORT || 8157)
const logs = 'http://127.0.0.1:' + (process.env.LOG_FIXTURE_PORT || 8159)
const captureDirectory = process.env.LAYOUT_SCREENSHOTS
const pages = [
  ['/history?session=fixture_design%40chatroom&kind=group', '聊天记录', '.message-row'],
  ['/group', '群机器人', 'text=产品设计讨论组'],
  ['/troubleshooting', '排障指南', '.topics-panel'],
  ['/setup', '账号与读取', 'text=林知夏（测试）'],
  ['/rules', '全局配置', '#identity-heading'],
  ['/plugins', '插件管理', '#plugin-name'],
  ['/sender', '发送调试', '#debug-body'],
  ['/sender-history', '发送记录', '.record'],
  ['/runtime-logs', '运行日志', '.event-list a'],
  ['/wireless-debug', '设备连接', 'text=当前设备'],
]

async function checkWidth(page) {
  try {
    await page.waitForFunction(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1, null, { timeout: 1500 })
  } catch (error) {
    const overflowing = await page.evaluate(() => Array.from(document.querySelectorAll('body *'))
      .filter(el => el.getBoundingClientRect().right > innerWidth + 1)
      .slice(0, 12).map(el => [el.tagName, el.getAttribute('class'), Math.round(el.getBoundingClientRect().right)]))
    throw new Error(page.url() + ' 横向溢出 ' + JSON.stringify(overflowing), { cause: error })
  }
}

async function capture(page, name) {
  if (captureDirectory) await page.screenshot({ path: path.join(captureDirectory, name + '.png'), animations: 'disabled' })
}

async function layoutSweep(page, width, height) {
  await page.setViewportSize({ width, height })
  for (const [route, title, ready] of pages) {
    await page.goto((title === '运行日志' ? logs : workbench) + route)
    await page.locator(ready).first().waitFor({ state: 'attached' })
    await page.evaluate(() => document.fonts.ready)
    assert.equal(await page.locator('h1').count(), 1, title)
    assert.equal(await page.locator('.account-control').count(), 1, title)
    await checkWidth(page)
    if (title === '发送记录') await page.locator('.record').first().click()
    if (title === '运行日志') { await page.locator('.event-list a').first().click(); await page.locator('.facts dd').first().waitFor() }
    if (width === 1366 || (width === 390 && title === '聊天记录')) await capture(page, title + '-' + width)
  }
  console.log('PASS', width + ' × ' + height, '十页标题、账号入口与页面宽度')
}

async function chatFlows(page) {
  await page.setViewportSize({ width: 1366, height: 768 })
  await page.goto(workbench + pages[0][0])
  await page.locator('.message-row').first().waitFor({ state: 'attached' })
  const filters = page.getByRole('form', { name: '定位消息', includeHidden: true })
  assert.equal(await filters.isVisible(), false)
  await page.getByRole('button', { name: '筛选消息', exact: true }).click()
  await filters.getByLabel('开始日期').fill('2026-12-01')
  await filters.getByRole('button', { name: '定位消息' }).click()
  const toggle = page.getByRole('button', { name: '消息筛选，已应用条件' })
  await toggle.waitFor()
  if (await filters.isVisible()) await toggle.click()
  assert.equal(await filters.isVisible(), false)
  await toggle.click()
  await filters.getByRole('button', { name: '清除条件' }).click()
  await page.getByRole('button', { name: '筛选消息', exact: true }).waitFor()
  const contacts = page.waitForEvent('download')
  await page.getByRole('button', { name: '导出联系人 CSV' }).click()
  assert.match((await contacts).suggestedFilename(), /联系人.*\.csv$/)
  await page.getByLabel('更多会话操作').click()
  const members = page.waitForEvent('download')
  await page.getByRole('button', { name: '导出群成员 CSV' }).click()
  assert.match((await members).suggestedFilename(), /成员.*\.csv$/)
  await page.keyboard.press('Escape')

  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('button', { name: '返回会话列表' }).click()
  await page.locator('.conversation').first().waitFor()
  await capture(page, '会话列表-390')
  await page.locator('.conversation').first().click()
  await page.getByRole('button', { name: '刷新消息' }).waitFor()
  assert.equal(await page.locator('.conversations').isVisible(), false)
  const nav = page.getByRole('button', { name: '页面导航' })
  await nav.click()
  await page.keyboard.press('Escape')
  assert.equal(await nav.evaluate(el => document.activeElement === el), true)
  console.log('PASS 日期筛选、两种 CSV 下载、窄屏进入与返回、Esc 导航焦点')
}

async function logFlow(page) {
  await page.goto(logs + '/runtime-logs?failed_only=true')
  await page.locator('.event-list a').first().click()
  await page.locator('.facts dd').first().waitFor()
  assert.equal(await page.locator('.list-panel').isVisible(), false)
  const address = page.url()
  await page.reload()
  await page.locator('.facts dd').first().waitFor()
  assert.equal(page.url(), address)
  await page.getByRole('link', { name: '返回事件列表' }).click()
  await page.locator('.event-list a').first().waitFor()
  assert.equal(new URL(page.url()).searchParams.get('failed_only'), 'true')
  console.log('PASS 日志异常筛选、窄屏详情深链、返回保留条件')
}

async function troubleshootFlow(page) {
  const shard = 'message/message_10.db'
  await page.route('**/api/reader/history/messages?*', route => route.fulfill({
    status: 502,
    headers: { 'content-type': 'application/json', 'x-request-id': 'a'.repeat(32) },
    body: JSON.stringify({ detail: '逐库密钥清单缺少 ' + shard }),
  }))
  await page.goto(workbench + pages[0][0])
  await page.getByRole('link', { name: '查看排障指南' }).click()
  await page.locator('#troubleshooting-prompt').waitFor()
  assert.equal(new URL(page.url()).searchParams.get('session_id'), 'fixture_design@chatroom')
  assert.ok((await page.locator('#troubleshooting-prompt').inputValue()).includes(shard))
  console.log('PASS 从聊天读取错误进入对应排障提示词，保留会话与缺失库名')
}

async function run() {
  const state = await fetch(workbench + '/__test__/state')
  assert.equal(state.headers.get('x-fixture-only'), 'true', '需要 preview_server.py 合成服务')
  if (captureDirectory) await fs.mkdir(captureDirectory, { recursive: true })
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE, headless: true })
  try {
    const context = await browser.newContext({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' })
    await context.route(/^https?:/, route => {
      const origin = new URL(route.request().url()).origin
      return [workbench, logs].includes(origin) ? route.continue() : route.abort()
    })
    const page = await context.newPage()
    page.setDefaultTimeout(8000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await layoutSweep(page, 1366, 768)
    await layoutSweep(page, 390, 844)
    await layoutSweep(page, 1920, 1080)
    await chatFlows(page)
    await logFlow(page)
    await troubleshootFlow(page)
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
}

run().catch(error => { console.error(error); process.exitCode = 1 })
