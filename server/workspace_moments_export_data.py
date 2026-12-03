"""Read the selected account's published Moments for Markdown and HTML exports."""

import json
import os
import re
from collections import deque
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from contextlib import closing
from dataclasses import dataclass, field
from pathlib import Path
from tempfile import TemporaryFile
from threading import Event, Lock
from time import monotonic
from urllib.parse import parse_qsl

from .local_accounts import account_reference
from .wechat_cdn_cache import (
    EXPORT_DOWNLOAD_WINDOW, CdnImageCacheIndex, CdnImageError, _resource, _safe_url, fetch_cdn_image,
)
from .workspace_moments_contacts import moment_contacts
from .workspace_moments_content import MomentContactNames, parse_moment_with_media
from .workspace_moments_store import iter_own_moment_batches, local_moment_media, moment_media_roots


IMAGE_RETRY_INTERVAL_SECONDS = 10
MAX_IMAGE_RETRIES = 3
CACHE_SCAN_WORKERS = 6
CACHE_SCAN_BATCH = 32


def _direct_image(resource):
    """Return the recorded Tencent URL independently of the native reader's credentials."""
    parts = _safe_url(resource.get("url"), upgrade=True) if resource else None
    if not parts:
        return None
    # Tencent thumbnail endpoints need not have an extension and may have
    # a signature already in their URL. Never append a sibling key/token or
    # ship an explicit decryption key as part of an image URL.
    for key, _ in parse_qsl(parts.query, keep_blank_values=True):
        if key.lower().replace("_", "").replace("-", "") in {"key", "aeskey", "decryptkey", "decodekey", "decryptionkey"}:
            return None
    if re.search(r"\.(?:mp4|mov|m4a|mp3|m3u8)$", parts.path, re.I):
        return None
    return parts.geturl()


class _CachedMomentImages:
    """Look up existing ordinary image files for this export's selected account."""

    def __init__(self, source, local_data):
        self.source = source
        self.account_ref = account_reference(source.account, source.root)
        self.cache_root = Path(local_data) / "wechat-cdn-images"
        self.cdn_index = CdnImageCacheIndex(self.cache_root, self.account_ref)
        self.roots = moment_media_roots(source)
        self.roots_by_prefix = None
        self.partition_lock = Lock()
        self.stopped = Event()

    def _variant(self, thumbnail, digest, descriptor):
        if descriptor:
            saved = self.cdn_index.by_url(descriptor, thumbnail)
            if saved:
                return saved
        if not digest:
            return None
        saved = self.cdn_index.by_digest(digest)
        if saved:
            return saved
        with self.partition_lock:
            if self.roots_by_prefix is None:
                self.roots_by_prefix = self._native_partitions()
        return local_moment_media(self.source, "image", digest, cache_roots=self.roots_by_prefix.get(digest[:2], ()))

    def _native_partitions(self):
        # List the two-digit partitions once per month, without walking media files.
        partitions = {}
        for root in self.roots:
            folder = root / "Img"
            try:
                if folder != folder.resolve():
                    continue
                with os.scandir(folder) as entries:
                    for entry in entries:
                        if re.fullmatch("[0-9a-f]{2}", entry.name, re.I) and entry.is_dir(follow_symlinks=False):
                            partitions.setdefault(entry.name.lower(), []).append(root)
            except (OSError, RuntimeError):
                continue
        return partitions

    def cached(self, rendition):
        try:
            return self._variant(*rendition)
        except OSError:
            # Native cache files may disappear during rotation.
            return None

    def fetch(self, picture):
        transferred = False
        def downloaded():
            nonlocal transferred
            transferred = True
        for thumbnail, _, remote in picture.requests:
            if self.stopped.is_set():
                return None, "failed"
            try:
                saved = fetch_cdn_image(self.cache_root, self.account_ref, remote, thumbnail=thumbnail,
                                        batch=True, stop=self.stopped, on_download=downloaded)
            except (CdnImageError, OSError):
                continue
            if saved:
                return saved, "downloaded" if transferred else "reused"
        return picture.saved, "reused" if picture.saved else "failed"


def _export_media(item, hint):
    thumb = _direct_image(hint.get("remote_thumb"))
    if item["kind"] == "video":
        if thumb:
            item["poster_url"] = thumb
        return
    original = _direct_image(hint.get("remote"))
    if original or thumb:
        item["url"] = original or thumb
    if original and thumb and original != thumb:
        item["thumbnail_url"] = thumb


def _prepared_posts(source, start_seconds, end_seconds, include_undated, format, check_cancel):
    contacts = {}
    known_names = set()
    with closing(iter_own_moment_batches(source, start_seconds, end_seconds, include_undated=include_undated,
                                         check_cancel=check_cancel)) as batches:
        for owner, rows in batches:
            names = MomentContactNames()
            posts = []
            for row_index, (tid, stamp, body) in enumerate(rows):
                if row_index % 16 == 0:
                    check_cancel()
                comment_hints = {} if format == "html" else None
                try:
                    post, hints = parse_moment_with_media(str(tid), body, author=owner, names=names,
                                                         comment_media_hints=comment_hints)
                except ValueError:
                    continue
                if post["created_at"] != stamp:
                    continue
                assets = []
                if comment_hints is not None:
                    assets.extend(zip(post["media"], hints))
                    for (index, media_index), hint in comment_hints.items():
                        assets.append((post["comments"][index]["media"][media_index], hint))
                    for item, hint in assets:
                        _export_media(item, hint)
                posts.append((post, assets))
            missing = set(names.usernames) - known_names
            if missing:
                contacts.update(moment_contacts(source, missing, include_avatars=format == "html"))
                known_names.update(missing)
            names.apply(contacts, include_contact_avatars=format == "html")
            for item in posts:
                check_cancel()
                yield item


def _renditions(item, hint):
    variants = []
    for thumbnail, field_name, digest_name in ((False, "remote", "md5"), (True, "remote_thumb", "thumb_md5")):
        if not thumbnail and item["kind"] == "video":
            continue
        descriptor = hint.get(field_name)
        digest = hint.get(digest_name) or (descriptor or {}).get("md5")
        if descriptor or digest:
            variants.append((thumbnail, digest, descriptor))
    return variants


def _identities(variants):
    # Use the original when identifiable. Different thumbnail URLs for the same
    # original must not create extra jobs, nor should two unrelated originals
    # be joined merely because they have the same default cover.
    for _, digest, descriptor in variants:
        keys = []
        if digest:
            keys.append(("md5", digest))
        resource = _resource(descriptor)
        if resource:
            keys.append(("url", resource[1]))
        if keys:
            return keys
    return []


def _request_url(remote):
    resource = _resource(remote)
    if not resource:
        return None
    encrypted = remote.get("enc_idx") not in (None, "", "0")
    if encrypted and not (remote.get("token") and remote.get("key")):
        return None
    return resource[0]


@dataclass(eq=False)
class _Picture:
    index: int
    variants: list = field(default_factory=list)
    requests: list = field(default_factory=list)
    saved: tuple | None = None
    merged_into: "_Picture | None" = None

    def representative(self):
        result = self
        while result.merged_into is not None:
            result = result.merged_into
        if self is not result:
            self.merged_into = result
        return result

    def classify(self, images):
        # Check every equivalent original before trying an online original.
        # A cached thumbnail can still serve if all original requests fail.
        urls = set()
        for thumbnail in (False, True):
            candidates = [variant for variant in self.variants if variant[0] == thumbnail]
            for variant in candidates:
                self.saved = images.cached(variant)
                if self.saved:
                    return "to_download" if self.requests else "cached"
            for variant in candidates:
                url = _request_url(variant[2])
                if url and url not in urls:
                    urls.add(url)
                    self.requests.append(variant)
        return "to_download" if self.requests else "unavailable"


class _ImageInventory:
    def __init__(self):
        self.pictures = []
        self.aliases = {}

    def register(self, item, hint):
        variants = _renditions(item, hint)
        aliases = _identities(variants)
        matches = {self.aliases[key].representative() for key in aliases if key in self.aliases}
        if matches:
            picture = min(matches, key=lambda entry: entry.index)
            for other in matches - {picture}:
                picture.variants.extend(v for v in other.variants if v not in picture.variants)
                other.merged_into = picture
        else:
            # No identifier means a separate occurrence, not one global "unknown".
            picture = _Picture(len(self.pictures))
            self.pictures.append(picture)
        for key in aliases:
            self.aliases[key] = picture
        picture.variants.extend(v for v in variants if v not in picture.variants)
        return picture.index


def _run_downloads(queue, images, progress, check_cancel, report):
    pending = iter(queue)
    # Every retry has the same delay, so completion order is also deadline order.
    delayed = deque()
    active = {}
    pool = ThreadPoolExecutor(max_workers=EXPORT_DOWNLOAD_WINDOW, thread_name_prefix="moments-image")

    def collect(futures, *, stopping=False):
        for future in futures:
            picture, attempt = active.pop(future)
            picture.saved, outcome = future.result()
            if outcome == "failed" and attempt < MAX_IMAGE_RETRIES:
                if not stopping:
                    delayed.append((monotonic() + IMAGE_RETRY_INTERVAL_SECONDS, picture, attempt + 1))
                    if attempt == 0:
                        progress["retrying"] += 1
                continue
            if attempt:
                progress["retrying"] -= 1
            progress[outcome] += 1
        report(dict(progress))

    try:
        while True:
            check_cancel()
            while len(active) < EXPORT_DOWNLOAD_WINDOW:
                if delayed and delayed[0][0] <= monotonic():
                    _, picture, attempt = delayed.popleft()
                else:
                    picture, attempt = next(pending, None), 0
                    if picture is None:
                        break
                active[pool.submit(images.fetch, picture)] = picture, attempt
            if not active and not delayed:
                return
            timeout = 0.2
            if delayed and len(active) < EXPORT_DOWNLOAD_WINDOW:
                timeout = min(timeout, max(0, delayed[0][0] - monotonic()))
            if active:
                done, _ = wait(active, timeout=timeout, return_when=FIRST_COMPLETED)
                if done:
                    collect(done)
            else:
                # A backoff occupies no download worker. Check cancellation even
                # if every remaining picture is waiting for its next attempt.
                images.stopped.wait(timeout)
    finally:
        finished = [future for future in active if future.done() and not future.cancelled()]
        images.stopped.set()
        try:
            # Report only work that had actually finished when cancellation was observed.
            if finished:
                collect(finished, stopping=True)
            if progress["retrying"]:
                progress["retrying"] = 0
                report(dict(progress))
        finally:
            pool.shutdown(wait=False, cancel_futures=True)


def _classify_pictures(pictures, images, check_cancel):
    pool = ThreadPoolExecutor(max_workers=CACHE_SCAN_WORKERS, thread_name_prefix="moments-cache")
    try:
        for offset in range(0, len(pictures), CACHE_SCAN_BATCH):
            check_cancel()
            batch = pictures[offset:offset + CACHE_SCAN_BATCH]
            categories = pool.map(lambda picture: picture.classify(images), batch)
            for picture, category in zip(batch, categories):
                check_cancel()
                yield picture, category
    finally:
        pool.shutdown(wait=True, cancel_futures=True)


def _download_posts(prepared, images, check_cancel, on_media_progress, on_image_progress, on_total):
    report = on_image_progress or (lambda snapshot: None)
    counters = ("total", "cached", "unavailable", "to_download", "downloaded", "failed", "reused", "retrying")
    progress = dict.fromkeys(counters)
    progress.update(phase="scanning", scanned_posts=0, checked=None)
    report(dict(progress))
    inventory = _ImageInventory()
    # Freeze presentation rows once. The temporary stream carries only exported
    # display fields and integer slots. Native media credentials stay in memory.
    with TemporaryFile(mode="w+t", encoding="utf-8", newline="\n") as spool:
        for post, assets in prepared:
            check_cancel()
            for number, (item, hint) in enumerate(assets):
                if number % EXPORT_DOWNLOAD_WINDOW == 0:
                    check_cancel()
                item["_image_slot"] = inventory.register(item, hint)
            spool.write(json.dumps(post, ensure_ascii=False, separators=(",", ":")) + "\n")
            progress["scanned_posts"] += 1
            if progress["scanned_posts"] % 32 == 0:
                report(dict(progress))
        distinct = [picture for picture in inventory.pictures if picture.merged_into is None]
        progress.update(total=len(distinct), checked=0)
        report(dict(progress))
        if on_total:
            on_total(progress["scanned_posts"])
        totals = dict.fromkeys(counters, 0)
        queue = []
        with closing(_classify_pictures(distinct, images, check_cancel)) as results:
            for checked, (picture, category) in enumerate(results, 1):
                totals[category] += 1
                totals["total"] += 1
                if category == "to_download":
                    queue.append(picture)
                progress["checked"] = checked
                if checked % CACHE_SCAN_BATCH == 0:
                    report(dict(progress))
        progress.update(totals, phase="downloading")
        report(dict(progress))
        if queue:
            _run_downloads(queue, images, progress, check_cancel, report)
        check_cancel()
        progress["phase"] = "done"
        report(dict(progress))

        spool.seek(0)
        for line in spool:
            check_cancel()
            post = json.loads(line)
            attachments = [*post["media"], *(item for c in post["comments"] for item in c.get("media", ()))]
            for item in attachments:
                index = item.pop("_image_slot", None)
                if index is None:
                    continue
                saved = inventory.pictures[index].representative().saved
                if saved:
                    item["_cached_image"] = saved
                else:
                    item["_media_unavailable"] = True
            if on_media_progress and attachments:
                on_media_progress(len(attachments), len(attachments))
            yield post


def iter_export_moments(source, *, start_seconds=None, end_seconds=None, include_undated=None,
                        format="markdown", check_cancel=lambda: None, on_total=None, local_data=None,
                        download_media=False, on_media_progress=None, on_image_progress=None):
    """Yield readable posts newest first, within [start_seconds, end_seconds)."""
    if format not in {"markdown", "html"}:
        raise ValueError("朋友圈导出格式须为 markdown 或 html")
    if any(value is not None and type(value) is not int for value in (start_seconds, end_seconds)):
        raise ValueError("朋友圈导出边界须为 Unix 秒数")
    if include_undated is None:
        include_undated = start_seconds is None and end_seconds is None
    check_cancel()
    download = format == "html" and download_media and local_data is not None
    if start_seconds is not None and end_seconds is not None and start_seconds >= end_seconds:
        if download:
            yield from _download_posts((), None, check_cancel, on_media_progress, on_image_progress, on_total)
        elif on_total:
            on_total(0)
        return
    images = _CachedMomentImages(source, local_data) if format == "html" and local_data is not None else None
    total = 0
    with closing(_prepared_posts(source, start_seconds, end_seconds, include_undated, format, check_cancel)) as prepared:
        if download:
            yield from _download_posts(prepared, images, check_cancel, on_media_progress, on_image_progress, on_total)
            return
        else:
            for post, assets in prepared:
                if images is not None:
                    for item, hint in assets:
                        for variant in _renditions(item, hint):
                            local = images.cached(variant)
                            if local:
                                item["_cached_image"] = local
                                break
                total += 1
                yield post
    if on_total:
        on_total(total)
