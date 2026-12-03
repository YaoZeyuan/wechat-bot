import base64
import hashlib
import sqlite3
import tempfile
import unittest
from contextlib import closing, contextmanager
from datetime import date, datetime
from pathlib import Path

from server.ciphertalk import SourceError
from server.workspace_moments_store import (
    get_own_moment, list_own_moments, local_moment_media, moment_media_roots,
)


class MomentsSource:
    account = "me"
    owner_username = "me"

    def __init__(self, root):
        self.root = root
        self.path = root / "sns" / "sns.db"
        self.path.parent.mkdir(parents=True)

    @contextmanager
    def open(self, path):
        if path != self.path:
            raise AssertionError("Unexpected database")
        with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as db:
            yield db


class MomentsStoreTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.source = MomentsSource(Path(temporary.name).resolve() / "account" / "db_storage")
        with closing(sqlite3.connect(self.source.path)) as db:
            db.execute("CREATE TABLE SnsTimeLine(tid INTEGER PRIMARY KEY, user_name TEXT, content TEXT)")
            db.executemany("INSERT INTO SnsTimeLine VALUES(?,?,?)", [
                (-3, "me", "first"), (-4, "other", "skip"), (-5, "me", "second"), (-6, "me", "ignored"),
                (12, "me", "third"), (10, "me", "fourth"), (9, "ME", "case-sensitive"),
            ])
            db.execute("CREATE TABLE SnsIgnoredDataItem(tid INTEGER PRIMARY KEY)")
            db.execute("INSERT INTO SnsIgnoredDataItem VALUES(-6)")
            db.commit()

    def test_scoped_keyset_survives_insertion_and_unsigned_boundary(self):
        source = self.source
        first, cursor = list_own_moments(source, limit=2)
        self.assertEqual([r["content"] for r in first], ["first", "second"])
        with closing(sqlite3.connect(source.path)) as db:
            db.execute("INSERT INTO SnsTimeLine VALUES(-1,'me','new')")
            db.commit()
        second, end = list_own_moments(source, limit=2, cursor=cursor)
        self.assertEqual([r["content"] for r in second], ["third", "fourth"])
        self.assertIsNone(end)
        self.assertIsNone(get_own_moment(source, "-6"))
        self.assertIsNone(get_own_moment(source, "-4"))
        self.assertEqual(get_own_moment(source, str(2**64 - 3)), first[0])
        source.account = source.owner_username = "other"
        with self.assertRaises(ValueError):
            list_own_moments(source, limit=2, cursor=cursor)
        for bad_id in ("922337203685477580812", "1; select", "--3"):
            with self.assertRaises(ValueError):
                get_own_moment(source, bad_id)

    def test_missing_cache_and_unresolved_owner_are_not_reported_as_empty_feed(self):
        self.source.account = self.source.owner_username = "custom_12fa"
        with self.assertRaisesRegex(SourceError, "微信 ID"):
            list_own_moments(self.source, limit=5)
        self.source.path.unlink()
        with self.assertRaisesRegex(SourceError, r"sns/sns.db"):
            list_own_moments(self.source, limit=5)

    def test_date_jump_uses_publication_time_and_keeps_paging_across_signed_ids(self):
        # Beijing 1970-01-02 ends at Unix second 144000 (exclusive).
        source = self.source
        day = date(1970, 1, 2)
        template = "<TimelineObject><createTime>{}</createTime><contentDesc>sample</contentDesc></TimelineObject>"
        with closing(sqlite3.connect(source.path)) as db:
            db.executemany("INSERT INTO SnsTimeLine VALUES(?,?,?)", [
                (120, "me", template.format(144000)), (15, "me", template.format(143999)),
                (-2, "me", "<SnsDataItem><TimelineObject><id>2</id><username>me</username>"
                            "<createTime>143999</createTime><contentDesc>" + "a"*3000 +
                            "</contentDesc></TimelineObject></SnsDataItem>"), (18, "me", template.format(58000)),
                (110, "other", template.format(143999)), (190, "me", template.format(100)),
                (191, "me", "<LocalExtraInfo><comment><createTime>120</createTime></comment></LocalExtraInfo>"),
            ])
            db.commit()
        items, cursor = list_own_moments(source, limit=1, target_date=day)
        self.assertEqual([r["tid"] for r in items], ["-2"])
        with self.assertRaises(ValueError):
            list_own_moments(source, limit=1, cursor=cursor, target_date=date(1970, 1, 3))
        items, cursor = list_own_moments(source, limit=2, cursor=cursor)
        self.assertEqual([r["tid"] for r in items], ["15", "18"])
        items, cursor = list_own_moments(source, limit=2, cursor=cursor, target_date=day)
        self.assertEqual([r["tid"] for r in items], ["190"])
        self.assertIsNone(cursor)
        oldest_day, end = list_own_moments(source, target_date=date(1969, 12, 31))
        self.assertEqual([r["tid"] for r in oldest_day], ["190"])
        self.assertIsNone(end)

    def test_date_jump_picks_nearest_visible_beijing_day_then_continues_backwards(self):
        source = self.source
        def xml(when, *, user="me", body="<contentDesc>example</contentDesc>"):
            stamp = int(datetime.fromisoformat(when + "+08:00").timestamp())
            return (f"<TimelineObject><username>{user}</username><createTime>{stamp}</createTime>"
                    f"{body}</TimelineObject>")

        def page(day, limit=200, cursor=None):
            items, next_cursor = list_own_moments(source, target_date=date.fromisoformat(day),
                                                  limit=limit, cursor=cursor)
            return [r["tid"] for r in items], next_cursor

        # Existing cases contain only unparseable timestamps for this owner.
        self.assertEqual(page("2026-03-04"), ([], None))
        with closing(sqlite3.connect(source.path)) as db:
            db.executemany("INSERT INTO SnsTimeLine(tid,user_name,content) VALUES(?,?,?)", [
                (31, "me", xml("2026-02-28 00:01")), (32, "me", xml("2026-02-28 23:59")),
                (33, "me", xml("2026-03-02 00:00")), (34, "me", xml("2026-03-05 23:59")),
                (35, "me", xml("2026-03-04 12:00", body="<ContentObject><type>999</type></ContentObject>")),
                (36, "other", xml("2026-03-04 09:00")), (37, "me", xml("2026-03-04 08:00", user="other")),
                (38, "me", xml("2026-03-04 11:00")), (39, "me", xml("2026-03-04 07:00")[:-3]),
            ])
            db.execute("INSERT INTO SnsIgnoredDataItem VALUES(38)")
            db.commit()
        # March 1 is equally distant from Feb 28 and March 2.
        self.assertEqual(page("2026-03-01"), (["32", "31"], None))
        self.assertEqual(page("1960-01-01"), (["32", "31"], None))
        self.assertEqual(page("2027-01-01"), (["34", "33", "32", "31"], None))
        self.assertEqual(page("2026-03-02"), (["33", "32", "31"], None))
        # March 5 is one natural day ahead; March 2 is two days behind.
        ids, cursor = page("2026-03-04", limit=1)
        self.assertEqual(ids, ["34"])
        with closing(sqlite3.connect(source.path)) as db:
            db.execute("INSERT INTO SnsTimeLine VALUES(40,'me',?)", (xml("2026-03-05 23:59"),))
            db.commit()
        self.assertEqual(page("2026-03-04", cursor=cursor), (["33", "32", "31"], None))

    def test_default_returns_up_to_two_hundred_items(self):
        with closing(sqlite3.connect(self.source.path)) as db:
            db.executemany("INSERT INTO SnsTimeLine VALUES(?,?,?)", ((i, "me", "fixture") for i in range(100, 301)))
            db.commit()
        items, cursor = list_own_moments(self.source)
        self.assertEqual(len(items), 200)
        self.assertIsNotNone(cursor)
        with self.assertRaises(ValueError):
            list_own_moments(self.source, limit=201)

    def test_media_requires_local_signature_and_current_digest(self):
        data = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV0kAAAAASUVORK5CYII=")
        digest = hashlib.md5(data, usedforsecurity=False).hexdigest()
        root = self.source.root.parent / "cache" / "2026-12" / "Sns"
        image = root / "Img" / digest[:2] / digest[2:]
        image.parent.mkdir(parents=True)
        image.write_bytes(data)
        self.assertEqual(moment_media_roots(self.source), (root,))
        self.assertEqual(local_moment_media(self.source, "image", digest), (image, "image/png"))
        self.assertIsNone(local_moment_media(self.source, "video", digest))
        self.assertIsNone(local_moment_media(self.source, "image", "../../bad"))
        image.write_bytes(data + b"x")
        self.assertIsNone(local_moment_media(self.source, "image", digest))
        # A valid filename in a different account's cache must not be used.
        another = self.source.root.parent.parent / "other" / "cache" / "2026-12" / "Sns"
        second = another / "Img" / digest[:2] / digest[2:]
        second.parent.mkdir(parents=True)
        second.write_bytes(data)
        self.assertIsNone(local_moment_media(self.source, "image", digest, cache_roots=(another,)))
