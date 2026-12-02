"""Resolve one sticker without interacting with WeChat or reading process memory.

The local AES-CBC derivation and CDN AES-CBC format are documented by
https://github.com/yanyanbabyi/Wechat-Emoticon-Parser-fix/blob/v4.0-plus/wechat_emoticon_export.py
Only format details are used here; seed candidates come from our existing local
kvcomm filename reader, never the reference project's process scanner.
"""

import hashlib
import http.client
import ipaddress
import json
import os
import re
import socket
import ssl
import time
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import Lock
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPHandler, HTTPSHandler, HTTPRedirectHandler, ProxyHandler, Request, build_opener

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

from .account_profile import _owner_contact
from .ciphertalk import SourceError
from .database_keys import find_account_file
from .history_images import MD5, MessageImage, _image_format
from .image_keys import candidate_codes
from .sqlcipher_reader import SqlCipherReader


MAX_BYTES = 16 * 1024 * 1024
DOWNLOAD_TIMEOUT = 10
NEGATIVE_SECONDS = 30
_locks = tuple(Lock() for _ in range(32))
_negative_lock = Lock()
_negative = {}


def _digest(data):
    return hashlib.md5(data, usedforsecurity=False).hexdigest()


def _media(data, digest, tier="original"):
    media_type = _image_format(data)
    if media_type and (tier == "thumbnail" or _digest(data) == digest):
        return MessageImage(tier, media_type, data)
    return MessageImage("unreadable")


def _decrypt(data, key):
    if len(key) != 16 or not data or len(data) % 16:
        return b""
    try:
        decrypt = Cipher(algorithms.AES(key), modes.CBC(key)).decryptor()
        decoded = decrypt.update(data) + decrypt.finalize()
        padding = decoded[-1]
        if not 1 <= padding <= 16 or decoded[-padding:] != bytes([padding]) * padding:
            return b""
        return decoded[:-padding]
    except ValueError:
        return b""


def _bounded_file(path, limit=MAX_BYTES):
    try:
        if path.resolve() != path or not path.is_file() or not 0 < path.stat().st_size <= limit:
            return None
        with path.open("rb") as stream:
            data = stream.read(limit + 1)
        return data if 0 < len(data) <= limit else None
    except (OSError, RuntimeError):
        return None


def _account_directory(local_data, account):
    # Reuse the manifest's account-ID validation, but never allow shared media/keys.
    find_account_file(local_data, account, ("emoticon-keys.json",), allow_shared=False)
    root = local_data.resolve()
    directory = root / account
    if directory.resolve() != directory or not directory.is_relative_to(root):
        raise SourceError("表情缓存目录不属于当前账号")
    return directory


def _write_file(path, data):
    temporary = None
    try:
        if path.resolve() != path:
            return
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.parent.resolve() != path.parent:
            return
        with NamedTemporaryFile(dir=path.parent, suffix=".tmp", delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    except OSError:
        # A usable image can still be returned when the optional cache is read-only.
        pass
    finally:
        if temporary is not None:
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass


def _saved_key(directory):
    data = _bounded_file(directory / "emoticon-keys.json", 4096)
    if data is None:
        return None
    try:
        value = json.loads(data.decode("utf-8-sig"))
        key = value.get("emoticon_aes_key") if isinstance(value, dict) else None
        return bytes.fromhex(key) if isinstance(key, str) and MD5.fullmatch(key) else None
    except (UnicodeError, ValueError):
        return None


def _local_files(source, digest):
    root = source.root.resolve()
    account_root = root.parent if root.name.casefold() == "db_storage" else root
    for relative in ("business/emoticon", "emoticon"):
        base = account_root / relative
        for folder, tier in (("Persist", "original"), ("Thumb", "thumbnail")):
            for suffix in ("", ".thumb") if tier == "thumbnail" else ("",):
                for extension in ("", ".gif", ".png", ".webp", ".jpg", ".jpeg", ".dat"):
                    path = base / folder / (digest + suffix + extension)
                    if path.is_file() and path.resolve() == path:
                        yield path, tier


def _local_image(source, digest, directory):
    encrypted = []
    failure = MessageImage("missing")
    key = _saved_key(directory)
    thumbnail = None
    for path, tier in _local_files(source, digest):
        data = _bounded_file(path)
        if data is None:
            failure = MessageImage("unreadable")
            continue
        result = _media(data, digest, tier)
        if result.data is None and key:
            result = _media(_decrypt(data, key), digest, tier)
        if result.data is not None:
            if tier == "original":
                return result
            thumbnail = result
        elif not _image_format(data) and len(data) % 16 == 0:
            encrypted.append((data, tier))
            failure = MessageImage("key_required")
        else:
            failure = MessageImage("unreadable")
    if not encrypted:
        return thumbnail or failure
    codes = candidate_codes()
    if not codes:
        return thumbnail or failure
    owner = _owner_contact(source).get("username") or source.account
    for code in codes:
        candidate = hashlib.md5(f"{code}{owner}EMOTICON".encode("utf-8"), usedforsecurity=False).digest()
        for data, tier in encrypted:
            result = _media(_decrypt(data, candidate), digest, tier)
            if result.data is None:
                continue
            if tier == "original":
                # Only an exact original-file digest verifies a key strongly enough to persist it.
                _write_file(directory / "emoticon-keys.json",
                            json.dumps({"emoticon_aes_key": candidate.hex()}).encode("utf-8"))
                return result
            thumbnail = result
    return thumbnail or failure


def _resource(source, session_id, message_id):
    if not isinstance(message_id, str) or not isinstance(session_id, str):
        return None
    match = re.fullmatch(r"(message_[0-9]{1,10}):([0-9]{1,19})", message_id)
    if not match or int(match[2]) > 2**63 - 1:
        return None
    prepared = getattr(source, "prepared_media_row", None)
    row = prepared(session_id, message_id) if prepared else NotImplemented
    if row is not NotImplemented:
        if row is None or row["local_type"] & 0xFFFFFFFF != 47:
            return None
        return SqlCipherReader.emoji_attributes(row["message_content"] or row["compress_content"])
    path = source.root.resolve() / "message" / (match[1] + ".db")
    if path.resolve() != path or not path.is_file():
        return None
    table = "Msg_" + _digest(session_id.encode("utf-8"))
    with source.open(path) as db:
        columns = {row[1] for row in db.execute(f'PRAGMA table_info("{table}")')}
        if not {"local_id", "local_type", "message_content"} <= columns:
            return None
        compressed = ", compress_content" if "compress_content" in columns else ""
        row = db.execute(f'SELECT message_content{compressed} FROM "{table}" '
                         'WHERE local_id=? AND (local_type & 4294967295)=47 LIMIT 1',
                         (int(match[2]),)).fetchone()
    if row is None:
        return None
    return SqlCipherReader.emoji_attributes(row[0] or (row[1] if compressed else None))


def _safe_url(value):
    if (not isinstance(value, str) or len(value) > 8192 or "\\" in value
            or any(ord(char) <= 32 or ord(char) == 127 for char in value)):
        return ""
    try:
        parts = urlsplit(value)
        host = parts.hostname or ""
        if (parts.scheme not in {"https", "http"} or parts.username is not None
                or parts.password is not None or parts.fragment):
            return ""
        if parts.port not in (None, 443 if parts.scheme == "https" else 80):
            return ""
        if host not in {"vweixinf.tc.qq.com", "wxapp.tc.qq.com", "qpic.cn"} and not host.endswith(".qpic.cn"):
            return ""
        # Some WeChat CDN hosts only serve the HTTP URL embedded in the message.
        # Preserve that scheme; never downgrade an HTTPS resource or disable TLS verification.
        return parts.geturl()
    except ValueError:
        return ""


def _public_addresses(host, port=443):
    addresses = list(dict.fromkeys(info[4][0] for info in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)))
    parsed = [ipaddress.ip_address(address) for address in addresses]
    if not parsed or any(not address.is_global or address.is_multicast or address.is_reserved for address in parsed):
        raise ValueError("invalid endpoint")
    return addresses


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, message, headers, newurl):
        return None


def _pinned_connection(addresses, *, secure):
    port = 443 if secure else 80

    def connection(host, **kwargs):
        connection_class = http.client.HTTPSConnection if secure else http.client.HTTPConnection
        result = connection_class(host, **kwargs)

        def connect(address, timeout=socket._GLOBAL_DEFAULT_TIMEOUT, source_address=None):
            # Pin the validated IP/port; HTTPS still verifies the original hostname.
            last_error = None
            for endpoint in addresses:
                try:
                    return socket.create_connection((endpoint, port), timeout, source_address)
                except OSError as exc:
                    last_error = exc
            raise last_error or OSError("no endpoint")

        result._create_connection = connect
        return result

    return connection


class _PinnedHTTPSHandler(HTTPSHandler):
    def __init__(self, addresses):
        super().__init__(context=ssl.create_default_context())
        self.addresses = addresses

    def https_open(self, request):
        return self.do_open(_pinned_connection(self.addresses, secure=True), request, context=self._context)


class _PinnedHTTPHandler(HTTPHandler):
    def __init__(self, addresses):
        super().__init__()
        self.addresses = addresses

    def http_open(self, request):
        return self.do_open(_pinned_connection(self.addresses, secure=False), request)


def _download(value):
    url = _safe_url(value)
    if not url:
        return None
    try:
        parts = urlsplit(url)
        secure = parts.scheme == "https"
        addresses = _public_addresses(parts.hostname, 443 if secure else 80)
        handler = _PinnedHTTPSHandler(addresses) if secure else _PinnedHTTPHandler(addresses)
        opener = build_opener(ProxyHandler({}), _NoRedirect(), handler)
        request = Request(url, headers={"User-Agent": "Mozilla/5.0", "Accept": "image/*"})
        with opener.open(request, timeout=DOWNLOAD_TIMEOUT) as response:
            if response.status != 200 or response.geturl() != url:
                return None
            length = response.headers.get("Content-Length")
            if length is not None and (not length.isdecimal() or int(length) > MAX_BYTES):
                return None
            data = response.read(MAX_BYTES + 1)
            return data if 0 < len(data) <= MAX_BYTES else None
    except (OSError, ValueError, HTTPError, URLError, http.client.HTTPException):
        # URLs contain resource tokens; keep exceptions out of responses/logs.
        return None


def _remote_image(attributes, digest):
    aes = attributes.get("aeskey", "")
    key = bytes.fromhex(aes) if MD5.fullmatch(aes) else None
    for name in ("cdnurl", "encrypturl"):
        data = _download(attributes.get(name, ""))
        if data is None:
            continue
        result = _media(data, digest)
        if result.data is None and key and not _image_format(data):
            result = _media(_decrypt(data, key), digest)
        if result.data is not None:
            return result
    return MessageImage("missing")


def read_message_emoji(source, session_id, message_id, *, local_data: Path, allow_download=False):
    """Resolve this account's exact type-47 message, lazily reading or fetching its sticker."""
    attributes = _resource(source, session_id, message_id)
    if attributes is None:
        return MessageImage("not_image")
    digest = attributes.get("md5", "")
    if not MD5.fullmatch(digest):
        return MessageImage("unreadable")
    digest = digest.lower()
    directory = _account_directory(local_data, source.account)
    identity = (str(source.root.resolve()), str(directory), digest)
    with _locks[hash(identity) % len(_locks)]:
        cache = directory / "emoticons" / (digest + ".bin")
        cached = _bounded_file(cache)
        if cached is not None:
            result = _media(cached, digest)
            if result.data is not None:
                return result
        result = _local_image(source, digest, directory)
        if result.status == "original" and result.data is not None:
            _write_file(cache, result.data)
            return result
        if not allow_download:
            return result
        with _negative_lock:
            if time.monotonic() - _negative.get(identity, -NEGATIVE_SECONDS) < NEGATIVE_SECONDS:
                return result
        downloaded = _remote_image(attributes, digest)
        if downloaded.data is not None:
            _write_file(cache, downloaded.data)
            with _negative_lock:
                _negative.pop(identity, None)
            return downloaded
        with _negative_lock:
            if len(_negative) >= 512:
                _negative.clear()
            _negative[identity] = time.monotonic()
        return result
