"""Find local WeChat account directories without opening a client process."""
import hashlib
import os
import re
from pathlib import Path

from pydantic import BaseModel

from .ciphertalk import SourceError


class ReaderProfile(BaseModel):
    database_path: str
    account: str


def account_reference(account, root):
    return hashlib.sha256(f"{account}\0{root}".encode()).hexdigest()[:24]


def storage_path(path: Path) -> Path:
    path = path.expanduser().resolve()
    return path / "db_storage" if (path / "db_storage").is_dir() else path


def _default_roots():
    documents = Path.home() / "Documents"
    yield documents / "xwechat_files"
    yield documents / "WeChat Files"
    appdata = os.getenv("APPDATA")
    if not appdata:
        return
    config = Path(appdata) / "Tencent" / "xwechat" / "config"
    for file in config.glob("*.ini"):
        try:
            with file.open(encoding="utf-8-sig") as stream:
                value = stream.readline(2048).strip().strip('"')
            path = Path(value)
            if not path.is_absolute() or not path.is_dir():
                continue
            if path.name.casefold() == "db_storage":
                path = path.parent
            if (path / "db_storage").is_dir():
                yield path.parent
            elif (path / "xwechat_files").is_dir():
                yield path / "xwechat_files"
            else:
                yield path
        except (OSError, ValueError):
            continue


def discover_accounts(directory: str = "", remembered: ReaderProfile | None = None) -> list[ReaderProfile]:
    override = directory or os.getenv("WECHAT_DATA_DIR", "")
    roots = [Path(override).expanduser()] if override else list(_default_roots())
    remembered_path = storage_path(Path(remembered.database_path)) if remembered else None
    if remembered_path and not override:
        roots.append(remembered_path)
        if remembered_path.name.casefold() == "db_storage":
            roots.append(remembered_path.parent.parent)

    accounts = {}
    try:
        for root in dict.fromkeys(roots):
            if not root.is_dir():
                continue
            # An explicitly supplied directory may be an entire account collection,
            # an account directory, or an offline db_storage copy.
            if (root / "db_storage").is_dir() or (root / "message").is_dir() or root.name.casefold() == "db_storage":
                candidates = [root]
            else:
                candidates = [folder for folder in root.iterdir() if folder.is_dir()]
            for candidate in candidates:
                storage = storage_path(candidate)
                if not (storage / "contact" / "contact.db").is_file() and not any((storage / "message").glob("message_*.db")):
                    continue
                folder = storage.parent if storage.name.casefold() == "db_storage" else storage
                account = re.sub(r"^(wxid_.+)_[0-9a-fA-F]{4}$", r"\1", folder.name)
                if remembered and storage == remembered_path:
                    account = remembered.account
                accounts[storage] = ReaderProfile(database_path=str(storage), account=account)
    except OSError:
        raise SourceError("无法读取微信数据目录，请检查 WECHAT_DATA_DIR 或目录访问权限") from None
    return sorted(accounts.values(), key=lambda item: item.database_path)
