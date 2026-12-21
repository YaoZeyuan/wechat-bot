// Run against the compiled workbench. Every request is intercepted and served from local fixtures.
const assert = require('node:assert/strict')
const path = require('node:path')
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core')
const dist = path.resolve(__dirname, '../../', process.env.WEB_DIST || 'dist')
const origin = 'http://folders.invalid'
const account = { account: 'fixture', nickname: '测试账号', account_ref: 'a'.repeat(24), keys_available: true }
const now = Date.now()
const minute = 60000
function row(id, name, summary, age, extra) {
  return { id, name, summary, kind: id.endsWith('@chatroom') ? 'group' : 'private', timestamp_ms: now - age * minute, ...extra }
}
const desktop = [
  row('pin', '小林', '周末见！', 12000, { pinned: true }),
  row('club@chatroom', '周末活动组', '小夏：明天一起出发', 1),
  row('friend', '小周', '收到', 10),
  row('@placeholder_foldgroup', '折叠的聊天', '周末读书会：下周见', 20, { folder: 'folded' }),
]
const folded = [
  row('books@chatroom', '周末读书会', '下周见', 20),
  row('walk@chatroom', '城市漫游', '探索新路线', 25),
  row('photo@chatroom', '摄影交流组', '周五的分享会', 35),
]
const messages = {
  'photo@chatroom': [{ messageId: 'one', timestampMs: now - 35 * minute, kind: 'text', type_code: 1,
    direction: 'in', sender: { username: 'friend', display_name: '小周' }, text: '周五的分享会' }],
}

async function check(browser, width) {
  const page = await browser.newPage({ viewport: { width, height: 844 }, serviceWorkers: 'block' })
  page.setDefaultTimeout(6000)
  const errors = []
  const calls = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', async route => {
    const { origin: target, pathname, searchParams } = new URL(route.request().url())
    if (route.request().method() !== 'GET') return route.abort()
    if (target !== origin) return route.abort()
    if (pathname === '/history') return route.fulfill({ path: path.join(dist, 'index.html') })
    if (pathname === '/favicon.svg' || pathname === '/icons.svg') return route.fulfill({ path: path.join(dist, path.basename(pathname)) })
    if (pathname.startsWith('/assets/')) return route.fulfill({ path: path.join(dist, 'assets', path.basename(pathname)) })
    if (pathname === '/api/reader/history/conversations') {
      const view = searchParams.get('view')
      const offset = Number(searchParams.get('offset'))
      calls.push([view, offset])
      const list = view === 'desktop' ? desktop : view === 'folded' ? folded : []
      const items = list.slice(offset, offset + (view === 'folded' ? 2 : list.length))
      return route.fulfill({ json: { items, has_more: offset + items.length < list.length } })
    }
    if (pathname === '/api/reader/history/messages' || pathname === '/api/reader/history/details') {
      calls.push([path.basename(pathname), searchParams.get('session_id')])
    }
    const data = {
      '/api/reader/local-accounts': { selected: account, items: [account] },
      '/api/reader/local-account/check': { ...account, readable: true },
      '/api/reader/monitored-groups': [],
      '/api/reader/text-emoji': { labels: [] },
      '/api/reader/history/messages': { account_ref: account.account_ref, items: messages[searchParams.get('session_id')] || [], has_more: false },
    }
    return Object.hasOwn(data, pathname) ? route.fulfill({ json: data[pathname] }) : route.abort()
  })
  const screenshot = async title => {
    if (process.env.FOLDER_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.FOLDER_SCREENSHOT_DIR, title + width + '.png') })
  }
  await page.goto(origin + '/history')
  const list = page.locator('.conversation-items')
  await list.locator('.conversation.pinned').waitFor()
  assert.deepEqual(await list.locator('.conversation strong').allTextContents(), desktop.map(item => item.name))
  await screenshot('desktop')
  const panel = page.locator('.folder-panel')
  const entry = list.locator('[data-folder="folded"]')
  await entry.click()
  await panel.getByRole('heading', { name: '折叠的聊天', exact: true }).waitFor()
  assert.equal(new URL(page.url()).searchParams.get('folder'), 'folded')
  assert.equal(await list.isVisible(), width > 760)
  await panel.getByRole('button', { name: '加载更多会话' }).click()
  const member = panel.locator('[data-session="photo@chatroom"]')
  await member.waitFor()
  assert.deepEqual(await panel.locator('.conversation small').allTextContents(), folded.map(item => item.summary))
  assert.equal(await panel.locator('.conversation time').count(), folded.length)
  await screenshot('folded')
  await member.click()
  await page.locator('.timeline').getByText('周五的分享会').waitFor()
  assert.equal(new URL(page.url()).searchParams.get('session'), 'photo@chatroom')
  assert.equal(await entry.getAttribute('aria-pressed'), 'true')
  assert.equal(await panel.isVisible(), false)
  await page.getByRole('button', { name: '返回折叠的聊天', exact: true }).click()
  await member.waitFor()
  assert.equal(new URL(page.url()).searchParams.has('session'), false)
  await panel.getByRole('button', { name: '返回会话列表' }).click()
  await panel.waitFor({ state: 'hidden' })
  await entry.waitFor()
  assert.equal(new URL(page.url()).searchParams.has('folder'), false)
  assert.deepEqual(calls, [['desktop', 0], ['folded', 0], ['folded', 2], ['messages', 'photo@chatroom']])

  // Saved shortcuts from older versions must not fetch an account or its history.
  for (const query of ['folder=official&session=gh_fixture', 'folder=service&session=city-service']) {
    calls.length = 0
    await page.goto(origin + '/history?' + query)
    await entry.waitFor()
    assert.deepEqual(await list.locator('.conversation strong').allTextContents(), desktop.map(item => item.name))
    assert.equal(await panel.isVisible(), false)
    assert.equal(await page.locator('.timeline').isVisible(), false)
    assert.deepEqual(calls, [['desktop', 0]])
  }
  assert.deepEqual(errors, [])
  await page.close()
  console.log('PASS conversation folders', width)
}

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE, headless: true })
  try {
    for (const width of [1366, 390]) await check(browser, width)
  } finally { await browser.close() }
}
run().catch(error => { console.error(error); process.exitCode = 1 })
