import sqlite3
import tempfile
import unittest
from contextlib import closing
from datetime import datetime
from hashlib import md5
from io import BytesIO
from pathlib import Path
from threading import Event
from time import monotonic, sleep
from unittest.mock import patch
from urllib.parse import unquote
from uuid import uuid4
from zipfile import ZipFile

from fastapi import APIRouter, FastAPI, HTTPException
from PIL import Image

from server.chat_transcript import BEIJING
from server.local_accounts import account_reference
from server.workspace_export_store import ExportJobStore
from server.workspace_exports import MomentsExportRequest, _persist_image_progress, export_range, mount_workspace_exports
from tests.test_workspace_exports import request
from tests.workspace_53_fixture import ACCOUNT, seed_workspace


class MomentsExportJobTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.source, _, _ = seed_workspace(self.root)
        self.active = ACCOUNT
        self.rejected = Event()
        self.output = self.root / "exports"
        with closing(sqlite3.connect(self.source.root / "contact" / "contact.db")) as db, db:
            db.execute("INSERT INTO contact(username,nick_name) VALUES (?,?)", (self.source.account, "昵称/示例"))
        sns = self.source.root / "sns" / "sns.db"
        sns.parent.mkdir()
        def date_stamp(day, hour):
            return int(datetime(2025, 3, day, hour, tzinfo=BEIJING).timestamp())
        with closing(sqlite3.connect(sns)) as db, db:
            db.execute("CREATE TABLE SnsTimeLine(tid INTEGER PRIMARY KEY, user_name TEXT, content TEXT)")
            for tid, owner, stamp, text in (
                (111, self.source.account, date_stamp(28, 0), "起始午夜"),
                (222, self.source.account, date_stamp(28, 23), "结束日前"),
                (333, self.source.account, date_stamp(29, 0), "区间外动态"),
                (444, "other-owner", date_stamp(28, 10), "非本人的动态"),
                (555, self.source.account, 0, "时间未知的动态"),
            ):
                xml = f"<TimelineObject><username>{owner}</username><createTime>{stamp}</createTime><contentDesc>{text}</contentDesc></TimelineObject>"
                db.execute("INSERT INTO SnsTimeLine VALUES(?,?,?)", (tid, owner, xml))
        router = APIRouter()
        mount_workspace_exports(router, history_source=lambda: self.source, local_account_id=lambda source: self.active,
                                list_group_members=lambda *_: [], export_root=self.output, local_data=self.root,
                                moments_source=self.current, check_moments_account=self.current)
        self.app = FastAPI()
        self.app.include_router(router)

    def current(self, ref):
        if ref != self.active:
            self.rejected.set()
            raise HTTPException(409, "读取账号已切换")
        return self.source

    def submit(self, format="markdown", **fields):
        return request(self.app, "POST", "/exports/moments",
                       payload={"account_ref": ACCOUNT, "format": format, **fields})

    def wait(self, job_id):
        until = monotonic() + 10
        while monotonic() < until:
            result = self.status(job_id)
            if result["status"] in {"completed", "failed", "cancelled"}:
                return result
            sleep(.02)
        self.fail("导出任务未完成")

    def status(self, job_id):
        return request(self.app, "GET", "/exports/chat/" + job_id, params={"account_ref": ACCOUNT}).json()

    def test_markdown_inclusive_day_and_account_filename_via_shared_task_list(self):
        posted = self.submit(range="custom", start="2025-03-28", end="2025-03-28")
        self.assertEqual(posted.status_code, 202)
        self.assertEqual(posted.headers["cache-control"], "no-store")
        queued = posted.json()
        self.assertEqual((queued["kind"], queued["session_name"]), ("moments", "我的朋友圈"))
        job = self.wait(queued["id"])
        self.assertEqual((job["status"], job["count"], job["total_count"]), ("completed", 2, 2), job)
        self.assertNotIn("image_progress", job)
        result = request(self.app, "GET", "/exports/chat/" + job["id"] + "/md", params={"account_ref": ACCOUNT})
        self.assertEqual(result.status_code, 200)
        self.assertIn("text/markdown", result.headers["content-type"])
        self.assertIn("昵称／示例-朋友圈-共2条-2025-03-28~2025-03-28-导出时间-", unquote(result.headers["content-disposition"]))
        for text in ("起始午夜", "结束日前"):
            self.assertIn(text, result.text)
        for text in ("区间外动态", "非本人的动态", "时间未知的动态"):
            self.assertNotIn(text, result.text)
        self.assertEqual(request(self.app, "GET", "/exports/chat", params={"account_ref": ACCOUNT}).json()[0]["id"], job["id"])
        self.active = "a" * 24
        self.assertEqual(self.submit().status_code, 409)
        for ref, code in ((ACCOUNT, 409), (self.active, 404)):
            self.assertEqual(request(self.app, "GET", "/exports/chat/" + job["id"] + "/md",
                                     params={"account_ref": ref}).status_code, code)

    def test_html_zip_includes_all_reading_pages_and_no_media(self):
        queued = self.submit("html", range="all").json()
        job = self.wait(queued["id"])
        self.assertEqual((job["status"], job["count"]), ("completed", 4), job)
        result = request(self.app, "GET", "/exports/chat/" + job["id"] + "/zip", params={"account_ref": ACCOUNT})
        self.assertEqual(result.status_code, 200)
        end = datetime.fromisoformat(job["created_at"]).astimezone(BEIJING).date().isoformat()
        self.assertIn(f'filename="wechat-moments-2025-03-28~{end}.zip"', result.headers["content-disposition"])
        self.assertIn("2025-03-28~" + end, unquote(result.headers["content-disposition"]))
        with ZipFile(BytesIO(result.content)) as archive:
            self.assertIn("index.html", archive.namelist())
            self.assertIn("total.html", archive.namelist())
            self.assertTrue(any(name.startswith("moments-2025-") for name in archive.namelist()))
            self.assertIn("moments-unknown-001.html", archive.namelist())
            assets = [name for name in archive.namelist() if name.startswith("resource/") and not name.endswith("/")]
            self.assertTrue(any(name.endswith(".css") for name in assets))
            self.assertTrue(any(name.endswith(".js") for name in assets))
            self.assertTrue(all(name.endswith((".css", ".js", ".svg")) for name in assets))
            self.assertFalse(any(name.startswith("resource/img/") for name in archive.namelist()))
            self.assertIn("区间外动态", archive.read("total.html").decode())
        self.assertEqual(request(self.app, "GET", "/exports/chat/" + job["id"] + "/md",
                                 params={"account_ref": ACCOUNT}).status_code, 409)

    def test_cancel_and_writer_failure_leave_no_partial_download(self):
        writing, release = Event(), Event()
        def paused(source, body, bounds, folder, *, cancellation, **kwargs):
            (folder / "moments.md").write_text("partial", encoding="utf-8")
            writing.set()
            if not release.wait(5):
                raise TimeoutError()
            cancellation.check(force=True)
            raise OSError("合成失败")
        with patch("server.workspace_exports.write_moments_export", side_effect=paused):
            job = self.submit().json()
            try:
                self.assertTrue(writing.wait(5))
                cancelled = request(self.app, "POST", "/exports/chat/" + job["id"] + "/cancel", params={"account_ref": ACCOUNT})
                self.assertEqual(cancelled.json()["status"], "cancelling")
            finally:
                release.set()
            self.assertEqual(self.wait(job["id"])["status"], "cancelled")
            failed = self.wait(self.submit().json()["id"])
            self.assertEqual((failed["status"], failed["error"]), ("failed", "合成失败"))
            self.assertNotIn("path", failed)
        self.assertFalse(list(self.output.glob(".workspace-export-*")))
        self.assertFalse(list(self.output.glob("20*-*")))

    def test_image_progress_visible_before_rows_and_saved_when_cancelled(self):
        waiting, release = Event(), Event()
        def working(source, body, bounds, folder, *, on_image_progress, cancellation, **kwargs):
            stats = dict(phase="downloading", scanned_posts=8, total=7, cached=2, unavailable=1,
                         to_download=4, downloaded=1, failed=0, reused=0)
            on_image_progress(stats)
            waiting.set()
            if not release.wait(5):
                raise TimeoutError()
            on_image_progress({**stats, "downloaded": 2})
            cancellation.check(force=True)
            self.fail("取消后继续写出")
        with patch("server.workspace_exports.write_moments_export", side_effect=working):
            job = self.submit("html").json()
            try:
                self.assertTrue(waiting.wait(5))
                live = self.status(job["id"])
                self.assertEqual(live["count"], 0)
                self.assertEqual(live["image_progress"]["downloaded"], 1)
                listed = request(self.app, "GET", "/exports/chat", params={"account_ref": ACCOUNT}).json()
                self.assertEqual(listed[0]["image_progress"], live["image_progress"])
                request(self.app, "POST", f'/exports/chat/{job["id"]}/cancel', params={"account_ref": ACCOUNT})
            finally:
                release.set()
            cancelled = self.wait(job["id"])
            self.assertEqual(cancelled["status"], "cancelled")
            self.assertEqual(cancelled["image_progress"]["downloaded"], 2)

    def test_image_step_timings_and_short_retry_are_visible(self):
        snapshots, timings = [], []
        with patch("server.workspace_exports.monotonic", side_effect=[0, 0, 2, 5, 5.1, 5.2, 7]), \
                _persist_image_progress(snapshots.append, lambda step, fields: timings.append(
                    (step, fields["step_during_ms"], fields["total_during_ms"]))) as report:
            report({"phase": "scanning", "checked": None})
            report({"phase": "scanning", "checked": 0, "total": 3})
            for retrying in (0, 1, 0):
                report({"phase": "downloading", "retrying": retrying})
            report({"phase": "done"})
        self.assertEqual(timings, [("read_posts", 2000, 2000), ("check_image_cache", 3000, 5000),
                                   ("downloading", 2000, 7000)])
        self.assertEqual([s["retrying"] for s in snapshots if s["phase"] == "downloading"], [0, 1, 0])

    def test_windows_temporarily_denies_publication_of_finished_zip(self):
        rename = Path.rename
        attempts = []
        def briefly_busy(path, destination):
            if path.name == "wechat-moments.zip":
                attempts.append(path)
                if len(attempts) == 1:
                    error = PermissionError("archive in use")
                    error.winerror = 5
                    raise error
            return rename(path, destination)
        with patch.object(Path, "rename", briefly_busy):
            job = self.wait(self.submit("html").json()["id"])
        self.assertEqual((job["status"], len(attempts)), ("completed", 2))

    def test_html_download_embeds_the_submitting_accounts_cached_image(self):
        image = BytesIO()
        Image.new("RGB", (2, 3), "#419975").save(image, format="PNG")
        data = image.getvalue()
        digest = md5(data, usedforsecurity=False).hexdigest()
        ref = account_reference(self.source.account, self.source.root)
        asset = self.root / "wechat-cdn-images" / ref / "blobs" / (digest + ".img")
        asset.parent.mkdir(parents=True)
        asset.write_bytes(data)
        xml = ('<TimelineObject><createTime>1743130800</createTime><ContentObject><type>1</type>'
               f'<mediaList><media><type>2</type><url md5="{digest}">https://mmsns.qpic.cn/a/pic</url>'
               '</media></mediaList></ContentObject></TimelineObject>')
        with closing(sqlite3.connect(self.source.root / "sns" / "sns.db")) as db, db:
            db.execute("INSERT INTO SnsTimeLine VALUES(?,?,?)", (999, self.source.account, xml))
        with patch("server.wechat_cdn_cache._download", side_effect=AssertionError("不需要联网")):
            job = self.wait(self.submit("html", range="all").json()["id"])
            self.assertEqual(job["status"], "completed", job)
            result = request(self.app, "GET", f'/exports/chat/{job["id"]}/zip', params={"account_ref": ACCOUNT})
        with ZipFile(BytesIO(result.content)) as archive:
            files = [name for name in archive.namelist() if name.startswith("resource/img/") and not name.endswith("/")]
            self.assertEqual(len(files), 1)
            self.assertEqual(archive.read(files[0]), data)
            self.assertIn(files[0], archive.read("total.html").decode())

    def test_html_progress_counts_each_image_that_was_not_archived(self):
        xml = ('<TimelineObject><createTime>1743130800</createTime><ContentObject><type>1</type><mediaList>'
               '<media><type>2</type><url>https://example.invalid/image1</url></media>'
               '<media><type>2</type><url>https://example.invalid/image2</url></media>'
               '</mediaList></ContentObject></TimelineObject>')
        with closing(sqlite3.connect(self.source.root / "sns" / "sns.db")) as db, db:
            db.execute("INSERT INTO SnsTimeLine VALUES(?,?,?)", (1000, self.source.account, xml))
        with patch("server.wechat_cdn_cache._download", side_effect=AssertionError("未受信图片地址")):
            job = self.wait(self.submit("html", range="all").json()["id"])
        self.assertEqual(job["status"], "completed", job)
        self.assertEqual((job["missing_media_unit"], job["missing_media"]), ("image", 2))

    def test_cancel_html_keeps_downloaded_image_for_the_next_export(self):
        image = BytesIO()
        Image.new("RGB", (3, 2), "#387770").save(image, format="PNG")
        source_url = "https://mmsns.qpic.cn/mmsns/fixture123/0"
        xml = (f'<TimelineObject><createTime>1743130800</createTime><ContentObject><type>1</type><mediaList>'
               f'<media><type>2</type><url>{source_url}</url></media></mediaList></ContentObject></TimelineObject>')
        with closing(sqlite3.connect(self.source.root / "sns" / "sns.db")) as db, db:
            db.execute("INSERT INTO SnsTimeLine VALUES(?,?,?)", (1001, self.source.account, xml))
        packing, release = Event(), Event()
        def pause_archive(*args, check_cancel, **kwargs):
            packing.set()
            if not release.wait(5):
                raise TimeoutError()
            check_cancel(force=True)
        with patch("server.wechat_cdn_cache._download", return_value=image.getvalue()) as download:
            with patch("server.workspace_exports._write_html_zip", side_effect=pause_archive):
                job = self.submit("html", range="all").json()
                try:
                    self.assertTrue(packing.wait(5))
                    response = request(self.app, "POST", f'/exports/chat/{job["id"]}/cancel', params={"account_ref": ACCOUNT})
                    self.assertEqual(response.json()["status"], "cancelling")
                finally:
                    release.set()
                cancelled = self.wait(job["id"])
                self.assertEqual(cancelled["status"], "cancelled")
                self.assertEqual(cancelled["image_progress"]["downloaded"], 1)
            self.assertEqual(download.call_count, 1)
            self.assertEqual(request(self.app, "GET", f'/exports/chat/{job["id"]}/zip', params={"account_ref": ACCOUNT}).status_code, 409)
            second = self.wait(self.submit("html", range="all").json()["id"])
            self.assertEqual((second["status"], second["missing_media"]), ("completed", 0), second)
            stats = second["image_progress"]
            self.assertEqual((stats["total"], stats["cached"], stats["to_download"], stats["downloaded"]),
                             (1, 1, 0, 0))
            self.assertEqual(download.call_count, 1, "取消后复用已存图片")
            with ZipFile(second["path"]) as archive:
                assets = [name for name in archive.namelist() if name.startswith("resource/img/") and not name.endswith("/")]
                self.assertEqual(len(assets), 1)
                self.assertEqual(archive.read(assets[0]), image.getvalue())

    def test_switch_during_generation_discards_pending_artifact(self):
        def switch(source, body, bounds, folder, **kwargs):
            (folder / "moments.md").write_text("synthetic", encoding="utf-8")
            self.active = "a" * 24
            return 1, 0
        with patch("server.workspace_exports.write_moments_export", side_effect=switch):
            job = self.submit().json()
            try:
                self.assertTrue(self.rejected.wait(5), "发布前校验原账号")
            finally:
                self.active = ACCOUNT
            failed = self.wait(job["id"])
        self.assertEqual((failed["status"], failed["error"]), ("failed", "读取账号已切换"))
        self.assertNotIn("path", failed)
        self.assertFalse(list(self.output.glob("20*-*")))

    def test_finished_artifact_recovered_after_interruption_before_metadata_commit(self):
        store = ExportJobStore(self.output, self.root / "log", lambda *_: "")
        for format, filename in (("markdown", "moments.md"), ("html", "wechat-moments.zip")):
            job_id = uuid4().hex
            lease = store.create({"id": job_id, "kind": "moments", "account_ref": ACCOUNT,
                                  "format": format, "status": "queued", "created_at": "2025-03-28T03:04:05+08:00"})
            try:
                self.assertTrue(store.start(job_id))
                folder = self.output / ("20250328-" + job_id)
                folder.mkdir()
                target = folder / filename
                target.write_bytes(b"complete")
            finally:
                lease.close()
            restored = store.get(job_id, ACCOUNT)
            self.assertEqual((restored["status"], restored["path"]), ("completed", str(target)))

    def test_future_custom_range_is_an_empty_successful_export(self):
        job = self.wait(self.submit(range="custom", start="2099-03-28", end="2099-03-28").json()["id"])
        self.assertEqual((job["status"], job["count"], job["total_count"]), ("completed", 0, 0), job)

    def test_calendar_presets_use_beijing_days_at_leap_year_and_month_end(self):
        for instant, preset, first, last in (
            ("2024-08-31T23:59:59+08:00", "halfyear", "2024-02-29", "2024-08-31"),
            ("2023-08-31T04:20:00+08:00", "halfyear", "2023-02-28", "2023-08-31"),
            ("2024-02-29T12:00:00+08:00", "year", "2023-02-28", "2024-02-29"),
            ("2024-03-31T03:01:02+08:00", "month", "2024-02-29", "2024-03-31"),
            ("2025-03-31T03:01:02+08:00", "month", "2025-02-28", "2025-03-31"),
            ("2026-12-31T16:00:00+00:00", "year", "2026-01-01", "2027-01-01"),
        ):
            with self.subTest(instant=instant, preset=preset):
                now = datetime.fromisoformat(instant)
                body = MomentsExportRequest(account_ref=ACCOUNT, format="markdown", range=preset)
                start, end, scope = export_range(body, now)
                self.assertEqual(datetime.fromtimestamp(start, BEIJING).isoformat(), first + "T00:00:00+08:00")
                self.assertEqual(end, int(now.timestamp()) + 1)
                self.assertEqual(scope, f"北京时间 {first} 至 {last}")

    def test_historical_all_time_filenames_recover_dates_once_without_reading_the_source(self):
        store = ExportJobStore(self.output, self.root / "logs", lambda *_: "")
        for format, name, extension, dated in (("markdown", "moments.md", "md", True), ("html", "wechat-moments.zip", "zip", True),
                                                ("markdown", "moments.md", "md", False)):
            with self.subTest(format=format, dated=dated):
                job_id = uuid4().hex
                metadata = {"id": job_id, "kind": "moments", "account_ref": ACCOUNT, "format": format,
                            "status": "queued", "created_at": "2026-05-15T03:04:05+08:00", "count": 1}
                if dated:
                    metadata.update(scope="本机可读的全部本人动态", export_account_name="原账号", export_session_name="朋友圈")
                lease = store.create(metadata)
                target = self.output / ("20260515-" + job_id) / name
                try:
                    store.start(job_id)
                    target.parent.mkdir()
                    if extension == "md":
                        body = "## 2021-04-03 18:03 · 示例\n" if dated else "## 发布时间未知 · 示例\n"
                        target.write_text(body, encoding="utf-8")
                    else:
                        with ZipFile(target, "w") as zip_file:
                            zip_file.writestr("index.html", '<a href="moments-2021-001.html">2021-04-03 至 2021-05-20 · 第 1 页</a>')
                    store.publish(job_id, lambda: None, path=str(target))
                finally:
                    store.release(job_id, lease)
                endpoint = f"/exports/chat/{job_id}/{extension}"
                first = "2021-04-03" if dated else "2026-05-15"
                result = request(self.app, "GET", endpoint, params={"account_ref": ACCOUNT})
                self.assertIn(first + "~2026-05-15", unquote(result.headers["content-disposition"]))
                self.assertEqual(self.status(job_id)["first_post_day"], first)
                with patch("server.workspace_exports._legacy_moments_start", side_effect=AssertionError("重复扫描旧成品")):
                    self.assertEqual(request(self.app, "GET", endpoint, params={"account_ref": ACCOUNT}).status_code, 200)

    def test_default_and_presets_persist_date_range_and_name_both_download_types(self):
        now = datetime.fromisoformat("2026-03-28T00:00:12+08:00")
        with closing(sqlite3.connect(self.source.root / "sns" / "sns.db")) as db, db:
            for tid, stamp, text in (
                (701, int(datetime.fromisoformat("2025-03-27T23:59:59+08:00").timestamp()), "开始前一秒"),
                (702, int(now.timestamp()), "提交这一秒"),
                (703, int(now.timestamp()) + 1, "提交后一秒"),
                (704, int(datetime.fromisoformat("2016-11-04T08:00:00+08:00").timestamp()), "十年前的动态"),
            ):
                xml = f"<TimelineObject><createTime>{stamp}</createTime><contentDesc>{text}</contentDesc></TimelineObject>"
                db.execute("INSERT INTO SnsTimeLine VALUES(?,?,?)", (tid, self.source.account, xml))
        class Clock(datetime):
            @classmethod
            def now(cls, tz=None):
                return now.astimezone(tz)
        with patch("server.workspace_exports.datetime", Clock):
            for preset, first, expected, format, endpoint in (
                (None, "2016-11-04", 7, "markdown", "md"),
                ("all", "2016-11-04", 7, "html", "zip"),
                ("year", "2025-03-28", 4, "html", "zip"),
                ("halfyear", "2025-09-28", 1, "markdown", "md"),
                ("month", "2026-02-28", 1, "html", "zip"),
            ):
                with self.subTest(preset=preset):
                    response = self.submit(format, **({"range": preset} if preset else {}))
                    self.assertEqual(response.status_code, 202)
                    job = self.wait(response.json()["id"])
                    all_time = preset in (None, "all")
                    scope = "本机可读的全部本人动态" if all_time else f"北京时间 {first} 至 2026-03-28"
                    self.assertEqual((job["status"], job["scope"], job["count"]),
                                     ("completed", scope, expected), job)
                    result = request(self.app, "GET", f'/exports/chat/{job["id"]}/{endpoint}', params={"account_ref": ACCOUNT})
                    self.assertEqual(result.status_code, 200)
                    self.assertIn(f"{first}~2026-03-28", unquote(result.headers["content-disposition"]))
                    if endpoint == "zip":
                        with ZipFile(BytesIO(result.content)) as archive:
                            contents = archive.read("total.html").decode()
                    else:
                        contents = result.text
                    self.assertIn("提交这一秒", contents)
                    self.assertNotIn("提交后一秒", contents)
                    self.assertNotIn("非本人的动态", contents)
                    for text in ("十年前的动态", "开始前一秒", "时间未知的动态"):
                        self.assertEqual(text in contents, all_time, text)

    def test_rejects_invalid_format_and_ranges_before_enqueuing(self):
        for fields in ({"format": "pdf"}, {"range": "custom"}, {"range": "all", "start": "2025-01-01"},
                       {"range": "custom", "start": "2025-03-29", "end": "2025-03-28"}):
            self.assertEqual(self.submit(**fields).status_code, 422)
