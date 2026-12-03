// Exercise the real export and ZIP writer with synthetic records in Chromium.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { fileURLToPath, pathToFileURL } = require('node:url')
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core')

const ROOT = path.resolve(__dirname, '../../..')
const LITERAL = '</script><b id="unexpected-rich-node">原始文本</b>'
const GENERATE = `
from datetime import datetime, timedelta
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from zipfile import ZipFile
import sys

from PIL import Image
from server.chat_transcript import BEIJING
from server.workspace_exports import _write_html_zip, write_chat_export

root = Path(sys.argv[1])
literal = sys.argv[2]
session = 'synthetic@chatroom'
start = datetime(2025, 3, 1, tzinfo=BEIJING)
sample = BytesIO()
Image.new('RGB', (96, 36), '#849ca2').save(sample, 'PNG')

def message(identity, offset, text, native=1):
    return dict(messageId=identity, timestampMs=int((start + offset).timestamp()) * 1000,
                type_code=native, kind='text' if native == 1 else 'other',
                sender={'username': 'author'}, text=text)

rows = [message(f'row-{index:04d}', timedelta(seconds=index * 4), f'练习消息 {index}') for index in range(1_100)]
rows += [message('late-image', timedelta(days=3), '', native=3),
         message('literal', timedelta(days=3, seconds=1), literal)]
rows += [message(f'long-{index:04d}', timedelta(days=4, seconds=index), f'正文 {index} ' + '长' * 2_700)
         for index in range(260)]
rows.append(message('latest', timedelta(days=31), '四月的最新消息'))

def generate(name, messages):
    folder = root / (name + '-source')
    folder.mkdir()
    def read_rows(_, *, start_seconds, end_seconds, batch_size, on_total, **options):
        on_total(len(messages))
        yield from messages
    source = SimpleNamespace(account='author', iter_messages_in_range=read_rows)
    request = SimpleNamespace(session_id=session, format='html')
    result = write_chat_export(source, request, (None, None, '合成范围'), folder,
                               title='聊天导出浏览器测试', local_data=root,
                               on_total=lambda _: None, notify=lambda *_: None, check_account=lambda: None,
                               image_keys=lambda _: {})
    assert result == ('index.html', len(messages), 0), result
    zip_path = root / (name + '.zip')
    _write_html_zip(folder, zip_path)
    with ZipFile(zip_path) as archive:
        assert archive.testzip() is None
        assert set(entry for entry in archive.namelist() if entry.endswith('.html')) == (
            {'index.html'} if name == 'small' else
            {'index.html', 'chat-2025-03-001.html', 'chat-2025-03-002.html', 'chat-2025-04-001.html'}
        ), archive.namelist()
        archive.extractall(root / name)

with patch('server.workspace_export_media.read_message_image',
           return_value=SimpleNamespace(data=sample.getvalue(), media_type='image/png')):
    generate('large', rows)
    generate('small', [message('single', timedelta(), '小导出'), message('literal', timedelta(seconds=5), literal)])
`

function address(root, name, file = 'index.html') {
  return pathToFileURL(path.join(root, name, file)).href
}

async function jump(page, date, expectedDay) {
  await page.getByLabel('跳至日期', { exact: true }).fill(date)
  await page.getByRole('button', { name: '跳转', exact: true }).click()
  await page.waitForURL(url => url.hash === '#day-' + expectedDay)
  const positioned = page.waitForFunction(day => {
    const marker = document.getElementById('day-' + day)
    const headerBottom = document.querySelector('.chat-title')?.getBoundingClientRect().bottom ?? 0
    const markerTop = marker?.getBoundingClientRect().top
    return markerTop != null && markerTop >= headerBottom - 1 && markerTop < headerBottom + 160
  }, expectedDay)
  await positioned.catch(async error => {
    const location = await page.evaluate(day => ({
      marker: document.getElementById('day-' + day)?.getBoundingClientRect().top,
      header: document.querySelector('.chat-title')?.getBoundingClientRect().bottom,
      first: document.querySelector('#chat-virtual article')?.id,
      scroll: window.scrollY,
    }), expectedDay)
    throw new Error(`Date ${expectedDay} is misplaced at ${JSON.stringify(location)}`, { cause: error })
  })
}

async function assertRows(page, cap) {
  const count = await page.locator('#chat-virtual article').count()
  assert.ok(count > 0 && count <= cap, `expected at most ${cap} mounted messages, got ${count}`)
  return count
}

async function exerciseLarge(page, root, width) {
  await page.setViewportSize({ width, height: 800 })
  await page.goto(address(root, 'large'))
  assert.equal(await page.locator('#chat-virtual article').count(), 0)
  await jump(page, '2025-03-01', '2025-03-01')
  const first = address(root, 'large', 'chat-2025-03-001.html')
  assert.equal(new URL(page.url()).pathname, new URL(first).pathname)
  const configuration = JSON.parse(await page.locator('#chat-export-config').textContent())
  assert.equal(configuration.visibleMessages, 500)
  const rowCount = await page.locator('#chat-page-data').evaluate(data => JSON.parse(data.textContent).rows.length)
  assert.ok(rowCount > 1_100)
  const mounted = [await assertRows(page, 500)]

  // The target day starts after every short row, far beyond the initial viewport.
  assert.equal(await page.locator('[id="late-image"]').count(), 0)
  await page.evaluate(() => window.scrollBy(0, innerHeight * 6))
  await page.locator('[id="row-0000"]').waitFor({ state: 'detached' })
  mounted.push(await assertRows(page, 500))
  await jump(page, '2025-03-03', '2025-03-04')
  await page.locator('[id="late-image"]').waitFor({ state: 'visible' })
  mounted.push(await assertRows(page, 500))
  assert.equal(await page.locator('[id="row-0000"]').count(), 0)
  await page.getByText(LITERAL, { exact: true }).waitFor()
  assert.equal(await page.locator('#unexpected-rich-node').count(), 0)

  const picture = page.locator('[id="late-image"] .media-preview')
  const dialog = page.getByRole('dialog', { name: '图片预览' })
  await picture.click()
  await dialog.locator('img').evaluate(image => image.decode())
  assert.equal(await dialog.locator('img').evaluate(image => image.naturalWidth), 96)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(await picture.evaluate(el => el === document.activeElement), true)

  await Promise.all([
    page.waitForURL(url => url.pathname.endsWith('/chat-2025-03-002.html')),
    page.getByRole('link', { name: '下一页', exact: true }).first().click(),
  ])
  await Promise.all([
    page.waitForURL(url => url.pathname.endsWith('/chat-2025-03-001.html')),
    page.getByRole('link', { name: '上一页', exact: true }).first().click(),
  ])
  const lastId = await page.locator('#chat-page-data').evaluate(data => JSON.parse(data.textContent).rows.at(-1).match(/<article id="([^"]+)"/)[1])
  await page.goto(first + '#latest')
  await page.waitForFunction(id => !!document.getElementById(id) &&
    window.scrollY + innerHeight >= document.documentElement.scrollHeight - 2, lastId)
  await page.goto(address(root, 'large'))
  await Promise.all([
    page.waitForURL(url => url.pathname.endsWith('/chat-2025-04-001.html') && url.hash === '#latest'),
    page.getByRole('link', { name: '打开最新消息', exact: true }).click(),
  ])
  await page.getByText('四月的最新消息', { exact: true }).waitFor()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
  console.log(`PASS ${width}px offline monthly and UTF-8 pagination with ${mounted.join('/')} of ${rowCount} messages mounted`)
}

async function run() {
  const tempDirectory = await fs.realpath(os.tmpdir())
  const root = await fs.mkdtemp(path.join(tempDirectory, 'wechat-offline-virtual-'))
  assert.equal(path.dirname(await fs.realpath(root)), tempDirectory)
  try {
    const python = process.env.PYTHON_EXECUTABLE || path.join(ROOT, '.venv', 'Scripts', 'python.exe')
    execFileSync(python, ['-X', 'utf8', '-c', GENERATE, root, LITERAL], { cwd: ROOT })
    const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE })
    try {
      const page = await browser.newPage({ offline: true })
      page.setDefaultTimeout(10_000)
      const errors = []
      page.on('pageerror', error => errors.push(error.message))
      for (const width of [1366, 390]) await exerciseLarge(page, root, width)

      await page.goto(address(root, 'small'))
      await page.getByText('小导出', { exact: true }).waitFor()
      await page.getByText(LITERAL, { exact: true }).waitFor()
      assert.equal(await page.locator('#chat-virtual article').count(), 2)
      assert.equal(await page.locator('#unexpected-rich-node').count(), 0)

      const first = address(root, 'large', 'chat-2025-03-001.html')
      const original = await fs.readFile(fileURLToPath(first), 'utf8')
      const limited = original.replace(/("visibleMessages"\s*:\s*)500\b/, (_, key) => key + '7')
      assert.notEqual(limited, original)
      await fs.writeFile(path.join(root, 'large', 'configured.html'), limited)
      await page.goto(address(root, 'large', 'configured.html'))
      await page.locator('[id="row-0000"]').waitFor({ state: 'visible' })
      assert.equal(JSON.parse(await page.locator('#chat-export-config').textContent()).visibleMessages, 7)
      await assertRows(page, 7)
      await jump(page, '2025-03-04', '2025-03-04')
      await assertRows(page, 7)
      assert.deepEqual(errors, [])
      console.log('PASS JSON-configured window cap, literal markup, and single-page offline archive')
    } finally { await browser.close() }
  } finally { await fs.rm(root, { recursive: true, force: true }) }
}

run().catch(error => { console.error(error); process.exitCode = 1 })
