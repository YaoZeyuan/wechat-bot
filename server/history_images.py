"""Read an image associated with one message in the selected local WeChat account."""

import hashlib
import json
import re
import struct
from dataclasses import dataclass
from datetime import datetime
from io import BytesIO
from pathlib import Path
from xml.etree import ElementTree

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from PIL import Image

from .ciphertalk import SourceError
from .database_keys import find_account_file
from .sqlcipher_reader import SqlCipherReader, protobuf_strings
from .wxgf_image import decode_wxgf_still


@dataclass(frozen=True)
class MessageImage:
    status: str
    media_type: str = ""
    data: bytes | None = None


MAX_BYTES = 64 * 1024 * 1024
EXPORT_MEDIA_BATCH_SIZE = 10_000
MD5 = re.compile(r"[a-fA-F0-9]{32}")
V1 = b"\x07\x08V1\x08\x07"
V2 = b"\x07\x08V2\x08\x07"
VARIANTS = (("_h", "original"), ("", "preview"), ("_t", "thumbnail"))
LINK_THUMB_VARIANTS = (("_t", "thumbnail"), ("_thumb", "thumbnail"), ("", "thumbnail"))


def load_image_keys(local_data: Path, account: str, *, allow_shared: bool) -> dict:
    path = find_account_file(local_data, account, ("image-keys.json",), allow_shared=allow_shared)
    if path is None:
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8-sig"))
        if not isinstance(raw, dict):
            raise ValueError
        keys = {}
        aes = raw.get("image_aes_key", "")
        if aes != "":
            if not isinstance(aes, str) or not re.fullmatch(r"[\x20-\x7e]{16}|[0-9a-fA-F]{32}", aes):
                raise ValueError
            keys["image_aes_key"] = aes
        xor = raw.get("image_xor_key", "")
        if xor != "":
            if type(xor) not in (int, str):
                raise ValueError
            keys["image_xor_key"] = _xor_byte(xor)
        return keys
    except (OSError, ValueError, UnicodeError):
        raise SourceError("无法读取 image-keys.json，请检查图片 AES/XOR 密钥格式") from None


def _image_format(data):
    if data.startswith(b"\xff\xd8\xff") and b"\xff\xd9" in data[-64:]:
        return "image/jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n") and data.endswith(b"IEND\xaeB\x60\x82"):
        return "image/png"
    if data.startswith((b"GIF87a", b"GIF89a")) and data.endswith(b";"):
        return "image/gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        if int.from_bytes(data[4:8], "little") + 8 == len(data):
            return "image/webp"
    if len(data) >= 26 and data[:2] == b"BM" and int.from_bytes(data[2:6], "little") == len(data):
        return "image/bmp"
    return ""


def _xor_byte(key):
    value = str(key).strip()
    if not re.fullmatch(r"[0-9]{1,3}|(?:0[xX])?[a-fA-F0-9]{1,2}", value):
        raise ValueError("invalid XOR byte")
    number = int(value, 10) if value.isdecimal() else int(value, 16)
    if not 0 <= number <= 255:
        raise ValueError("invalid XOR byte")
    return number


def _xor(data, key):
    number = _xor_byte(key)
    return data.translate(bytes(i ^ number for i in range(256)))


def _decode(data, aes_key, xor_key, tier, *, render_wxgf=False):
    media_type = _image_format(data)
    if media_type:
        return MessageImage(tier, media_type, data)
    try:
        if data.startswith((V1, V2)):
            if len(data) < 15:
                return MessageImage("unreadable")
            aes_size, xor_size = struct.unpack_from("<II", data, 6)
            start = 15
            middle = start + (aes_size // 16 + 1) * 16
            tail = len(data) - xor_size
            if middle > tail:
                return MessageImage("unreadable")
            if (data.startswith(V2) and not aes_key) or (xor_size and xor_key in ("", None)):
                return MessageImage("key_required")
            if data.startswith(V1):
                key = b"cfcd208495d565ef"  # Fixed by the V1 container format.
            elif re.fullmatch(r"[0-9a-fA-F]{32}", aes_key):
                key = bytes.fromhex(aes_key)
            else:
                key = aes_key.encode("ascii")
            if len(key) != 16:
                return MessageImage("unreadable")
            decrypt = Cipher(algorithms.AES(key), modes.ECB()).decryptor()
            head = decrypt.update(data[start:middle]) + decrypt.finalize()
            pad = len(head) - aes_size
            if head[aes_size:] != bytes([pad]) * pad:
                return MessageImage("unreadable")
            decoded = head[:aes_size] + data[middle:tail] + (_xor(data[tail:], xor_key) if xor_size else b"")
        elif data.startswith(b"wxgf"):
            decoded = data
        elif xor_key not in ("", None):
            decoded = _xor(data, xor_key)
        else:
            return MessageImage("key_required")
    except (ValueError, UnicodeError):
        return MessageImage("unreadable")
    if render_wxgf and decoded.startswith(b"wxgf"):
        jpeg = decode_wxgf_still(decoded)
        return MessageImage(tier, "image/jpeg", jpeg) if jpeg else MessageImage("unreadable")
    media_type = _image_format(decoded)
    return MessageImage(tier, media_type, decoded) if media_type else MessageImage("unreadable")


def _packed_digest(blob, outer_field, inner_field):
    if isinstance(blob, bytes) and len(blob) <= 1024 * 1024:
        try:
            for field, value in protobuf_strings(blob):
                if field == outer_field:
                    for inner, digest in protobuf_strings(value):
                        if inner == inner_field and re.fullmatch(rb"[0-9a-fA-F]{32}", digest):
                            return digest.decode("ascii").lower()
        except ValueError:
            pass
    return ""


def _xml_media_element(content, element_name):
    if not content or len(content) > 1024 * 1024:
        return None
    text = SqlCipherReader.decode_content(content, None, 49)
    if not isinstance(text, str) or "<" not in text:
        return None
    try:
        root = ElementTree.fromstring(text[text.index("<"):].strip())
    except (ElementTree.ParseError, ValueError):
        return None
    return root if root.tag == element_name else root.find(element_name)


def _xml_digests(content, element_name="img"):
    element = _xml_media_element(content, element_name)
    if element is None:
        return ()
    alternate = (element.findtext("md5") or "").strip() if element_name == "videomsg" else element.get("originsourcemd5", "")
    values = (element.get("md5", ""), alternate)
    return tuple(value.lower() for value in values if MD5.fullmatch(value))


def _resource_digest(source, session_id, row):
    # Some 4.x stores keep the attachment identifier in a separate database.
    prepared = getattr(source, "prepared_resource_digest", None)
    if prepared:
        digest = prepared(session_id, row)
        if digest is not NotImplemented:
            return digest
    path = source.root.resolve() / "message" / "message_resource.db"
    if not path.is_file() or path.resolve() != path:
        return ""
    with source.open(path) as db:
        columns = {c[1] for c in db.execute("PRAGMA table_info(MessageResourceInfo)")}
        names = {c[1] for c in db.execute("PRAGMA table_info(ChatName2Id)")}
        required = {"packed_info", "message_local_id", "message_create_time", "message_local_type", "chat_id"}
        if not required <= columns or "user_name" not in names:
            return ""
        sql = """
            SELECT r.packed_info FROM MessageResourceInfo r
            JOIN ChatName2Id c ON c.rowid = r.chat_id
            WHERE c.user_name = ? AND r.message_local_id = ? AND r.message_create_time = ?
              AND (r.message_local_type & 4294967295) = 3
        """
        args = [session_id, row["local_id"], row["create_time"]]
        if row["server_id"] and "message_svr_id" in columns:
            sql += " AND r.message_svr_id = ?"
            args.append(row["server_id"])
        found = db.execute(sql + " LIMIT 2", args).fetchall()
    return _packed_digest(found[0][0], 2, 1) if len(found) == 1 else ""


def _sqlite_integer(value):
    return type(value) is int and -(2**63) <= value < 2**63


def _resource_values(identities):
    for offset in range(0, len(identities), EXPORT_MEDIA_BATCH_SIZE):
        group = identities[offset:offset + EXPORT_MEDIA_BATCH_SIZE]
        # These literals have SQLite INTEGER or NULL storage class. No message text enters the SQL.
        if all(value is None or _sqlite_integer(value) for identity in group for value in identity):
            values = ",".join("(" + ",".join("NULL" if v is None else str(v) for v in identity) + ")"
                              for identity in group)
            yield values, []
            continue
        # Preserve atypical storage classes in older stores by binding those records.
        # Three values per tuple plus the session must fit the legacy 999-variable limit.
        for start in range(0, len(group), 250):
            chunk = group[start:start + 250]
            yield ",".join("(?,?,?)" for _ in chunk), [value for identity in chunk for value in identity]


def export_resource_digests(source, session_id, rows):
    identities = list(dict.fromkeys((row["local_id"], row["create_time"], row["server_id"]) for row in rows))
    result = dict.fromkeys(identities, "")
    path = source.root.resolve() / "message" / "message_resource.db"
    if not identities or not path.is_file() or path.resolve() != path:
        return result
    with source.open(path) as db:
        columns = source.table_columns(db, path, "MessageResourceInfo")
        required = {"packed_info", "message_local_id", "message_create_time", "message_local_type", "chat_id"}
        if not required <= columns or "user_name" not in source.table_columns(db, path, "ChatName2Id"):
            return result
        server_match = ""
        if "message_svr_id" in columns:
            server_match = "AND (w.svr IS NULL OR w.svr IN (0, '', X'') OR w.svr = r.message_svr_id)"
        for values, args in _resource_values(identities):
            sql = f"""
                WITH wanted(local_id, stamp, svr) AS (VALUES {values})
                SELECT w.local_id, w.stamp, w.svr, r.packed_info FROM wanted w
                JOIN MessageResourceInfo r ON r.message_local_id = w.local_id AND r.message_create_time = w.stamp {server_match}
                JOIN ChatName2Id c ON c.rowid = r.chat_id
                WHERE c.user_name = ? AND (r.message_local_type & 4294967295) = 3
            """
            seen = set()
            for local_id, stamp, svr, packed in db.execute(sql, [*args, session_id]):
                key = (local_id, stamp, svr)
                result[key] = "" if key in seen else _packed_digest(packed, 2, 1)
                seen.add(key)
    return result


def _read_local_file(path, aes_key, xor_key, tier):
    try:
        if not path.is_file() or path.resolve() != path:
            return MessageImage("missing")
        size = path.stat().st_size
        if not 0 < size <= MAX_BYTES:
            return MessageImage("unreadable")
        with path.open("rb") as stream:
            data = stream.read(size + 1)
        if len(data) == size:
            return _decode(data, aes_key, xor_key, tier, render_wxgf=True)
    except (OSError, RuntimeError):
        pass
    return MessageImage("unreadable")


def _read_variant(directory, digests, aes_key, xor_key, variants=VARIANTS):
    failure = MessageImage("missing")
    for suffix, tier in variants:
        for digest in digests:
            for ext in (".dat", ".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"):
                path = directory / (digest + suffix + ext)
                result = _read_local_file(path, aes_key, xor_key, tier)
                if result.data is not None:
                    return result
                if failure.status == "missing" or result.status == "key_required":
                    failure = result
    return failure


def _ordered_dimensions(data):
    # Read only the header. Comparing short and long sides also handles rotated JPEGs.
    try:
        with Image.open(BytesIO(data), formats=("JPEG", "PNG", "WEBP", "BMP", "GIF")) as image:
            return sorted(image.size)
    except (OSError, ValueError, Image.DecompressionBombError):
        return None


def _bubble_preview(directory, digests, aes_key, xor_key, result):
    if result.status in ("original", "preview"):
        return result
    best_size = None
    for digest in digests:
        candidate = _read_local_file(directory / (digest + "_b.dat"), aes_key, xor_key, "preview")
        if candidate.data is None:
            continue
        size = _ordered_dimensions(candidate.data)
        if size is None:
            continue
        if result.data is not None:
            if best_size is None:
                best_size = _ordered_dimensions(result.data)
            if not best_size or size == best_size or size[0] < best_size[0] or size[1] < best_size[1]:
                continue
        result, best_size = candidate, size
    return result


def read_message_image(source, session_id, message_id, *, image_aes_key="", image_xor_key="", cached_image=None):
    """Resolve a source message identity to the best readable local image; never fetches media."""
    return _read_message_media(source, session_id, message_id, 3, image_aes_key, image_xor_key, cached_image=cached_image)


def read_mini_program_cover(source, session_id, message_id, *, image_aes_key="", image_xor_key="", cached_image=None):
    """Read the Bubble cache entry belonging to this exact mini-program share."""
    return _read_message_media(source, session_id, message_id, 49, image_aes_key, image_xor_key, cached_image=cached_image)


def read_card_cover(source, session_id, message, field, *, image_aes_key="", image_xor_key="", cached_image=None):
    """Resolve the local cover belonging to this exact parsed card and timestamp."""
    return _read_message_media(source, session_id, message["messageId"], message["type_code"] & 0xFFFFFFFF,
                               image_aes_key, image_xor_key, card_time=message["timestampMs"] // 1000,
                               card_field=field, card_value=message[field], cached_image=cached_image)


def read_link_card_cover(source, session_id, message_id, *, image_aes_key="", image_xor_key=""):
    """Look up a webpage card's local thumbnail using its source message identity."""
    return _read_message_media(source, session_id, message_id, 49, image_aes_key, image_xor_key, card_field="link")


def read_location_map(source, session_id, message_id, *, image_aes_key="", image_xor_key=""):
    """Read a cached preview only when it belongs to this exact location message."""
    return _read_message_media(source, session_id, message_id, 48, image_aes_key, image_xor_key)


def read_video_cover(source, session_id, message_id, *, image_aes_key="", image_xor_key=""):
    """Read an ordinary video's own poster or bubble thumbnail without opening the video."""
    return _read_message_media(source, session_id, message_id, 43, image_aes_key, image_xor_key)


def _video_cover(account_root, month, row, bubble, aes_key, xor_key):
    digests = dict.fromkeys((*_xml_digests(row["message_content"], "videomsg"),
                             *_xml_digests(row["compress_content"], "videomsg")))
    video_root = account_root / "msg" / "video"
    failure = MessageImage("missing")
    for suffix, tier in ((".jpg", "preview"), ("_thumb.jpg", "thumbnail")):
        for directory in (video_root / month, video_root / month.replace("-", "")):
            for digest in digests:
                image = _read_local_file(directory / (digest + suffix), aes_key, xor_key, tier)
                if image.data is not None:
                    return image
                if failure.status == "missing" or image.status == "key_required":
                    failure = image
    image = _read_local_file(bubble, aes_key, xor_key, "preview")
    if image.data is not None or image.status == "key_required" or failure.status == "missing":
        return image
    return failure


def _bubble_file(account_root, month, chat_hash, local_id, stamp):
    return account_root / "cache" / month / "Message" / chat_hash / "Bubble" / f"{local_id}_{stamp}_b.dat"


def _link_thumbnail(xml, directory, local_id, stamp, aes_key, xor_key, bubble):
    if bubble.data is not None:
        return bubble
    image = _read_local_file(directory / f"{local_id}_{stamp}_t.dat", aes_key, xor_key, "thumbnail")
    if image.data is not None:
        return image
    if bubble.status == "missing" or image.status == "key_required":
        bubble = image
    app = SqlCipherReader.app_element(xml)
    if app is not None:
        for name in ("appattach/cdnthumbmd5", "cdnthumbmd5"):
            digest = (app.findtext(name) or "").strip()
            if MD5.fullmatch(digest):
                image = _read_variant(directory, [digest.lower()], aes_key, xor_key, LINK_THUMB_VARIANTS)
                if image.data is not None:
                    return image
                if bubble.status == "missing" or image.status == "key_required":
                    bubble = image
    return bubble


def media_rows(db, table, local_ids, columns):
    select = ["local_id", "local_type", "create_time", "message_content"]
    if not set(select) <= columns:
        return ()
    for name in ("server_id", "packed_info_data", "compress_content"):
        select.append(name if name in columns else "NULL AS " + name)
    if not local_ids:
        return ()
    if any(not _sqlite_integer(value) or value < 0 for value in local_ids):
        raise ValueError("Invalid local message ID")
    # Strict integer literals allow a 10,000-ID query on older SQLite builds with 999 bind slots.
    ids = ",".join(map(str, local_ids))
    return db.execute(f'SELECT {", ".join(select)} FROM "{table}" WHERE local_id IN ({ids})')


def _read_message_media(source, session_id, message_id, type_code, image_aes_key, image_xor_key,
                        *, card_time=None, card_field=None, card_value=None, cached_image=None):
    match = re.fullmatch(r"(message_[0-9]{1,10}):([0-9]{1,19})", message_id)
    if not match or int(match[2]) > 2**63 - 1:
        return MessageImage("not_image")
    root = source.root.resolve()
    path = root / "message" / (match[1] + ".db")
    if not path.is_file() or path.resolve() != path:
        return MessageImage("missing")
    chat_hash = hashlib.md5(session_id.encode("utf-8"), usedforsecurity=False).hexdigest()
    account_root = root.parent if root.name.lower() == "db_storage" else root
    if card_field and card_field != "link":
        try:
            month = datetime.fromtimestamp(card_time).strftime("%Y-%m")
        except (OSError, OverflowError, TypeError, ValueError):
            return MessageImage("not_image")
        if not cached_image and not _bubble_file(account_root, month, chat_hash, int(match[2]), card_time).is_file():
            return MessageImage("missing")
    prepared = getattr(source, "prepared_media_row", None)
    row = prepared(session_id, message_id) if prepared else NotImplemented
    if row is NotImplemented:
        table = "Msg_" + chat_hash
        with source.open(path) as db:
            columns = {c[1] for c in db.execute(f'PRAGMA table_info("{table}")')}
            row = next(iter(media_rows(db, table, [int(match[2])], columns)), None)
    if row is None or row["local_type"] & 0xFFFFFFFF != type_code:
        return MessageImage("not_image")
    try:
        month = datetime.fromtimestamp(row["create_time"]).strftime("%Y-%m")
    except (OSError, OverflowError, TypeError, ValueError):
        return MessageImage("unreadable")
    if type_code == 49 or card_field:
        content = SqlCipherReader.decode_content(row["message_content"] or row["compress_content"], None, type_code)
        if not isinstance(content, str) or "<" not in content:
            return MessageImage("not_image")
        xml = content[content.index("<"):]
        card = SqlCipherReader.app_card(xml) if type_code == 49 else SqlCipherReader.native_message_summary(type_code, xml)
        if card_field:
            if (card_time is not None and row["create_time"] != card_time) or not card:
                return MessageImage("not_image")
            if card_field == "link" and (not card.get("url") or
                                         (card_value is not None and card.get("url") != card_value.get("url"))):
                return MessageImage("not_image")
            if card_field != "link" and card.get(card_field) != card_value:
                return MessageImage("not_image")
        elif not card or card.get("kind") != "mini_program":
            return MessageImage("not_image")
    if type_code in (43, 48, 49) or card_field:
        cache_file = _bubble_file(account_root, month, chat_hash, int(match[2]), row["create_time"])
        if type_code == 43:
            return _video_cover(account_root, month, row, cache_file, image_aes_key, image_xor_key)
        bubble = _read_local_file(cache_file, image_aes_key, image_xor_key, "preview")
        if card_field == "link":
            directory = account_root / "msg" / "attach" / chat_hash / month / "Img"
            bubble = _link_thumbnail(xml, directory, int(match[2]), row["create_time"], image_aes_key, image_xor_key, bubble)
        if cached_image and not bubble.data and (card_field or type_code == 49):
            # Use the decoded message (not caller-supplied fields) to identify its artwork.
            artwork = card.get(card_field, {}) if card_field not in (None, "link") else card
            urls = [artwork.get(key) for key in ("cover", "cover_url", "thumbnail_url", "avatar_url")]
            digests = []
            app = SqlCipherReader.app_element(xml) if type_code == 49 else None
            if app is not None:
                urls.extend(app.findtext(tag) for tag in ("thumburl", "appattach/thumburl", "appattach/cdnthumburl", "cdnthumburl"))
                digests.extend(app.findtext(tag) for tag in ("appattach/cdnthumbmd5", "cdnthumbmd5"))
            return cached_image(digests, urls) or bubble
        return bubble

    directory = account_root / "msg" / "attach" / chat_hash / month / "Img"
    candidates = (
        _packed_digest(row["packed_info_data"], 3, 4),
        *_xml_digests(row["message_content"]),
        *_xml_digests(row["compress_content"]),
    )
    digests = list(dict.fromkeys(digest for digest in candidates if digest))
    result = _read_variant(directory, digests, image_aes_key, image_xor_key)
    if result.data is not None and result.status == "original":
        return result
    try:
        resource_digest = _resource_digest(source, session_id, row)
    except SourceError:
        resource_digest = ""
        if result.status == "missing":
            result = MessageImage("unreadable")
    if resource_digest and resource_digest not in digests:
        digests.append(resource_digest)
        fallback = _read_variant(directory, [resource_digest], image_aes_key, image_xor_key)
        # The message and resource index can use different attachment digests.
        # A readable thumbnail must not hide an original under the other digest.
        quality = {"thumbnail": 1, "preview": 2, "original": 3}
        if fallback.data is not None and (result.data is None or
                quality.get(fallback.status, 0) > quality.get(result.status, 0)):
            result = fallback
        elif result.data is None and fallback.status != "missing":
            result = fallback
    bubble_dir = account_root / "cache" / month / "Message" / chat_hash / "Bubble"
    result = _bubble_preview(bubble_dir, digests, image_aes_key, image_xor_key, result)
    if cached_image and not result.data:
        urls = []
        for body in (row["message_content"], row["compress_content"]):
            element = _xml_media_element(body, "img")
            if element is not None:
                urls.extend(element.get(key) for key in ("cdnbigimgurl", "cdnmidimgurl", "cdnthumburl"))
                digests.append(element.get("cdnthumbmd5"))
        return cached_image(digests, urls) or result
    return result
