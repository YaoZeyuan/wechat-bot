import hashlib
import sqlite3
import tempfile
import unittest
from collections import Counter
from contextlib import closing, contextmanager
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

from server.history_images import export_resource_digests, media_rows, read_card_cover, read_link_card_cover
from server.workspace_export_media import export_local_media, export_media_source
from tests.workspace_53_fixture import CHAT_HASH, SESSION, STAMP, seed_workspace


class ExportMediaTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name).resolve()
        self.source, _, _ = seed_workspace(self.folder)
        self.shard = self.source.root / "message" / "message_0.db"
        (self.folder / "resource" / "img").mkdir(parents=True)

    def export(self, source, message):
        return export_local_media(source, SESSION, message, self.folder, image_keys={}, local_data=self.folder)

    def test_two_batches_share_stream_handle_and_fetch_media_and_resource_index_in_groups(self):
        resource = self.shard.with_name("message_resource.db")
        with closing(sqlite3.connect(resource)) as db:
            db.execute("CREATE TABLE MessageResourceInfo(packed_info,message_local_id,message_create_time,message_local_type,chat_id)")
            db.execute("CREATE TABLE ChatName2Id(user_name)")
            db.execute("INSERT INTO ChatName2Id VALUES (?)", (SESSION,))
            db.execute("INSERT INTO MessageResourceInfo VALUES (?,5,?,3,1)", (b'\x12\x22\x0a\x20' + b'1' * 32, STAMP))
            db.commit()

        opens, traced, handles = Counter(), [], []
        original_open = self.source.open

        @contextmanager
        def count_open(path):
            with original_open(path) as db:
                opens[path.name] += 1
                db.set_trace_callback(traced.append)
                handles.append(db)
                yield db

        with patch.object(self.source, "open", count_open), export_media_source(self.source) as media:
            with closing(self.source.iter_messages_in_range(SESSION, open_database=media.open)) as rows:
                first_batch = [next(rows) for _ in range(3)]
                media.prepare_batch(SESSION, first_batch)
                first = [self.export(media, row) for row in first_batch]
                self.assertEqual(first, [(None, 0, "")] * 3)
                last_batch = list(rows)
            media.prepare_batch(SESSION, last_batch)
            files = [self.export(media, row) for row in last_batch]
            self.assertEqual((self.folder / files[0][0]).read_bytes(), (self.folder / files[1][0]).read_bytes())
            self.assertFalse(files[2][0])
            self.assertEqual((opens["message_0.db"], opens["message_resource.db"]), (1, 1))
            metadata_queries = [s for s in traced if "SELECT local_id, local_type, create_time, message_content" in s]
            self.assertEqual(len(metadata_queries), 1)
            self.assertEqual(sum("WITH wanted(" in s for s in traced), 1)
        for db in handles:
            with self.assertRaises(sqlite3.ProgrammingError):
                db.execute("SELECT 1")

    def test_plain_rows_do_not_open_media_or_hash_paths(self):
        row = {"messageId": "message_0:1", "type_code": 1}
        with export_media_source(self.source) as media, patch.object(self.source, "open", side_effect=AssertionError), \
                patch("server.workspace_export_media.hashlib.sha256", side_effect=AssertionError):
            media.prepare_batch(SESSION, [row] * 1000)
            self.assertEqual(self.export(media, row), (None, 0, ""))

    def test_ten_thousand_image_ids_use_one_metadata_and_one_resource_query_with_legacy_sqlite_limit(self):
        ids = range(7, 10_007)
        with closing(sqlite3.connect(self.shard)) as db:
            db.executemany(f"INSERT INTO Msg_{CHAT_HASH} VALUES (?, ?, ?, 3, NULL, 1)",
                           ((STAMP, value, value) for value in ids))
            db.commit()
        with closing(sqlite3.connect(self.shard.with_name("message_resource.db"))) as db:
            db.execute("CREATE TABLE ChatName2Id(user_name)")
            db.execute("INSERT INTO ChatName2Id VALUES (?)", (SESSION,))
            db.execute("CREATE TABLE MessageResourceInfo(packed_info,message_local_id,message_create_time,message_local_type,chat_id,message_svr_id)")
            packed = b'\x12\x22\x0a\x20' + b'1' * 32
            db.execute("INSERT INTO MessageResourceInfo VALUES (?,?,?,3,1,NULL)", (packed, ids[-1], STAMP))
            db.execute("INSERT INTO MessageResourceInfo VALUES (?,?,?,3,1,?)", (packed, ids[0], STAMP, "other"))
            db.commit()
        counts = Counter()
        original = self.source.open

        def count(statement):
            if "SELECT local_id, local_type, create_time, message_content" in statement:
                counts["media"] += 1
            if "WITH wanted(" in statement:
                counts["resource"] += 1

        @contextmanager
        def open_legacy(path):
            with original(path) as db:
                db.setlimit(sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER, 999)
                db.set_trace_callback(count)
                yield db

        batch = [{"messageId": f"message_0:{value}", "type_code": 3, "timestampMs": STAMP * 1000} for value in ids]
        with patch.object(self.source, "open", open_legacy), export_media_source(self.source) as media:
            media.prepare_batch(SESSION, batch)
            for value in ids:
                row = media.prepared_media_row(SESSION, f"message_0:{value}")
                self.assertEqual(row["local_id"], value)
            self.assertEqual(media.prepared_resource_digest(SESSION, row), "1" * 32)
            self.assertEqual(counts, {"media": 1, "resource": 1})
            # Historical stores can use text server IDs. Treat them as bound data, including quotes.
            text_id = "legacy' OR 1=1--"
            unusual = {"local_id": ids[0], "create_time": STAMP, "server_id": text_id}
            result = export_resource_digests(media, SESSION, [unusual])
            self.assertEqual(result[(ids[0], STAMP, text_id)], "")

    def test_metadata_query_accepts_only_nonnegative_sqlite_integer_ids(self):
        columns = {"local_id", "local_type", "create_time", "message_content"}
        with self.source.open(self.shard) as db:
            for invalid in ["1) OR 1=1 --", -1, 2**63, True]:
                with self.subTest(value=invalid), self.assertRaises(ValueError):
                    media_rows(db, "Msg_" + CHAT_HASH, [1, invalid], columns)

    def test_optional_card_covers_are_exact_and_absence_is_not_missing_media(self):
        samples = [
            (7, 49, "<appmsg><type>5</type><title>演示链接</title><url>https://example.test/demo</url></appmsg>", "link"),
            (8, 49, "<appmsg><type>51</type><finderFeed><nickname>作者</nickname></finderFeed></appmsg>", "channel_post"),
            (9, 49, "<appmsg><type>3</type><title>歌曲</title><des>歌手</des></appmsg>", "music_card"),
            (10, 42, '<msg nickname="示例联系人" username="example"/>', "profile_card"),
        ]
        with closing(sqlite3.connect(self.shard)) as db:
            for local_id, native, xml, _ in samples:
                if native == 49:
                    xml = "<msg>" + xml + "</msg>"
                db.execute(f"INSERT INTO Msg_{CHAT_HASH} VALUES (?,?,?,?,?,1)", (STAMP, local_id, local_id, native, xml))
            db.commit()
        month = datetime.fromtimestamp(STAMP).strftime("%Y-%m")
        account = self.source.root.parent
        directory = account / "cache" / month / "Message" / CHAT_HASH / "Bubble"
        directory.mkdir(parents=True)
        picture = next((account / "msg" / "attach").rglob("*.png")).read_bytes()
        with export_media_source(self.source) as media:
            messages = list(self.source.iter_messages_in_range(SESSION, open_database=media.open))[-len(samples):]
            media.prepare_batch(SESSION, messages)
            for (local_id, _, _, field), row in zip(samples, messages, strict=True):
                with self.subTest(field=field):
                    wrong_stamp = {**row, "timestampMs": (STAMP + 1) * 1000}
                    (directory / f"{local_id}_{STAMP + 1}_b.dat").write_bytes(picture)
                    self.assertEqual(self.export(media, row), (None, 0, ""))
                    self.assertIsNone(read_card_cover(media, SESSION, wrong_stamp, field).data)
                    (directory / f"{local_id}_{STAMP}_b.dat").write_bytes(picture)
                    resource, size, kind = self.export(media, row)
                    self.assertEqual((size, kind, (self.folder / resource).read_bytes()), (len(picture), "image", picture))
                    wrong_card = {**row, field: {"url": "https://example.test/other"}}
                    self.assertIsNone(read_card_cover(media, SESSION, wrong_card, field).data)

    def test_attachments_are_filename_only_even_if_cached_or_carry_a_preview(self):
        filenames = ["同一个文件名.txt", "未下载的报告.pdf", "以文件发送的图片.png"]
        messages = [
            {"file_name": name, "type_code": (6 << 32) | 49, "messageId": f"message_0:{i}",
             "link": {"url": "https://example.test/file"}}
            for i, name in enumerate(filenames, start=2)
        ]
        with export_media_source(object()) as media, patch.object(Path, "open", side_effect=AssertionError), \
                patch("server.workspace_export_media.hashlib.sha256", side_effect=AssertionError):
            media.prepare_batch(SESSION, messages)
            for row in messages:
                self.assertEqual(self.export(media, row), (None, 0, ""))
        self.assertEqual([row["file_name"] for row in messages], filenames)
        self.assertEqual(list((self.folder / "resource" / "img").iterdir()), [])
        self.assertFalse((self.folder / "resource" / "file").exists())

    def test_shared_webpage_thumbnail_uses_its_own_digest_in_the_chat_month_and_prefers_its_bubble(self):
        month = datetime.fromtimestamp(STAMP).strftime("%Y-%m")
        account = self.source.root.parent
        images = account / "msg" / "attach" / CHAT_HASH / month / "Img"
        sample = next(images.glob("*.png")).read_bytes()
        digest = hashlib.md5(sample, usedforsecurity=False).hexdigest()
        message_id = "message_0:7"
        xml = ("<msg><appmsg><type>5</type><title>小红书合成分享</title><url>https://example.test/note</url>"
               f"<appattach><cdnthumbmd5>{digest.upper()}</cdnthumbmd5></appattach></appmsg></msg>")
        with closing(sqlite3.connect(self.shard)) as db:
            db.execute(f"INSERT INTO Msg_{CHAT_HASH} VALUES (?,7,7,49,?,1)", (STAMP, xml))
            db.commit()
        wrong_month = images.parents[1] / "2000-01" / "Img"
        wrong_month.mkdir(parents=True)
        (wrong_month / (digest + "_t.dat")).write_bytes(sample)
        self.assertIsNone(read_link_card_cover(self.source, SESSION, message_id).data)
        (images / (digest + "_t.dat")).write_bytes(sample)
        with patch.object(self.source, "open", wraps=self.source.open) as opened:
            image = read_link_card_cover(self.source, SESSION, message_id)
            self.assertEqual((image.status, image.media_type, image.data), ("thumbnail", "image/png", sample))
            self.assertEqual(opened.call_count, 1)
        for other_session, other_id in [(SESSION, "message_0:4"), (SESSION, "message_0:8"), ("elsewhere", message_id)]:
            self.assertIsNone(read_link_card_cover(self.source, other_session, other_id).data)
        with export_media_source(self.source) as media:
            row = list(self.source.iter_messages_in_range(SESSION, open_database=media.open))[-1]
            media.prepare_batch(SESSION, [row])
            resource, _, _ = self.export(media, row)
            self.assertEqual((self.folder / resource).read_bytes(), sample)
            wrong_time = {**row, "timestampMs": row["timestampMs"] + 1000}
            self.assertIsNone(read_card_cover(media, SESSION, wrong_time, "link").data)
            wrong_url = {**row, "link": {**row["link"], "url": "https://example.test/another"}}
            self.assertIsNone(read_card_cover(media, SESSION, wrong_url, "link").data)
        (images / (digest + "_t.dat")).unlink()
        (images / f"7_{STAMP + 1}_t.dat").write_bytes(sample)
        (images / f"8_{STAMP}_t.dat").write_bytes(sample)
        self.assertIsNone(read_link_card_cover(self.source, SESSION, message_id).data)
        (images / f"7_{STAMP}_t.dat").write_bytes(sample)
        exact = read_link_card_cover(self.source, SESSION, message_id)
        self.assertEqual((exact.status, exact.data), ("thumbnail", sample))
        bubble = account / "cache" / month / "Message" / CHAT_HASH / "Bubble" / f"7_{STAMP}_b.dat"
        bubble.parent.mkdir(parents=True)
        bubble.write_bytes(sample)
        self.assertEqual(read_link_card_cover(self.source, SESSION, message_id).status, "preview")
