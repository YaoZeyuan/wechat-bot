"""Resolve media from the selected account's existing local message and cache files."""

import hashlib
import re
from collections import defaultdict
from contextlib import ExitStack, contextmanager
from functools import partial

from .ciphertalk import SourceError
from .history_emojis import read_message_emoji
from .history_images import (
    EXPORT_MEDIA_BATCH_SIZE, MAX_BYTES, MessageImage, export_resource_digests, media_rows,
    read_card_cover, read_location_map, read_message_image, read_mini_program_cover, read_video_cover,
)
from .local_accounts import account_reference
from .wechat_cdn_cache import cached_cdn_image, cached_image_by_digest

IMAGE_EXTENSIONS = {
    "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp",
    "image/bmp": ".bmp", "image/tiff": ".tif", "image/x-icon": ".ico",
}
OPTIONAL_CARD_FIELDS = ("link", "channel_post", "music_card", "profile_card", "video_card")
MEDIA_MESSAGE_ID = re.compile(r"(message_[0-9]{1,10}):([0-9]{1,19})")


class _ExportMediaSource:
    """Share each database's read-only connection between the message stream and its media."""

    def __init__(self, source, stack, check_cancel):
        self._source = source
        self._stack = stack
        self.check_cancel = check_cancel
        self._connections = {}
        self._columns = {}
        self._session = None
        self._records = {}
        self._resource_digests = None
        self._cdn_lookups = {}

    def __getattr__(self, name):
        return getattr(self._source, name)

    @contextmanager
    def open(self, path):
        connection = self._connections.get(path)
        if connection is None:
            connection = self._connections[path] = self._stack.enter_context(self._source.open(path))
        try:
            if re.fullmatch(r"message_[0-9]+\.db", path.name) and not connection.in_transaction:
                connection.execute("BEGIN")
            yield connection
        except (OSError, connection.Error):
            # Keep the stream's cursor and snapshot alive if an optional media lookup fails.
            raise SourceError(f"无法只读查询 {path.name}，请检查路径、密钥和数据库版本") from None

    def prepare_batch(self, session, messages):
        self._session = session
        self._records.clear()
        self._resource_digests = None
        by_shard = defaultdict(dict)
        for message in messages:
            if message.get("file_name"):
                continue
            native = message.get("type_code", 0) & 0xFFFFFFFF
            if native not in {3, 42, 43, 47, 48, 49, 66}:
                continue
            if native == 49 and not (message.get("mini_program")
                                     or any(message.get(field) for field in OPTIONAL_CARD_FIELDS)):
                continue
            match = MEDIA_MESSAGE_ID.fullmatch(message["messageId"])
            if match and (local_id := int(match[2])) <= 2**63 - 1:
                by_shard[match[1]][local_id] = (message["timestampMs"] // 1000, native)
        if not by_shard:
            return
        root = self.root.resolve()
        table = "Msg_" + hashlib.md5(session.encode(), usedforsecurity=False).hexdigest()
        for shard, expected in by_shard.items():
            path = root / "message" / (shard + ".db")
            if not path.is_file() or path.resolve() != path:
                continue
            try:
                with self.open(path) as db:
                    columns = self.table_columns(db, path, table)
                    if not {"local_id", "local_type", "create_time", "message_content"} <= columns:
                        continue
                    ids = list(expected)
                    for offset in range(0, len(ids), EXPORT_MEDIA_BATCH_SIZE):
                        if self.check_cancel:
                            self.check_cancel()
                        group = ids[offset:offset + EXPORT_MEDIA_BATCH_SIZE]
                        fetched = dict.fromkeys(group)
                        for row in media_rows(db, table, group, columns):
                            local_id = row["local_id"]
                            if (row["create_time"], row["local_type"] & 0xFFFFFFFF) == expected[local_id]:
                                fetched[local_id] = row
                        self._records.update((f"{shard}:{local_id}", row) for local_id, row in fetched.items())
            except (OSError, SourceError):
                # Unfilled chunks use the existing per-message lookup and its type-specific fallback.
                continue

    def prepared_media_row(self, session, message_id):
        return self._records.get(message_id, NotImplemented) if session == self._session else NotImplemented

    def cached_image_lookup(self, local_data):
        if local_data not in self._cdn_lookups:
            self._cdn_lookups[local_data] = _image_cache(self, local_data)
        return self._cdn_lookups[local_data]

    def table_columns(self, db, path, table):
        key = (path, table)
        if key not in self._columns:
            self._columns[key] = {col[1] for col in db.execute(f'PRAGMA table_info("{table}")')}
        return self._columns[key]

    def prepared_resource_digest(self, session, row):
        if session != self._session:
            return NotImplemented
        if self._resource_digests is None:
            images = (record for record in self._records.values()
                      if record is not None and record["local_type"] & 0xFFFFFFFF == 3)
            self._resource_digests = {}
            try:
                self._resource_digests = export_resource_digests(self, session, images)
            except (OSError, SourceError):
                pass
        key = (row["local_id"], row["create_time"], row["server_id"])
        return self._resource_digests.get(key, NotImplemented)


@contextmanager
def export_media_source(source, *, check_cancel=None):
    stack = ExitStack()
    try:
        yield _ExportMediaSource(source, stack, check_cancel)
    finally:
        # An output-file error belongs to the export, not to a database context manager.
        stack.close()


def _read_cached_image(cache, account_ref, digests, urls):
    def matches():
        for digest in dict.fromkeys(filter(None, digests)):
            yield cached_image_by_digest(cache, account_ref, digest.lower())
        for url in dict.fromkeys(filter(None, urls)):
            for thumbnail in (True, False):
                yield cached_cdn_image(cache, account_ref, {"url": url}, thumbnail=thumbnail)

    for match in matches():
        if match is None:
            continue
        path, mime = match
        try:
            size = path.stat().st_size
            if not 0 < size <= MAX_BYTES:
                continue
            with path.open("rb") as stream:
                data = stream.read(size + 1)
        except OSError:
            continue
        if (len(data) == size and mime in IMAGE_EXTENSIONS and
                hashlib.md5(data, usedforsecurity=False).hexdigest() == path.stem):
            return MessageImage("preview", mime, data)
    return None


def _image_cache(source, local_data):
    cache = local_data / "wechat-cdn-images"
    if cache.is_dir():
        return partial(_read_cached_image, cache, account_reference(source.account, source.root))
    return None


def export_local_media(source, session_id, row, folder, *, local_data, image_keys):
    """Return (relative path, bytes, kind), or a type-specific missing-media detail."""
    if row.get("file_name"):
        return None, 0, ""

    message_id = row["messageId"]
    native = row.get("type_code", 0) & 0xFFFFFFFF
    optional = None

    def cached_image():
        return (source.cached_image_lookup(local_data) if isinstance(source, _ExportMediaSource)
                else _image_cache(source, local_data))

    if native == 3:
        image = read_message_image(source, session_id, message_id, cached_image=cached_image(), **image_keys)
    elif native == 43:
        image = read_video_cover(source, session_id, message_id, **image_keys)
    elif native == 48:
        image = read_location_map(source, session_id, message_id, **image_keys)
    elif native == 47:
        image = read_message_emoji(source, session_id, message_id, local_data=local_data, allow_download=False)
    elif row.get("mini_program"):
        image = read_mini_program_cover(source, session_id, message_id, cached_image=cached_image(), **image_keys)
    elif native in (42, 49, 66) and (optional := next((field for field in OPTIONAL_CARD_FIELDS if row.get(field)), None)):
        image = read_card_cover(source, session_id, row, optional, cached_image=cached_image(), **image_keys)
    else:
        return None, 0, ""
    suffix = IMAGE_EXTENSIONS.get(image.media_type)
    if not image.data or not suffix:
        return None, 0, "" if optional else "本机媒体不可用"
    stem = hashlib.sha256(message_id.encode()).hexdigest()
    relative = f"resource/img/{stem}{suffix}"
    (folder / relative).write_bytes(image.data)
    return relative, len(image.data), "image"
