// Starts one real export per format for the single local group supplied by the operator.
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs/promises')
const { spawnSync } = require('node:child_process')
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core')
const origin = 'http://127.0.0.1:' + (process.env.LOCAL_WORKSPACE_PORT || '8133')
const group = process.env.LOCAL_GROUP_ID
const formats = process.argv.includes('--html-only') ? ['html'] : ['txt', 'html']
let stage = '准备导出'

async function verifyZip(file, browser) {
  const check = [
    'from html.parser import HTMLParser',
    'from pathlib import PurePosixPath',
    'from urllib.parse import unquote',
    'from zipfile import ZipFile',
    'import sys',
    'class Links(HTMLParser):',
    '    def __init__(self): super().__init__(); self.local = set()',
    '    def handle_starttag(self, tag, attrs):',
    '        for key, value in attrs:',
    '            if key in ("src","href") and value and value.startswith("resource/"): self.local.add(unquote(value))',
    'with ZipFile(sys.argv[1]) as archive:',
    '    names = set(archive.namelist())',
    '    assert "index.html" in names and archive.testzip() is None',
    '    assert not any(PurePosixPath(name).is_absolute() or ".." in PurePosixPath(name).parts for name in names)',
    '    html = Links(); html.feed(archive.read("index.html").decode("utf-8"))',
    '    assert html.local <= names',
    '    sys.stdout.buffer.write(archive.read("index.html"))',
  ].join('\n')
  const result = spawnSync(process.env.PYTHON_EXECUTABLE || 'python', ['-X', 'utf8', '-c', check, file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  assert.equal(result.status, 0)
  const offline = await browser.newContext({ offline: true })
  try {
    const page = await offline.newPage()
    await page.setContent(result.stdout, { waitUntil: 'domcontentloaded' })
    const measure = () => page.evaluate(() => {
      const outgoing = document.querySelector('article.outgoing .bubble')
      const incoming = document.querySelector('article.incoming .bubble')
      return {
        green: outgoing && getComputedStyle(outgoing).backgroundColor,
        own: outgoing?.getBoundingClientRect().right, other: incoming?.getBoundingClientRect().left,
        width: document.documentElement.clientWidth, full: document.documentElement.scrollWidth,
        mediaInBubble: document.querySelectorAll('.bubble .media-preview').length,
      }
    })
    for (const width of [1366, 390]) {
      await page.setViewportSize({ width, height: 800 })
      const layout = await measure()
      assert.ok(layout.full <= layout.width + 1)
      if (layout.green) assert.ok(/^rgb\(/.test(layout.green) && Number(layout.green.match(/\d+/g)[1]) > Number(layout.green.match(/\d+/g)[0]))
      if (layout.other !== undefined && layout.own !== undefined) assert.ok(layout.own > width / 2 && layout.other < width / 2)
      if (process.env.LOCAL_HTML_CONTACT) assert.ok(layout.green && layout.other !== undefined)
      assert.equal(layout.mediaInBubble, 0)
    }
    console.log('PASS 实际 ZIP 完整性、资源引用，及离线页面的桌面和手机布局')
  } finally { await offline.close() }
}

async function run() {
  assert.ok(group?.endsWith('@chatroom') && process.argv.includes('--submit'), '请指定 LOCAL_GROUP_ID 并显式传入 --submit')
  const location = await fetch(origin + '/api/workspace/location', { signal: AbortSignal.timeout(10000) })
  assert.ok(location.ok && !location.headers.has('x-fixture-only'))
  assert.equal(path.resolve((await location.json()).repository_path), path.resolve(__dirname, '../../..'))
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE, headless: true })
  try {
    const context = await browser.newContext({ locale: 'zh-CN', acceptDownloads: true })
    const submissions = []
    let target = group
    await context.route(/^https?:/, route => {
      const req = route.request()
      const url = new URL(req.url())
      if (url.origin !== origin) return route.abort()
      if (['GET', 'HEAD'].includes(req.method())) return route.continue()
      if (req.method() === 'POST' && url.pathname === '/api/reader/exports/chat') {
        const body = req.postDataJSON()
        if (body.session_id === target && body.range === 'day' && body.format === formats[submissions.length]) {
          submissions.push(body.format)
          return route.continue()
        }
      }
      return route.abort()
    })
    const page = await context.newPage()
    page.setDefaultTimeout(60000)
    await page.goto(origin + '/history?' + new URLSearchParams({ session: group, kind: 'group' }))
    const downloads = []
    page.on('download', d => downloads.push(d))
    const more = page.getByLabel('更多会话操作')
    for (const format of formats) {
      if (format === 'html' && process.env.LOCAL_HTML_CONTACT) {
        const name = process.env.LOCAL_HTML_CONTACT
        const search = new URLSearchParams({ kind: 'private', q: '', offset: '0' })
        const response = await context.request.get(origin + '/api/reader/history/conversations?' + search)
        let matches = (await response.json()).items.filter(item => item.kind === 'private' && item.name === name)
        if (!matches.length) {
          search.set('q', name)
          const result = await context.request.get(origin + '/api/reader/history/conversations?' + search, { timeout: 90000 })
          matches = (await result.json()).items.filter(item => item.kind === 'private' && item.name === name)
        }
        assert.equal(matches.length, 1)
        target = matches[0].id
        await page.goto(origin + '/history?' + new URLSearchParams({ session: target, kind: 'private' }))
        stage = '核对聊天页真实收发方向'
        const own = page.locator('.message-row.outgoing:not(.notice) .bubble:not(.link-card)').first()
        const other = page.locator('.message-row:not(.outgoing):not(.notice) .bubble:not(.link-card)').first()
        await Promise.all([own.waitFor(), other.waitFor()])
        assert.equal(await own.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(149, 236, 105)')
        assert.equal(await other.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(255, 255, 255)')
        assert.ok((await own.boundingBox()).x > (await other.boundingBox()).x)
        console.log('PASS 真实聊天页本人绿底靠右、对方白底靠左')
      }
      stage = '在聊天页发起 ' + format
      await more.click()
      await page.getByRole('button', { name: '导出聊天记录', exact: true }).click()
      const dialog = page.locator('form.export-fields')
      await dialog.getByLabel('格式').selectOption(format)
      const response = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/reader/exports/chat')
      await dialog.getByRole('button', { name: '生成导出' }).click()
      const submitted = await response
      assert.equal(submitted.status(), 202)
      const job = await submitted.json()
      console.log('已入队', format, job.id)
      stage = '关闭弹窗后的自动下载 ' + format
      const finished = page.waitForEvent('download', { timeout: 600000 })
      await dialog.getByRole('button', { name: '关闭', exact: true }).last().click()
      const download = await finished
      try {
        const file = await download.path()
        assert.ok(file && (await fs.stat(file)).size > 0)
        const suffix = format === 'html' ? '.zip' : '.txt'
        const name = download.suggestedFilename()
        assert.ok(name.endsWith(suffix) && !name.startsWith('wechat-chat') && /共\d+条/.test(name))
        if (format === 'html') await verifyZip(file, browser)
      } finally { await download.delete() }
      stage = '从右上角查询已完成的任务'
      await more.click()
      await page.getByRole('button', { name: '导出任务', exact: true }).click()
      const settled = page.locator('[data-job="' + job.id + '"]')
      await settled.getByRole('link', { name: /下载/ }).waitFor()
      await page.keyboard.press('Escape')
      console.log('PASS', format, '自动下载；右上角任务列表可重下')
    }
    assert.deepEqual(submissions, formats)
    assert.equal(downloads.length, formats.length)
  } finally { await browser.close() }
}
run().catch(error => { console.error('未通过：' + stage + '（' + error.name + '）'); process.exitCode = 1 })
