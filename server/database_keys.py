"""Load an existing per-database key manifest for one WeChat account."""

import json
import re
from pathlib import Path, PureWindowsPath

from .ciphertalk import SourceError


def find_account_file(local_data: Path, account: str, names: tuple[str, ...], *, allow_shared: bool) -> Path | None:
    if account in {"", ".", ".."} or PureWindowsPath(account).name != account or ":" in account:
        raise SourceError("账号 ID 无效")
    root = local_data.resolve()
    directories = [root / account]
    if allow_shared:
        directories.append(root)
    for directory in directories:
        for name in names:
            candidate = directory / name
            if candidate.is_relative_to(root) and candidate.resolve() == candidate and candidate.is_file():
                return candidate
    return None


def find_key_manifest(local_data: Path, account: str, *, allow_shared: bool = True) -> Path | None:
    return find_account_file(local_data, account, ("database-keys.json", "all_keys.json"), allow_shared=allow_shared)


def _relative_db_name(value: str) -> str:
    path = PureWindowsPath(value)
    if path.anchor or ".." in path.parts or ":" in value or path.suffix.lower() != ".db":
        raise SourceError("清单中的数据库名称必须是相对路径")
    parts = path.parts
    if parts[0].casefold() == "db_storage":
        parts = parts[1:]
    return "/".join(parts).casefold()


class DatabaseKeys:
    def __init__(self, entries: dict[str, tuple[str, str | None]]):
        self._entries = entries

    @classmethod
    def load(cls, manifest: Path):
        try:
            raw = json.loads(manifest.read_text(encoding="utf-8-sig"))
        except (OSError, UnicodeError, ValueError):
            raise SourceError("无法读取逐库密钥 JSON，请检查文件与格式") from None
        if not isinstance(raw, dict):
            raise SourceError("逐库密钥 JSON 顶层应为数据库相对路径到密钥的映射")
        entries = {}
        for name, entry in raw.items():
            if name.startswith("_") or name in {"db_dir", "version"}:
                continue
            relative = _relative_db_name(name)
            key = entry.get("enc_key") if isinstance(entry, dict) else entry
            salt = entry.get("salt") if isinstance(entry, dict) else None
            if not isinstance(key, str) or not re.fullmatch(r"[a-fA-F0-9]{64}", key):
                raise SourceError("逐库密钥必须是 64 个十六进制字符")
            if salt is not None and (not isinstance(salt, str) or not re.fullmatch(r"[a-fA-F0-9]{32}", salt)):
                raise SourceError("逐库密钥清单中的 salt 必须是 32 个十六进制字符")
            record = (key.lower(), salt.lower() if salt else None)
            if relative in entries and entries[relative] != record:
                raise SourceError("逐库密钥清单包含同一数据库的冲突条目")
            entries[relative] = record
        if not entries:
            raise SourceError("逐库密钥清单中没有数据库条目")
        return cls(entries)

    def key_for(self, relative: Path, salt: bytes) -> str:
        name = _relative_db_name(relative.as_posix())
        if name not in self._entries:
            raise SourceError(f"逐库密钥清单缺少 {name}")
        key, expected_salt = self._entries[name]
        if expected_salt is not None and expected_salt != salt.hex():
            raise SourceError(f"{name} 与逐库密钥清单不匹配，请核对账号和数据库副本")
        return key
