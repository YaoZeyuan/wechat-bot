// All requests are intercepted, including the workbench page and media.
const assert = require('node:assert/strict')
const path = require('node:path')
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core')
const dist = path.resolve(__dirname, '../../', process.env.WEB_DIST || 'dist')
const origin = 'http://forwarded.invalid'
const account = { account: 'fixture', nickname: '测试账号', account_ref: 'a'.repeat(24), keys_available: true }
const session = { id: 'demo@chatroom', name: '测试讨论组', kind: 'group' }
const picture = '/api/reader/recent/forwarded-image?message_id=fixture&index=0'
const avatar = '/api/reader/history/avatar?username=fixture'
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="250" height="160"><rect width="250" height="160" fill="#cae5f7"/><path d="M0 140 90 38 180 140 230 70 250 120V160H0Z" fill="#6c9f8c"/></svg>'

function item(text, props) {
  return { sender: '小林', avatar_url: avatar, time: '2026-12-06 22:03:53', text, quotes: [], ...props }
}

const record = {
  messageId: 'record', kind: 'other', type_code: 19 * 2 ** 32 + 49, message_label: '合并转发的聊天记录',
  text: '周末读书会的聊天记录', timestampMs: 1800000000000, sender: { username: account.account },
  forwarded: [
    item('[图片][图片]', { kind: 'image', image_url: picture }),
    item('我们周末去这座山看看吧，大家觉得怎么样？', { time: '2026-12-06 22:04:25' }),
    item('[链接] 周末路线图\n从湖边出发，沿栈道上山，预计步行约两小时。', { sender: '小周', avatar_url: '', kind: 'link', url: 'https://example.invalid/trail' }),
    item('[图片][图片]', { kind: 'image', image_url: '/api/reader/missing.png' }),
    item('收到', { quotes: [{ sender: '小周', text: '周末路线图' }] }),
    ...Array.from({ length: 12 }, (_, i) => item('示例消息 ' + i)),
    item('小组的聊天记录', { kind: 'record', forwarded: [
      item('', { kind: 'record', forwarded: [item('最里层'), item('[图片]', { kind: 'image', image_url: picture })] }),
    ] }),
  ],
}
const others = Array.from({ length: 199 }, (_, i) => ({
  messageId: 'text-' + i, kind: 'text', type_code: 1, sender: { username: 'coworker' },
  timestampMs: record.timestampMs - 1000 * (i + 1), text: '普通聊天 ' + i,
}))

async function check(browser, width) {
  const page = await browser.newPage({ viewport: { width, height: 844 } })
  page.setDefaultTimeout(6000)
  const errors = []
  let photos = 0
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', async route => {
    const { origin: target, pathname, search } = new URL(route.request().url())
    if (target !== origin || route.request().method() !== 'GET') return route.abort()
    if (pathname === '/history') return route.fulfill({ path: path.join(dist, 'index.html') })
    if (pathname === '/favicon.svg') return route.fulfill({ path: path.join(dist, 'favicon.svg') })
    if (pathname.startsWith('/assets/')) return route.fulfill({ path: path.join(dist, 'assets', path.basename(pathname)) })
    if (pathname + search === picture || pathname + search === avatar) {
      if (pathname + search === picture) photos++
      return route.fulfill({ contentType: 'image/svg+xml', body: svg })
    }
    const data = {
      '/api/reader/local-accounts': { selected: account, items: [account] },
      '/api/reader/local-account/check': { ...account, readable: true },
      '/api/reader/monitored-groups': [],
      '/api/reader/history/conversations': { items: [session], has_more: false },
      '/api/reader/history/details': session,
      '/api/reader/history/messages': { account_ref: account.account_ref, items: [record, ...others], has_more: false },
    }
    return Object.hasOwn(data, pathname) ? route.fulfill({ json: data[pathname] }) : route.abort()
  })
  await page.goto(origin + '/history?session=demo%40chatroom')
  const card = page.locator('.timeline .forward-card')
  await card.waitFor()
  assert.equal(await card.locator('strong').textContent(), record.text)
  assert.equal((await card.innerText()).match(/\[图片\]/g)?.length, 1)
  assert.equal(photos, 0)
  const screenshot = async title => {
    if (process.env.FORWARD_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.FORWARD_SCREENSHOT_DIR, title + width + '.png') })
  }
  await screenshot('card')
  await card.click()
  const dialog = page.getByRole('dialog', { name: record.text })
  const timeline = page.locator('.forward-timeline:visible')
  await dialog.waitFor()
  assert.equal(await dialog.locator('.forward-header span').textContent(), '2026年12月6日')
  assert.equal(await timeline.locator('time').first().textContent(), '22:03:53')
  assert.equal(await timeline.locator('.workspace-avatar').nth(1).textContent(), '小')
  assert.equal(await timeline.getByRole('link').getAttribute('href'), 'https://example.invalid/trail')
  assert.equal(await timeline.locator('blockquote').textContent(), '小周：周末路线图')
  await timeline.getByText('图片暂不可用', { exact: true }).waitFor()
  assert.ok(!(await timeline.innerText()).includes('[图片]'))
  assert.ok(await timeline.evaluate(el => el.scrollWidth <= el.clientWidth))
  assert.ok(await timeline.locator('.forward-image img').evaluate(img => img.naturalWidth > 0))
  await screenshot('detail')
  await timeline.getByRole('button', { name: '放大图片' }).click()
  await page.getByRole('dialog', { name: '聊天图片预览' }).waitFor()
  assert.equal(await page.locator('.viewer-next').count(), 0)
  await page.keyboard.press('Escape')
  await page.locator('.chat-image-viewer').waitFor({ state: 'detached' })
  await dialog.waitFor()

  // Simulate the host virtual list recycling the card while the modal is open.
  await page.locator('.timeline .arco-list-virtual').evaluate(el => { el.scrollTop = 1 })
  await card.waitFor({ state: 'detached' })
  await dialog.waitFor()
  await timeline.locator('.forward-card').scrollIntoViewIfNeeded()
  const position = await timeline.evaluate(el => el.scrollTop)
  assert.ok(position > 0)
  await timeline.locator('.forward-card').click()
  await page.getByRole('dialog', { name: '小组的聊天记录' }).waitFor()
  await timeline.locator('.forward-card').click()
  await page.getByRole('dialog', { name: '群聊的聊天记录' }).waitFor()
  await timeline.getByText('最里层').waitFor()
  await page.getByRole('button', { name: '返回', exact: true }).click()
  await page.getByRole('dialog', { name: '小组的聊天记录' }).waitFor()
  await page.keyboard.press('Escape')
  await dialog.waitFor()
  assert.ok(Math.abs((await timeline.evaluate(el => el.scrollTop)) - position) <= 1)
  await dialog.getByRole('button', { name: '关闭聊天记录' }).click()
  await dialog.waitFor({ state: 'detached' })
  assert.deepEqual(errors, [])
  await page.close()
  console.log('PASS forwarded record', width)
}

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE, headless: true })
  try {
    for (const width of [1366, 390]) await check(browser, width)
  } finally { await browser.close() }
}
run().catch(error => { console.error(error); process.exitCode = 1 })
