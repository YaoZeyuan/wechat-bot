// Validate the generated offline page in Chromium using only synthetic local files.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core')

const ROOT = path.resolve(__dirname, '../../..')
const URL = 'https://example.test/article?source=shared-link&context=' + 'long'.repeat(30)
const GENERATE = `
from datetime import datetime
from io import StringIO
from pathlib import Path
from types import SimpleNamespace
import sys
from PIL import Image
from server.chat_transcript import BEIJING
from server.text_emojis import copy_text_emoji_assets
from server.workspace_export_pages import OfflineHtmlPages
from server.workspace_exports import _render_html_row, _write_archive_catalog, _write_virtual_page

folder = Path(sys.argv[1])
image_path = "resource/img/preview.png"
(folder / image_path).parent.mkdir(parents=True)
Image.new("RGB", (720, 380), "#849ca2").save(folder / image_path)
icons = folder / "private" / "text-emojis"
icons.mkdir(parents=True)
Image.new("RGBA", (48, 48), "#ebad51").save(icons / "捂脸.png")
text_emojis = copy_text_emoji_assets(folder, icons.parent)
source = SimpleNamespace(account="author")
attachment = "项目资料.txt"
link = {"url": sys.argv[2], "title": "一条需要核对网页卡片布局的长标题",
        "description": "", "source": "这是一段需要在来源栏内截断的很长发布机构名称"}
records = [
    (1, {"type_code": 3, "kind": "other"}, (image_path, 20, "image")),
    (1, {"type_code": 49, "kind": "link", "link": link}, (None, 0, "")),
    (1, {"type_code": 49, "kind": "link", "link": dict(link, description="摘要")},
        (image_path, 20, "image")),
    (1, {"type_code": 49, "kind": "contact_card", "message_label": "视频号名片",
         "profile_card": {"name": "测试视频号" * 12, "subtitle": "视频创作者", "verified": True}}, (None, 0, "")),
    (1, {"type_code": 49, "kind": "contact_card", "message_label": "视频号名片",
         "profile_card": {"name": "未认证视频号"}}, (None, 0, "")),
    (1, {"type_code": 49, "kind": "other", "file_name": attachment}, (None, 0, "")),
    (1, {"text": "开头[捂脸]结尾[未映射]"}, (None, 0, "")),
]
records.extend((day, {"text": "定位消息 " + str(i)}, (None, 0, ""))
               for day in (1, 4, 8) for i in range(20))
pages = OfflineHtmlPages(folder, title="聊天导出合成样本", scope="测试",
                         write_page=_write_virtual_page, write_catalog=_write_archive_catalog)
for i, (day, fields, media) in enumerate(records):
    time = datetime(2025, 3, day, 10, i, tzinfo=BEIJING) if i < 60 else datetime(2025, 3, day, 11, tzinfo=BEIJING)
    row = dict(messageId=str(i), timestampMs=int(time.timestamp()) * 1000, type_code=1,
               kind="text", sender={"username": "author"}, text="") | fields
    def render(previous):
        fragment = StringIO()
        _render_html_row(fragment, row, media, source=source, folder=folder, avatars={},
                         group=False, previous_stamp=previous, text_emojis=text_emojis)
        return fragment.getvalue()
    pages.append(time, render)
pages.finish()
`

async function run() {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'wechat-offline-export-'))
  try {
    const python = process.env.PYTHON_EXECUTABLE || path.join(ROOT, '.venv', 'Scripts', 'python.exe')
    execFileSync(python, ['-X', 'utf8', '-c', GENERATE, folder, URL], { cwd: ROOT })
    const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE })
    try {
      const page = await browser.newPage({ offline: true })
      const errors = []
      page.on('pageerror', error => errors.push(error.message))
      for (const width of [1366, 390]) {
        await page.setViewportSize({ width, height: 800 })
        const address = pathToFileURL(path.join(folder, 'index.html')).href
        await page.goto(address)
        const picture = page.locator('button.media-preview')
        const dialog = page.getByRole('dialog', { name: '图片预览' })
        await picture.click()
        await dialog.locator('img').evaluate(image => image.decode())
        assert.equal(page.url(), address)
        await dialog.locator('img').click()
        assert.ok(await dialog.isVisible())
        await page.mouse.click(4, 400)
        await dialog.waitFor({ state: 'hidden' })
        assert.ok(await picture.evaluate(button => button === document.activeElement))
        await picture.press('Enter')
        await dialog.waitFor()
        await page.keyboard.press('Escape')
        await dialog.waitFor({ state: 'hidden' })

        const input = page.getByLabel('跳至日期', { exact: true })
        const jump = page.getByRole('button', { name: '跳转', exact: true })
        for (const [value, selected] of [['2025-03-04', '2025-03-04'], ['2025-03-02', '2025-03-04']]) {
          await input.fill(value)
          await jump.click()
          assert.equal(await page.evaluate(() => document.activeElement.id), 'day-' + selected)
          assert.match(await page.locator('#chat-jump-result').textContent(), new RegExp(selected))
          const marker = await page.locator('#day-' + selected).boundingBox()
          const header = await page.locator('.chat-title').boundingBox()
          assert.ok(marker.y >= header.y + header.height - 1 && marker.y < 200)
        }
        await input.fill('2025-03-01')
        await jump.click()

        const cards = page.locator('.link-card')
        assert.equal(await cards.count(), 2)
        for (const card of await cards.all()) {
          assert.equal(await card.locator('a').count(), 1)
          assert.equal(await card.locator('a').getAttribute('href'), URL)
          assert.equal(await card.locator('a').textContent(), '点击访问')
          assert.equal(await card.locator('a').getAttribute('target'), '_blank')
          assert.ok(await card.locator('.link-source svg').count())
          const bounds = await card.boundingBox()
          const link = await card.locator('a').boundingBox()
          assert.equal(bounds.height, 160)
          assert.ok(link.y > bounds.y + 112 && link.y + link.height <= bounds.y + bounds.height - 6)
          assert.ok(link.x + link.width <= bounds.x + bounds.width - 11)
        }
        assert.equal(await cards.first().locator('.link-summary').count(), 0)
        assert.ok(await cards.last().locator('.link-summary img').count())
        const profiles = page.locator('.profile-card')
        const mark = profiles.first().getByRole('img', { name: '已认证' })
        const badgeBounds = await mark.boundingBox()
        const profileBounds = await profiles.first().boundingBox()
        assert.equal(badgeBounds.width, 16)
        assert.equal(badgeBounds.height, 16)
        assert.ok(badgeBounds.x + badgeBounds.width <= profileBounds.x + profileBounds.width)
        assert.equal(await profiles.first().locator('small').textContent(), '视频创作者')
        assert.equal(await profiles.last().locator('small, .profile-verified').count(), 0)
        assert.equal(await page.locator('[aria-label="文件附件"]').textContent(), '项目资料.txt')
        assert.equal(await page.locator('a[download]').count(), 0)
        const inline = page.locator('img.text-emoji[alt="[捂脸]"]')
        await inline.evaluate(image => image.decode())
        assert.equal(await inline.locator('..').textContent(), '开头结尾[未映射]')
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
        assert.deepEqual(errors, [])
        console.log('PASS', width, 'px offline image preview, date navigation, link cards and attachment names')
      }
    } finally { await browser.close() }
  } finally { await fs.rm(folder, { recursive: true, force: true }) }
}

run().catch(error => { console.error(error); process.exitCode = 1 })
