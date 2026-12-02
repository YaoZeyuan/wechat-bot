import json
import os
import struct
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

from server import image_keys
from server.history_images import V2, _decode, load_image_keys
from tests.test_history_images import PNG


class ImageKeyTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.data = self.root / "local-data"
        self.source = SimpleNamespace(account="wxid_fixture", root=self.root / "wxid_fixture" / "db_storage")
        self.code = 0x12345600
        config = self.root / "roaming" / "Tencent" / "xwechat" / "net" / "kvcomm"
        config.mkdir(parents=True)
        (config / f"key_{self.code}_test.statistic").touch()
        (config / "key_4294967296_invalid.statistic").touch()
        (config / "key_42_decoy.statistic").touch()
        env = patch.dict(os.environ, {"APPDATA": str(self.root / "roaming"),
                                      "LOCALAPPDATA": str(self.root / "local")})
        owner = patch.object(image_keys, "_owner_contact", return_value={"username": self.source.account})
        for item in (env, owner):
            item.start()
            self.addCleanup(item.stop)
        self.addCleanup(image_keys._failed_attempts.clear)
        image_keys._failed_attempts.clear()

    def sample(self, owner="wxid_fixture", corrupted=False):
        keys = image_keys.derive_keys(self.code, owner)
        cipher = Cipher(algorithms.AES(keys["image_aes_key"].encode("ascii")), modes.ECB()).encryptor()
        head, middle, tail = PNG[:32], PNG[32:-11], PNG[-11:]
        encoded = (V2 + struct.pack("<IIB", len(head), len(tail), 1)
                   + cipher.update(head + bytes([16]) * 16) + cipher.finalize()
                   + middle + bytes(byte ^ keys["image_xor_key"] for byte in tail))
        if corrupted:
            encoded = encoded[:-1] + bytes([encoded[-1] ^ 1])
        folder = self.source.root.parent / "msg" / "attach" / "fixture" / "2026-11" / "Img"
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "fixture_t.dat").write_bytes(encoded)
        return encoded, keys

    def test_local_candidates_are_validated_saved_and_reused_including_zero_xor(self):
        encoded, expected = self.sample()
        actual = image_keys.ensure_image_keys(self.source, self.data)
        self.assertEqual(actual, expected)
        self.assertEqual(_decode(encoded, actual["image_aes_key"], actual["image_xor_key"], "thumbnail").data, PNG)
        self.assertEqual(load_image_keys(self.data, self.source.account, allow_shared=False), expected)
        with patch.object(image_keys, "candidate_codes", side_effect=AssertionError("cached keys must be reused")):
            self.assertEqual(image_keys.ensure_image_keys(self.source, self.data), expected)

    def test_wrong_account_or_damaged_image_does_not_create_keys(self):
        self.sample(owner="wxid_someone_else")
        self.assertEqual(image_keys.ensure_image_keys(self.source, self.data), {})
        self.assertFalse(self.data.exists())
        image_keys._failed_attempts.clear()
        self.sample(corrupted=True)
        self.assertEqual(image_keys.ensure_image_keys(self.source, self.data), {})
        self.assertFalse(self.data.exists())

    def test_missing_samples_and_numeric_decoys_are_ignored(self):
        self.assertEqual(image_keys.candidate_codes(), [42, self.code])
        self.assertEqual(image_keys.ensure_image_keys(self.source, self.data), {})
        self.assertFalse(self.data.exists())

    def test_key_cache_is_separate_for_each_account(self):
        self.sample()
        image_keys.ensure_image_keys(self.source, self.data)
        other = SimpleNamespace(account="wxid_other", root=self.root / "wxid_other" / "db_storage")
        self.assertEqual(image_keys.ensure_image_keys(other, self.data), {})
        stored = json.loads((self.data / self.source.account / "image-keys.json").read_text())
        self.assertEqual(set(stored), {"image_aes_key", "image_xor_key"})
        self.assertFalse((self.data / other.account).exists())

    def test_original_can_validate_keys_when_thumbnail_is_absent(self):
        _, expected = self.sample()
        sample = next((self.source.root.parent / "msg").rglob("*_t.dat"))
        sample.rename(sample.with_name("fixture_h.dat"))
        self.assertEqual(image_keys.ensure_image_keys(self.source, self.data), expected)
