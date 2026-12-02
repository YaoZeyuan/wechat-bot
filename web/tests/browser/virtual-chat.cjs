// Exercise the built chat timeline with synthetic pages and a delayed image.
const assert = require('node:assert/strict')
const path = require('node:path')
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core')

const dist = path.resolve(__dirname, '../../dist')
const origin = 'http://reader-virtual.invalid'
const workspace = '/history?session=virtual%40chatroom'
const account = { account: 'fixture', account_ref: 'a'.repeat(24), keys_available: true, nickname: '测试账号' }
const session = { id: 'virtual@chatroom', name: '虚拟滚动验收', kind: 'group' }
const scroller = '.timeline .arco-list-virtual'
const maxMountedRows = 90
const total = 800
const imageUrl = '/api/__fixtures__/slow-image.svg'

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

function messages(offset, limit, delayedImage) {
  const count = Math.min(limit, total - offset)
  return Array.from({ length: count }, (_, index) => {
    const number = total - offset - index
    const image = delayedImage && number === total ? { status: 'original', url: imageUrl } : undefined
    return {
      messageId: 'fixture-' + number,
      timestampMs: 1700000000000 + number * 60_000,
      sender: { username: number % 2 ? account.account : 'speaker' },
      type_code: image ? 3 : 1,
      kind: image ? 'image' : 'text',
      text: image ? '' : '合成消息 ' + number + (number % 7 ? '' : '\n第二行\n第三行'),
      image,
    }
  })
}

async function fixture(page, { delayedImage = false } = {}) {
  const calls = []
  const olderPages = new Map([200, 400, 600].map(offset => [offset, deferred()]))
  const imageReady = deferred()
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    const { pathname } = url
    if (url.origin !== origin || route.request().method() !== 'GET') return route.abort()
    if (pathname.startsWith('/assets/')) return route.fulfill({ path: path.join(dist, 'assets', path.basename(pathname)) })
    if (pathname === '/history') return route.fulfill({ path: path.join(dist, 'index.html') })
    if (pathname === imageUrl) {
      await imageReady.promise
      return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="180" height="205"><rect width="180" height="205" fill="#679785"/></svg>' })
    }
    if (pathname === '/api/reader/history/messages') {
      const offset = Number(url.searchParams.get('offset'))
      const limit = Number(url.searchParams.get('limit'))
      const cursor = url.searchParams.get('cursor')
      calls.push({ offset, limit, cursor })
      await olderPages.get(offset)?.promise
      const items = messages(offset, limit, delayedImage)
      const next = offset + items.length
      return route.fulfill({ json: {
        account_ref: account.account_ref, items, has_more: next < total, next_cursor: next < total ? 'older-' + next : null,
      } })
    }
    const responses = {
      '/api/reader/local-accounts': { selected: account, items: [account] },
      '/api/reader/history/conversations': { items: [session], has_more: false },
      '/api/reader/history/details': session,
      '/api/reader/monitored-groups': [],
      '/api/reader/text-emoji': { labels: [] },
    }
    return Object.hasOwn(responses, pathname) ? route.fulfill({ json: responses[pathname] }) : route.abort()
  })
  return { calls, olderPages, imageReady }
}

function geometry(element, requestedIndex = null) {
  const bounds = element.getBoundingClientRect()
  const top = bounds.top + element.clientTop
  const bottom = top + element.clientHeight
  const rows = Array.from(element.querySelectorAll('article[data-message-index]'))
  const first = rows.find(row => {
    const rect = row.getBoundingClientRect()
    return rect.bottom > top && rect.top < bottom
  })
  const requestedRow = requestedIndex == null ? null : rows.find(row => Number(row.dataset.messageIndex) === requestedIndex)
  return {
    count: rows.length,
    first: first ? { id: first.dataset.messageId, index: Number(first.dataset.messageIndex), offset: first.getBoundingClientRect().top - top } : null,
    requestedOffset: requestedRow ? requestedRow.getBoundingClientRect().top - top : null,
    bottomGap: element.scrollHeight - element.clientHeight - element.scrollTop,
    scrollTop: element.scrollTop,
    scrollHeight: element.scrollHeight,
    width: bounds.width,
    height: element.clientHeight,
  }
}

async function afterLayout(page) {
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
}

async function wheelTo(page, box, index, inset = 8) {
  const viewport = page.locator(scroller)
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  for (let step = 0; step < 110; step++) {
    const state = await viewport.evaluate(geometry, index)
    if (state.first?.index === index && (inset === null || Math.abs(state.first.offset + inset) <= 3)) return state.first
    const distance = (state.first?.index ?? index + 1) - index
    const maxDelta = Math.abs(distance) > 8 ? 380 : Math.abs(distance) > 2 || inset !== null ? 120 : 35
    const delta = state.requestedOffset == null
      ? -Math.sign(distance || 1) * Math.floor(state.height / (Math.abs(distance) > 35 ? 1 : 3))
      : Math.max(-maxDelta, Math.min(maxDelta, Math.round(state.requestedOffset + (inset ?? 40))))
    assert.notEqual(delta, 0, 'wheel target must move the viewport')
    await page.mouse.wheel(0, delta)
    await afterLayout(page)
  }
  throw Error('could not reach message index ' + index)
}

async function loaded(page, count) {
  await page.getByText('已加载 ' + count + ' 条消息', { exact: true }).waitFor()
  await page.locator('.timeline[aria-busy="false"]').waitFor()
  await afterLayout(page)
  const state = await page.locator(scroller).evaluate(geometry)
  assert.ok(state.first && state.count > 0 && state.count <= maxMountedRows, `${state.count} mounted rows after reading ${count}`)
  return state
}

async function pagination(browser, width) {
  const page = await browser.newPage({ viewport: { width, height: 840 }, reducedMotion: 'reduce' })
  page.setDefaultTimeout(8000)
  try {
    const state = await fixture(page)
    await page.goto(origin + workspace)
    const mounted = [(await loaded(page, 200)).count]
    const viewport = page.locator(scroller)
    const bounds = await viewport.boundingBox()
    const latest = viewport.locator('article[data-message-id="fixture-800"]')
    await latest.waitFor({ state: 'attached' })
    const initial = await viewport.evaluate(geometry)
    assert.ok(initial.bottomGap <= 2, 'the initial viewport is at the latest message: ' + JSON.stringify(initial))
    assert.deepEqual(state.calls, [{ offset: 0, limit: 200, cursor: null }])

    for (let pageNumber = 1; pageNumber < 4; pageNumber++) {
      if (pageNumber === 1) {
        // Any position inside row 50 proves that 50 whole messages precede the viewport.
        await wheelTo(page, bounds, 50, null)
        assert.equal(state.calls.length, 1, 'exactly 50 older messages must not prefetch')
      }
      const [anchor] = await Promise.all([
        wheelTo(page, bounds, 49),
        page.waitForRequest(request => {
          const url = new URL(request.url())
          return url.pathname === '/api/reader/history/messages' && Number(url.searchParams.get('offset')) === pageNumber * 200
        }),
      ])
      let expected = anchor
      if (pageNumber === 1) {
        // Move again after a request starts. The response must preserve this newer position.
        expected = await wheelTo(page, bounds, 47, 12)
        assert.equal(state.calls.length, 2, 'a request in progress prevents a second prefetch')
      }
      state.olderPages.get(pageNumber * 200).resolve()
      const after = await loaded(page, (pageNumber + 1) * 200)
      mounted.push(after.count)
      assert.equal(after.first.id, expected.id, 'the same message stays at the top after prepending')
      assert.ok(Math.abs(after.first.offset - expected.offset) <= 3, 'prepending keeps the pixel offset of the visible message')
      assert.equal(state.calls.length, pageNumber + 1, 'position correction does not trigger prefetch')
    }
    assert.deepEqual(state.calls.map(call => call.offset), [0, 200, 400, 600])
    assert.deepEqual(state.calls.map(call => call.limit), [200, 200, 200, 200])
    assert.deepEqual(state.calls.map(call => call.cursor), [null, 'older-200', 'older-400', 'older-600'])
    console.log(`PASS ${width}px: ${mounted.join('/')} mounted rows at 200/400/600/800 messages, 50/49 prefetch and stable anchors`)
  } finally { await page.close() }
}

async function imageGrowth(browser) {
  const page = await browser.newPage({ viewport: { width: 1366, height: 840 }, reducedMotion: 'reduce' })
  page.setDefaultTimeout(8000)
  try {
    const state = await fixture(page, { delayedImage: true })
    await page.goto(origin + workspace)
    await loaded(page, 200)
    const viewport = page.locator(scroller)
    const image = viewport.locator('article[data-message-id="fixture-800"] img[src="' + imageUrl + '"]')
    await image.waitFor({ state: 'attached' })
    state.imageReady.resolve()
    await page.waitForFunction(element => element.complete && element.naturalHeight > 0, await image.elementHandle())
    await afterLayout(page)
    assert.ok((await viewport.evaluate(geometry)).bottomGap <= 2, 'the last message stays at the bottom when its image loads')
    assert.equal(state.calls.length, 1)
    console.log('PASS delayed image preserves the position at the end of the conversation')
  } finally { await page.close() }
}

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE, headless: true })
  try {
    await pagination(browser, 1366)
    await pagination(browser, 390)
    await imageGrowth(browser)
  } finally { await browser.close() }
}

run().catch(error => { console.error(error); process.exitCode = 1 })
