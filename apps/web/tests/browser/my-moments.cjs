// Verify the built timeline with isolated responses and no connection to WeChat.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core')

const origin = 'http://local-moments.invalid'
const dist = path.resolve(__dirname, '../../dist')
const first = { account: 'first', nickname: '甲', account_ref: 'a'.repeat(24), keys_available: true, avatar_url: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==' }
const second = { account: 'second', nickname: '乙', account_ref: 'b'.repeat(24), keys_available: true, avatar_url: 'https://example.org/remote-avatar.png' }
const picture = '/api/reader/moments/media/fixture'
const portrait = '/api/reader/moments/media/portrait'
const fetchPicture = '/api/reader/moments/media?post_id=1&index=1&download=1'
const cachedPicture = '/api/reader/moments/media?post_id=1&index=1'
const fetchFar = '/api/reader/moments/media?post_id=far&index=0&download=1'
const fetchCover = '/api/reader/moments/media?post_id=article&index=0&download=1'
const commentAvatar = '/api/reader/history/avatar?account_ref=' + first.account_ref + '&member_id=fixture'
const basic = { created_at: 1700000000, media: [], comments: [], likes: [] }
const articleTitle = '步行地图上的周末书店'
const secondTitle = '没有封面的阅读笔记'
const pageSize = 200
const likeNames = ['赵书宁', '周乐言', '游遍城南的阿林', '路遥', '北山读书会的小何', '孟秋声', '许云帆', '方知书', '夏雨荷', '一起读书的苏小禾', '魏思远', '江小满']
const preview = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 150 130" width="150" height="130"><rect width="150" height="130" fill="#ccdfd6"/><circle cx="105" cy="30" r="13" fill="#edaa68"/><path d="M0 114 L44 50 90 91 113 64 150 100V130H0Z" fill="#488078"/></svg>'

function timeline(cached) {
  const articles = [
    { ...basic, id: 'article', text: '这周读到的一篇文章', author_display: '发布者备注', likes: likeNames, like_avatars: [commentAvatar], location: '北京',
      media: [{ kind: 'image', load_url: fetchCover }],
      comments: [{ author: '丙', reply_to: '丁', text: '周末再聚', avatar_url: commentAvatar,
        created_at: basic.created_at + 3300, media: [{ kind: 'image', url: picture }] }],
      link: { kind: 'article', title: articleTitle, source: '纸上风景', url: 'https://example.org/article' } },
    { ...basic, id: 'plain-link', text: '', link: { kind: 'article', title: secondTitle, source: '读书会', url: 'https://example.org/notes' } },
  ]
  // Normal timeline items keep the final picture well outside the initial viewport.
  const intervening = Array.from({ length: 10 }, (_, i) => ({
    ...basic, id: 'entry-' + i, text: '读书随笔 ' + (i + 1) + '\n' + Array(9).fill('这一段时间，读完了几本书。').join('\n'),
  }))
  return [...articles, { ...basic, id: 'photos', text: '周末散步留下的照片', media: [
    { kind: 'image', url: picture }, { kind: 'image', url: cached ? cachedPicture : undefined, load_url: fetchPicture },
  ] },
  { ...basic, id: 'four', text: '四季的照片', media: Array.from({ length: 4 }, () => ({ kind: 'image', url: picture })) },
  { ...basic, id: 'song', text: '今日单曲 #自驾听歌 https://example.org/trip', media: [{ kind: 'image', url: picture }],
    link: { kind: 'music', title: '一路看海', source: '合成音乐', url: 'https://example.org/song' } },
  { ...basic, id: 'channel', text: '今天看的视频号', media: [{ kind: 'video', poster_url: portrait }],
    link: { kind: 'channel', title: '一条山间小径', source: '合成频道', url: '' } },
  { ...basic, id: 'clip', text: '朋友分享的视频', media: [{ kind: 'image', url: picture }],
    link: { kind: 'video_link', title: '一段合成短片', source: '视频站', url: 'https://example.org/watch' } },
  { ...basic, id: 'video', text: '自己发布的短片', media: [{ kind: 'video', poster_url: picture }] },
  ...intervening, { ...basic, id: 'far', text: '旧相册里的照片', media: [{ kind: 'image', load_url: fetchFar }] }]
}

async function awaitImage(locator) {
  await locator.waitFor({ state: 'attached' })
  await locator.evaluate(image => image.decode())
}

const viewport = '.moments-viewport'

async function painted(page) {
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
}

const momentsTools = page => page.locator('.moments-page summary[aria-label="更多朋友圈操作"]')

async function openMomentTools(page) {
  await momentsTools(page).click()
  await page.getByLabel('跳转日期').waitFor()
}

async function verifyMomentToolbar(page) {
  const heading = page.locator('.moments-page > header')
  const title = await heading.getByRole('heading', { name: '我的朋友圈' }).boundingBox()
  const edge = await heading.boundingBox()
  const trigger = await momentsTools(page).boundingBox()
  assert.ok(trigger.y < title.y + title.height && title.y < trigger.y + trigger.height, '更多操作与标题同一行')
  assert.ok(trigger.x >= title.x + title.width && edge.x + edge.width - trigger.x - trigger.width < 20, '更多操作位于标题栏的右边缘')
  const list = page.locator(viewport)
  const top = (await list.boundingBox()).y
  await openMomentTools(page)
  await page.getByRole('button', { name: '导出任务', exact: true }).waitFor()
  assert.ok(Math.abs((await list.boundingBox()).y - top) < 1, '展开工具菜单不占用时间线空间')
  await page.keyboard.press('Escape')
  await page.getByLabel('跳转日期').waitFor({ state: 'hidden' })
  await openMomentTools(page)
  await heading.getByRole('heading', { name: '我的朋友圈' }).click()
  await page.getByLabel('跳转日期').waitFor({ state: 'hidden' })
}

// Use actual card bounds, not the virtualizer's estimates or overscan window.
function measure(el, index) {
  const top = el.getBoundingClientRect().top + el.clientTop
  const bottom = top + el.clientHeight
  const rows = [...el.querySelectorAll('article[data-post-index]')].map(node => {
    const rect = node.getBoundingClientRect()
    return { index: Number(node.dataset.postIndex), top: rect.top, bottom: rect.bottom }
  })
  const visible = rows.filter(row => row.top < bottom && row.bottom > top)
  return {
    first: visible[0]?.index, last: visible.at(-1)?.index, mounted: rows.length,
    height: el.clientHeight, targetDistance: rows.find(row => row.index === index)?.top - bottom + 8,
  }
}

// Put the first 8px of the target row in view, without crossing it on the way.
async function scrollLastVisible(page, target) {
  const list = page.locator(viewport)
  const bounds = await list.boundingBox()
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
  for (let turn = 0; turn < 140; turn++) {
    const current = await list.evaluate(measure, target)
    if (current.last === target) return current
    assert.ok(Number.isInteger(current.last), '滚动时有可见动态')
    const delta = Number.isFinite(current.targetDistance)
      ? Math.round(current.targetDistance)
      : Math.sign(target - current.last) * Math.min(Math.round(current.height * 0.9), 45 * Math.abs(target - current.last))
    // Estimated heights can shrink as new rows first mount. Approach the boundary
    // in small steps so even transient layout frames stay on its near side.
    const maxStep = Math.abs(target - current.last) < 15 ? 44 : current.height * 0.8
    await page.mouse.wheel(0, Math.sign(delta || 1) * Math.min(maxStep, Math.abs(delta || 1)))
    await painted(page)
  }
  assert.fail('没有滚动到目标动态 ' + target)
}

async function takeScreenshot(page, width, name) {
  if (!process.env.MOMENTS_SCREENSHOTS) return
  await fs.mkdir(process.env.MOMENTS_SCREENSHOTS, { recursive: true })
  await page.screenshot({ path: path.join(process.env.MOMENTS_SCREENSHOTS, name + '-' + width + '.png'), animations: 'disabled' })
}

async function verifyPhotoGrid(card, count) {
  const tiles = card.locator('.media-grid .media-tile')
  assert.equal(await tiles.count(), count)
  const boxes = await tiles.evaluateAll(elements => elements.map(el => {
    const { x, y, width, height } = el.getBoundingClientRect()
    return { x, y, width, height }
  }))
  assert.ok(Math.abs(boxes[0].y - boxes[1].y) <= 1 && boxes[1].x >= boxes[0].x + boxes[0].width, '一行并排两图')
  assert.ok(boxes.every(({ width, height }) => width > 36 && Math.abs(width - height) <= 1), '多图预览使用正方形格子')
  if (count === 4) {
    assert.ok(Math.abs(boxes[2].x - boxes[0].x) <= 1 && boxes[2].y >= boxes[0].y + boxes[0].height)
    assert.ok(Math.abs(boxes[3].x - boxes[1].x) <= 1 && Math.abs(boxes[2].y - boxes[3].y) <= 1)
  }
}

async function verifyMomentExport(page) {
  const jobs = [], submissions = []
  let downloadsStarted = false
  await page.route('**/api/reader/exports/**', async route => {
    const req = route.request()
    const url = new URL(req.url())
    if (req.method() === 'POST' && url.pathname.endsWith('/moments')) {
      const body = req.postDataJSON()
      submissions.push(body)
      const job = { id: String(submissions.length).repeat(32), session_id: '', session_name: '我的朋友圈', kind: 'moments',
        format: body.format, scope: body.range, created_at: '2026-12-01T12:00:00+08:00', status: 'queued',
        count: 0, total_count: null, missing_media: 0, can_cancel: true,
        ...(body.format === 'html' ? { missing_media_unit: 'image' } : {}) }
      jobs.unshift(job)
      return route.fulfill({ status: 202, json: job })
    }
    assert.equal(url.searchParams.get('account_ref'), first.account_ref)
    if (url.pathname.endsWith('/chat')) return route.fulfill({ json: jobs })
    const job = jobs.find(item => url.pathname.includes(item.id))
    assert.ok(job)
    if (url.pathname.endsWith('/cancel')) Object.assign(job, { status: 'cancelled', can_cancel: false })
    else if (url.pathname.endsWith('/md')) return route.fulfill({ headers: { 'Content-Disposition': 'attachment; filename="moments.md"' }, body: '# 合成动态' })
    else if (job.format === 'markdown') Object.assign(job, { status: 'completed', count: 2, total_count: 2, can_cancel: false })
    else if (job.status === 'queued') Object.assign(job, { status: 'running', count: 3,
      image_progress: { phase: 'scanning', scanned_posts: 7 } })
    else if (job.status === 'running' && downloadsStarted) job.image_progress = {
      phase: 'downloading', scanned_posts: 10, total: 12, cached: 4, unavailable: 1,
      to_download: 7, downloaded: 2, failed: 1, reused: 1,
    }
    return route.fulfill({ json: job })
  })
  const entry = page.getByRole('button', { name: '导出朋友圈', exact: true })
  const form = page.locator('form.export-fields')
  await entry.click()
  assert.equal(await form.getByLabel('格式').inputValue(), 'markdown')
  const range = form.getByLabel('时间范围')
  assert.equal(await range.inputValue(), 'all')
  assert.deepEqual(await range.locator('option').allTextContents(), ['全部记录', '最近 12 个月', '最近 6 个月', '最近 1 个月', '自定义'])
  assert.equal(await form.locator('input[type=date]').count(), 0)
  const downloaded = page.waitForEvent('download')
  await form.getByRole('button', { name: '生成导出' }).click()
  await form.getByRole('button', { name: '查看导出任务' }).waitFor()
  await form.getByRole('button', { name: '关闭', exact: true }).click()
  const download = await downloaded
  assert.equal(download.url(), origin + '/api/reader/exports/chat/' + jobs[0].id + '/md?account_ref=' + first.account_ref)
  await download.cancel()
  await entry.click()
  await form.getByLabel('格式').selectOption('html')
  assert.equal(await range.inputValue(), 'all')
  for (const preset of ['year', 'halfyear', 'month']) {
    await range.selectOption(preset)
    assert.equal(await form.locator('input[type=date]').count(), 0)
  }
  await range.selectOption('custom')
  assert.equal(await form.locator('input[type=date]').count(), 2)
  await form.getByLabel('开始日期').fill('2026-11-01')
  await form.getByLabel('结束日期').fill('2026-11-30')
  await form.getByRole('button', { name: '生成导出' }).click()
  await form.getByText('排队中', { exact: true }).waitFor()
  await form.getByText('正在统计需要下载的图片').waitFor()
  await form.getByText('已检查 7 条动态').waitFor()
  const meter = form.getByRole('progressbar', { name: '图片下载进度' })
  assert.equal(await meter.getAttribute('value'), null, '统计中不显示虚构的百分比')
  downloadsStarted = true
  await form.getByText('已下载 2 / 7 张').waitFor()
  await form.getByText('剩余 3 张').waitFor()
  assert.deepEqual(await meter.evaluate(el => [el.value, el.max]), [4, 7])
  await form.getByRole('button', { name: '查看导出任务' }).click()
  const task = page.locator('[data-job="' + jobs[0].id + '"]')
  await task.getByText('已下载 2 / 7 张').waitFor()
  await task.getByText('共 12 张图片 · 已缓存 4 张 · 下载时复用缓存 1 张 · 下载失败 1 张 · 缺少可用地址 1 张').waitFor()
  await task.getByRole('button', { name: '取消导出' }).click()
  await task.getByText('导出已取消').waitFor()
  await task.getByText('未处理 3 张').waitFor()
  await task.getByText('本次 ZIP 已取消生成，已缓存的图片可供下次导出使用。').waitFor()
  assert.equal(await task.getByRole('link', { name: /下载/ }).count(), 0)
  await page.getByRole('link', { name: '下载 Markdown' }).waitFor()
  await page.keyboard.press('Escape')
  jobs.push({ ...jobs[0], id: 'c'.repeat(32), status: 'completed', can_cancel: false, count: 3, total_count: 3, missing_media: 2,
    image_progress: { ...jobs[0].image_progress, phase: 'done', downloaded: 5 } })
  await openMomentTools(page)
  await page.getByRole('button', { name: '导出任务', exact: true }).click()
  await task.getByText('导出已取消').waitFor()
  await page.getByText('有 2 张图片未能收录到 ZIP。').waitFor()
  await page.keyboard.press('Escape')
  assert.equal(await page.getByLabel('跳转日期').isVisible(), false, '关闭任务弹窗后预览工具菜单已收起')
  assert.deepEqual(submissions, [
    { account_ref: first.account_ref, format: 'markdown', range: 'all' },
    { account_ref: first.account_ref, format: 'html', range: 'custom', start: '2026-11-01', end: '2026-11-30' },
  ])
}

async function verify(browser, width) {
  const page = await browser.newPage({ viewport: { width, height: 850 }, timezoneId: 'America/Los_Angeles', reducedMotion: 'reduce' })
  page.setDefaultTimeout(8000)
  let selected = first
  let olderFailed = false
  let fetches = 0
  let farFetches = 0
  let cachedReads = 0
  let coverFetches = 0
  let hasCachedPicture = false
  let mode = 'normal'
  let releasePage
  let lateStarted
  let holdRequest = false
  const late = new Promise(resolve => { lateStarted = resolve })
  const requests = []
  const leakedRequests = []
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    const { pathname } = url
    if (url.origin !== origin) { leakedRequests.push(url.origin); return route.abort() }
    if (pathname.startsWith('/assets/')) return route.fulfill({ path: path.join(dist, 'assets', path.basename(pathname)) })
    if (pathname === '/moments') return route.fulfill({ path: path.join(dist, 'index.html') })
    if (pathname === '/api/reader/local-accounts') return route.fulfill({ json: { selected, items: [first, second] } })
    if (pathname === picture || pathname + url.search === commentAvatar)
      return route.fulfill({ contentType: 'image/svg+xml', body: preview })
    if (pathname === portrait)
      return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="110" height="180"><rect width="110" height="180" fill="#587c69"/></svg>' })
    if (pathname + url.search === fetchCover) { coverFetches++; return route.fulfill({ contentType: 'image/svg+xml', body: preview }) }
    if (pathname + url.search === fetchFar) { farFetches++; return route.fulfill({ contentType: 'image/svg+xml', body: preview }) }
    if (pathname + url.search === cachedPicture) { cachedReads++; return route.fulfill({ contentType: 'image/svg+xml', body: preview }) }
    if (pathname + url.search === fetchPicture) {
      fetches++
      if (fetches === 1) return route.fulfill({ status: 502, body: '' })
      hasCachedPicture = true
      return route.fulfill({ contentType: 'image/svg+xml', body: preview })
    }
    if (pathname === '/api/reader/moments') {
      const ref = url.searchParams.get('account_ref')
      requests.push(ref)
      assert.equal(url.searchParams.get('limit'), String(pageSize))
      if (ref === second.account_ref) return route.fulfill({ json: { items: [{ ...basic, id: 'second-1', text: '另一个账号的动态' }], next_cursor: null } })
      if (holdRequest) {
        lateStarted()
        await new Promise(resolve => { releasePage = resolve })
        return route.fulfill({ json: { items: [{ ...basic, id: 'stale', text: '已经切换的账号' }], next_cursor: null } }).catch(() => undefined)
      }
      if (mode === 'empty') return route.fulfill({ json: { items: [], next_cursor: null } })
      if (mode === 'warn' && !url.searchParams.has('cursor'))
        return route.fulfill({ json: { items: [], warnings: ['本页部分记录无法展示'], next_cursor: 'next' } })
      if (url.searchParams.get('cursor') === 'next') {
        if (!olderFailed) { olderFailed = true; return route.fulfill({ status: 503, json: { detail: '暂时无法读取' } }) }
        return route.fulfill({ json: { items: [{ ...basic, id: 'older', text: '较早的动态', media: [{ kind: 'video' }], likes: ['丁'], interaction_gaps: { comments: 2 } }], next_cursor: null } })
      }
      return route.fulfill({ json: {
        items: timeline(hasCachedPicture),
        next_cursor: null,
      } })
    }
    return route.fulfill({ status: 404, body: '' })
  })
  try {
    await page.goto(origin + '/moments')
    const article = page.locator('article').filter({ hasText: articleTitle })
    const plain = page.locator('article').filter({ hasText: secondTitle })
    const photos = page.locator('article').filter({ hasText: '周末散步留下的照片' })
    const far = page.locator('article').filter({ hasText: '旧相册里的照片' })
    await article.waitFor()
    await verifyMomentExport(page)
    assert.equal(await article.locator('.byline strong').textContent(), '发布者备注')
    assert.equal(await article.locator('.author-avatar img').getAttribute('src'), first.avatar_url)
    if (width < 761) await page.getByRole('button', { name: '页面导航' }).click()
    const entry = page.getByRole('navigation').getByRole('link', { name: '我的朋友圈' })
    assert.equal(await entry.count(), 1)
    if (width < 761) await entry.click()
    const share = article.getByRole('link', { name: new RegExp(articleTitle) })
    assert.equal(await share.count(), 1)
    assert.equal(await share.getAttribute('target'), '_blank')
    assert.equal(await share.getAttribute('href'), 'https://example.org/article')
    const cover = share.locator('.article-cover img')
    await awaitImage(cover)
    assert.equal(coverFetches, 1)
    assert.equal(await article.locator('.post-body > .media-grid').count(), 0)
    assert.equal(await plain.locator('.media-grid, .article-cover img').count(), 0)
    const withoutCover = plain.getByRole('link', { name: new RegExp(secondTitle) })
    assert.equal(await withoutCover.count(), 1)
    const coverBox = await cover.boundingBox()
    const titleBox = await share.locator('.share-title').boundingBox()
    const shareBox = await share.boundingBox()
    assert.ok(coverBox.x + coverBox.width <= titleBox.x + 1, '封面位于文章标题左侧')
    assert.ok(coverBox.width >= 32 && coverBox.width <= 78 && Math.abs(coverBox.width - coverBox.height) < 2, '文章封面保持方形')
    assert.ok(shareBox.width > shareBox.height * 2 && shareBox.height <= 100, '文章只占用一条横向链接卡')
    assert.ok((await withoutCover.boundingBox()).height <= 100)
    const articleTime = article.locator('.post-meta time')
    assert.equal(Date.parse(await articleTime.getAttribute('datetime')), basic.created_at * 1000)
    const source = article.locator('.post-meta').getByText('纸上风景', { exact: false })
    assert.equal(await source.count(), 1)
    const comment = article.locator('.comments li').first()
    assert.match(await comment.textContent(), /丙[\s\S]*丁[\s\S]*周末再聚/)
    const avatar = comment.locator('.comment-avatar img')
    await awaitImage(avatar)
    assert.equal(await avatar.getAttribute('src'), commentAvatar)
    const commentTime = comment.locator('time')
    assert.equal(Date.parse(await commentTime.getAttribute('datetime')), (basic.created_at + 3300) * 1000)
    const commentBody = comment.locator('.comment-text')
    assert.match(await commentBody.textContent(), /回复\s*丁：周末再聚/)
    assert.equal(await commentBody.locator('.reply-to').textContent(), '丁')
    assert.equal(await comment.locator('.comment-media .photo').count(), 1)
    assert.equal(await comment.locator('.comment-header strong').textContent(), '丙')
    assert.ok((await commentBody.boundingBox()).y >= (await comment.locator('.comment-header').boundingBox()).y)
    const likes = article.locator('.likes')
    const names = likes.locator('.like-names')
    assert.equal((await names.innerText()).replace(/^点赞者：\s*/, ''), likeNames.join('、'), '点赞保留每个人的完整姓名和顿号')
    assert.equal(await likes.locator('img, .like-avatar, li').count(), 0, '点赞以姓名横排展示')
    const lines = await names.evaluate(el => {
      const range = document.createRange()
      const bounds = el.getBoundingClientRect()
      const nodes = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      const rects = []
      while (nodes.nextNode()) {
        if (nodes.currentNode.parentElement.closest('.sr-only')) continue
        range.selectNodeContents(nodes.currentNode)
        rects.push(...range.getClientRects())
      }
      return rects.filter(rect => rect.width && rect.height).map(rect => ({
        y: Math.round(rect.top),
        visible: rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1 &&
          rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1,
      }))
    })
    assert.ok(lines.length && lines.every(line => line.visible), '每一行点赞姓名均在可见区域')
    const likeRows = new Set(lines.map(line => line.y))
    assert.ok(likeRows.size < likeNames.length, '多个姓名在同一行横向展示')
    if (width === 390) assert.ok(likeRows.size > 1, '窄屏点赞姓名自然换行')
    if (await far.count()) assert.ok((await far.boundingBox()).y > 3000, '远处图片即使被预挂载也位于视口之外')
    assert.equal(farFetches, 0, '首屏没有预拉整页配图')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await takeScreenshot(page, width, '朋友圈文章与评论')

    await photos.scrollIntoViewIfNeeded()
    const retryPhoto = photos.getByRole('button', { name: /重试|重新加载/ })
    await retryPhoto.waitFor()
    assert.equal(fetches, 1, '近视口自动请求一次，失败后等待用户重试')
    await retryPhoto.click()
    await awaitImage(photos.getByRole('button', { name: '查看第 2 张图片' }).locator('img'))
    assert.equal(fetches, 2)
    assert.equal(farFetches, 0)
    await verifyPhotoGrid(photos, 2)
    await verifyPhotoGrid(page.locator('article').filter({ hasText: '四季的照片' }), 4)
    await photos.getByRole('button', { name: '查看第 2 张图片' }).click()
    await page.getByRole('dialog').waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    await photos.getByRole('button', { name: '查看第 1 张图片' }).click()
    await page.getByRole('dialog').waitFor()
    await page.mouse.click(2, 2)
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    for (const [kind, title] of [['music', '一路看海'], ['video_link', '一段合成短片']]) {
      const card = page.locator('article').filter({ hasText: title })
      const link = card.getByRole('link', { name: new RegExp(title) })
      await link.scrollIntoViewIfNeeded()
      assert.equal(await link.getAttribute('data-kind'), kind)
      await awaitImage(link.locator('.article-cover img'))
      const box = await link.boundingBox()
      assert.ok(box.width > 2 * box.height && box.height <= 100)
      const bg = await link.evaluate(el => getComputedStyle(el).backgroundColor)
      assert.notEqual(bg, 'rgba(0, 0, 0, 0)', '分享单独使用有底色的卡片')
      assert.equal(await card.locator('.post-body > .media-grid').count(), 0)
      if (kind === 'video_link') assert.equal(await link.locator('.cover-play').count(), 1)
      if (kind === 'music') {
        assert.equal(await card.locator('.moment-text .topic').textContent(), '#自驾听歌')
        assert.equal(await card.locator('.moment-text a').getAttribute('href'), 'https://example.org/trip')
      }
    }
    for (const text of ['今天看的视频号', '自己发布的短片']) {
      const card = page.locator('article').filter({ hasText: text })
      await card.scrollIntoViewIfNeeded()
      const tile = card.locator('.video-tile')
      await awaitImage(tile.locator('img'))
      assert.equal(await tile.locator('.poster-play').count(), 1)
      assert.equal(await tile.locator('video[controls]').count(), 0, '只有封面的记录不展示可播放控件')
      if (text === '今天看的视频号') {
        const box = await tile.boundingBox()
        assert.ok(box.height > box.width, '视频号显示竖向封面')
        assert.match(await card.locator('.post-meta .share-source').textContent(), /合成频道/)
      }
    }
    const beforeReload = fetches
    await page.reload()
    await photos.scrollIntoViewIfNeeded()
    const cached = photos.getByRole('button', { name: '查看第 2 张图片' }).locator('img')
    await awaitImage(cached)
    assert.equal(await cached.getAttribute('src'), cachedPicture)
    assert.ok(cachedReads > 0 && fetches === beforeReload, '页面重新打开后优先读取同账号本地缓存')
    // Move the scrollbar straight to its end while older media rows are still unmeasured.
    await page.locator(viewport).evaluate(el => { el.scrollTop = el.scrollHeight })
    await page.waitForFunction(selector => {
      const el = document.querySelector(selector)
      const last = el?.querySelector('[data-post-id="far"]')
      return last && last.getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom + 2 &&
        el.scrollHeight - el.scrollTop - el.clientHeight <= 2
    }, viewport).catch(async cause => {
      const state = await page.locator(viewport).evaluate(el => ({
        scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, bottom: el.getBoundingClientRect().bottom,
        lastBottom: el.querySelector('[data-post-id="far"]')?.getBoundingClientRect().bottom,
      }))
      throw Error('拖动到底后的位置 ' + JSON.stringify(state), { cause })
    })
    await awaitImage(far.locator('.media-grid .photo img')).catch(async cause => {
      throw Error('远处图片请求次数 ' + farFetches + '，视口 ' + JSON.stringify(await page.locator(viewport).evaluate(measure)) +
        '，已挂载目标数 ' + await far.count(), { cause })
    })
    assert.equal(farFetches, 1, '滚到旧动态时才加载远处图片')
    await takeScreenshot(page, width, '朋友圈配图')
    mode = 'warn'
    await page.getByRole('button', { name: '刷新动态' }).click()
    await page.getByRole('heading', { name: '暂未读到可展示的动态' }).waitFor()
    await page.getByText('本页部分记录无法展示').waitFor()
    await page.getByRole('button', { name: '加载更早的动态' }).click()
    await page.getByRole('heading', { name: '更早的动态读取失败' }).waitFor()
    await page.getByRole('button', { name: '重试', exact: true }).click()
    await page.getByText('较早的动态').waitFor()
    assert.equal(await page.locator('article').count(), 1)
    assert.equal(await page.getByText('1 个视频 · 本机暂无可预览文件').count(), 1)
    assert.equal(await page.getByText('有 2 条评论缺少本地明细').count(), 1)
    assert.equal(await page.getByText(/个赞缺少本地明细/).count(), 0)
    assert.equal(await page.getByText('本机记录未包含完整的点赞与评论').count(), 0)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    mode = 'empty'
    await page.getByRole('button', { name: '刷新动态' }).click()
    await page.getByRole('heading', { name: '本机暂无本人发布的动态' }).waitFor()
    holdRequest = true
    await page.getByRole('button', { name: '刷新动态' }).click()
    await late
    selected = second
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await page.getByText('另一个账号的动态').waitFor()
    releasePage()
    assert.equal(await page.getByText('已经切换的账号').count(), 0)
    selected = null
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await page.getByRole('link', { name: '前往账号与读取' }).waitFor()
    assert.equal(await page.locator('article').count(), 0)
    assert.ok(requests.includes(first.account_ref) && requests.includes(second.account_ref))
    assert.deepEqual(errors, [])
    assert.deepEqual(leakedRequests, [])
    console.log('PASS', width + 'px', '横向文章卡', Math.round(shareBox.width) + '×' + Math.round(shareBox.height), '封面、来源、评论、按需加载与缓存、重试、分页及账号切换')
  } finally { if (releasePage) releasePage(); await page.close() }
}

function publishedDay(timestamp) {
  return new Date((timestamp + 8 * 3600) * 1000).toISOString().slice(0, 10)
}

// Distances compare calendar labels at midnight, independently of the browser's time zone.
function nearestDayIndex(posts, date) {
  const target = Date.parse(date)
  let closest = -1
  let distance = Infinity
  let chosenDay = ''
  for (const [index, post] of posts.entries()) {
    const day = publishedDay(post.created_at)
    const gap = Math.abs(Date.parse(day) - target)
    if (gap < distance || (gap === distance && day < chosenDay)) {
      closest = index
      distance = gap
      chosenDay = day
    }
  }
  return closest
}

async function verifyTimeline(browser, width) {
  const page = await browser.newPage({ viewport: { width, height: 850 }, timezoneId: 'America/Los_Angeles', reducedMotion: 'reduce' })
  const list = page.locator(viewport)
  const picker = page.locator('#moments-date')
  page.setDefaultTimeout(8000)
  const newest = Date.parse('2026-12-01T00:15:00+08:00') / 1000
  const items = Array.from({ length: 620 }, (_, i) => ({
    ...basic, id: 'day-' + i, created_at: newest - i * 4 * 86400,
    text: '阅读记录 ' + i + (i % 5 === 0 ? '\n读完一章。\n周末继续。' : ''),
  }))
  // The earliest calendar day has two posts. Its most recent post starts the page.
  items[619].created_at = items[618].created_at - 14 * 60
  let emptyAccount = false
  let releaseOlder
  const gate = new Promise(resolve => { releaseOlder = resolve })
  const slowDate = publishedDay(items[260].created_at)
  let releaseDate
  const dateGate = new Promise(resolve => { releaseDate = resolve })
  let recordSlowRequest
  const slowRequest = new Promise(resolve => { recordSlowRequest = resolve })
  let failOnce = true
  let prefetchAt
  const calls = []
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    if (url.pathname.startsWith('/assets/')) return route.fulfill({ path: path.join(dist, 'assets', path.basename(url.pathname)) })
    if (url.pathname === '/moments') return route.fulfill({ path: path.join(dist, 'index.html') })
    if (url.pathname === '/api/reader/local-accounts') return route.fulfill({ json: { selected: first, items: [first] } })
    if (url.pathname !== '/api/reader/moments') return route.abort()
    const date = url.searchParams.get('date')
    const cursor = url.searchParams.get('cursor')
    const limit = Number(url.searchParams.get('limit'))
    assert.equal(url.searchParams.get('account_ref'), first.account_ref)
    assert.equal(limit, pageSize)
    const available = emptyAccount ? [] : items
    const start = cursor ? Number(cursor.slice('cursor-'.length)) : date ? nearestDayIndex(available, date) : 0
    calls.push({ date, cursor })
    if (date === slowDate) {
      recordSlowRequest()
      await dateGate
      return route.fulfill({ json: { items: [items[260]], next_cursor: null } }).catch(() => undefined)
    }
    if (cursor === 'cursor-200') { prefetchAt = await list.evaluate(measure); await gate }
    if (cursor === 'cursor-400' && failOnce) {
      failOnce = false
      return route.fulfill({ status: 503, json: { detail: '暂时无法读取' } })
    }
    const next = start + limit
    return route.fulfill({ json: {
      items: start < 0 ? [] : available.slice(start, next), next_cursor: start >= 0 && next < available.length ? 'cursor-' + next : null,
    } })
  })
  const counts = []
  const firstCard = id => list.locator('article[data-post-id="' + id + '"]')
  const nextPage = cursor => page.waitForResponse(res => {
    const url = new URL(res.url())
    return url.pathname === '/api/reader/moments' && url.searchParams.get('cursor') === cursor
  })
  async function checkMounted() {
    await painted(page)
    const { mounted } = await list.evaluate(measure)
    assert.ok(mounted > 0 && mounted < 70, '只挂载视口及附近的动态，实际 ' + mounted)
    counts.push(mounted)
  }
  async function pickDate(date) {
    await openMomentTools(page)
    await picker.fill(date)
    await picker.waitFor({ state: 'hidden' })
  }
  async function jump(date, expected) {
    const before = calls.length
    await pickDate(date)
    const card = firstCard(items[expected].id)
    await card.waitFor()
    await painted(page)
    assert.deepEqual(calls.slice(before), [{ date, cursor: null }], '通过北京时间定位接口直接跳转')
    assert.equal((await list.evaluate(measure)).first, 0, '跳转后首条动态确实位于视口')
    assert.equal(await card.getAttribute('data-post-index'), '0')
    assert.equal(Date.parse(await card.locator('.post-meta time').getAttribute('datetime')), items[expected].created_at * 1000)
    const actual = publishedDay(items[expected].created_at)
    const text = date === actual ? '已定位到 ' + actual + '。' : '该日没有动态，已跳至 ' + actual + '。'
    await page.getByRole('status').filter({ hasText: text }).waitFor()
    assert.equal(await picker.inputValue(), date, '日期框保留实际所选日期')
  }
  try {
    await page.goto(origin + '/moments')
    await firstCard(items[0].id).waitFor()
    await checkMounted()
    await verifyMomentToolbar(page)
    assert.deepEqual(calls, [{ date: null, cursor: null }])

    const reading = await scrollLastVisible(page, 80)
    const anchor = firstCard(items[reading.first].id)
    const y = (await anchor.boundingBox()).y
    // A measured, mounted card above the viewport expands after the reader has scrolled past it.
    await firstCard(items[reading.first - 1].id).evaluate(el => { el.style.paddingBottom = '128px' })
    await painted(page)
    await painted(page)
    assert.ok(Math.abs((await anchor.boundingBox()).y - y) < 2, '视口上方行高改变时，正在阅读的动态保持原位')
    await page.setViewportSize({ width: width < 500 ? 345 : 860, height: 850 })
    await painted(page)
    await page.setViewportSize({ width, height: 850 })
    await painted(page)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    // Keep the scroll boundary stationary while verifying its exact threshold.
    // Late measurements otherwise can move the 150th post into and back out
    // of view between the wheel input and the browser's network event.
    const stableBoundary = await page.addStyleTag({ content: '.moments-viewport article[data-post-index] { block-size:180px; }' })
    calls.length = 0
    await Promise.all([
      nextPage(null),
      page.getByRole('button', { name: '刷新动态' }).click(),
    ])
    await firstCard(items[0].id).waitFor()
    await painted(page)
    const positionAt = async index => {
      await list.evaluate((el, index) => {
        const rowHeight = el.querySelector('article').getBoundingClientRect().height
        el.scrollTop = index * rowHeight - el.clientHeight + 8
      }, index)
      await painted(page)
      assert.equal((await list.evaluate(measure)).last, index)
    }
    await positionAt(148)
    assert.equal(calls.length, 1, '剩 51 条时不请求下一页，即使 overscan 已挂载更多行。实际触发时 ' + JSON.stringify(prefetchAt))
    const pending = page.waitForRequest(req => new URL(req.url()).searchParams.get('cursor') === 'cursor-200')
    await positionAt(149)
    await pending
    await scrollLastVisible(page, 155)
    assert.equal(calls.length, 2, '同一游标请求未完成时，继续滚动也只请求一次')
    const secondResponse = nextPage('cursor-200')
    releaseOlder()
    await secondResponse
    await checkMounted()
    assert.equal((await list.evaluate(measure)).last, 155, '续页后保留当前阅读位置')
    await stableBoundary.evaluate(style => style.remove())
    await painted(page)

    const failed = nextPage('cursor-400')
    await scrollLastVisible(page, 349)
    assert.equal((await failed).status(), 503)
    const error = page.getByRole('alert').filter({ has: page.getByRole('heading', { name: '更早的动态读取失败' }) })
    await error.waitFor()
    assert.equal(calls.length, 3, '失败后等待明确重试')
    assert.ok(await list.locator('article').count() > 0, '续页失败后已读动态仍在')
    const recovered = nextPage('cursor-400')
    await error.getByRole('button', { name: '重试' }).click()
    assert.equal((await recovered).status(), 200)
    await checkMounted()
    assert.equal(calls.length, 4)

    const onDay = publishedDay(items[225].created_at)
    await jump(onDay, 225)
    // One day after index 276 its earlier day is nearer. Halfway between 277/278, take 278.
    await jump(publishedDay(items[276].created_at + 86400), 276)
    await jump(publishedDay(items[278].created_at + 2 * 86400), 278)
    await pickDate(slowDate)
    await slowRequest
    // Index 281 is one calendar day AFTER the choice; the other candidate is three days earlier.
    const dayBeforePost = publishedDay(items[281].created_at - 86400)
    await jump(dayBeforePost, 281)
    releaseDate()
    await painted(page)
    assert.equal(await firstCard(items[260].id).count(), 0, '上次定位请求不会把当前浏览日期覆盖')
    assert.equal(await picker.inputValue(), dayBeforePost)
    const continuation = nextPage('cursor-481')
    await scrollLastVisible(page, 149)
    assert.equal((await continuation).status(), 200)
    assert.deepEqual(calls.at(-1), { date: null, cursor: 'cursor-481' }, '从定位页沿新游标继续读取')
    await scrollLastVisible(page, 201)
    await firstCard(items[281 + 201].id).waitFor()
    await checkMounted()
    await jump('2001-06-06', 618)
    await firstCard(items[619].id).waitFor()
    await jump('2099-12-31', 0)
    await openMomentTools(page)
    await page.getByRole('button', { name: '返回最新' }).click()
    await firstCard(items[0].id).waitFor()
    await picker.waitFor({ state: 'hidden' })
    assert.equal(await picker.inputValue(), '')
    assert.equal(await page.locator('.date-result').count(), 0)
    assert.deepEqual(calls.at(-1), { cursor: null, date: null })
    assert.equal((await list.evaluate(measure)).first, 0)
    await painted(page)
    const fromScrollbar = nextPage('cursor-200')
    await list.evaluate(el => { el.scrollTop = el.scrollHeight })
    const appended = await fromScrollbar.catch(async cause => {
      throw Error('直接拖到底的可见范围 ' + JSON.stringify(await list.evaluate(measure)) + '；最近请求 ' +
        JSON.stringify(calls.slice(-2)), { cause })
    })
    assert.equal(appended.status(), 200, '直接拖到列表底部也会读取下一页')
    await painted(page)
    const afterDrag = await list.evaluate(measure)
    assert.ok(afterDrag.last >= 149 && afterDrag.last < 220, '直接拖到底触发续读后，位置仍在原来阅读的这一页')
    emptyAccount = true
    await pickDate('2001-06-06')
    await page.getByRole('heading', { name: '本机暂无可按日期定位的动态' }).waitFor()
    assert.equal(await list.count(), 0)
    assert.equal(await page.locator('.date-result').count(), 0, '真正空账号没有虚构落点日期')
    assert.deepEqual(errors, [])
    console.log('PASS', width + 'px', '虚拟节点', counts.join('/'), '每页 200、剩 51/50 边界、游标去重与失败重试、北京时间定位及续读')
  } finally { releaseOlder(); releaseDate(); await page.close() }
}

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE, headless: true })
  try {
    for (const width of [1366, 390]) await verifyTimeline(browser, width)
    for (const width of [1366, 390]) await verify(browser, width)
  } finally { await browser.close() }
}
run().catch(error => { console.error(error); process.exitCode = 1 })
