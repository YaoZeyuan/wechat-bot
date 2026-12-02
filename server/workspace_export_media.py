"""Resolve media from the selected account's existing local message and cache files."""

import hashlib
import re
from datetime import datetime
from pathlib import Path

from .chat_transcript import BEIJING
from .history_emojis import read_message_emoji
from .history_images import read_location_map, read_message_image, read_mini_program_cover, read_video_cover

IMAGE_EXTENSIONS = {
    "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp",
    "image/bmp": ".bmp", "image/tiff": ".tif", "image/x-icon": ".ico",
}
FILE_EXTENSIONS = {
    ".pdf", ".txt", ".csv", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".zip",
    ".7z", ".rar", ".mp3", ".mp4", ".wav", ".png", ".jpg", ".jpeg", ".gif", ".webp",
}


def _read_attachment(source, session_id, row):
    message_id = row["messageId"]
    match = re.fullmatch(r"(message_[0-9]{1,10}):([0-9]{1,19})", message_id)
    if not match or int(match[2]) > 2**63 - 1:
        return None
    filename = row["file_name"]
    if (filename != Path(filename).name or any(ord(ch) < 32 or ch in '<>:"/\\|?*' for ch in filename)
            or filename in {"", ".", ".."} or filename.endswith((".", " "))):
        return None
    root = source.root.resolve()
    path = root / "message" / (match[1] + ".db")
    if not path.is_file() or path.resolve() != path:
        return None
    session_hash = hashlib.md5(session_id.encode(), usedforsecurity=False).hexdigest()
    table = f"Msg_{session_hash}"
    with source.open(path) as db:
        columns = {item[1] for item in db.execute(f'PRAGMA table_info("{table}")')}
        if not {"local_id", "local_type", "create_time", "message_content"} <= columns:
            return None
        content = "message_content"
        if "compress_content" in columns:
            content = "coalesce(nullif(message_content, ''), compress_content)"
        # Media metadata can contain CDN credentials. The caller records only the copied path and size.
        result = db.execute(f'SELECT {content} FROM "{table}" '
                            'WHERE local_id = ? AND create_time = ? AND (local_type & 4294967295) = 49',
                            (int(match[2]), row["timestampMs"] // 1000)).fetchone()
    if result is None:
        return None
    raw = source.decode_content(result[0], row["sender"].get("username"), 49)
    if not isinstance(raw, str) or "<" not in raw:
        return None
    app = source.app_element(raw[raw.index("<"):])
    if app is None or (app.findtext("type") or "").strip() != "6" or (app.findtext("title") or "").strip() != filename:
        return None
    digest = (app.findtext("appattach/filemd5") or app.findtext("appattach/md5") or app.findtext("md5") or "").strip()
    size = (app.findtext("appattach/totallen") or "").strip()
    if not re.fullmatch(r"[a-fA-F0-9]{32}", digest):
        return None
    account = root.parent if root.name.lower() == "db_storage" else root
    month = datetime.fromtimestamp(row["timestampMs"] / 1000, BEIJING).strftime("%Y-%m")
    candidates = (
        account / "msg" / "file" / month / filename,
        account / "msg" / "file" / month.replace("-", "") / filename,
        account / "msg" / "attach" / session_hash / month / "File" / filename,
    )
    return candidates, digest.lower(), int(size) if re.fullmatch(r"[0-9]{1,16}", size) else None


def _copy_attachment(info, target):
    if not info:
        return None
    candidates, digest, size = info
    for candidate in _attachment_candidates(candidates):
        if not candidate.is_file() or candidate.resolve() != candidate or (size is not None and candidate.stat().st_size != size):
            continue
        checksum = hashlib.md5(usedforsecurity=False)
        total = 0
        try:
            with candidate.open("rb") as reader, target.open("wb") as writer:
                while chunk := reader.read(1024 * 1024):
                    checksum.update(chunk)
                    writer.write(chunk)
                    total += len(chunk)
        except OSError:
            target.unlink(missing_ok=True)
            raise
        if checksum.hexdigest() == digest and (size is None or size == total):
            return total
        target.unlink(missing_ok=True)
    return None


def _attachment_candidates(candidates):
    yield from candidates
    # File-name collisions may add a numbered suffix beneath the same month.
    name = candidates[0]
    duplicates = re.compile(re.escape(name.stem) + r" ?\([0-9]{1,6}\)" + re.escape(name.suffix), re.IGNORECASE)
    for candidate in candidates:
        directory = candidate.parent
        if not directory.is_dir() or directory.resolve() != directory:
            continue
        for entry in directory.iterdir():
            if duplicates.fullmatch(entry.name):
                yield entry


def export_local_media(source, session_id, row, folder, *, local_data, image_keys):
    """Return (relative path, bytes, kind), or a type-specific missing-media detail."""
    message_id = row["messageId"]
    stem = hashlib.sha256(message_id.encode()).hexdigest()
    if row.get("file_name"):
        suffix = Path(row["file_name"]).suffix.lower()
        relative = f"resource/file/{stem}{suffix if suffix in FILE_EXTENSIONS else '.download'}"
        size = _copy_attachment(_read_attachment(source, session_id, row), folder / relative)
        return (relative, size, "file") if size is not None else (None, 0, "本机附件不可用")

    native = row.get("type_code", 0) & 0xFFFFFFFF
    reader = {3: read_message_image, 43: read_video_cover, 48: read_location_map}.get(native)
    if row.get("mini_program"):
        reader = read_mini_program_cover
    image = None
    if native == 47:
        image = read_message_emoji(source, session_id, message_id, local_data=local_data, allow_download=False)
    elif reader is not None:
        image = reader(source, session_id, message_id, **image_keys)
    else:
        return None, 0, ""
    suffix = IMAGE_EXTENSIONS.get(image.media_type)
    if not image.data or not suffix:
        return None, 0, "本机媒体不可用"
    relative = f"resource/img/{stem}{suffix}"
    (folder / relative).write_bytes(image.data)
    return relative, len(image.data), "image"
