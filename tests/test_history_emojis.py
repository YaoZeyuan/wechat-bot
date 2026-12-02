import base64
import hashlib
import http.client
import io
import json
import socket
import sqlite3
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.error import HTTPError

import zstandard
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

from server import history_emojis as emojis
from server.ciphertalk import SourceError
from server.sqlcipher_reader import SqlCipherReader


# Two frames, loop extension and different frame delays: the transport must keep all bytes.
FRAME = b"\x21\xf9\x04\x00\x0a\x00\x00\x00\x2c\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02\x44\x01\x00"
GIF = (b"GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff"
       b"\x21\xff\x0bNETSCAPE2.0\x03\x01\x00\x00\x00" + FRAME + FRAME + b";")
DIGEST = hashlib.md5(GIF, usedforsecurity=False).hexdigest()
CHAT = "fixture@chatroom"
TABLE = "Msg_" + hashlib.md5(CHAT.encode(), usedforsecurity=False).hexdigest()
URL = "https://vweixinf.tc.qq.com/110/stodownload?filekey=private-resource-token"
KEY = bytes.fromhex("0123456789abcdef0123456789abcdef")


def encrypt(data, key):
    pad = 16 - len(data) % 16
    cipher = Cipher(algorithms.AES(key), modes.CBC(key)).encryptor()
    return cipher.update(data + bytes([pad]) * pad) + cipher.finalize()


class FixtureSource:
    def __init__(self, root, account="wxid_fixture"):
        self.root = root
        self.account = account

    @contextmanager
    def open(self, path):
        with closing(sqlite3.connect(path)) as db:
            db.row_factory = sqlite3.Row
            yield db


class Response(io.BytesIO):
    status = 200

    def __init__(self, data, *, headers=None, url=URL):
        super().__init__(data)
        self.headers = headers or {}
        self.url = url

    def geturl(self):
        return self.url


class HistoryEmojiTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve() / "wxid_fixture"
        self.source = FixtureSource(self.root / "db_storage")
        self.local = self.root.parent / "local-data"
        self.persist = self.root / "business" / "emoticon" / "Persist"
        self.persist.mkdir(parents=True)
        self.shard = self.source.root / "message" / "message_0.db"
        self.shard.parent.mkdir(parents=True)
        with self.source.open(self.shard) as db:
            db.execute(f'CREATE TABLE "{TABLE}" (local_id, local_type, message_content, compress_content)')
            db.execute(f'INSERT INTO "{TABLE}" VALUES (1, 47, ?, NULL)',
                       (f'<msg><emoji md5="{DIGEST}" cdnurl="{URL}" aeskey="{KEY.hex()}"/></msg>',))
            db.commit()
        candidates = patch.object(emojis, "candidate_codes", return_value=[])
        self.codes = candidates.start()
        self.addCleanup(candidates.stop)
        owner = patch.object(emojis, "_owner_contact", return_value={"username": "wxid_fixture"})
        self.owner = owner.start()
        self.addCleanup(owner.stop)

    def read(self, **kwargs):
        return emojis.read_message_emoji(self.source, CHAT, "message_0:1", local_data=self.local, **kwargs)

    def content(self, value, *, compressed=None, type_code=47):
        with self.source.open(self.shard) as db:
            db.execute(f'UPDATE "{TABLE}" SET message_content=?, compress_content=?, local_type=?',
                       (value, compressed, type_code))
            db.commit()

    def key_path(self):
        return self.local / self.source.account / "emoticon-keys.json"

    def test_plain_animated_gif_keeps_all_frames_and_caches_without_deriving_keys(self):
        self.assertEqual(self.read().status, "missing")
        path = self.persist / DIGEST
        path.write_bytes(GIF)
        result = self.read()
        self.assertEqual((result.status, result.media_type, result.data), ("original", "image/gif", GIF))
        self.assertEqual(result.data.count(FRAME), 2)
        self.codes.assert_not_called()
        path.unlink()
        self.assertEqual(self.read().data, GIF)

    def test_encrypted_local_original_derives_offline_and_saves_only_verified_key(self):
        seed = 123456789
        key = hashlib.md5(f"{seed}wxid_fixtureEMOTICON".encode(), usedforsecurity=False).digest()
        (self.persist / DIGEST).write_bytes(encrypt(GIF, key))
        self.codes.return_value = [1, seed]
        self.assertEqual(self.read().data, GIF)
        self.assertEqual(json.loads(self.key_path().read_text())["emoticon_aes_key"], key.hex())
        self.owner.assert_called_once_with(self.source)
        (self.local / self.source.account / "emoticons" / (DIGEST + ".bin")).unlink()
        self.codes.reset_mock()
        self.assertEqual(self.read().data, GIF)
        self.codes.assert_not_called()

    def test_wrong_key_digest_padding_and_unknown_data_never_become_a_gif(self):
        (self.persist / DIGEST).write_bytes(encrypt(GIF, KEY))
        self.codes.return_value = [123]
        self.assertEqual(self.read().status, "key_required")
        self.assertFalse(self.key_path().exists())
        other = GIF.replace(b"\x0a\x00", b"\x0b\x00")
        (self.persist / DIGEST).write_bytes(other)
        self.assertEqual(self.read().status, "unreadable")
        self.assertEqual(emojis._decrypt(encrypt(GIF, KEY)[:-1], KEY), b"")
        self.assertIsNone(emojis._media(b"not-an-image", DIGEST).data)

    def test_thumbnail_is_available_but_does_not_persist_unverified_key(self):
        seed = 123
        key = hashlib.md5(f"{seed}wxid_fixtureEMOTICON".encode(), usedforsecurity=False).digest()
        thumb = self.persist.parent / "Thumb" / (DIGEST + ".thumb")
        thumb.parent.mkdir()
        thumbnail = GIF.replace(b"\x0a\x00", b"\x0b\x00")
        thumb.write_bytes(encrypt(thumbnail, key))
        self.codes.return_value = [seed]
        self.assertEqual((self.read().status, self.read().data), ("thumbnail", thumbnail))
        self.assertFalse(self.key_path().exists())

    def test_exact_account_chat_message_and_type_are_required(self):
        (self.persist / DIGEST).write_bytes(GIF)
        for chat, mid in ((CHAT, "../message_0:1"), (CHAT, "message_0:2"), ("other", "message_0:1"),
                          (CHAT, "message_0:9999999999999999999")):
            self.assertEqual(emojis.read_message_emoji(self.source, chat, mid, local_data=self.local).status, "not_image")
        self.content(f'<msg><emoji md5="{DIGEST}"/></msg>', type_code=3)
        self.assertEqual(self.read().status, "not_image")

    def test_malformed_xml_and_compressed_message_fallback(self):
        (self.persist / DIGEST).write_bytes(GIF)
        for value in ("<msg><emoji", '<msg><emoji md5="../other"/></msg>',
                      '<!DOCTYPE msg [<!ENTITY x "secret">]><msg><emoji md5="&x;"/></msg>'):
            self.content(value)
            self.assertEqual(self.read().status, "unreadable")
        content = zstandard.ZstdCompressor().compress(f'fixture:\n<msg><emoji md5="{DIGEST}"/></msg>'.encode())
        self.content(None, compressed=content)
        self.assertEqual(self.read().data, GIF)

    def test_cross_account_junction_and_cache_directory_are_rejected(self):
        other = self.root.parent / "other-account"
        other.mkdir()
        (other / DIGEST).write_bytes(GIF)
        alias = self.local / self.source.account
        (self.persist / DIGEST).write_bytes(GIF)
        resolve = Path.resolve

        def redirected(path, *args, **kwargs):
            for junction in redirected.targets:
                if path.is_relative_to(junction):
                    return other / path.relative_to(junction)
            return resolve(path, *args, **kwargs)

        # Simulate Windows junction resolution without requiring junction creation privileges.
        redirected.targets = [self.persist]
        with patch.object(Path, "resolve", redirected):
            self.assertEqual(self.read().status, "missing")
            redirected.targets.append(alias)
            with self.assertRaises(SourceError):
                self.read()
        self.source.account = "../other-account"
        with self.assertRaises(SourceError):
            self.read()

    def test_download_is_opt_in_and_success_is_cached_per_account(self):
        with patch.object(emojis, "_download", return_value=GIF) as download:
            self.assertEqual(self.read().status, "missing")
            download.assert_not_called()
            self.assertEqual(self.read(allow_download=True).data, GIF)
            self.assertEqual(self.read(allow_download=True).data, GIF)
            download.assert_called_once_with(URL)
        self.source.account = "second-account"
        self.assertEqual(self.read().status, "missing")

    def test_local_thumbnail_does_not_hide_downloadable_original_animation(self):
        thumb = self.persist.parent / "Thumb" / (DIGEST + ".thumb")
        thumb.parent.mkdir()
        thumb.write_bytes(GIF.replace(b"\x0a\x00", b"\x0b\x00"))
        self.assertEqual(self.read().status, "thumbnail")
        with patch.object(emojis, "_download", return_value=None):
            self.assertEqual(self.read(allow_download=True).status, "thumbnail")
        with emojis._negative_lock:
            emojis._negative.clear()
        with patch.object(emojis, "_download", return_value=GIF):
            result = self.read(allow_download=True)
            self.assertEqual((result.status, result.data), ("original", GIF))

    def test_encrypted_cdn_and_plaintext_with_aes_key(self):
        with patch.object(emojis, "_download", side_effect=[None, encrypt(GIF, KEY)]):
            self.content(f'<msg><emoji md5="{DIGEST}" aeskey="{KEY.hex()}" '
                         f'cdnurl="{URL}" encrypturl="{URL}&amp;encrypted=1"/></msg>')
            self.assertEqual(self.read(allow_download=True).data, GIF)
        with patch.object(emojis, "_download", return_value=GIF):
            self.assertEqual(emojis._remote_image({"aeskey": KEY.hex(), "cdnurl": URL}, DIGEST).data, GIF)
        with patch.object(emojis, "_download", return_value=encrypt(GIF, KEY)):
            self.assertIsNone(emojis._remote_image({"aeskey": "00" * 16, "cdnurl": URL}, DIGEST).data)

    def test_failure_has_short_negative_cache_and_concurrent_requests_download_once(self):
        with patch.object(emojis, "_download", return_value=None) as download:
            self.read(allow_download=True)
            calls = download.call_count
            self.read(allow_download=True)
            self.assertEqual(download.call_count, calls)
        with emojis._negative_lock:
            emojis._negative.clear()
        with patch.object(emojis, "_download", return_value=GIF) as download:
            with ThreadPoolExecutor(max_workers=4) as pool:
                results = list(pool.map(lambda _: self.read(allow_download=True), range(4)))
            self.assertTrue(all(result.data == GIF for result in results))
            download.assert_called_once_with(URL)


class EmojiDownloadTests(unittest.TestCase):
    def test_url_whitelist_preserves_xml_scheme_and_rejects_credentials_ports_and_tricks(self):
        http_url = URL.replace("https:", "http:")
        self.assertEqual(emojis._safe_url(http_url), http_url)
        self.assertEqual(emojis._safe_url(URL), URL)
        self.assertTrue(emojis._safe_url("https://wxapp.tc.qq.com/a"))
        self.assertTrue(emojis._safe_url("https://mmbiz.qpic.cn/a"))
        self.assertTrue(emojis._safe_url("https://vweixinf.tc.qq.com:443/a"))
        self.assertTrue(emojis._safe_url("http://vweixinf.tc.qq.com:80/a"))
        for value in ("http://127.0.0.1/a", "file:///a", "https://vweixinf.tc.qq.com.evil.test/a",
                      "https://evilqpic.cn/a", "https://user@vweixinf.tc.qq.com/a",
                      "https://vweixinf.tc.qq.com:444/a", URL + "\n", URL + "#fragment",
                      "http://vweixinf.tc.qq.com:443/a", "https://vweixinf.tc.qq.com:80/a",
                      "https://vweixinf.tc.qq.com\\@evil.test/a"):
            self.assertEqual(emojis._safe_url(value), "", value)
        with patch.object(emojis, "build_opener") as opener:
            self.assertIsNone(emojis._download("https://evil.test/a"))
            opener.assert_not_called()

    def test_dns_requires_every_endpoint_to_be_public(self):
        def address(ip):
            return (socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 443))
        with patch.object(socket, "getaddrinfo", return_value=[address("1.1.1.1")]):
            self.assertEqual(emojis._public_addresses("vweixinf.tc.qq.com"), ["1.1.1.1"])
        for ip in ("127.0.0.1", "10.0.0.1", "169.254.169.254", "::1", "fc00::1", "224.0.0.1"):
            with patch.object(socket, "getaddrinfo", return_value=[address("1.1.1.1"), address(ip)]):
                with self.assertRaises(ValueError):
                    emojis._public_addresses("vweixinf.tc.qq.com")

    def test_connection_pins_validated_ip_and_preserves_tls_hostname(self):
        handler = emojis._PinnedHTTPSHandler(["1.1.1.1"])
        with patch.object(handler, "do_open") as opened, patch.object(socket, "create_connection") as connect:
            handler.https_open(Mock())
            factory = opened.call_args.args[0]
            connection = factory("vweixinf.tc.qq.com", context=handler._context)
            connection._create_connection(("vweixinf.tc.qq.com", 443), 10)
            connect.assert_called_once_with(("1.1.1.1", 443), 10, None)
            self.assertEqual(connection.host, "vweixinf.tc.qq.com")
            self.assertTrue(handler._context.check_hostname)

        http_handler = emojis._PinnedHTTPHandler(["1.1.1.1"])
        with patch.object(http_handler, "do_open") as opened, patch.object(socket, "create_connection") as connect:
            http_handler.http_open(Mock())
            factory = opened.call_args.args[0]
            connection = factory("vweixinf.tc.qq.com")
            connection._create_connection(("vweixinf.tc.qq.com", 80), 10)
            connect.assert_called_once_with(("1.1.1.1", 80), 10, None)
            self.assertEqual(connection.host, "vweixinf.tc.qq.com")
            self.assertNotIsInstance(connection, http.client.HTTPSConnection)

    def test_download_uses_original_http_and_does_not_downgrade_https_failure(self):
        http_url = URL.replace("https:", "http:")
        with patch.object(emojis, "_public_addresses", return_value=["1.1.1.1"]) as addresses, \
                patch.object(emojis, "build_opener") as build:
            build.return_value.open.return_value = Response(GIF, url=http_url)
            self.assertEqual(emojis._download(http_url), GIF)
            addresses.assert_called_once_with("vweixinf.tc.qq.com", 80)
            self.assertIsInstance(build.call_args.args[-1], emojis._PinnedHTTPHandler)
            self.assertEqual(build.return_value.open.call_args.args[0].full_url, http_url)
            build.reset_mock()
            addresses.reset_mock()
            build.return_value.open.side_effect = emojis.ssl.SSLCertVerificationError("hostname mismatch")
            self.assertIsNone(emojis._download(URL))
            addresses.assert_called_once_with("vweixinf.tc.qq.com", 443)
            self.assertIsInstance(build.call_args.args[-1], emojis._PinnedHTTPSHandler)
            self.assertEqual(build.return_value.open.call_args.args[0].full_url, URL)
            self.assertEqual(build.return_value.open.call_count, 1)

    def test_bounded_https_response_and_redirects(self):
        with patch.object(emojis, "_public_addresses", return_value=["1.1.1.1"]), \
                patch.object(emojis, "build_opener") as build:
            build.return_value.open.return_value = Response(GIF)
            self.assertEqual(emojis._download(URL), GIF)
            request = build.return_value.open.call_args.args[0]
            self.assertEqual(request.full_url, URL)
            self.assertEqual(build.return_value.open.call_args.kwargs["timeout"], emojis.DOWNLOAD_TIMEOUT)
            build.return_value.open.return_value = Response(GIF, url="https://other.test/a")
            self.assertIsNone(emojis._download(URL))
            build.return_value.open.side_effect = HTTPError(URL, 302, "redirect", {}, None)
            self.assertIsNone(emojis._download(URL))
            build.return_value.open.side_effect = None
            for headers, data in (({"Content-Length": str(emojis.MAX_BYTES + 1)}, GIF),
                                  ({"Content-Length": "not-a-number"}, GIF),
                                  ({}, b"a" * 33)):
                with patch.object(emojis, "MAX_BYTES", 32):
                    build.return_value.open.return_value = Response(data, headers=headers)
                    self.assertIsNone(emojis._download(URL))
        self.assertIsNone(emojis._NoRedirect().redirect_request(Mock(), None, 302, "", {}, "https://example.com"))


class EmojiMessageTests(unittest.TestCase):
    def setUp(self):
        self.reader = object.__new__(SqlCipherReader)
        self.reader.account = "self"

    def message(self, content, type_code=47):
        return self.reader.message({"user_name": "sender", "local_type": type_code, "message_content": content,
                                    "local_id": 1, "create_time": 1, "message_source": None}, "message_0")

    def test_localized_store_captions_from_reported_messages(self):
        samples = (
            ("CgsKBXpoX2NuEgJoaQoJCgV6aF90dxIACgsKB2RlZmF1bHQSAA==", "hi"),
            ("Cg4KB2RlZmF1bHQSA+WlvQ==", "好"),
        )
        for encoded, expected in samples:
            with self.subTest(expected=expected):
                xml = f'<msg><emoji productid="pack" desc="{encoded}"/></msg>'
                item = self.message(zstandard.ZstdCompressor().compress(xml.encode()))
                self.assertEqual(item["message_label"], expected)

    def test_locale_priority_across_caption_fields_and_fallbacks(self):
        def encoded(*pairs):
            # Each fixture entry is short enough for a one-byte protobuf length.
            def field(tag, payload):
                assert len(payload) < 128
                return bytes((tag, len(payload))) + payload

            entries = (field(10, locale.encode()) + field(18, caption.encode()) for locale, caption in pairs)
            return base64.b64encode(b"".join(field(10, entry) for entry in entries)).decode()

        default = encoded(("default", "默认"))
        chinese = encoded(("zh_cn", "摊手"))
        long_pack = encoded(("en", "x" * 80), ("fr", "y" * 80), ("de", "z" * 80), ("zh_cn", "招手"))
        self.assertGreater(len(long_pack), 300)
        truncated = base64.b64encode(base64.b64decode(chinese)[:-1]).decode()
        for desc, attached, expected in (
            (default, chinese, "摊手"),
            (encoded(("zh_cn", ""), ("default", "挥手")), "", "挥手"),
            (encoded(("zh_tw", "早安")), "", "商店表情"),
            (long_pack, "", "招手"),
            (truncated, "", "商店表情"),
            ("wave", "", "wave"),
            ("普通配文", "", "普通配文"),
        ):
            with self.subTest(expected=expected, desc=desc[:20]):
                xml = f'<msg><emoji productid="pack" desc="{desc}" attachedtext="{attached}"/></msg>'
                self.assertEqual(self.message(xml)["message_label"], expected)

    def test_custom_store_and_caption_keep_private_metadata_out_of_history(self):
        for attributes, label in (("", "自定义表情"), ('productid="pack"', "商店表情"),
                                  ('productid="pack" desc="摊手"', "摊手"),
                                  ('productid="pack" attachedtext="挥手"', "挥手"),
                                  ('productid="pack" desc="拍一拍"', "拍一拍")):
            xml = f'<msg><emoji {attributes} md5="{DIGEST}" cdnurl="{URL}" aeskey="{KEY.hex()}"/></msg>'
            item = self.message(zstandard.ZstdCompressor().compress(xml.encode()))
            self.assertEqual((item["kind"], item["message_label"], item["text"]), ("emoji", label, ""))
            self.assertEqual(item["sender"]["username"], "sender")
            self.assertFalse(item["is_system_notice"])
            self.assertNotIn(KEY.hex(), json.dumps(item))
            self.assertNotIn("private-resource-token", json.dumps(item))
        self.assertEqual(self.message("<bad>")["message_label"], "自定义表情")
        self.assertEqual(self.message('<msg><emoji productid="x"/><attachedtext>配文</attachedtext></msg>')["message_label"], "配文")

    def test_system_notice_flag_is_type_based_not_caption_based(self):
        self.assertTrue(self.message("系统文字", 10000)["is_system_notice"])
        self.assertTrue(self.message("系统文字", 10002)["is_system_notice"])
        pat = '<msg><appmsg><type>62</type><title>甲拍了拍乙</title></appmsg></msg>'
        self.assertTrue(self.message(pat, (62 << 32) | 49)["is_system_notice"])
        self.assertFalse(self.message("拍一拍", 1)["is_system_notice"])
