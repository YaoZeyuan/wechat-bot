// Run against the compiled workbench. Every request, including cover images, is intercepted.
const assert = require('node:assert/strict')
const path = require('node:path')
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core')
const dist = path.resolve(__dirname, '../../', process.env.WEB_DIST || 'dist')
const origin = 'http://folders.invalid'
const account = { account: 'fixture', nickname: '测试账号', account_ref: 'a'.repeat(24), keys_available: true }
const now = Date.now()
const minute = 60000
const titles = { service: '我关注的服务号', official: '我关注的公众号', folded: '折叠的聊天' }
function row(id, name, summary, age, extra) {
  return { id, name, summary, kind: id.endsWith('@chatroom') ? 'group' : 'private', timestamp_ms: now - age * minute, ...extra }
}
const desktop = [
  row('pin', '小林', '周末见！', 12000, { pinned: true }),
  row('club@chatroom', '周末活动组', '小夏：明天一起出发', 1),
  row('brandsessionholder', '公众号', '山野手记：山脚下的秋日散步指南', 5, { folder: 'official' }),
  row('friend', '小周', '收到', 10),
  row('brandservicesessionholder', '服务号', '城市公园：周末开放时间更新', 12, { folder: 'service' }),
  row('@placeholder_foldgroup', '折叠的聊天', '摄影交流组：周五的分享会', 20, { folder: 'folded' }),
]
const service = [
  row('gh_park', '城市公园', '周末开放时间更新', 12),
  row('gh_library', '图书馆', '新书预告', 25),
  row('gh_design', '设计周刊', '从色彩读懂一座城市', 35),
  row('gh_walk', '城市漫游', '探索新路线', 50),
]
const folders = {
  service,
  official: [row('gh_hike', '山野手记', '山脚下的秋日散步指南', 5)],
  folded: [row('photo@chatroom', '摄影交流组', '周五的分享会', 20)],
}
const cover = index => 'https://fixture.qpic.cn/' + index
function article(index, title, description = '') {
  return { title, description, cover: cover(index), url: 'https://mp.weixin.qq.com/s/fixture-' + index }
}
function push(user, id, age, ...articles) {
  return { messageId: id, timestampMs: now - age * minute, kind: 'link', type_code: 5 * 2 ** 32 + 49,
    text: '', direction: 'in', sender: { username: user }, articles }
}
const messages = {
  gh_design: [
    push('gh_design', 'digest', 35, article(1, '从色彩读懂一座城市'), article(2, '寻找街角的温暖橘色'), article(3, '蓝色的另一种可能')),
    push('gh_design', 'gallery', 1500, { ...article(4, '插画师的旅行手册'), pictures: [cover(2), cover(3), cover(4)], picture_count: 7 }),
  ],
  gh_hike: [push('gh_hike', 'single', 5, article(2, '山脚下的秋日散步指南', '从湖边出发，沿栈道上山。'))],
  'photo@chatroom': [{ messageId: 'one', timestampMs: now - 20 * minute, kind: 'text', type_code: 1,
    direction: 'in', sender: { username: 'friend', display_name: '小周' }, text: '周五的分享会' }],
}

function illustration(index) {
  const colors = ['#cbdfed', '#ffbe84', '#7eabd9', '#abdbc4']
  return `<svg xmlns="http://www.w3.org/2000/svg" width="470" height="200">
    <rect width="470" height="200" fill="${colors[index - 1]}"/><circle cx="262" cy="64" r="36" fill="#fff3d8"/>
    <path d="M0 180 120 45 245 150 370 45 470 130V200H0Z" fill="#658697"/>
    <path d="M0 200 140 125 325 170 470 100V200Z" fill="#284e60"/></svg>`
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
    if (target === 'https://fixture.qpic.cn') return route.fulfill({ contentType: 'image/svg+xml', body: illustration(Number(pathname.slice(1))) })
    if (target !== origin) return route.abort()
    if (pathname === '/history') return route.fulfill({ path: path.join(dist, 'index.html') })
    if (pathname === '/favicon.svg' || pathname === '/icons.svg') return route.fulfill({ path: path.join(dist, path.basename(pathname)) })
    if (pathname.startsWith('/assets/')) return route.fulfill({ path: path.join(dist, 'assets', path.basename(pathname)) })
    if (pathname === '/api/reader/history/conversations') {
      const view = searchParams.get('view')
      const offset = Number(searchParams.get('offset'))
      calls.push([view, offset])
      const list = view === 'desktop' ? desktop : folders[view] || []
      const items = list.slice(offset, offset + (view === 'service' ? 2 : list.length))
      return route.fulfill({ json: { items, has_more: offset + items.length < list.length } })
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
  for (const [view, session] of [['service', 'gh_design'], ['official', 'gh_hike'], ['folded', 'photo@chatroom']]) {
    const entry = list.locator('[data-folder="' + view + '"]')
    await entry.click()
    await panel.getByRole('heading', { name: titles[view], exact: true }).waitFor()
    assert.equal(new URL(page.url()).searchParams.get('folder'), view)
    assert.equal(await list.isVisible(), width > 760)
    if (view === 'service') await panel.getByRole('button', { name: '加载更多会话' }).click()
    const member = panel.locator('[data-session="' + session + '"]')
    await member.waitFor()
    assert.deepEqual(await panel.locator('.conversation small').allTextContents(), folders[view].map(item => item.summary))
    assert.equal(await panel.locator('.conversation time').count(), folders[view].length)
    await screenshot(view)
    await member.click()
    await page.locator('.timeline article').first().waitFor()
    assert.equal(new URL(page.url()).searchParams.get('session'), session)
    assert.equal(await entry.getAttribute('aria-pressed'), 'true')
    assert.equal(await panel.isVisible(), false)
    if (view === 'folded') {
      await page.locator('.timeline').getByText('周五的分享会').waitFor()
    } else {
      const cards = page.locator('.timeline .account-push')
      assert.equal(await cards.locator('time').count(), messages[session].length)
      assert.equal(await page.locator('.timeline .sender-avatar').count(), 0)
      for (const image of await cards.locator('img').all()) {
        await page.waitForFunction(img => img.naturalWidth > 0, await image.elementHandle())
      }
      for (const message of messages[session]) {
        const card = page.locator('[data-message-id="' + message.messageId + '"]')
        assert.deepEqual(await card.locator('a.push-entry').evaluateAll(links => links.map(link => link.href)), message.articles.map(a => a.url))
        assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth))
      }
      if (view === 'service') {
        assert.equal(await cards.locator('.lead.overlay .push-title').textContent(), messages[session][0].articles[0].title)
        assert.equal(await cards.locator('.push-entry:not(.lead) img').count(), 2)
        assert.equal(await cards.locator('.picture-count').innerText(), '7')
        assert.equal(await page.locator('.account-push[data-message-id="gallery"] img').count(), 3)
      } else assert.equal(await cards.locator('.push-description').textContent(), messages[session][0].articles[0].description)
      await screenshot(view + '-push')
    }
    await page.getByRole('button', { name: '返回' + titles[view], exact: true }).click()
    await member.waitFor()
    assert.equal(new URL(page.url()).searchParams.has('session'), false)
    await panel.getByRole('button', { name: '返回会话列表' }).click()
    await panel.waitFor({ state: 'hidden' })
    await entry.waitFor()
    assert.equal(new URL(page.url()).searchParams.has('folder'), false)
  }
  assert.deepEqual(calls, [['desktop', 0], ['service', 0], ['service', 2], ['official', 0], ['folded', 0]])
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
