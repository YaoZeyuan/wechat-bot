import base64
import hashlib
import json
import os
import sqlite3
import struct
import tempfile
import unittest
from contextlib import closing, contextmanager
from datetime import datetime
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

import zstandard
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from fastapi import HTTPException
from PIL import Image

from server import reader
from server.ciphertalk import SourceError
from server.history_images import load_image_keys, read_location_map, read_message_image, read_mini_program_cover, read_video_cover


PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGOwAQAAPgA9Ki4U4gAAAABJRU5ErkJggg=="
)
DIGEST = hashlib.md5(PNG, usedforsecurity=False).hexdigest()
CHAT = "fixture@chatroom"
CHAT_HASH = hashlib.md5(CHAT.encode(), usedforsecurity=False).hexdigest()
STAMP = int(datetime(2026, 1, 15, 12).timestamp())


class FixtureSource:
    def __init__(self, root):
        self.root = root
        self.account = "wxid_fixture"

    @contextmanager
    def open(self, path):
        with closing(sqlite3.connect(path)) as db:
            db.row_factory = sqlite3.Row
            yield db


class HistoryImageTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve() / "wxid_fixture"
        self.source = FixtureSource(self.root / "db_storage")
        self.folder = self.root / "msg" / "attach" / CHAT_HASH / "2026-01" / "Img"
        self.folder.mkdir(parents=True)
        self.shard = self.source.root / "message" / "message_0.db"
        self.shard.parent.mkdir(parents=True)
        with self.source.open(self.shard) as db:
            db.execute(f'CREATE TABLE "Msg_{CHAT_HASH}" (local_id, local_type, create_time, message_content, packed_info_data, server_id)')
            db.execute(f'INSERT INTO "Msg_{CHAT_HASH}" VALUES (1, 3, ?, ?, NULL, 91)',
                       (STAMP, f'first:\n<msg><img md5="{DIGEST}"/></msg>'))
            db.commit()

    def read(self, **kwargs):
        return read_message_image(self.source, CHAT, "message_0:1", **kwargs)

    def set_up_mini_program(self):
        with self.source.open(self.shard) as db:
            db.execute(f'UPDATE "Msg_{CHAT_HASH}" SET local_type=?, message_content=?',
                       ((33 << 32) | 49, "member:\n<msg><appmsg><type>33</type><title>课程作业</title></appmsg></msg>"))
            db.commit()
        folder = self.root / "cache" / "2026-01" / "Message" / CHAT_HASH / "Bubble"
        folder.mkdir(parents=True)
        return folder / f"1_{STAMP}_b.dat"

    def test_mini_program_bound_to_message_session_time_and_app_subtype(self):
        path = self.set_up_mini_program()
        def cover():
            return read_mini_program_cover(self.source, CHAT, "message_0:1")

        path.with_name(f"1_{STAMP + 1}_b.dat").write_bytes(PNG)
        path.with_name(f"2_{STAMP}_b.dat").write_bytes(PNG)
        self.assertEqual(cover().status, "missing")
        path.write_bytes(PNG)
        self.assertEqual((cover().status, cover().data, cover().media_type), ("preview", PNG, "image/png"))
        self.assertEqual(read_mini_program_cover(self.source, "other", "message_0:1").status, "not_image")
        self.assertEqual(self.read().status, "not_image")
        with self.source.open(self.shard) as db:
            db.execute(f'UPDATE "Msg_{CHAT_HASH}" SET message_content=?',
                       ("<msg><appmsg><type>2001</type><title>红包</title></appmsg></msg>",))
            db.commit()
        self.assertEqual(cover().status, "not_image")

    def test_mini_program_cover_file_limits_decoding_and_missing_key(self):
        path = self.set_up_mini_program()
        def cover(**keys):
            return read_mini_program_cover(self.source, CHAT, "message_0:1", **keys)

        path.write_bytes(bytes(byte ^ 0x23 for byte in PNG))
        self.assertEqual(cover().status, "key_required")
        self.assertEqual(cover(image_xor_key="0x23").data, PNG)
        self.assertEqual(cover(image_xor_key="0x24").status, "unreadable")
        with patch("server.history_images.MAX_BYTES", 2):
            self.assertEqual(cover(image_xor_key="0x23").status, "unreadable")

    def test_location_uses_only_the_matching_message_bubble(self):
        path = self.set_up_mini_program()
        path.write_bytes(PNG)
        self.assertEqual(read_location_map(self.source, CHAT, "message_0:1").status, "not_image")
        with self.source.open(self.shard) as db:
            db.execute(f'UPDATE "Msg_{CHAT_HASH}" SET local_type=48, message_content=?',
                       ('<msg><location poiname="春溪图书馆"/></msg>',))
            db.commit()
        self.assertEqual(read_location_map(self.source, CHAT, "message_0:1").data, PNG)
        self.assertEqual(read_location_map(self.source, "other", "message_0:1").status, "not_image")
        path.rename(path.with_name(f"1_{STAMP + 1}_b.dat"))
        self.assertEqual(read_location_map(self.source, CHAT, "message_0:1").status, "missing")

    def test_video_resolves_its_month_and_digest_before_its_exact_bubble(self):
        def cover():
            return read_video_cover(self.source, CHAT, "message_0:1")

        bubble = self.set_up_mini_program()
        self.assertEqual(cover().status, "not_image")
        xml = f'member:\n<msg><videomsg md5="{DIGEST.upper()}"/></msg>'.encode()
        with self.source.open(self.shard) as db:
            db.execute(f'UPDATE "Msg_{CHAT_HASH}" SET local_type=43, message_content=?',
                       (zstandard.ZstdCompressor().compress(xml),))
            db.commit()
        video = self.root / "msg" / "video"
        for month in ("2026-01", "202601", "2026-02"):
            (video / month).mkdir(parents=True)
        (video / "2026-02" / (DIGEST + ".jpg")).write_bytes(PNG)
        (video / "2026-01" / ("a" * 32 + ".jpg")).write_bytes(PNG)
        bubble.with_name(f"2_{STAMP}_b.dat").write_bytes(PNG)
        self.assertEqual(cover().status, "missing")
        bubble.write_bytes(PNG)
        self.assertEqual(cover().data, PNG)
        thumb = video / "2026-01" / (DIGEST + "_thumb.jpg")
        thumb.write_bytes(PNG)
        self.assertEqual(cover().status, "thumbnail")
        full = video / "202601" / (DIGEST + ".jpg")
        with BytesIO() as jpeg:
            Image.new("RGB", (16, 9)).save(jpeg, format="JPEG")
            full.write_bytes(jpeg.getvalue())
        image = cover()
        self.assertEqual((image.status, image.media_type, image.data), ("preview", "image/jpeg", full.read_bytes()))
        self.assertEqual(read_video_cover(self.source, "other", "message_0:1").status, "not_image")
        self.assertEqual(read_video_cover(self.source, CHAT, "message_0:2").status, "not_image")

    def test_native_video_poster_urls_are_lazy_and_plain_or_missing_posters_skip_image_keys(self):
        account = reader.ReaderProfile(account=self.source.account, database_path=str(self.source.root))
        ref = reader.local_account_id(self.source)
        native = {"kind": "video", "type_code": 43, "session_id": CHAT, "source_message_id": "message_0:1",
                  "video_card": {"duration_seconds": 8}}
        app_video = {"kind": "video", "type_code": (53 << 32) | 49, "messageId": "message_0:2",
                     "video_card": {"cover_url": "https://mmbiz.qpic.cn/fixture"}}
        with patch.object(reader, "read_video_cover") as read_cover, patch.object(reader, "image_options") as key_options:
            self.assertEqual(reader.attach_message_images(self.source, [native, app_video]), [])
            read_cover.assert_not_called()
            key_options.assert_not_called()
        self.assertEqual(native["video_card"], {"duration_seconds": 8, "cover_url":
            f"/api/reader/recent/video-cover?account_ref={ref}&session_id=fixture%40chatroom&message_id=message_0%3A1"})
        self.assertEqual(app_video["video_card"]["cover_url"], "https://mmbiz.qpic.cn/fixture")

        with self.source.open(self.shard) as db:
            db.execute(f'UPDATE "Msg_{CHAT_HASH}" SET local_type=43, message_content=?',
                       (f'<videomsg><md5>{DIGEST}</md5></videomsg>',))
            db.commit()
        folder = self.root / "msg" / "video" / "2026-01"
        folder.mkdir(parents=True)
        with patch.object(reader, "local_account_choices", return_value=([account], account)), \
                patch.object(reader, "open_local_account", return_value=self.source), patch.object(reader, "image_options") as options:
            with self.assertRaises(HTTPException) as missing:
                reader.preview_video_cover(ref, CHAT, "message_0:1")
            self.assertEqual(missing.exception.status_code, 404)
            (folder / (DIGEST + ".jpg")).write_bytes(PNG)
            self.assertEqual(reader.preview_video_cover(ref, CHAT, "message_0:1").body, PNG)
            options.assert_not_called()

    def link_resource(self, digest):
        with self.source.open(self.shard.with_name("message_resource.db")) as db:
            db.execute("CREATE TABLE MessageResourceInfo (packed_info, message_local_id, message_create_time, message_local_type, chat_id, message_svr_id)")
            db.execute("CREATE TABLE ChatName2Id (user_name)")
            db.execute("INSERT INTO ChatName2Id VALUES (?)", (CHAT,))
            db.execute("INSERT INTO MessageResourceInfo VALUES (?,1,?,3,1,91)",
                       (b'\x12\x22\x0a\x20' + digest.encode(), STAMP))
            db.commit()

    def test_tiers_and_scope(self):
        self.assertEqual(self.read().status, "missing")
        (self.folder / (DIGEST + "_t.dat")).write_bytes(PNG)
        self.assertEqual(self.read().status, "thumbnail")
        (self.folder / (DIGEST + ".dat")).write_bytes(PNG)
        self.assertEqual(self.read().status, "preview")
        (self.folder / (DIGEST + "_h.dat")).write_bytes(PNG)
        result = self.read()
        self.assertEqual((result.status, result.media_type, result.data), ("original", "image/png", PNG))
        for session, mid in ((CHAT, "../message_0:1"), (CHAT, "message_0:2"), ("other", "message_0:1")):
            self.assertEqual(read_message_image(self.source, session, mid).status, "not_image")

    def test_v2_with_supplied_keys_and_plain_thumbnail_fallback(self):
        aes = b"0123456789abcdef"
        head, middle, tail = PNG[:32], PNG[32:-11], PNG[-11:]
        encrypt = Cipher(algorithms.AES(aes), modes.ECB()).encryptor()
        encoded = (b"\x07\x08V2\x08\x07" + struct.pack("<IIB", len(head), len(tail), 1)
                   + encrypt.update(head + bytes([16]) * 16) + encrypt.finalize() + middle
                   + bytes(byte ^ 0x23 for byte in tail))
        (self.folder / (DIGEST + "_h.dat")).write_bytes(encoded)
        self.assertEqual(self.read().status, "key_required")
        self.assertEqual(self.read(image_aes_key=aes.hex(), image_xor_key="0x22").status, "unreadable")
        self.assertEqual(self.read(image_aes_key="fedcba9876543210", image_xor_key="0x23").status, "unreadable")
        self.assertEqual(self.read(image_aes_key=aes.hex(), image_xor_key="0x23").data, PNG)
        self.assertEqual(self.read(image_aes_key=aes.decode(), image_xor_key=35).status, "original")
        (self.folder / (DIGEST + "_t.dat")).write_bytes(PNG)
        self.assertEqual(self.read().status, "thumbnail")

    def test_packed_message_image_and_legacy_xor(self):
        packed = b'\x1a\x22\x22\x20' + DIGEST.encode()
        with self.source.open(self.shard) as db:
            db.execute(f'UPDATE "Msg_{CHAT_HASH}" SET packed_info_data=?, message_content=NULL', (packed,))
            db.commit()
        (self.folder / (DIGEST + ".dat")).write_bytes(bytes(byte ^ 0x23 for byte in PNG))
        self.assertEqual(self.read(image_xor_key="35").data, PNG)

    def test_original_source_digest_finds_a_separate_hd_variant(self):
        source_digest = "f" * 32
        with self.source.open(self.shard) as db:
            xml = f'<msg><img md5="{DIGEST}" originsourcemd5="{source_digest.upper()}"/></msg>'
            db.execute(f'UPDATE "Msg_{CHAT_HASH}" SET message_content=?', (xml,))
            db.commit()
        (self.folder / (DIGEST + "_t.dat")).write_bytes(PNG)
        (self.folder / (source_digest + "_h.dat")).write_bytes(PNG)
        self.assertEqual(self.read().status, "original")

    def test_resource_lookup_is_scoped_to_chat_and_message(self):
        with self.source.open(self.shard) as db:
            db.execute(f'UPDATE "Msg_{CHAT_HASH}" SET message_content=NULL')
            db.commit()
        path = self.shard.with_name("message_resource.db")
        with self.source.open(path) as db:
            db.execute("CREATE TABLE MessageResourceInfo (packed_info, message_local_id, message_create_time, message_local_type, chat_id, message_svr_id)")
            db.execute("CREATE TABLE ChatName2Id (user_name)")
            db.executemany("INSERT INTO ChatName2Id VALUES (?)", [("elsewhere",), (CHAT,)])
            db.execute("INSERT INTO MessageResourceInfo VALUES (?,1,?,3,1,91)", (b'\x12\x22\x0a\x20' + DIGEST.encode(), STAMP))
            db.commit()
        (self.folder / (DIGEST + "_h.dat")).write_bytes(PNG)
        self.assertEqual(self.read().status, "missing")
        with self.source.open(path) as db:
            db.execute("UPDATE MessageResourceInfo SET chat_id=2")
            db.commit()
        self.assertEqual(self.read().status, "original")

    def test_resource_original_wins_over_message_thumbnail_and_preview(self):
        resource = "a" * 32
        self.link_resource(resource)
        (self.folder / (resource + "_h.dat")).write_bytes(PNG)
        for suffix in ("_t", ""):
            with self.subTest(message_variant=suffix):
                candidate = self.folder / (DIGEST + suffix + ".dat")
                candidate.write_bytes(PNG)
                result = self.read()
                self.assertEqual((result.status, result.data), ("original", PNG))
                candidate.unlink()

    def test_preview_wins_over_thumbnail_across_both_digest_sources(self):
        resource = "a" * 32
        self.link_resource(resource)
        for message_suffix, resource_suffix in (("_t", ""), ("", "_t")):
            with self.subTest(message_variant=message_suffix):
                message_file = self.folder / (DIGEST + message_suffix + ".dat")
                resource_file = self.folder / (resource + resource_suffix + ".dat")
                message_file.write_bytes(PNG)
                resource_file.write_bytes(PNG)
                self.assertEqual(self.read().status, "preview")
                message_file.unlink()
                resource_file.unlink()

    def test_bubble_preview_requires_a_matching_digest_and_larger_dimensions(self):
        def picture(width, height):
            with BytesIO() as data:
                Image.new("RGB", (width, height)).save(data, format="JPEG")
                return data.getvalue()

        thumb = picture(12, 16)
        larger = picture(18, 24)
        (self.folder / (DIGEST + "_t.dat")).write_bytes(thumb)
        bubble = self.root / "cache" / "2026-01" / "Message" / CHAT_HASH / "Bubble"
        bubble.mkdir(parents=True)
        (bubble / ("b" * 32 + "_b.dat")).write_bytes(larger)
        self.assertEqual(self.read().status, "thumbnail")

        resource = "a" * 32
        self.link_resource(resource)
        candidate = bubble / (resource + "_b.dat")
        for alternative in (thumb, picture(20, 5), b"broken image"):
            candidate.write_bytes(alternative)
            result = self.read()
            self.assertEqual((result.status, result.data), ("thumbnail", thumb))

        candidate.write_bytes(larger)
        result = self.read()
        self.assertEqual((result.status, result.data), ("preview", larger))
        (self.folder / (DIGEST + ".dat")).write_bytes(PNG)
        self.assertEqual(self.read().data, PNG)

    def test_readable_thumbnail_survives_resource_lookup_and_decode_failures(self):
        (self.folder / (DIGEST + "_t.dat")).write_bytes(PNG)
        with patch("server.history_images._resource_digest", side_effect=SourceError("fixture resource unavailable")):
            result = self.read()
            self.assertEqual((result.status, result.data), ("thumbnail", PNG))
        resource = "a" * 32
        self.link_resource(resource)
        # An existing V2 original whose key is unavailable must not replace a
        # usable thumbnail with a locked-image result.
        encrypted = b"\x07\x08V2\x08\x07" + struct.pack("<IIB", 16, 0, 1) + bytes(32)
        (self.folder / (resource + "_h.dat")).write_bytes(encrypted)
        self.assertEqual(self.read().status, "thumbnail")

    def test_message_original_does_not_need_a_resource_lookup(self):
        (self.folder / (DIGEST + "_h.dat")).write_bytes(PNG)
        with patch("server.history_images._resource_digest") as resource:
            self.assertEqual(self.read().status, "original")
            resource.assert_not_called()

    def test_does_not_open_a_file_outside_the_attachment_directory(self):
        other = self.root.parent / "other-account"
        other.mkdir()
        (other / (DIGEST + "_h.dat")).write_bytes(PNG)
        self.folder.rmdir()
        if os.name == "nt":
            import _winapi
            _winapi.CreateJunction(str(other), str(self.folder))
        else:
            self.folder.symlink_to(other, target_is_directory=True)
        self.assertEqual(self.read().status, "missing")

    def test_image_keys_respect_account_and_validate_only_public_errors(self):
        local_data = self.root.parent / "local-data"
        local_data.mkdir()
        shared = local_data / "image-keys.json"
        shared.write_text(json.dumps({"image_xor_key": "0x23", "image_aes_key": "0123456789abcdef", "extra": 1}))
        self.assertEqual(load_image_keys(local_data, "a", allow_shared=False), {})
        self.assertEqual(load_image_keys(local_data, "a", allow_shared=True),
                         {"image_xor_key": 35, "image_aes_key": "0123456789abcdef"})
        private = local_data / "a" / "image-keys.json"
        private.parent.mkdir()
        private.write_text('{"image_xor_key": 0}')
        self.assertEqual(load_image_keys(local_data, "a", allow_shared=True), {"image_xor_key": 0})
        for value in ({"image_xor_key": True}, {"image_xor_key": 256}, {"image_aes_key": "do-not-echo"}):
            private.write_text(json.dumps(value))
            with self.assertRaises(SourceError) as failure:
                load_image_keys(local_data, "a", allow_shared=False)
            self.assertNotIn("do-not-echo", str(failure.exception))
