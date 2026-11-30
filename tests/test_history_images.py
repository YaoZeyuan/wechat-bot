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
from pathlib import Path

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

from server.ciphertalk import SourceError
from server.history_images import load_image_keys, read_message_image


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
