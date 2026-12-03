import hashlib
import io
import os
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.error import HTTPError
from unittest.mock import Mock, patch

from PIL import Image

from server import wechat_cdn_cache as cdn


ACCOUNT = "a" * 24
OTHER = "b" * 24
ORIGIN = "https://shmmsns.qpic.cn/mmsns/" + "x" * 32


def sample(format="PNG"):
    data = io.BytesIO()
    Image.new("RGB", (4, 3), "green").save(data, format)
    return data.getvalue()


class CdnImageCacheTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.photo = {"url": ORIGIN + "/0", "token": "example+signature", "enc_idx": "1"}
        self.thumb = {"url": ORIGIN + "/150"}

    def test_cipher_matches_known_format_and_partial_last_word(self):
        # Synthetic seed 123, independently checked against the format implementation.
        stream = bytes.fromhex("7168c2f1072a4232913221fcf35933eb2d726b729001c3846959eea9f70848ce")
        for length in (1, 7, 8, 9, 31, 32):
            self.assertEqual(cdn._decode_media(bytes(length), "123"), stream[:length])

    def test_fetch_decodes_once_and_indexes_only_verified_bytes(self):
        payload = sample()
        descriptor = dict(self.photo, key="123", md5="0" * 32)
        with patch.object(cdn, "_download", return_value=cdn._decode_media(payload, "123")) as get:
            path, mime = cdn.fetch_cdn_image(self.root, ACCOUNT, descriptor)
            self.assertEqual(mime, "image/png")
            self.assertEqual(path.read_bytes(), payload)
            self.assertEqual(get.call_args.args[0], ORIGIN + "/0?token=example%2Bsignature&idx=1")
            self.assertEqual(cdn.fetch_cdn_image(self.root, ACCOUNT, dict(descriptor, token="rotated")), (path, mime))
            get.assert_called_once()
        real = hashlib.md5(payload, usedforsecurity=False).hexdigest()
        self.assertEqual(cdn.cached_image_by_digest(self.root, ACCOUNT, real), (path, mime))
        self.assertIsNone(cdn.cached_image_by_digest(self.root, ACCOUNT, descriptor["md5"]))
        self.assertIsNone(cdn.cached_image_by_digest(self.root, OTHER, real))
        self.assertIsNone(cdn.cached_cdn_image(self.root, OTHER, descriptor))
        path.write_bytes(b"corrupt")
        self.assertIsNone(cdn.cached_cdn_image(self.root, ACCOUNT, descriptor))

    def test_size_variant_and_query_identifier_are_preserved(self):
        with patch.object(cdn, "_download", return_value=sample()):
            self.assertIsNotNone(cdn.fetch_cdn_image(self.root, ACCOUNT, self.thumb, thumbnail=True))
            self.assertIsNone(cdn.cached_cdn_image(self.root, ACCOUNT, self.thumb))
            self.assertIsNone(cdn.cached_cdn_image(self.root, ACCOUNT, self.photo, thumbnail=True))
            first = {"url": "https://mmsns.qpic.cn/download?token=first"}
            cdn.fetch_cdn_image(self.root, ACCOUNT, first)
            self.assertIsNone(cdn.cached_cdn_image(self.root, ACCOUNT, dict(url="https://mmsns.qpic.cn/download?token=second")))
            signed = dict(url=ORIGIN + "/0?size=small&token=123")
            cdn.fetch_cdn_image(self.root, ACCOUNT, signed)
            self.assertIsNone(cdn.cached_cdn_image(self.root, ACCOUNT, dict(url=ORIGIN + "/0?size=large")))
        refs = list(self.root.rglob("*.ref"))
        self.assertTrue(refs)
        self.assertTrue(all(len(ref.read_bytes()) == 32 for ref in refs))

    def test_new_blob_is_verified_across_cache_restarts_and_changes_invalidate_it(self):
        payload = sample()
        with patch.object(cdn, "_download", return_value=payload):
            path, mime = cdn.fetch_cdn_image(self.root, ACCOUNT, self.photo)
        proof = self.root / ACCOUNT / "verified" / (path.stem + ".v1")
        self.assertTrue(proof.is_file())
        cdn._check_file.cache_clear()
        with patch.object(cdn, "_image_mime", side_effect=AssertionError("Unexpected decoding after download")):
            self.assertEqual(cdn.CdnImageCacheIndex(self.root, ACCOUNT).by_url(self.photo, False), (path, mime))
        original = path.stat()
        damaged = b"?" * len(payload)
        path.write_bytes(damaged)
        os.utime(path, ns=(original.st_atime_ns, original.st_mtime_ns))
        self.assertIsNone(cdn.cached_image_by_digest(self.root, ACCOUNT, path.stem))
        replacement = path.with_suffix(".new")
        replacement.write_bytes(damaged)
        os.utime(replacement, ns=(original.st_atime_ns, original.st_mtime_ns))
        os.replace(replacement, path)
        cdn._check_file.cache_clear()
        self.assertIsNone(cdn.cached_cdn_image(self.root, ACCOUNT, self.photo))

    def test_legacy_cache_backfills_proof_and_recovers_from_missing_or_corrupt_metadata(self):
        payload = sample()
        digest = hashlib.md5(payload, usedforsecurity=False).hexdigest()
        blob = self.root / ACCOUNT / "blobs" / (digest + ".img")
        blob.parent.mkdir(parents=True)
        blob.write_bytes(payload)
        proof = self.root / ACCOUNT / "verified" / (digest + ".v1")
        with patch.object(cdn, "_image_mime", wraps=cdn._image_mime) as verify:
            self.assertEqual(cdn.cached_image_by_digest(self.root, ACCOUNT, digest), (blob, "image/png"))
            verify.assert_called_once()
            self.assertTrue(proof.exists())
            cdn._check_file.cache_clear()
            self.assertEqual(cdn.cached_image_by_digest(self.root, ACCOUNT, digest), (blob, "image/png"))
            verify.assert_called_once()
            proof.write_bytes(b"image/jpeg\n" + bytes(32))  # Valid-looking MIME, damaged file binding.
            cdn._check_file.cache_clear()
            self.assertEqual(cdn.cached_image_by_digest(self.root, ACCOUNT, digest), (blob, "image/png"))
            self.assertEqual(verify.call_count, 2)
            proof.unlink()
            proof.parent.rmdir()
            proof.parent.write_bytes(b"not a directory")
            cdn._check_file.cache_clear()
            self.assertEqual(cdn.cached_image_by_digest(self.root, ACCOUNT, digest), (blob, "image/png"))
            self.assertEqual(verify.call_count, 3)

    def test_export_index_skips_missing_paths_and_verifies_hits(self):
        with patch.object(cdn, "_download", return_value=sample()):
            path, mime = cdn.fetch_cdn_image(self.root, ACCOUNT, self.photo)
        index = cdn.CdnImageCacheIndex(self.root, ACCOUNT)
        digest = path.stem
        self.assertEqual(index.by_digest(digest), (path, mime))
        self.assertEqual(index.by_url(self.photo, False), (path, mime))
        with patch.object(cdn, "_cached_pointer", side_effect=AssertionError("unexpected file lookup")), \
                patch.object(cdn, "_cached_blob", side_effect=AssertionError("unexpected file lookup")):
            self.assertIsNone(index.by_url(self.thumb, True))
            self.assertIsNone(index.by_digest("0" * 32))
        path.write_bytes(b"corrupt")
        self.assertIsNone(index.by_url(self.photo, False))
        self.assertIsNone(index.by_digest(digest))

    def test_only_exact_https_cdn_hosts_are_contacted(self):
        self.assertEqual(cdn._resource({"url": ORIGIN.replace("https:", "http:") + "/0"})[0], ORIGIN + "/0")
        for value in ("https://shmmsns.qpic.cn.evil.org/sns", "https://127.0.0.1/x", "file:///x",
                      "http://shmmsns.qpic.cn:80/x", "https://shmmsns.qpic.cn:443/x", "https://u@shmmsns.qpic.cn/x",
                      ORIGIN + "/0#fragment", ORIGIN + "\\x", ORIGIN + "\nx", "//mmsns.qpic.cn/path"):
            with self.subTest(url=value), patch.object(cdn, "_download") as get:
                self.assertFalse(cdn.cdn_image_available({"url": value}))
                with self.assertRaises(cdn.CdnImageError):
                    cdn.fetch_cdn_image(self.root, ACCOUNT, {"url": value})
                get.assert_not_called()
        self.assertIsNone(cdn.cached_cdn_image(self.root, "../other", self.photo))

    def test_untrusted_redirect_and_access_denial_do_not_retry(self):
        for status, location in ((302, "https://example.org/private"), (302, "http://mmsns.qpic.cn/private"), (403, "")):
            with self.subTest(status=status, location=location), patch.object(cdn, "_public_addresses", return_value=["1.1.1.1"]), \
                    patch.object(cdn, "build_opener") as builder:
                builder.return_value.open.side_effect = HTTPError(ORIGIN, status, "error", {"Location": location}, None)
                with self.assertRaises(cdn.CdnImageError) as failure:
                    cdn._download(ORIGIN + "/0")
                self.assertNotIn("private", str(failure.exception))
                self.assertEqual(builder.return_value.open.call_count, 1)

    def test_bad_payload_is_not_cached_and_later_valid_response_succeeds(self):
        descriptor = dict(self.photo, key="123")
        with patch.object(cdn, "_download", side_effect=[b"<html>CDN error</html>", sample("JPEG")]):
            with self.assertRaises(cdn.CdnImageError):
                cdn.fetch_cdn_image(self.root, ACCOUNT, descriptor)
            self.assertEqual(list(self.root.rglob("*.img")), [])
            self.assertEqual(cdn.fetch_cdn_image(self.root, ACCOUNT, descriptor)[1], "image/jpeg")

    def test_download_body_limit_even_without_length(self):
        body = b"abcdef"
        response = Mock()
        response.status = 200
        response.geturl.return_value = ORIGIN + "/0"
        response.headers = {}
        response.read1 = io.BytesIO(body).read
        from contextlib import nullcontext
        with patch.object(cdn, "_public_addresses", return_value=["1.1.1.1"]), patch.object(cdn, "build_opener") as builder, \
                patch.object(cdn, "_MAX_BYTES", 5):
            builder.return_value.open.return_value = nullcontext(response)
            with self.assertRaises(cdn.CdnImageError):
                cdn._download(ORIGIN + "/0")

    def test_concurrent_requests_publish_one_complete_asset(self):
        barrier = threading.Barrier(3)
        transferred = []
        def fetch():
            barrier.wait(timeout=5)
            return cdn.fetch_cdn_image(self.root, ACCOUNT, self.photo, on_download=lambda: transferred.append(True))
        with patch.object(cdn, "_download", return_value=sample()) as download, ThreadPoolExecutor(3) as pool:
            futures = [pool.submit(fetch) for _ in range(3)]
            self.assertEqual(len({f.result(timeout=5) for f in futures}), 1)
            download.assert_called_once()
            self.assertEqual(transferred, [True])

    def test_batch_downloads_thirty_distinct_images_before_any_response(self):
        # Block all responses until the 30th request arrives. A preview semaphore
        # or a collision between unrelated resource locks would deadlock this barrier.
        png = sample()
        rendezvous = threading.Barrier(30)
        def download(url, *, stop):
            rendezvous.wait(timeout=8)
            return png
        stop = threading.Event()
        with patch.object(cdn, "_download", side_effect=download) as http, ThreadPoolExecutor(30) as workers:
            tasks = [workers.submit(cdn.fetch_cdn_image, self.root, ACCOUNT, {"url": ORIGIN + "/" + str(i)},
                                    batch=True, stop=stop) for i in range(30)]
            results = [task.result(timeout=12) for task in tasks]
        self.assertEqual(http.call_count, 30)
        self.assertEqual(len(set(results)), 1)
        self.assertEqual(len(list(self.root.rglob("*.ref"))), 30)

    def test_cancelled_batch_request_does_not_contact_cdn(self):
        stop = threading.Event()
        stop.set()
        with patch.object(cdn, "_download") as http, self.assertRaises(cdn.CdnImageError) as failure:
            cdn.fetch_cdn_image(self.root, ACCOUNT, self.photo, batch=True, stop=stop)
        self.assertEqual(failure.exception.status_code, 499)
        http.assert_not_called()
