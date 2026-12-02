"""Recover V2 image keys from local kvcomm names and verified image samples.

Based on ChatTrace's MIT-licensed offline derivation, adapted to the existing
image decoder. See docs/third-party/ChatTrace-LICENSE.txt.
"""

import hashlib
import json
import os
import re
import time
from itertools import chain, islice
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import Lock

from .account_profile import _owner_contact
from .ciphertalk import SourceError
from .database_keys import find_account_file
from .history_images import V2, _decode, load_image_keys


_lock = Lock()
_failed_attempts = {}
MAX_SAMPLE_BYTES = 2 * 1024 * 1024


def candidate_codes():
    codes = set()
    for variable in ("APPDATA", "LOCALAPPDATA"):
        location = os.getenv(variable)
        if not location:
            continue
        root = Path(location) / "Tencent" / "xwechat"
        for pattern in ("kvcomm/key_*.statistic", "*/kvcomm/key_*.statistic",
                        "radium/*/kvcomm/key_*.statistic", "radium/*/*/kvcomm/key_*.statistic"):
            for path in root.glob(pattern):
                match = re.fullmatch(r"key_(\d+)_.+\.statistic", path.name, re.IGNORECASE)
                if match and 0 < int(match[1]) <= 0xFFFFFFFF:
                    codes.add(int(match[1]))
    return sorted(codes)


def image_samples(root: Path):
    attach = root.parent / "msg" / "attach"
    folders = sorted(attach.glob("*/*/Img"), key=lambda path: path.parent.name, reverse=True)
    scanned = 0
    count = 0
    for folder in folders:
        seen = set()
        files = chain(islice(folder.glob("*_t.dat"), 20), islice(folder.glob("*.dat"), 20))
        for path in files:
            if path in seen:
                continue
            seen.add(path)
            scanned += 1
            if scanned > 4000:
                return
            try:
                if not path.resolve().is_relative_to(attach.resolve()):
                    continue
                if path.stat().st_size > MAX_SAMPLE_BYTES:
                    continue
                with path.open("rb") as stream:
                    head = stream.read(6)
                    if head != V2:
                        continue
                    data = head + stream.read(MAX_SAMPLE_BYTES)
            except OSError:
                continue
            if len(data) <= MAX_SAMPLE_BYTES:
                yield data
                count += 1
                if count >= 12:
                    return


def derive_keys(code: int, account: str) -> dict:
    return {
        "image_aes_key": hashlib.md5(f"{code}{account}".encode("utf-8"), usedforsecurity=False).hexdigest()[:16],
        "image_xor_key": code & 255,
    }


def ensure_image_keys(source, local_data: Path) -> dict:
    """Return saved or fully image-verified keys for internal decoder use only."""
    with _lock:
        existing = load_image_keys(local_data, source.account, allow_shared=False)
        if existing.get("image_aes_key") and "image_xor_key" in existing:
            return existing
        identity = (str(local_data.resolve()), source.account, str(source.root))
        if time.monotonic() - _failed_attempts.get(identity, -60) < 60:
            return existing
        codes = candidate_codes()
        samples = list(image_samples(source.root)) if codes else []
        owner = _owner_contact(source).get("username", source.account) if samples else source.account
        for code in codes:
            keys = derive_keys(code, owner)
            if not any(_decode(sample, keys["image_aes_key"], keys["image_xor_key"], "thumbnail").data
                       for sample in samples):
                continue
            # Validate the account component before constructing the output path.
            find_account_file(local_data, source.account, ("image-keys.json",), allow_shared=False)
            target = local_data.resolve() / source.account / "image-keys.json"
            if not target.resolve().is_relative_to(local_data.resolve()):
                raise SourceError("图片密钥文件路径必须位于 local-data 内")
            temporary = None
            try:
                target.parent.mkdir(parents=True, exist_ok=True)
                with NamedTemporaryFile(dir=target.parent, mode="w", encoding="utf-8",
                                        suffix=".tmp", delete=False) as stream:
                    temporary = Path(stream.name)
                    json.dump({**existing, **keys}, stream, indent=2)
                    stream.flush()
                    os.fsync(stream.fileno())
                os.replace(temporary, target)
            except OSError:
                raise SourceError("图片密钥验证通过，但无法保存 image-keys.json，请检查目录权限") from None
            finally:
                if temporary and temporary.exists():
                    temporary.unlink()
            _failed_attempts.pop(identity, None)
            return keys
        _failed_attempts[identity] = time.monotonic()
        return existing
