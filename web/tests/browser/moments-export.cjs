// Open the HTML produced by the Python writer on file:// with the network disabled.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core')

const root = path.resolve(__dirname, '../../..')
const count = 620
const cdn = 'https://mmsns.qpic.cn/fixture/'
const picture = '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="64"><rect width="96" height="64" fill="#467b66"/></svg>'
const generate = `
from datetime import datetime, timedelta
from pathlib import Path
import sys
sys.path.insert(0, str(Path.cwd() / "tests"))
from test_moments_export_format import export, moment
from server import workspace_moments_export_format as writer
from unittest.mock import patch

def records(count):
    start = datetime(2026, 12, 1, 12)
    for i in range(count):
        # Leave a one-day gap so ties can be tested using real calendar dates.
        stamp = start - timedelta(days=i + (i >= 80))
        if i == count - 1:
            stamp -= timedelta(days=35)  # Oldest month has only a single short post.
        text = f"合成动态 {i:03d}"
        if i == 175:
            text += " · 海边读书"
        fields = {}
        if i == 0:
            fields.update(media=[{"kind": "image", "url": sys.argv[3] + "photo"},
                                 {"kind": "image", "url": sys.argv[3] + "gallery"}],
                          likes=["张三", "李四"], comments=[{"author": "王五", "reply_to": "李四", "text": "周末见"}])
        elif i in (1, 2):
            fields["media"] = [{"kind": "image", "url": sys.argv[3] + f"failed-{i}",
                                "thumbnail_url": sys.argv[3] + ("thumb" if i == 1 else "failed-thumb")}]
        elif i == 301:
            fields["media"] = [{"kind": "image", "url": sys.argv[3] + "unseen"}]
        elif i == 364:
            fields["media"] = [{"kind": "image", "url": sys.argv[3] + "delayed-portrait"}]
        elif i == 487:
            fields["comments"] = [{"author": "王五", "text": "海边读书的照片"}]
        yield moment(text, stamp.isoformat(), **fields)

n = int(sys.argv[2])
assert export(Path(sys.argv[1]), "html", records(n))[0] == n
empty = Path(sys.argv[1]) / "empty"
empty.mkdir()
assert export(empty, "html", iter(())) == (0, 0)

parts = Path(sys.argv[1]) / "catalog"
parts.mkdir()
with patch.object(writer, "HTML_PAGE_BYTE_LIMIT", 1):
    assert export(parts, "html", [
        moment("第二天的动态", "2025-12-20T11:00"),
        moment("第一天的动态", "2025-12-19T11:00"),
        moment("旧动态", None),
    ], title="很长的昵称" * 12 + "<读者>") == (3, 0)

from PIL import Image
album = Path(sys.argv[1]) / "album"
album.mkdir()
def photo(color):
    src = Path(sys.argv[1]) / (color + ".png")
    Image.new("RGB", (24, 18), color).save(src)
    return {"kind": "image", "_cached_image": (src, "image/png")}
posts = [moment("相册", "2026-07-20T12:00", media=[photo("red"), photo("green"), photo("blue")],
                comments=[{"author": "李四", "text": "", "media": [photo("orange")]}]),
         moment("单图", "2026-07-19T10:00", media=[photo("grey")])]
assert export(album, "html", posts, local_data=album) == (2, 0)
`

function dateBeforeStart(days) {
  return new Date(Date.UTC(2026, 11, 1) - days * 86400000).toISOString().slice(0, 10)
}

async function inspectMounted(page, expectedCount) {
  await page.locator('.moment-card').first().waitFor()
  const data = await page.evaluate(() => ({
    rows: JSON.parse(document.getElementById('chat-page-data').textContent).rows.length,
    mounted: document.querySelectorAll('.moment-card').length,
    display: getComputedStyle(document.querySelector('.moment-card')).display,
    width: document.documentElement.scrollWidth,
    viewport: innerWidth,
  }))
  assert.equal(data.rows, expectedCount)
  assert.ok(data.mounted > 0 && data.mounted < expectedCount / 4, '只挂载屏幕附近动态')
  assert.equal(data.display, 'grid', '加载了朋友圈卡片样式')
  assert.ok(data.width <= data.viewport + 1, '页面可以在窄屏阅读')
  return data.mounted
}

async function verifyDateMenu(page, name) {
  const trigger = page.locator('#reader-actions > summary')
  const field = page.getByLabel('跳至日期')
  assert.equal((await trigger.innerText()).trim(), name)
  assert.ok(await field.isHidden(), '日期控件默认折叠')
  const header = page.locator('.chat-title')
  const bar = await page.locator('.reader-bar').boundingBox()
  const before = await header.boundingBox()
  const button = await trigger.boundingBox()
  assert.ok(button.x > bar.x + bar.width / 2 && bar.x + bar.width - button.x - button.width < 36,
    '日期入口位于标题栏右端')
  await trigger.press('Enter')
  await field.waitFor()
  const panel = await page.locator('.reader-tools').boundingBox()
  const viewport = page.viewportSize()
  assert.ok(panel.x >= 0 && panel.x + panel.width <= viewport.width + 1, '面板在当前视口内')
  assert.ok(Math.abs(panel.x + panel.width - button.x - button.width) < 20, '面板对齐右侧入口')
  assert.ok(panel.y >= button.y + button.height - 2, '面板在入口下方展开')
  assert.ok(Math.abs((await header.boundingBox()).height - before.height) < 1, '打开面板不占用正文空间')
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
  await field.focus()
  await page.keyboard.press('Escape')
  await field.waitFor({ state: 'hidden' })
  assert.ok(await trigger.evaluate(node => document.activeElement === node), '关闭后返回日期入口')
  await trigger.click()
  await field.waitFor()
  await page.mouse.click(2, viewport.height - 2)
  await field.waitFor({ state: 'hidden' })
  return trigger
}

async function inReadingArea(page, index) {
  await page.waitForFunction(index => {
    const row = document.querySelector('[data-virtual-row="' + index + '"]')
    const rect = row?.getBoundingClientRect()
    const header = document.querySelector('.chat-title').getBoundingClientRect()
    return rect && rect.top >= header.bottom - 2 && rect.top < innerHeight - 20
  }, index)
}

async function monthAtTop(page, date, index) {
  await page.waitForURL(url => url.hash === '#day-' + date)
  await page.waitForFunction(async ({ date, index }) => {
    function aligned() {
      const marker = document.getElementById('day-' + date)
      const active = document.querySelector('[aria-label="按月份浏览"] a[aria-current="date"]')
      const top = document.querySelector('.chat-title').getBoundingClientRect().bottom + 12
      return marker && marker.closest('[data-virtual-row]')?.dataset.virtualRow === String(index)
        && Math.abs(marker.getBoundingClientRect().top - top) <= 3 && active?.hash === '#day-' + date
    }
    if (!aligned()) return false
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    return aligned()
  }, { date, index })
}

async function verify(browser, folder, width) {
  const context = await browser.newContext({ viewport: { width, height: 800 }, offline: true, serviceWorkers: 'block' })
  const attempted = [], unexpected = [], csp = [], errors = []
  let releaseOriginal
  const pendingOriginal = new Promise(resolve => { releaseOriginal = resolve })
  let releasePortrait
  const pendingPortrait = new Promise(resolve => { releasePortrait = resolve })
  await context.route(/^https?:\/\//, route => {
    const request = route.request()
    if (request.url() === cdn + 'failed-1') {
      return pendingOriginal.then(() => route.fulfill({ status: 400, contentType: 'text/plain', body: 'unavailable' }))
    }
    if (request.url() === cdn + 'delayed-portrait') {
      return pendingPortrait.then(() => route.fulfill({
        contentType: 'image/svg+xml', body: picture.replace('height="64"', 'height="420"'),
      }))
    }
    if (request.resourceType() === 'image' && ['failed-2', 'failed-thumb'].some(name => request.url() === cdn + name)) {
      return route.fulfill({ status: 400, contentType: 'text/plain', body: 'unavailable' })
    }
    if (request.resourceType() === 'image' && ['photo', 'gallery', 'unseen', 'thumb'].some(name => request.url() === cdn + name)) {
      attempted.push(request.url())
      return route.fulfill({ contentType: 'image/svg+xml', body: picture })
    }
    unexpected.push(request.url())
    return route.abort()
  })
  await context.exposeBinding('recordCsp', (_, directive) => csp.push(directive))
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', event => window.recordCsp(event.effectiveDirective))
  })
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  page.on('pageerror', error => errors.push(error.message))
  try {
    await page.goto(pathToFileURL(path.join(folder, 'index.html')).href)
    const sections = page.locator('.catalog section')
    assert.equal(await sections.count(), 2)
    await sections.filter({ has: page.getByRole('heading', { name: '2026 年' }) }).getByRole('link').first().click()
    assert.equal(new URL(page.url()).protocol, 'file:')
    assert.ok(page.url().endsWith('moments-2026-001.html'))
    // Dec 1 back through Jan 1, skipping one date in September.
    const annual = await inspectMounted(page, 334)
    const annualTools = await verifyDateMenu(page, '跳转日期')
    const commentIcon = page.locator('.comment-section img[src="resource/comment.svg"]').first()
    await commentIcon.evaluate(img => img.decode())
    assert.ok(await commentIcon.evaluate(img => img.naturalWidth > 0))
    const gallery = page.locator('.media-grid.pairs')
    assert.equal(await gallery.getByRole('button').count(), 2)
    await page.getByText('张三、李四', { exact: true }).waitFor()
    await page.getByText('回复 李四：周末见', { exact: true }).waitFor()
    await gallery.getByRole('button').first().click()
    const dialog = page.getByRole('dialog', { name: '图片预览' })
    const enlarged = dialog.locator('img')
    await enlarged.evaluate(img => img.decode())
    assert.equal(await enlarged.evaluate(img => img.naturalWidth), 96)
    await page.mouse.click(2, 2)
    await dialog.waitFor({ state: 'hidden' })
    const thumbRow = page.locator('[data-virtual-row="1"]')
    await thumbRow.getByRole('button', { name: '放大图片' }).click()
    releaseOriginal()
    await page.waitForFunction(url => {
      const img = document.querySelector('dialog[open] img')
      return img?.getAttribute('src') === url && img.naturalWidth > 0
    }, cdn + 'thumb')
    await page.keyboard.press('Escape')
    await thumbRow.getByRole('button', { name: '放大图片' }).click()
    await enlarged.evaluate(img => img.decode())
    assert.equal(await enlarged.getAttribute('src'), cdn + 'thumb')
    await page.keyboard.press('Escape')
    const direct = page.locator('[data-virtual-row="2"]').getByRole('link', { name: '查看 CDN 原图' })
    await direct.waitFor()
    assert.equal(await direct.getAttribute('href'), cdn + 'failed-2')
    assert.equal(await direct.getAttribute('target'), '_blank')
    await gallery.getByRole('button').last().click()
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })

    const day = dateBeforeStart(81)
    await annualTools.click()
    await page.getByLabel('跳至日期').fill(dateBeforeStart(80))
    await page.getByRole('button', { name: '跳转', exact: true }).click()
    await page.waitForURL(url => url.hash === '#day-' + day)
    await page.locator('#chat-jump-result').getByText('已跳至 ' + day, { exact: false }).waitFor()
    await inReadingArea(page, 80)
    await page.keyboard.press('Escape')

    await page.getByRole('link', { name: '查看全部动态' }).click()
    assert.ok(page.url().endsWith('total.html'))
    const total = await inspectMounted(page, count)
    const totalTools = await verifyDateMenu(page, '日期与搜索')
    if (process.env.MOMENTS_SCREENSHOTS) {
      await fs.mkdir(process.env.MOMENTS_SCREENSHOTS, { recursive: true })
      await page.getByRole('link', { name: '查看 CDN 原图' }).first().waitFor()
      await page.screenshot({ path: path.join(process.env.MOMENTS_SCREENSHOTS, 'reader-' + width + '.png') })
    }
    const rail = page.getByRole('navigation', { name: '按月份浏览' })
    assert.ok(await rail.isVisible(), '月份导航始终可见')
    assert.equal(await page.getByRole('button', { name: '月份导航' }).count(), 0)
    const menuBox = await rail.boundingBox()
    const feedBox = await page.locator('#chat-virtual').boundingBox()
    assert.ok(menuBox.x + menuBox.width <= feedBox.x + 1, '月份导航位于动态列表左侧')
    const singleColumn = await rail.getByRole('link').evaluateAll(links => links.every((link, i) => {
      if (!i) return true
      const previous = links[i - 1].getBoundingClientRect()
      const current = link.getBoundingClientRect()
      return Math.abs(current.left - previous.left) < 1 && current.top >= previous.bottom - 1
    }))
    assert.ok(singleColumn, '每行只展示一个月份')
    const month = rail.getByRole('link', { name: '2025 年 11 月', exact: true })
    await month.click()
    await monthAtTop(page, '2025-11-30', 365)
    const portraitRow = page.locator('[data-virtual-row="364"]')
    const pendingHeight = (await portraitRow.boundingBox()).height
    releasePortrait()
    await page.waitForFunction(height => {
      const row = document.querySelector('[data-virtual-row="364"]')
      return row?.querySelector('img[src$="delayed-portrait"]')?.naturalHeight === 420 &&
        row.getBoundingClientRect().height > height + 50
    }, pendingHeight)
    await monthAtTop(page, '2025-11-30', 365)
    await page.setViewportSize({ width: width - 24, height: 770 })
    await monthAtTop(page, '2025-11-30', 365)
    await page.setViewportSize({ width, height: 800 })
    await month.click()
    await monthAtTop(page, '2025-11-30', 365)
    const last = rail.getByRole('link').last()
    const lastDay = (await last.getAttribute('href')).slice('#day-'.length)
    await rail.evaluate(nav => {
      const links = nav.querySelectorAll('a')
      links[1].click()
      links[links.length - 1].click()
    })
    await monthAtTop(page, lastDay, count - 1)
    await page.reload()
    await monthAtTop(page, lastDay, count - 1)
    await month.click()
    await monthAtTop(page, '2025-11-30', 365)
    await page.mouse.move(feedBox.x + 18, 550)
    await page.mouse.wheel(0, 800)
    await page.waitForFunction(() => document.querySelector('#day-2025-11-30')?.getBoundingClientRect().bottom < 0
      || !document.getElementById('day-2025-11-30'))
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.ok(await page.evaluate(() => {
      const marker = document.getElementById('day-2025-11-30')
      return !marker || marker.getBoundingClientRect().bottom < 0
    }), '手动滚动后不跳回原月份')
    assert.ok(await rail.isVisible())
    await totalTools.click()
    const targetDay = dateBeforeStart(511)
    await page.getByLabel('跳至日期').fill(targetDay)
    await page.getByRole('button', { name: '跳转', exact: true }).click()
    await page.waitForURL(url => url.hash === '#day-' + targetDay)
    await page.locator('#chat-jump-result').getByText('已跳至 ' + targetDay, { exact: false }).waitFor()
    await inReadingArea(page, 510)
    const search = page.getByLabel('查找全部动态')
    await search.fill('海边读书')
    for (const index of [175, 487, 175]) {
      assert.equal(await page.locator('[data-virtual-row="' + index + '"]').count(), 0)
      await page.getByRole('button', { name: '查找下一个' }).click()
      await page.getByText('已定位到第 ' + (index + 1) + ' 条动态。').waitFor()
      await inReadingArea(page, index)
      assert.ok((await page.locator('[data-virtual-row="' + index + '"]').innerText()).includes('海边读书'))
    }
    await page.keyboard.press('Escape')
    assert.ok(!attempted.includes(cdn + 'unseen'), '查找未挂载动态时不会加载中间图片')
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
    await page.waitForFunction(last => {
      const row = document.querySelector('[data-virtual-row="' + last + '"]')
      return row && row.getBoundingClientRect().bottom <= innerHeight + 2 && scrollY + innerHeight >= document.documentElement.scrollHeight - 2
    }, count - 1)
    assert.ok(await page.locator('.moment-card').count() < count / 4)
    assert.ok(attempted.includes(cdn + 'photo') && attempted.includes(cdn + 'gallery'))
    await page.getByRole('link', { name: '年份目录' }).click()
    assert.ok(page.url().endsWith('index.html'))
    await page.goto(pathToFileURL(path.join(folder, 'empty', 'index.html')).href)
    await page.getByText('所选范围没有动态。').waitFor()
    await page.getByRole('link', { name: '查看全部动态' }).click()
    await page.getByText('所选范围没有动态。').waitFor()
    assert.ok(await page.getByRole('search').isHidden())
    assert.ok(await page.getByLabel('跳至日期').isHidden())
    assert.ok(await page.locator('#reader-actions > summary').isHidden())
    assert.ok(await page.getByRole('button', { name: '月份导航' }).isHidden())
    assert.deepEqual(csp, [])
    assert.deepEqual(errors, [])
    assert.deepEqual(unexpected, [])
    console.log('PASS', width + 'px', '年份卷首屏 ' + annual + '/334，完整卷 ' + total + '/' + count + '；月份、日期、图片回退、评论图标、全文查找、拖底、空目录与 CSP')
  } catch (error) {
    console.error('阅读器状态', await page.evaluate(() => ({
      width: innerWidth, y: scrollY, height: document.documentElement.scrollHeight,
      viewport: innerHeight, first: document.querySelector('[data-virtual-row]')?.dataset.virtualRow,
      last: [...document.querySelectorAll('[data-virtual-row]')].at(-1)?.dataset.virtualRow,
      lastBottom: [...document.querySelectorAll('[data-virtual-row]')].at(-1)?.getBoundingClientRect().bottom,
      hash: location.hash, activeMonth: document.querySelector('a[aria-current="date"]')?.hash,
      targetY: document.getElementById(location.hash.slice(1))?.getBoundingClientRect().top,
      headerBottom: document.querySelector('.chat-title')?.getBoundingClientRect().bottom,
      virtualBounds: [document.getElementById(location.hash.slice(1)), document.querySelector('#chat-virtual > :first-child'),
        document.querySelector('#chat-virtual > :last-child')].map(el => el && [el.dataset.virtualRow,
          el.style.height, el.getBoundingClientRect().top, el.getBoundingClientRect().height]),
    })), { csp, errors })
    throw error
  } finally { releaseOriginal(); releasePortrait(); await context.close() }
}

async function verifyCatalog(browser, folder, width) {
  const context = await browser.newContext({ viewport: { width, height: 800 }, offline: true })
  try {
    const page = await context.newPage()
    const catalog = page.locator('main.catalog')
    const index = pathToFileURL(path.join(folder, 'catalog', 'index.html')).href
    await page.goto(index)
    const heading = await catalog.getByRole('heading', { level: 1 }).textContent()
    assert.ok(heading.includes('很长的昵称'.repeat(12) + '<读者>'))
    const groups = catalog.locator('section').filter({ has: page.locator('li.catalog-entry') })
    assert.equal(await groups.count(), 2)
    assert.match(await groups.first().getByRole('heading', { level: 2 }).innerText(), /2025/)
    assert.match(await groups.last().getByRole('heading', { level: 2 }).innerText(), /未知/)
    const entries = catalog.locator('li.catalog-entry')
    const files = ['moments-2025-001.html', 'moments-2025-002.html', 'moments-unknown-001.html']
    assert.equal(await entries.count(), files.length)
    assert.equal(await catalog.getByRole('link', { name: '查看全部动态' }).getAttribute('href'), 'total.html')
    assert.equal(await catalog.getByRole('link').count(), files.length + 1)
    for (const [i, file] of files.entries()) {
      const entry = entries.nth(i)
      await entry.scrollIntoViewIfNeeded()
      const action = entry.getByRole('link')
      assert.equal(await action.count(), 1)
      assert.equal(await action.getAttribute('href'), file)
      assert.equal((await action.innerText()).trim(), '阅读')
      const target = await entry.evaluate(row => {
        const clone = row.cloneNode(true)
        clone.querySelector('a').remove()
        const leaf = [...row.querySelectorAll('*')].find(el => el.childElementCount === 0
          && !el.closest('a') && el.textContent.trim() && el.getBoundingClientRect().width)
        const box = leaf.getBoundingClientRect()
        return { x: box.left + box.width / 2, y: box.top + box.height / 2, text: clone.textContent }
      })
      assert.match(target.text, /1\s*条/)
      await page.mouse.click(target.x, target.y)
      assert.equal(page.url(), index, '分卷的说明文字不可点击')
      await action.focus()
      await action.press('Enter')
      await page.waitForURL(url => url.protocol === 'file:' && url.pathname.endsWith('/' + file))
      await page.goBack()
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    await page.goto(pathToFileURL(path.join(folder, 'empty', 'index.html')).href)
    assert.equal(await catalog.locator('li.catalog-entry').count(), 0)
    await catalog.getByText('所选范围没有动态。').waitFor()
  } finally { await context.close() }
}

async function verifyAlbum(browser, folder, width) {
  const context = await browser.newContext({ viewport: { width, height: 800 }, offline: true })
  try {
    const page = await context.newPage()
    for (const name of ['total.html', 'moments-2026-001.html']) {
      await page.goto(pathToFileURL(path.join(folder, 'album', name)).href)
      const tiles = page.locator('.moment-card').first().locator('.media-grid button.media-preview')
      await tiles.first().waitFor()
      const sources = await tiles.locator('img').evaluateAll(imgs => imgs.map(img => img.src))
      assert.equal(sources.length, 3)
      assert.ok(sources.every(src => src.startsWith('file:') && src.includes('/resource/img/')))
      const dialog = page.getByRole('dialog', { name: '图片预览' })
      const prev = dialog.getByRole('button', { name: '上一张', exact: true })
      const next = dialog.getByRole('button', { name: '下一张', exact: true })
      const current = () => dialog.locator('img').evaluate(async img => { await img.decode(); return img.src })

      await tiles.nth(1).click()
      assert.equal(await current(), sources[1])
      const left = await prev.boundingBox(), right = await next.boundingBox()
      assert.ok(left.x + left.width < width / 3 && right.x > width * 2 / 3)
      assert.ok(Math.abs(left.y - right.y) < 2)
      await next.click()
      assert.equal(await current(), sources[2])
      assert.ok(await next.isDisabled())
      await page.keyboard.press('ArrowLeft')
      assert.equal(await current(), sources[1])
      await prev.click()
      assert.equal(await current(), sources[0])
      assert.ok(await prev.isDisabled())
      await page.keyboard.press('ArrowRight')
      assert.equal(await current(), sources[1])
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })

      for (const single of [page.locator('.comment-media button'), page.locator('.media-grid.single button')]) {
        await single.click()
        await dialog.waitFor()
        assert.ok(await prev.isHidden() && await next.isHidden())
        await page.mouse.click(2, 2)
        await dialog.waitFor({ state: 'hidden' })
      }
    }
    console.log('PASS', width + 'px', '完整版和年份分卷离线相册按图切换，单图与评论保持独立')
  } finally { await context.close() }
}

async function run() {
  const temp = await fs.realpath(os.tmpdir())
  const folder = await fs.mkdtemp(path.join(temp, 'wechat-moments-browser-'))
  assert.equal(path.dirname(await fs.realpath(folder)), temp)
  try {
    const python = process.env.PYTHON_EXECUTABLE || path.join(root, '.venv', 'Scripts', 'python.exe')
    execFileSync(python, ['-X', 'utf8', '-c', generate, folder, String(count), cdn], { cwd: root })
    const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE, headless: true })
    try {
      for (const width of [1366, 390]) {
        await verifyCatalog(browser, folder, width)
        await verify(browser, folder, width)
        await verifyAlbum(browser, folder, width)
      }
    } finally { await browser.close() }
  } finally {
    await fs.rm(folder, { recursive: true, force: true })
  }
}

run().catch(error => { console.error(error); process.exitCode = 1 })
