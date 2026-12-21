// Verify the built workbench in an isolated browser. All HTTP responses are local fixtures.
const assert = require('node:assert/strict')
const path = require('node:path')
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core')
const dist = path.resolve(__dirname, '../../dist')
const origin = 'http://reader-preview.invalid'
const own = { account: 'wxid_fixture', wechat_id: 'fixture-alias', account_ref: 'a'.repeat(24), database_path: 'fixture', nickname: '张三', keys_available: true }
const session = { id: 'fixture@chatroom', name: '群聊', kind: 'group' }
const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl5ZxAAAAAASUVORK5CYII='
const rows = [
  { sender: own.account, text: '本人文字[破涕为笑][合成缺图][未收录]', kind: 'text' },
  { sender: '李四', text: '对方文字', kind: 'text', direction: 'in' },
  { sender: own.wechat_id, text: '', kind: 'image', image: { status: 'original', url: pixel } },
  { sender: '李四', text: '', kind: 'emoji', emoji: { label: '挥手', url: pixel } },
  { sender: own.account, text: '系统通知', kind: 'other', is_system_notice: true },
].map((row, i) => ({ ...row, type_code: 1, timestamp_ms: 1700000000000 + i * 1000, session_id: session.id, source_message_id: 'fixture:' + i }))
const targetUrl = 'https://article.invalid/synthetic?key=' + 'h'.repeat(75)
const commonLink = { url: targetUrl, title: '合成标题'.repeat(20), description: '合成摘要'.repeat(40) + '\n' + targetUrl, source: '小红书' }
const historyLinks = [
  { ...commonLink, local_cover: '/api/__fixtures__/valid.png', cover: 'https://cover.invalid/unused.png' },
  { ...commonLink, local_cover: '/api/__fixtures__/missing.png', cover: 'https://cover.invalid/thumb.png' },
  { ...commonLink, local_cover: '/api/__fixtures__/missing.png', cover: '', description: '' },
].map((link, i) => ({
  link: { ...link, title: i + link.title }, messageId: 'fixture:link' + i, timestampMs: 1700000005000 + i * 1000,
  sender: { username: '李四' }, kind: 'link', type_code: 49, text: '',
}))
const historyProfiles = [
  { name: '认证视频号'.repeat(12), subtitle: '生活记录创作者', verified: true },
  { name: '未认证视频号', verified: false },
  { name: '旧版名片' },
].map((profile_card, i) => ({
  profile_card, messageId: 'fixture:profile' + i, timestampMs: 1700000010000 + i * 1000,
  sender: { username: '李四' }, kind: 'contact_card', type_code: 49, message_label: '视频号名片', text: '',
}))

async function intercept(route) {
  const { origin: host, pathname } = new URL(route.request().url())
  if (host === 'https://cover.invalid' && pathname === '/thumb.png' ||
      host === origin && (pathname === '/api/__fixtures__/valid.png' || decodeURIComponent(pathname) === '/api/reader/text-emoji/破涕为笑.png')) {
    return route.fulfill({ contentType: 'image/png', body: Buffer.from(pixel.split(',')[1], 'base64') })
  }
  if (host !== origin || route.request().method() !== 'GET') return route.abort()
  if (pathname.startsWith('/assets/')) return route.fulfill({ path: path.join(dist, 'assets', path.basename(pathname)) })
  const data = {
    '/api/reader/local-accounts': { selected: own, items: [own] },
    '/api/reader/local-account/check': { ...own, readable: true },
    '/api/reader/recent': { ...own, items: rows },
    '/api/reader/text-emoji': { labels: ['破涕为笑', '合成缺图'] },
    '/api/reader/history/conversations': { items: [session], has_more: false },
    '/api/reader/history/details': session,
    '/api/reader/history/messages': { account_ref: own.account_ref, items: rows.map(r => ({
      ...r, messageId: r.source_message_id, timestampMs: r.timestamp_ms, sender: { username: r.sender },
    })).concat(historyLinks, historyProfiles), has_more: false },
    '/api/reader/monitored-groups': [],
  }
  if (Object.hasOwn(data, pathname)) return route.fulfill({ json: data[pathname] })
  if (['/setup', '/history', '/history-check'].includes(pathname)) return route.fulfill({ path: path.join(dist, 'index.html') })
  return route.abort()
}

async function check(page, entry) {
  await page.goto(origin + entry)
  const recent = !entry.startsWith('/history?')
  if (recent) {
    await page.getByRole('button', { name: '读取最近5条' }).click()
    await page.getByText('5 条最近消息已读取', { exact: true }).click()
  }
  const root = page.locator(recent ? '.message-list' : '.timeline')
  const outgoing = root.locator('.outgoing .bubble').filter({ hasText: '本人文字' })
  const incoming = root.locator('.bubble').filter({ hasText: '对方文字' })
  await outgoing.waitFor()
  assert.equal(await outgoing.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(149, 236, 105)')
  assert.equal(await incoming.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(255, 255, 255)')
  await outgoing.getByAltText('[破涕为笑]', { exact: true }).waitFor()
  await outgoing.locator('img[alt="[合成缺图]"]').waitFor({ state: 'hidden' })
  assert.match(await outgoing.textContent(), /\[合成缺图\]\[未收录\]/)
  assert.ok((await outgoing.boundingBox()).x > (await incoming.boundingBox()).x)
  const image = root.locator('.message-media.outgoing .message-image')
  const emoji = root.locator('.message-media:not(.outgoing) .message-emoji')
  assert.ok((await image.boundingBox()).x > (await emoji.boundingBox()).x)
  assert.equal(await root.locator('.bubble .message-emoji, .bubble .message-image').count(), 0)
  const notice = root.locator('.notice :is(.bubble, .preview-content)').first()
  const frame = await root.boundingBox(), box = await notice.boundingBox()
  assert.ok(Math.abs((box.x + box.width / 2) - (frame.x + frame.width / 2)) < 12)
  assert.equal(await root.locator('.notice .workspace-avatar').count(), 0)
  if (!recent) {
    for (const { profile_card: profile } of historyProfiles) {
      const card = root.locator('.profile-card').filter({ hasText: profile.name })
      const mark = card.getByRole('img', { name: '已认证' })
      assert.equal(await mark.count(), profile.verified ? 1 : 0)
      assert.equal(await card.locator('.profile-text small').count(), profile.subtitle ? 1 : 0)
      if (profile.verified) {
        const name = await card.locator('.profile-name').boundingBox()
        const badge = await mark.boundingBox()
        const frame = await card.boundingBox()
        assert.equal(badge.width, 16)
        assert.equal(badge.height, 16)
        assert.ok(badge.x >= name.x + name.width && badge.x + badge.width <= frame.x + frame.width)
        assert.equal(await mark.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(229, 163, 22)')
      }
    }
    for (const entry of historyLinks) {
      const card = root.locator('.link-card').filter({ hasText: entry.link.title })
      const action = card.getByRole('link', { name: '点击访问' })
      assert.equal(await card.locator('a').count(), 1)
      assert.equal(await action.getAttribute('href'), targetUrl)
      assert.equal(await action.getAttribute('target'), '_blank')
      assert.equal(await card.getByText('小红书', { exact: true }).count(), 1)
      assert.ok(!(await card.textContent()).includes('https://'))
      const image = card.locator('.link-summary img')
      if (entry.link.description) {
        await image.scrollIntoViewIfNeeded()
        const expected = entry.link.cover.endsWith('thumb.png') ? entry.link.cover : entry.link.local_cover
        const resolved = card.locator('img[src="' + expected + '"]')
        await resolved.waitFor()
        await page.waitForFunction(element => element.naturalWidth > 0, await resolved.elementHandle())
        const box = await image.boundingBox()
        assert.equal(box.width, 58)
        assert.equal(box.height, 58)
        assert.equal(await card.locator('.link-title').evaluate(el => getComputedStyle(el).webkitLineClamp), '2')
        assert.equal(await card.locator('.link-description').evaluate(el => getComputedStyle(el).webkitLineClamp), '3')
      } else {
        await card.scrollIntoViewIfNeeded()
        await image.waitFor({ state: 'hidden' })
        assert.equal(await card.locator('.link-summary').count(), 0)
      }
      const cardBox = await card.boundingBox()
      const actionBox = await action.boundingBox()
      assert.ok(cardBox.width <= 309)
      assert.equal(cardBox.height, 160)
      assert.ok(actionBox.y + actionBox.height <= cardBox.y + cardBox.height - 6)
      assert.ok(actionBox.y > cardBox.y + 112)
    }
  }
}

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE, headless: true })
  try {
    const page = await browser.newPage()
    await page.route('**/*', intercept)
    for (const width of [1366, 390]) {
      await page.setViewportSize({ width, height: 844 })
      for (const entry of ['/setup', '/history-check', '/history?session=fixture%40chatroom']) {
        await check(page, entry)
        console.log('PASS', width, entry)
      }
    }
  } finally { await browser.close() }
}
run().catch(error => { console.error(error); process.exitCode = 1 })
