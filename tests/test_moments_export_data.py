import sqlite3
import tempfile
import unittest
from contextlib import closing, contextmanager
from hashlib import md5
from io import BytesIO
from pathlib import Path
from threading import Barrier, Event, Lock
from time import monotonic
from unittest.mock import patch

from PIL import Image

from server.local_accounts import account_reference
from server.wechat_cdn_cache import EXPORT_DOWNLOAD_WINDOW, CdnImageError, _metadata, _resource
from server.workspace_moments_export_data import IMAGE_RETRY_INTERVAL_SECONDS, MAX_IMAGE_RETRIES, _direct_image, iter_export_moments
from server.workspace_moments_store import MOMENTS_EXPORT_BATCH_SIZE, _bodies


def document(stamp, body="<contentDesc>sample</contentDesc>", *, user="owner", extra=""):
    pub = f"<createTime>{stamp}</createTime>" if stamp else ""
    return (f"<SnsDataItem><TimelineObject><id>1</id><username>{user}</username>{pub}"
            f"{body}</TimelineObject>{extra}</SnsDataItem>")


class ExportSource:
    owner_username = account = "owner"

    def __init__(self, root):
        self.root = root
        self.path = root / "sns" / "sns.db"
        self.path.parent.mkdir()
        self.opens = 0
        self.active = 0
        with closing(sqlite3.connect(self.path)) as db:
            db.execute("CREATE TABLE SnsTimeLine(tid INTEGER PRIMARY KEY,user_name TEXT,content TEXT)")
            db.execute("CREATE TABLE SnsIgnoredDataItem(tid INTEGER PRIMARY KEY)")
            db.execute("INSERT INTO SnsIgnoredDataItem VALUES(999)")
            db.commit()

    def insert(self, rows):
        with closing(sqlite3.connect(self.path)) as db:
            db.executemany("INSERT INTO SnsTimeLine VALUES(?,?,?)", rows)
            db.commit()

    @contextmanager
    def open(self, path):
        if path != self.path:
            raise AssertionError("Unexpected database lookup")
        self.opens += 1
        with closing(sqlite3.connect(self.path.as_uri() + "?mode=ro", uri=True)) as db:
            self.active += 1
            try:
                yield db
            finally:
                self.active -= 1


class MomentsExportDataTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.source = ExportSource(Path(directory.name).resolve())
        names = patch("server.workspace_moments_export_data.moment_contacts",
                      return_value={"owner": {"nickname": "发布者", "avatar_url": "https://wx.qlogo.cn/main"},
                                    "test": {"remark": "测试备注", "avatar_url": "https://wx.qlogo.cn/friend"}})
        self.names = names.start()
        self.addCleanup(names.stop)

    def test_single_snapshot_exact_bounds_paging_unsigned_ties_and_total(self):
        self.source.insert([(i, "owner", document(58000+i)) for i in range(1, 206)] + [
            (-2, "owner", document(58205)), (701, "owner", document(58500)), (704, "owner", document(None)),
            (705, "owner", "broken"), (706, "owner", document(58499, user="foreign")),
            (707, "other", document(58497)), (999, "owner", document(58498))])
        totals = []
        result = list(iter_export_moments(self.source, start_seconds=58001, end_seconds=58500,
                                          on_total=totals.append))
        self.assertEqual([p["id"] for p in result], ["-2", *map(str, range(205, 0, -1))])
        self.assertEqual(totals, [206])
        self.assertTrue(all(p["author_display"] == "发布者" for p in result))
        self.assertEqual(self.source.opens, 1)
        self.names.assert_called_once_with(self.source, {"owner"}, include_avatars=False)
        all_ids = [p["id"] for p in iter_export_moments(self.source, end_seconds=58500, include_undated=True)]
        self.assertEqual(all_ids, [p["id"] for p in result] + ["704"])
        self.assertFalse(list(iter_export_moments(self.source, start_seconds=58501)))
        self.assertEqual(list(iter_export_moments(self.source))[-1]["created_at"], 0)
        for start in (100, 101):
            empty = list(iter_export_moments(self.source, start_seconds=start, end_seconds=100, on_total=totals.append))
            self.assertEqual(empty, [])
            self.assertEqual(totals[-1], 0)

    def test_public_images_and_video_covers_no_network_and_no_private_descriptors(self):
        url = "https://mmbiz.qpic.cn/mmbiz_png/ABCD/640?wx_fmt=png"
        thumb = "https://mmsns.qpic.cn/mmsns/ABCDEFG/150"
        poster = "https://vweixinthumb.tc.qq.com/example.jpg"
        comment = ("<LocalExtraInfo><comment_user_list><user_comment><username>test</username>"
                   "<createTime>101</createTime><image_list><image_info>"
                   "<url token='private'>https://mmsns.qpic.cn/secret.jpg?aes_key=private</url>"
                   f"<thumb_url>{thumb}</thumb_url></image_info></image_list>"
                   "</user_comment></comment_user_list><like_user_list><user_comment>"
                   "<username>test</username></user_comment></like_user_list></LocalExtraInfo>")
        media = ("<ContentObject><type>1</type><mediaList>"
                 f"<media><type>2</type><url>{url}</url><thumb>{thumb}</thumb></media>"
                 "<media><type>2</type><url key='private'>http://mmsns.qpic.cn/a/0?signature=abc</url></media>"
                 f"<media><type>15</type><url>https://mmsns.qpic.cn/movie.mp4</url><thumb>{poster}</thumb></media>"
                 "</mediaList></ContentObject>")
        self.source.insert([(1, "owner", document(100, media, extra=comment))])
        html, = iter_export_moments(self.source, format="html")
        self.assertEqual(html["media"], [{"kind": "image", "url": url, "thumbnail_url": thumb},
                                         {"kind": "image", "url": "https://mmsns.qpic.cn/a/0?signature=abc"},
                                         {"kind": "video", "poster_url": poster}])
        self.assertEqual(html["avatar_url"], "https://wx.qlogo.cn/main")
        self.assertEqual(html["comments"], [{"author": "测试备注", "text": "", "created_at": 101,
                                            "avatar_url": "https://wx.qlogo.cn/friend",
                                            "media": [{"kind": "image", "url": thumb}]}])
        self.assertEqual(html["likes"], ["测试备注"])
        self.assertNotIn("private", str(html))
        self.assertNotIn("secret", str(html))
        markdown, = iter_export_moments(self.source, format="markdown")
        self.assertEqual(markdown["media"], [{"kind": "image"}, {"kind": "image"}, {"kind": "video"}])
        self.assertNotIn("https://", str(markdown))

    def test_direct_image_preserves_recorded_signatures_rejects_secrets_and_foreign_destinations(self):
        normal = "https://shmmsns.qpic.cn/a.jpg"
        self.assertEqual(_direct_image({"url": normal}), normal)
        for url in (normal + "?aes_key=private", normal + "?DecryptionKey=k", normal + "#secret",
                    "https://outside.test/a.jpg", "https://shmmsns.qpic.cn@outside.test/a.jpg",
                    "https://shmmsns.qpic.cn/video.mp4"):
            with self.subTest(url=url):
                self.assertIsNone(_direct_image({"url": url}))
        raw = "http://wxapp.tc.qq.com/stodownload?token=existing&expires=2000"
        self.assertEqual(_direct_image({"url": raw}), raw.replace("http:", "https:"))
        for field in ("key", "token", "enc_idx"):
            self.assertEqual(_direct_image({"url": normal, field: "do-not-copy"}), normal)

    def test_cancellation_stops_without_reporting_an_incomplete_total(self):
        self.source.insert([(i, "owner", document(88000+i)) for i in range(1, 203)])
        cancelled = False
        def check():
            if cancelled:
                raise RuntimeError("cancelled")
        totals = []
        iterator = iter_export_moments(self.source, check_cancel=check, on_total=totals.append)
        for _ in range(200):
            next(iterator)
        cancelled = True
        with self.assertRaisesRegex(RuntimeError, "cancelled"):
            next(iterator)
        self.assertEqual(totals, [])

    def test_existing_images_account_isolation_thumbs_comments_and_share_covers_without_network(self):
        root = self.source.root / "account" / "db_storage"
        root.mkdir(parents=True)
        source = ExportSource(root)
        local_data = self.source.root / "workbench"
        cache = local_data / "wechat-cdn-images"
        account = account_reference(source.account, source.root)
        def png(color):
            out = BytesIO()
            Image.new("RGB", (1, 1), color).save(out, format="PNG")
            return out.getvalue()

        def save_cdn(scope, content, url, thumbnail):
            digest = md5(content, usedforsecurity=False).hexdigest()
            path = cache / scope / "blobs" / (digest + ".img")
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)
            pointer = _metadata(cache / scope, _resource({"url": url})[1], thumbnail)
            pointer.parent.mkdir(parents=True, exist_ok=True)
            pointer.write_text(digest, encoding="ascii")
            return path

        photo = png("red")
        digest = md5(photo, usedforsecurity=False).hexdigest()
        native = root.parent / "cache" / "2026-12" / "Sns" / "Img" / digest[:2] / digest[2:]
        native.parent.mkdir(parents=True)
        native.write_bytes(photo)
        thumb_url = "https://mmsns.qpic.cn/a/thumb"
        cover = save_cdn(account, png("blue"), thumb_url, True)
        comment_url = "https://mmsns.qpic.cn/a/comment"
        comment = save_cdn(account, png("green"), comment_url, False)
        wrong_url = "https://mmsns.qpic.cn/a/foreign"
        save_cdn("a" * 24, png("white"), wrong_url, False)
        extras = (f"<LocalExtraInfo><comment_user_list><user_comment><image_list><image_info><url>{comment_url}</url>"
                  "</image_info></image_list></user_comment></comment_user_list></LocalExtraInfo>")
        body = (f"<ContentObject><type>3</type><title>share</title><mediaList><media><type>2</type>"
                f"<url md5='{digest}'>https://mmsns.qpic.cn/a/photo</url><thumb>{thumb_url}</thumb></media>"
                f"<media><type>15</type><url md5='{digest}'>https://mmsns.qpic.cn/a/movie.mp4</url>"
                f"<thumb>{thumb_url}</thumb></media><media><type>2</type><url>{wrong_url}</url></media>"
                f"<media><type>2</type><thumb>{thumb_url}</thumb></media></mediaList></ContentObject>")
        source.insert([(1, "owner", document(170000, body, extra=extras))])
        with patch("server.wechat_cdn_cache._download", side_effect=AssertionError("Unexpected network")):
            post, = iter_export_moments(source, format="html", local_data=local_data)
        self.assertEqual(post["media"][0]["_cached_image"], (native, "image/png"))
        self.assertEqual(post["media"][1]["_cached_image"], (cover, "image/png"))
        self.assertNotIn("_cached_image", post["media"][2])
        self.assertEqual(post["media"][3]["_cached_image"], (cover, "image/png"))
        self.assertEqual(post["comments"][0]["media"][0]["_cached_image"], (comment, "image/png"))
        with patch("server.workspace_moments_export_data._CachedMomentImages", side_effect=AssertionError("media I/O")):
            markdown, = iter_export_moments(source, format="markdown", local_data=local_data, download_media=True)
            self.assertNotIn("_cached_image", str(markdown))

    def test_online_original_fallback_comment_dedup_and_missing_credential(self):
        remote = "https://mmsns.qpic.cn/"
        body = (f"<ContentObject><type>1</type><mediaList><media><type>2</type><url>{remote}original</url>"
                f"<thumb>{remote}thumb</thumb></media><media><type>15</type><thumb>{remote}broken</thumb></media>"
                f"<media><type>2</type><url enc_idx='1'>{remote}missing</url></media></mediaList></ContentObject>")
        comment = (f"<LocalExtraInfo><comment_user_list><user_comment><image_list><image_info>"
                   f"<url>{remote}original</url><thumb_url>{remote}thumb</thumb_url></image_info></image_list>"
                   "</user_comment></comment_user_list></LocalExtraInfo>")
        self.source.insert([(1, "owner", document(100, body, extra=comment)), (2, "owner", document(200, body))])
        fetched = []
        cached = self.source.root / "pic.jpg", "image/jpeg"
        def fetch(cache, account, resource, *, thumbnail, batch, stop, on_download):
            self.assertTrue(batch)
            name = resource["url"].split("/")[-1]
            fetched.append((name, thumbnail))
            if name != "thumb":
                raise CdnImageError("fixture missing", 404)
            on_download()
            return cached
        progress = []
        with patch("server.workspace_moments_export_data.fetch_cdn_image", side_effect=fetch), \
             patch("server.workspace_moments_export_data.IMAGE_RETRY_INTERVAL_SECONDS", 0):
            posts = list(iter_export_moments(self.source, format="html", local_data=self.source.root,
                                             download_media=True, on_media_progress=lambda a,b: progress.append((a,b))))
        self.assertEqual([p["id"] for p in posts], ["2", "1"])
        self.assertCountEqual(fetched, [("original", False), ("thumb", True)] + [("broken", True)] * 4)
        self.assertEqual(posts[1]["comments"][0]["media"][0]["_cached_image"], cached)
        for p in posts:
            self.assertEqual(p["media"][0]["_cached_image"], cached)
            self.assertTrue(all(m["_media_unavailable"] for m in p["media"][1:]))
        self.assertIn((3, 3), progress)
        self.assertIn((4, 4), progress)

    def _many_photos(self, count):
        self.source.insert((i, "owner", document(1000+i, "<ContentObject><type>1</type><mediaList>"
                            f"<media><type>2</type><url>https://mmsns.qpic.cn/{i}.jpg</url></media>"
                            "</mediaList></ContentObject>")) for i in range(1, count + 1))

    def test_rolling_thirty_downloads_refills_while_first_post_waits_and_preserves_order(self):
        self.assertEqual(EXPORT_DOWNLOAD_WINDOW, 30)
        self._many_photos(34)
        barrier = Barrier(30, timeout=8)
        refilled = Event()
        lock = Lock()
        active = peak = 0
        snapshots = []
        def fetch(cache, account, remote, **kwargs):
            nonlocal active, peak
            number = int(remote["url"].split("/")[-1].split(".")[0])
            with lock:
                active += 1
                peak = max(peak, active)
            try:
                if number >= 5:
                    barrier.wait()
                if number == 34:
                    self.assertTrue(refilled.wait(8), "next post should start before the first post finishes")
                if number == 4:
                    refilled.set()
                self.assertEqual(self.source.active, 0, "network wait must not hold a read transaction")
                return self.source.root / f"{number}.jpg", "image/jpeg"
            finally:
                with lock:
                    active -= 1
        with patch("server.workspace_moments_export_data.fetch_cdn_image", side_effect=fetch) as download:
            rows = list(iter_export_moments(self.source, format="html", local_data=self.source.root, download_media=True,
                                            on_image_progress=snapshots.append))
        self.assertEqual(peak, 30)
        self.assertEqual(download.call_count, 34)
        self.assertEqual([p["id"] for p in rows], list(map(str, range(34, 0, -1))))
        self.assertTrue(any(p["phase"] == "scanning" and p["total"] == 34 and p["checked"] == 32 and
                            p["to_download"] is None for p in snapshots))

    def test_cancel_stops_refilling_and_current_workers_see_stop_event(self):
        self._many_photos(36)
        cancel = Event()
        all_stopped = Event()
        lock = Lock()
        calls = closed = 0
        snapshots = []
        def fetch(cache, account, remote, *, stop, **kwargs):
            nonlocal calls, closed
            with lock:
                calls += 1
                if calls == EXPORT_DOWNLOAD_WINDOW:
                    cancel.set()
            self.assertTrue(stop.wait(8))
            with lock:
                closed += 1
                if closed == EXPORT_DOWNLOAD_WINDOW:
                    all_stopped.set()
            raise CdnImageError("cancelled", 409)
        def check():
            if cancel.is_set():
                raise RuntimeError("cancelled")
        with patch("server.workspace_moments_export_data.fetch_cdn_image", side_effect=fetch):
            with self.assertRaisesRegex(RuntimeError, "cancelled"):
                list(iter_export_moments(self.source, format="html", local_data=self.source.root,
                                         download_media=True, check_cancel=check, on_image_progress=snapshots.append))
            self.assertTrue(all_stopped.wait(8))
        self.assertEqual(calls, EXPORT_DOWNLOAD_WINDOW)
        self.assertEqual(snapshots[-1]["phase"], "downloading")
        self.assertEqual(snapshots[-1]["failed"], 0)

    def test_retry_delays_do_not_block_initial_downloads_or_inflate_terminal_counts(self):
        self.assertEqual((IMAGE_RETRY_INTERVAL_SECONDS, MAX_IMAGE_RETRIES), (10, 3))
        self._many_photos(3)
        attempts = {n: [] for n in range(1, 4)}
        snapshots = []
        # One slot makes it observable whether fresh pictures can use the
        # worker during an older picture's backoff. The clock is advanced by
        # the export loop's idle wait, not by the actual test runner.
        now = [100.0]
        def fetch(cache, account, remote, *, on_download, **kwargs):
            number = int(remote["url"].split("/")[-1].split(".")[0])
            attempts[number].append(now[0])
            if number == 3 and len(attempts[number]) <= 2 or number == 2:
                raise CdnImageError("CDN unavailable")
            on_download()
            return self.source.root / "pic.jpg", "image/jpeg"
        class AdvancingEvent(Event):
            def wait(self, timeout=None):
                now[0] += timeout
                return self.is_set()
        mod = "server.workspace_moments_export_data."
        with patch(mod + "fetch_cdn_image", side_effect=fetch), patch(mod + "EXPORT_DOWNLOAD_WINDOW", 1), \
             patch(mod + "monotonic", side_effect=lambda: now[0]), patch(mod + "Event", AdvancingEvent):
            rows = list(iter_export_moments(self.source, format="html", local_data=self.source.root,
                                            download_media=True, on_image_progress=snapshots.append))
        self.assertEqual(attempts, {3: [100, 110, 120], 2: [100, 110, 120, 130], 1: [100]})
        self.assertEqual([p["id"] for p in rows], ["3", "2", "1"])
        self.assertTrue(any(p["retrying"] == 2 and p["failed"] == 0 for p in snapshots))
        self.assertEqual((snapshots[-1]["downloaded"], snapshots[-1]["failed"], snapshots[-1]["retrying"]), (2, 1, 0))

    def test_cancel_during_retry_wait_does_not_mark_failure_or_send_another_request(self):
        self._many_photos(1)
        snapshots = []
        cancel = Event()
        def report(snapshot):
            snapshots.append(snapshot)
            if snapshot["retrying"]:
                cancel.set()
        def check():
            if cancel.is_set():
                raise RuntimeError("cancelled")
        started = monotonic()
        with patch("server.workspace_moments_export_data.fetch_cdn_image", side_effect=CdnImageError("unavailable")) as fetch:
            with self.assertRaisesRegex(RuntimeError, "cancelled"):
                list(iter_export_moments(self.source, format="html", local_data=self.source.root,
                                         download_media=True, check_cancel=check, on_image_progress=report))
        self.assertLess(monotonic() - started, 5)
        self.assertEqual(fetch.call_count, 1)
        self.assertEqual((snapshots[-1]["phase"], snapshots[-1]["failed"], snapshots[-1]["retrying"]), ("downloading", 0, 0))

    def test_empty_html_reports_zero_while_markdown_has_no_image_phase(self):
        for format in ("html", "markdown"):
            for begin, end in ((None, None), (200, 100)):
                with self.subTest(format=format, begin=begin):
                    snapshots = []
                    totals = []
                    self.assertEqual(list(iter_export_moments(self.source, format=format, local_data=self.source.root,
                        download_media=True, start_seconds=begin, end_seconds=end,
                        on_image_progress=snapshots.append, on_total=totals.append)), [])
                    self.assertEqual(totals, [0])
                    if format == "markdown":
                        self.assertEqual(snapshots, [])
                    else:
                        self.assertEqual(snapshots[-1], dict(phase="done", scanned_posts=0, total=0, checked=0,
                                             cached=0, unavailable=0, to_download=0, downloaded=0, failed=0, reused=0, retrying=0))

    def test_scanned_rows_stay_frozen_while_downloading_after_several_source_batches(self):
        cap = 2 * MOMENTS_EXPORT_BATCH_SIZE
        self._many_photos(1)
        self.source.insert((10000 + i, "owner", document(i)) for i in range(2, cap+5))
        snapshots = []
        def fetch(cache, account, remote, *, on_download, **kwargs):
            self.assertEqual(self.source.active, 0)
            self.assertEqual(snapshots[-1]["phase"], "downloading")
            self.assertEqual(snapshots[-1]["scanned_posts"], cap + 4)
            self.source.insert([(901, "owner", document(98000))])
            on_download()
            return Path("fixture.jpg"), "image/jpeg"
        with (patch("server.workspace_moments_export_data.fetch_cdn_image", side_effect=fetch),
              patch("server.workspace_moments_store._bodies", wraps=_bodies) as body_reads):
            posts = list(iter_export_moments(self.source, format="html", download_media=True,
                                             local_data=self.source.root, on_image_progress=snapshots.append))
        self.assertEqual(len(posts), cap + 4)
        self.assertNotIn("901", [p["id"] for p in posts])
        self.assertEqual(snapshots[-1]["downloaded"], 1)
        self.assertEqual(self.source.opens, 1)
        self.assertEqual([len(call.args[1]) for call in body_reads.call_args_list], [1000, 1000, 4])

    def test_image_preflight_counts_unique_resources_and_only_real_network_success(self):
        prefix = "https://mmsns.qpic.cn/"
        def photo(original="", thumb="", digest=""):
            return (f"<media><type>2</type><url md5='{digest}'>{prefix + original if original else ''}</url>"
                    f"<thumb>{prefix + thumb if thumb else ''}</thumb></media>")
        def post(media):
            return "<ContentObject><type>1</type><mediaList>" + media + "</mediaList></ContentObject>"
        comment = (f"<LocalExtraInfo><comment_user_list><user_comment><image_list><image_info>"
                   f"<url>{prefix}download</url></image_info></image_list></user_comment></comment_user_list></LocalExtraInfo>")
        same_digest = "d" * 32
        self.source.insert([
            (1, "owner", document(100, post(photo("download", "one") + photo("cached") + photo("bad") + photo()))),
            (2, "owner", document(200, post(photo("download", "two", same_digest) + photo("mirror", digest=same_digest)
                                           + photo("race") + photo("bad-original", "cached-thumb") + photo()), extra=comment))])
        saved = Path("image.png"), "image/png"
        def cached(images, variant):
            remote = variant[2]
            return saved if remote and remote["url"] in {prefix+"cached", prefix+"cached-thumb"} else None
        hits = []
        def fetch(cache, account, remote, *, on_download, **kwargs):
            name = remote["url"].removeprefix(prefix)
            hits.append(name)
            if name in {"bad", "bad-original"}:
                raise CdnImageError("fixture missing", 404)
            if name != "race":
                on_download()
            return saved
        progress = []
        with patch("server.workspace_moments_export_data._CachedMomentImages.cached", cached), \
             patch("server.workspace_moments_export_data.fetch_cdn_image", side_effect=fetch), \
             patch("server.workspace_moments_export_data.IMAGE_RETRY_INTERVAL_SECONDS", 0):
            rows = list(iter_export_moments(self.source, format="html", local_data=self.source.root,
                                            download_media=True, on_image_progress=progress.append))
        initial = next(p for p in progress if p["phase"] == "downloading")
        self.assertIsNone(progress[0]["total"])
        self.assertTrue(any(p["phase"] == "scanning" and p["total"] == 7 and p["checked"] == 0 and
                            p["to_download"] is None for p in progress))
        self.assertEqual(initial, dict(phase="downloading", scanned_posts=2, total=7, checked=7, cached=1,
                                      unavailable=2, to_download=4, downloaded=0, failed=0, reused=0, retrying=0))
        self.assertEqual(progress[-1], dict(initial, phase="done", downloaded=1, failed=1, reused=2))
        self.assertEqual(rows[0]["comments"][0]["media"][0]["_cached_image"], saved)
        self.assertCountEqual(hits, ["download", "bad-original", "race"] + ["bad"] * 4)
