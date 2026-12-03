import json
import re
import unittest
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

from server import workspace_moments_export_format as writer


def moment(text, utc, **fields):
    stamp = int(datetime.fromisoformat(utc).replace(tzinfo=timezone.utc).timestamp()) if utc else 0
    return dict({"text": text, "created_at": stamp, "author_display": "张三", "media": [],
                 "likes": [], "comments": [], "location": ""}, **fields)


def export(folder, format, posts, *, local_data=None, title="张三"):
    with patch.object(writer, "iter_export_moments", side_effect=lambda *a, **kw: (p for p in posts)):
        return writer.write_moments_export(None, SimpleNamespace(format=format, range="all"),
                                           (None, None, "全部动态"), folder, title=title,
                                           check_account=lambda: None, on_total=lambda n: None,
                                           notify=lambda n, m: None, cancellation=None, local_data=local_data)


def payload(page):
    text = page.read_text(encoding="utf-8")
    match = re.search(r'id="chat-page-data">(.+?)</script>', text, re.S)
    return json.loads(match[1])


class MomentsFormatTests(unittest.TestCase):
    def test_markdown_h1_months_use_beijing_and_media_stays_text(self):
        pic = {"kind": "image", "url": "https://mmsns.qpic.cn/img.jpg"}
        records = [moment("元旦", "2025-12-31T16:01", likes=["张三", "小林"],
                          media=[pic], comments=[{"author": "李四", "reply_to": "张三", "text": "收到"}]),
                   moment("年末\n# 这行是正文", "2025-12-31T15:59"), moment("没有时间", None)]
        with TemporaryDirectory() as tmp:
            folder = Path(tmp)
            self.assertEqual(export(folder, "markdown", records), (3, 0))
            text = (folder / "moments.md").read_text(encoding="utf-8")
            self.assertEqual(re.findall(r"^# (.*)$", text, re.M), ["2026-01", "2025-12", "发布时间未知"])
            for token in ("[图片]", "点赞：张三、小林", "回复 张三：收到", "2026-01-01 00:01"):
                self.assertIn(token, text)
            self.assertNotIn(pic["url"], text)
            self.assertEqual(len(list(folder.iterdir())), 1)

    def test_split_by_actual_utf8_size_and_year_and_total_rows_identical(self):
        records = [moment("甲" * 410_000, "2026-01-01T16:00"), moment("乙" * 410_000, "2025-12-31T16:00"),
                   moment("丙" * 710_000, "2025-12-30T12:00"), moment("末尾", None)]
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            export(root, "html", records)
            names = ["moments-2026-001.html", "moments-2026-002.html", "moments-2025-001.html", "moments-unknown-001.html"]
            catalog = (root / "index.html").read_text(encoding="utf-8")
            all_rows = payload(root / "total.html")["rows"]
            self.assertEqual(len(all_rows), len(records))
            combined = []
            for i, name in enumerate(names):
                self.assertIn(f'href="{name}"', catalog)
                part = root / name
                combined.extend(payload(part)["rows"])
                if i:
                    self.assertIn(names[i-1], part.read_text(encoding="utf-8"))
            self.assertEqual(combined, all_rows)
            self.assertIn('href="total.html"', catalog)
            self.assertEqual(len(list(root.glob("*.html"))), len(names) + 2)
            self.assertIn('aria-label="2026 年 1 月"', (root / "total.html").read_text(encoding="utf-8"))

    def test_article_comments_escaped_remote_cdn_images_only(self):
        img = "https://mmbiz.qpic.cn/mmbiz_png/example/0"
        post = moment("</script><img src=x>", "2026-01-02T10:00",
                      media=[{"kind": "image", "url": img, "thumbnail_url": img + "?wx_fmt=png"}],
                      likes=["李四"], link={"kind": "article", "title": "读书", "source": "读书会",
                                         "url": "https://example.org/reading"},
                      comments=[{"author": "王五", "text": "好看", "media": [{"kind": "image","url": "file:///bad"}]}])
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.assertEqual(export(root, "html", [post])[0], 1)
            raw = (root / "total.html").read_text(encoding="utf-8")
            row = payload(root / "total.html")["rows"][0]
            self.assertIn('class="shared article-share"', row)
            self.assertIn("公众号 · 读书会", row)
            self.assertIn(img, row)
            self.assertIn("李四", row)
            self.assertIn("王五", row)
            self.assertIn("未记录可用的图片地址", row)
            self.assertNotIn("file:///bad", raw)
            self.assertNotIn("</script><img", raw)
            self.assertNotIn("/api/reader/", row)

    def test_empty_export_can_be_opened(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            export(root, "html", [])
            self.assertEqual(payload(root / "total.html")["rows"], [])
            self.assertEqual(sorted(p.name for p in root.iterdir()), ["index.html", "resource", "total.html"])
            export(root, "markdown", [])
            self.assertIn("所选范围没有动态", (root / "moments.md").read_text(encoding="utf-8"))

    def test_unarchived_image_keeps_only_an_explicit_source_link(self):
        url = "https://mmsns.qpic.cn/mmsns/test/0"
        item = {"kind": "image", "url": url, "_media_unavailable": True}
        photo = writer._media(item)
        article = writer._share({"title": "分享", "url": "https://example.org/article"}, [item])
        for html in (photo, article):
            self.assertIn(f'href="{url}"', html)
            self.assertNotIn(f'src="{url}"', html)
        self.assertIn('</a><a class="media-source-link"', article)

    def test_cached_photo_and_used_emoji_shared_across_posts_and_comments(self):
        from PIL import Image
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            local = root / "local"
            emoji = local / "text-emojis"
            emoji.mkdir(parents=True)
            source = emoji / "捂脸.png"
            Image.new("RGB", (4, 4), "red").save(source)
            Image.new("RGB", (3, 4), "yellow").save(emoji / "微笑.png")
            media = {"kind": "image", "_cached_image": (source, "image/png"), "url": "https://mmsns.qpic.cn/test/a"}
            record = moment("开工[捂脸]", "2025-12-20T02:20", media=[dict(media)],
                            comments=[{"author": "读者", "text": "收到[捂脸]", "media": [dict(media)]}])
            export(root, "html", [record], local_data=local)
            img, = (root / "resource/img").iterdir()
            icon, = (root / "resource/text-emoji").glob("*.png")
            self.assertEqual(img.read_bytes(), source.read_bytes())
            for name in ("total.html", "moments-2025-001.html"):
                row, = payload(root / name)["rows"]
                self.assertEqual(row.count('src="resource/img/' + img.name + '"'), 2)
                self.assertEqual(row.count('src="resource/text-emoji/' + icon.name + '"'), 2)
                self.assertIn('src="resource/comment.svg"', row)
                self.assertNotIn(str(local), row)
