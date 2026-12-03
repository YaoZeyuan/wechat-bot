"""Retrieve account-scoped Moments image renditions from their recorded Tencent CDN URLs."""

import hashlib
import http.client
import os
import re
import stat
import struct
from contextlib import contextmanager
from functools import lru_cache
from io import BytesIO
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import BoundedSemaphore, Lock
from time import monotonic
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit
from urllib.request import ProxyHandler, Request, build_opener
from weakref import WeakValueDictionary

from PIL import Image

from .history_emojis import _NoRedirect, _PinnedHTTPSHandler, _public_addresses


_HOSTS = {"mmsns.qpic.cn", "shmmsns.qpic.cn", "szmmsns.qpic.cn", "vweixinthumb.tc.qq.com",
          "wxapp.tc.qq.com", "vweixinf.tc.qq.com", "mmbiz.qpic.cn"}
_MAX_BYTES = 16 * 1024 * 1024
_MAX_PIXELS = 40_000_000
_DOWNLOADS = BoundedSemaphore(3)
EXPORT_DOWNLOAD_WINDOW = 30
_EXPORT_DOWNLOADS = BoundedSemaphore(EXPORT_DOWNLOAD_WINDOW)
_IMAGE_DECODERS = BoundedSemaphore(3)
_RESOURCE_LOCKS = WeakValueDictionary()
_REGISTRY_LOCK = Lock()
_MASK = (1 << 64) - 1
_MIMES = {"JPEG": "image/jpeg", "PNG": "image/png", "GIF": "image/gif", "WEBP": "image/webp"}


class CdnImageError(Exception):
    def __init__(self, message, status_code=502):
        super().__init__(message)
        self.status_code = status_code


def _safe_url(value, *, upgrade):
    if (not isinstance(value, str) or not value.isascii() or len(value) > 4096
            or re.search(r"[\\\s\x00-\x1f\x7f]", value)):
        return None
    try:
        parts = urlsplit(value)
        if (parts.scheme not in ({"http", "https"} if upgrade else {"https"})
                or parts.netloc.lower() not in _HOSTS or parts.fragment or not parts.path.startswith("/")):
            return None
        return parts._replace(scheme="https", netloc=parts.netloc.lower())
    except ValueError:
        return None


def _resource(descriptor):
    parts = _safe_url(descriptor.get("url"), upgrade=True) if isinstance(descriptor, dict) else None
    if not parts:
        return None
    params = parse_qsl(parts.query, keep_blank_values=True)
    token = descriptor.get("token") or ""
    index = descriptor.get("enc_idx") or "1"
    if not isinstance(token, str) or len(token) > 2048 or not isinstance(index, str) or not re.fullmatch(r"[0-9]{1,4}", index):
        return None
    # The same rendition may be re-signed. Path and non-auth query parameters
    # distinguish different pictures / sizes. Never write signed URLs to disk.
    # Only strip a rotating token where the SNS path itself contains a resource
    # identifier. A query-addressed download endpoint might use the token as its ID.
    resource_path = re.fullmatch(r"/mmsns/[A-Za-z0-9_=-]{20,}/[0-9]{1,5}", parts.path) is not None
    identity_params = [(k, v) for k, v in params if not resource_path or k.lower() not in {"token", "idx"}]
    if not resource_path and token and not any(k.lower() == "token" for k, _ in params):
        identity_params.append(("token", token))
    identity = parts._replace(query=urlencode(identity_params)).geturl()
    if token and not any(k.lower() == "token" for k, _ in params):
        extra = [("token", token)]
        if not any(k.lower() == "idx" for k, _ in params):
            extra.append(("idx", index))
        parts = parts._replace(query="&".join(filter(None, (parts.query, urlencode(extra)))))
    return parts.geturl(), identity


def cdn_image_available(descriptor):
    return _resource(descriptor) is not None


def _check_running(stop):
    if stop is not None and stop.is_set():
        raise CdnImageError("图片任务已取消", 499)


def _resource_lock(path):
    # Only requests for precisely the same account/resource wait for each other.
    with _REGISTRY_LOCK:
        lock = _RESOURCE_LOCKS.get(path)
        if lock is None:
            lock = Lock()
            _RESOURCE_LOCKS[path] = lock
        return lock


@contextmanager
def _slot(lock, stop, *, timeout=None):
    deadline = monotonic() + timeout if timeout is not None else None
    while True:
        _check_running(stop)
        if lock.acquire(timeout=0.2):
            break
        if deadline is not None and monotonic() >= deadline:
            raise CdnImageError("正在读取其他图片，请稍后重试", 503)
    try:
        _check_running(stop)
        yield
    finally:
        lock.release()


def _download(url, *, stop=None):
    deadline = monotonic() + 18
    for hop in range(4):
        _check_running(stop)
        parts = _safe_url(url, upgrade=False)
        if not parts:
            raise CdnImageError("图片地址不属于支持的腾讯 CDN")
        try:
            addresses = _public_addresses(parts.hostname)
            opener = build_opener(ProxyHandler({}), _NoRedirect(), _PinnedHTTPSHandler(addresses))
            timeout = min(8, deadline - monotonic())
            if timeout <= 0:
                raise TimeoutError()
            request = Request(url, headers={"Accept": "image/*", "Accept-Encoding": "identity"})
            with opener.open(request, timeout=timeout) as response:
                length = response.headers.get("Content-Length")
                if (response.status != 200 or response.geturl() != url or
                        (length is not None and (not length.isdecimal() or int(length) > _MAX_BYTES))):
                    raise CdnImageError("腾讯 CDN 返回的图片响应不可用")
                data = bytearray()
                while len(data) <= _MAX_BYTES and monotonic() < deadline:
                    _check_running(stop)
                    chunk = response.read1(min(64 * 1024, _MAX_BYTES + 1 - len(data)))
                    if not chunk:
                        if data and (length is None or len(data) == int(length)):
                            return bytes(data)
                        break
                    data.extend(chunk)
                raise CdnImageError("图片过大、传输不完整或读取超时")
        except HTTPError as exc:
            with exc:
                if exc.code in {301, 302, 303, 307, 308} and exc.headers.get("Location") and hop < 3:
                    url = urljoin(url, exc.headers["Location"])
                    continue
                if exc.code in {401, 403, 404, 410}:
                    raise CdnImageError("腾讯 CDN 上的这张图片已失效或无法访问", 404) from None
                raise CdnImageError("腾讯 CDN 暂时无法提供这张图片") from None
        except (OSError, URLError, ValueError, http.client.HTTPException):
            raise CdnImageError("当前无法连接腾讯 CDN，请稍后重试") from None
    raise CdnImageError("图片的重定向次数过多")


def _mix(state):
    # ISAAC-64, Bob Jenkins' public-domain reference:
    # https://burtleburtle.net/bob/c/isaac64.c
    for i, shift in enumerate((-9, 9, -23, 15, -14, 20, -17, 14)):
        a, e, f, h = i, (i + 4) % 8, (i + 5) % 8, (i + 7) % 8
        state[a] = (state[a] - state[e]) & _MASK
        word = state[h] >> -shift if shift < 0 else state[h] << shift
        state[f] ^= word & _MASK
        state[h] = (state[h] + state[a]) & _MASK


def _isaac_words(seed):
    memory = [0] * 256
    memory[0] = seed
    state = [0x9E3779B97F4A7C13] * 8
    for _ in range(4):
        _mix(state)
    for _ in range(2):
        for i in range(0, 256, 8):
            state = [(a + b) & _MASK for a, b in zip(state, memory[i:i + 8])]
            _mix(state)
            memory[i:i + 8] = state
    a = b = counter = 0
    while True:
        counter += 1
        b = (b + counter) & _MASK
        output = []
        for i, shift in enumerate((21, -5, 12, -33) * 64):
            x = memory[i]
            a ^= a >> -shift if shift < 0 else a << shift
            if i % 4 == 0:
                a = ~a
            a = (a + memory[(i + 128) % 256]) & _MASK
            y = memory[i] = (memory[(x >> 3) % 256] + a + b) & _MASK
            b = (memory[(y >> 11) % 256] + x) & _MASK
            output.append(b)
        yield from reversed(output)


def _decode_media(data, key):
    if not isinstance(key, str) or not re.fullmatch("[0-9]{1,20}", key) or int(key) > _MASK:
        raise CdnImageError("动态缺少这张图片所需的媒体信息")
    # The media stream consumes ISAAC outputs in network byte order. Only the
    # leading bytes of the final word are used for an unaligned picture length.
    words = _isaac_words(int(key))
    stream = bytearray((len(data) + 7) // 8 * 8)
    for offset in range(0, len(stream), 8):
        struct.pack_into(">Q", stream, offset, next(words))
    return bytes(a ^ b for a, b in zip(data, stream))


def _image_mime(data):
    try:
        with Image.open(BytesIO(data), formats=tuple(_MIMES)) as image:
            if image.width * image.height > _MAX_PIXELS:
                return None
            image.verify()
        with Image.open(BytesIO(data), formats=tuple(_MIMES)) as image:
            image.load()
            return _MIMES.get(image.format)
    except (Image.DecompressionBombError, OSError, ValueError, SyntaxError, EOFError):
        return None


def _account_root(cache_root, account_ref):
    if not isinstance(account_ref, str) or not re.fullmatch("[0-9a-f]{24}", account_ref):
        return None
    try:
        directory = Path(cache_root).absolute() / account_ref
        return directory if directory == directory.resolve() else None
    except (OSError, RuntimeError):
        return None


def _metadata(directory, identity, thumbnail):
    key = hashlib.sha256(identity.encode()).hexdigest()
    return directory / ("thumb" if thumbnail else "image") / (key + ".ref")


def _blob_identity(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _current_identity(path, info):
    if os.name == "nt":
        # Path.stat() on Windows may supply creation time as ctime. fstat()
        # also detects same-length in-place edits whose mtime was restored.
        with path.open("rb") as blob:
            info = os.fstat(blob.fileno())
    return _blob_identity(info)


def _verification_record(digest, identity, mime):
    # Bind the verdict to the exact file that passed the digest and Pillow
    # checks. The versioned path allows us to change the checks in the future.
    fields = "|".join(map(str, (digest, *identity, mime))).encode("ascii")
    return mime.encode("ascii") + b"\n" + hashlib.sha256(fields).digest()


def _verified_mime(blob, digest, identity):
    proof = blob.parent.parent / "verified" / (digest + ".v1")
    try:
        if identity[1] and proof == proof.resolve():
            with proof.open("rb") as stream:
                record = stream.read(64)
            mime = record.partition(b"\n")[0].decode("ascii")
            if mime in _MIMES.values() and record == _verification_record(digest, identity, mime):
                return mime
    except (OSError, RuntimeError, ValueError):
        pass
    return None


def _remember_verification(blob, digest, identity, mime):
    if identity is not None and identity[1]:
        try:
            proof = blob.parent.parent / "verified" / (digest + ".v1")
            _atomic_write(proof, _verification_record(digest, identity, mime))
        except (OSError, RuntimeError):
            pass  # A read-only or damaged verification index must not hide a valid picture.


@lru_cache(maxsize=8192)
def _check_file(path, digest, identity):
    mime = _verified_mime(path, digest, identity)
    if mime:
        return mime
    with path.open("rb") as source:
        if _blob_identity(os.fstat(source.fileno())) != identity:
            return None
        data = source.read(_MAX_BYTES + 1)
    if not 0 < len(data) <= _MAX_BYTES or hashlib.md5(data, usedforsecurity=False).hexdigest() != digest:
        return None
    with _IMAGE_DECODERS:
        mime = _image_mime(data)
    if mime:
        _remember_verification(path, digest, identity, mime)
    return mime


def cached_image_by_digest(cache_root, account_ref, digest):
    return _cached_blob(_account_root(cache_root, account_ref), digest)


def _cached_blob(directory, digest):
    if not isinstance(digest, str) or not re.fullmatch("[a-fA-F0-9]{32}", digest):
        return None
    digest = digest.lower()
    if directory is None:
        return None
    path = directory / "blobs" / (digest + ".img")
    try:
        info = path.stat()
        if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= _MAX_BYTES or path != path.resolve():
            return None
        mime = _check_file(path, digest, _current_identity(path, info))
        return (path, mime) if mime else None
    except (OSError, RuntimeError):
        return None


def cached_cdn_image(cache_root, account_ref, descriptor, *, thumbnail=False):
    resource = _resource(descriptor)
    directory = _account_root(cache_root, account_ref)
    if not resource or directory is None:
        return None
    pointer = _metadata(directory, resource[1], thumbnail)
    return _cached_pointer(directory, pointer)


def _cached_pointer(directory, pointer):
    try:
        if pointer.stat().st_size != 32 or pointer != pointer.resolve():
            return None
        digest = pointer.read_text(encoding="ascii")
    except (OSError, RuntimeError, ValueError):
        return None
    return _cached_blob(directory, digest)


class CdnImageCacheIndex:
    """Snapshot names once per export. Existing files still undergo normal content checks."""

    def __init__(self, cache_root, account_ref):
        self.directory = _account_root(cache_root, account_ref)
        self.names = {}
        for kind in ("image", "thumb", "blobs"):
            names = set()
            if self.directory is not None:
                folder = self.directory / kind
                try:
                    if folder == folder.resolve():
                        with os.scandir(folder) as entries:
                            names = {entry.name for entry in entries}
                except (OSError, RuntimeError):
                    pass
            self.names[kind] = names

    def by_url(self, descriptor, thumbnail):
        resource = _resource(descriptor)
        if not resource or self.directory is None:
            return None
        pointer = _metadata(self.directory, resource[1], thumbnail)
        if pointer.name in self.names[pointer.parent.name]:
            return _cached_pointer(self.directory, pointer)

    def by_digest(self, digest):
        if isinstance(digest, str) and digest.lower() + ".img" in self.names["blobs"]:
            return _cached_blob(self.directory, digest)


def _atomic_write(path, data, *, return_identity=False):
    if path != path.resolve():
        raise OSError("invalid cache location")
    path.parent.mkdir(parents=True, exist_ok=True)
    if path != path.resolve():
        raise OSError("invalid cache location")
    temporary = None
    written = None
    try:
        with NamedTemporaryFile(dir=path.parent, delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(data)
            if return_identity:
                stream.flush()
                try:
                    written = _blob_identity(os.fstat(stream.fileno()))
                except OSError:
                    pass
        os.replace(temporary, path)
        if written is not None:
            try:
                current = _current_identity(path, path.stat())
                if written[:4] == current[:4]:
                    return current
            except OSError:
                pass  # The cache blob is already published. Its proof can be rebuilt on access.
    finally:
        if temporary:
            temporary.unlink(missing_ok=True)


def fetch_cdn_image(cache_root, account_ref, descriptor, *, thumbnail=False, batch=False, stop=None, on_download=None):
    resource = _resource(descriptor)
    directory = _account_root(cache_root, account_ref)
    if not resource or directory is None:
        raise CdnImageError("这条动态没有受支持的图片地址", 404)
    pointer = _metadata(directory, resource[1], thumbnail)
    with _slot(_resource_lock(pointer), stop):
        cached = cached_cdn_image(cache_root, account_ref, descriptor, thumbnail=thumbnail)
        if cached:
            return cached
        with _slot(_EXPORT_DOWNLOADS if batch else _DOWNLOADS, stop, timeout=None if batch else 3):
            data = _download(resource[0], stop=stop) if stop is not None else _download(resource[0])
        with _slot(_IMAGE_DECODERS, stop):
            mime = _image_mime(data)
            if not mime:
                data = _decode_media(data, descriptor.get("key"))
                mime = _image_mime(data)
            if not mime:
                raise CdnImageError("腾讯 CDN 返回的数据无法解码为图片")
        _check_running(stop)
        digest = hashlib.md5(data, usedforsecurity=False).hexdigest()
        blob = directory / "blobs" / (digest + ".img")
        try:
            with _slot(_resource_lock(blob), stop):
                if not cached_image_by_digest(cache_root, account_ref, digest):
                    identity = _atomic_write(blob, data, return_identity=True)
                    _remember_verification(blob, digest, identity, mime)
            _atomic_write(pointer, digest.encode("ascii"))
        except OSError:
            raise CdnImageError("无法写入本机图片缓存", 500) from None
        if on_download is not None:
            on_download()
        return blob, mime
