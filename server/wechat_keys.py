"""Read-only recovery of the user's local Windows WeChat database keys.

Adapted from the MIT-licensed wcdb-key-tool Windows Config.Cipher scanner
bundled in wechat-group-analyzer. See docs/third-party/wcdb-key-tool-LICENSE.txt.
Only database-page-verified keys are persisted. Public results contain counts.
"""

import csv
import ctypes
import hashlib
import hmac
import io
import json
import os
import re
import struct
import subprocess
import time
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import Lock

from .ciphertalk import SourceError
from .database_keys import DatabaseKeys, _relative_db_name, find_key_manifest
from .local_accounts import ReaderProfile
from .wechat_runtime import active_account_paths


PAGE_SIZE = 4096
CONFIG_NAME = b"com.Tencent.WCDB.Config.Cipher"
CONFIG_MASK = bytes.fromhex("d2c7442458020000004889442450488b450048844c2448488944254048584c24")
KEY_LITERAL = re.compile(rb"[xX]'([0-9a-fA-F]{64,192})'")
MAX_ADDRESS = 0x0000800000000000
SCAN_SECONDS = 90
_scan_lock = Lock()
_last_scan = {}


@dataclass
class DatabasePage:
    account: ReaderProfile
    relative: str
    page: bytes = field(repr=False)

    @property
    def salt(self):
        return self.page[:16]


def verify_key(key: bytes, page: bytes) -> bool:
    if len(key) != 32 or len(page) != PAGE_SIZE:
        return False
    mac_salt = bytes(byte ^ 0x3A for byte in page[:16])
    mac_key = hashlib.pbkdf2_hmac("sha512", key, mac_salt, 2, dklen=32)
    signature = hmac.new(mac_key, page[16:PAGE_SIZE - 64] + struct.pack("<I", 1), hashlib.sha512)
    return hmac.compare_digest(signature.digest(), page[-64:])


def blob_candidates(blob: bytes):
    """Decode supported runtime formats without exposing material in diagnostics."""
    seen = set()
    decoded = bytes(byte ^ CONFIG_MASK[index % 32] for index, byte in enumerate(blob))
    for value in (blob, decoded):
        for match in KEY_LITERAL.finditer(value):
            run = match.group(1)
            if len(run) % 2:
                continue
            raw = bytes.fromhex(run.decode("ascii"))
            for start in range(0, len(raw) - 31, 16):
                key = raw[start:start + 32]
                salt = raw[start + 32:start + 48] or None
                if salt is not None and len(salt) != 16:
                    salt = None
                candidate = (key, salt)
                if candidate not in seen:
                    seen.add(candidate)
                    yield candidate


def collect_pages(accounts):
    pages = []
    for account in accounts:
        root = Path(account.database_path).resolve()
        for path in sorted(root.rglob("*.db")):
            if not path.resolve().is_relative_to(root):
                continue
            try:
                with path.open("rb") as stream:
                    page = stream.read(PAGE_SIZE)
            except OSError:
                continue
            if len(page) == PAGE_SIZE and not page.startswith(b"SQLite format 3\0"):
                pages.append(DatabasePage(account, path.relative_to(root).as_posix(), page))
    return pages


def match_candidates(candidates, pages, found, deadline):
    """Try raw keys, then the upstream passphrase format against matching salts."""
    candidates = list(dict.fromkeys(candidates))
    for key, _salt in candidates:
        if time.monotonic() >= deadline:
            return
        for index, database in enumerate(pages):
            if index not in found and verify_key(key, database.page):
                found[index] = key
    # Runtime strings can contain either a raw key or a 32-byte passphrase.
    # The embedded salt constrains the expensive derivation to that database.
    for key, salt in candidates:
        if time.monotonic() >= deadline:
            return
        matching = [index for index, database in enumerate(pages)
                    if index not in found and database.salt == salt]
        if matching:
            derived = hashlib.pbkdf2_hmac("sha512", key, salt, 256000, dklen=32)
            for index in matching:
                if verify_key(derived, pages[index].page):
                    found[index] = derived


class MemoryRegion(ctypes.Structure):
    _fields_ = [
        ("BaseAddress", ctypes.c_uint64), ("AllocationBase", ctypes.c_uint64),
        ("AllocationProtect", ctypes.c_uint32), ("PartitionId", ctypes.c_uint16),
        ("_padding", ctypes.c_uint16), ("RegionSize", ctypes.c_uint64),
        ("State", ctypes.c_uint32), ("Protect", ctypes.c_uint32),
        ("Type", ctypes.c_uint32), ("_padding2", ctypes.c_uint32),
    ]


class WindowsMemory:
    def __init__(self, deadline):
        if os.name != "nt" or ctypes.sizeof(ctypes.c_void_p) != 8:
            raise SourceError("自动读取密钥需要 Windows 和 64 位 Python")
        self.deadline = deadline
        self.api = ctypes.WinDLL("kernel32", use_last_error=True)
        pointer = ctypes.c_void_p
        size = ctypes.c_size_t
        self.api.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
        self.api.OpenProcess.restype = pointer
        self.api.CloseHandle.argtypes = [pointer]
        self.api.CloseHandle.restype = ctypes.c_int
        self.api.ReadProcessMemory.argtypes = [pointer, pointer, pointer, size, ctypes.POINTER(size)]
        self.api.ReadProcessMemory.restype = ctypes.c_int
        self.api.VirtualQueryEx.argtypes = [pointer, pointer, ctypes.POINTER(MemoryRegion), size]
        self.api.VirtualQueryEx.restype = size
        self.api.QueryFullProcessImageNameW.argtypes = [
            pointer, ctypes.c_uint32, ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_uint32),
        ]
        self.api.QueryFullProcessImageNameW.restype = ctypes.c_int

    def check_deadline(self):
        if time.monotonic() >= self.deadline:
            raise SourceError("本次读取已达到 90 秒上限，可以点击重新读取重试")

    @contextmanager
    def process(self, pid):
        handle = self.api.OpenProcess(0x0010 | 0x0400, False, pid)
        if not handle:
            raise SourceError("无法读取微信进程，请检查当前用户对微信进程的读取权限")
        try:
            name = ctypes.create_unicode_buffer(32768)
            length = ctypes.c_uint32(len(name))
            if (not self.api.QueryFullProcessImageNameW(handle, 0, name, ctypes.byref(length))
                    or Path(name.value).name.casefold() != "weixin.exe"):
                raise SourceError("微信进程已退出或发生变化，请重新读取")
            yield handle
        finally:
            self.api.CloseHandle(handle)

    def read(self, handle, address, length):
        self.check_deadline()
        data = ctypes.create_string_buffer(length)
        count = ctypes.c_size_t()
        self.api.ReadProcessMemory(handle, address, data, length, ctypes.byref(count))
        return data.raw[:count.value]

    def regions(self, handle):
        address = 0
        region = MemoryRegion()
        while address < MAX_ADDRESS:
            self.check_deadline()
            if not self.api.VirtualQueryEx(handle, address, ctypes.byref(region), ctypes.sizeof(region)):
                break
            if region.State == 0x1000 and region.Protect in {0x02, 0x04, 0x08, 0x20, 0x40, 0x80}:
                yield region.BaseAddress, region.RegionSize
            next_address = region.BaseAddress + region.RegionSize
            if next_address <= address:
                break
            address = next_address

    def chunks(self, handle, regions):
        tail, previous_end = b"", 0
        for base, length in regions:
            for offset in range(0, length, 2 * 1024 * 1024):
                address = base + offset
                size = min(2 * 1024 * 1024, length - offset)
                data = self.read(handle, address, size)
                if previous_end != address:
                    tail = b""
                if data:
                    combined = tail + data
                    yield address - len(tail), combined
                    tail = combined[-195:]
                else:
                    tail = b""
                previous_end = address + len(data)


def wechat_processes():
    if os.name != "nt":
        raise SourceError("自动读取密钥需要 Windows")
    try:
        result = subprocess.run(
            ["tasklist", "/FI", "IMAGENAME eq Weixin.exe", "/FO", "CSV", "/NH"],
            capture_output=True, encoding="mbcs", errors="replace", timeout=15,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
    except subprocess.TimeoutExpired:
        raise SourceError("查询微信进程超时，请重新读取") from None
    except OSError:
        raise SourceError("无法调用 Windows tasklist 查询微信进程") from None
    if result.returncode:
        raise SourceError("无法查询微信进程")
    processes = []
    for row in csv.reader(io.StringIO(result.stdout)):
        if len(row) >= 5 and row[0].casefold() == "weixin.exe" and row[1].isdigit():
            memory = re.sub(r"\D", "", row[4])
            processes.append((int(row[1]), int(memory or "0")))
    return [pid for pid, _ in sorted(processes, key=lambda entry: entry[1], reverse=True)]


def _u64(data, offset):
    return struct.unpack_from("<Q", data, offset)[0] if len(data) >= offset + 8 else 0


def scan_processes(pages, found):
    pids = wechat_processes()
    if not pids:
        raise SourceError("未发现正在运行的 Windows 微信，请先登录微信后重新读取")
    deadline = time.monotonic() + SCAN_SECONDS
    memory = WindowsMemory(deadline)
    stats = {"processes": len(pids), "readable_processes": 0, "cipher_objects": 0}
    errors = []
    for pid in pids:
        if len(found) == len(pages):
            break
        try:
            with memory.process(pid) as handle:
                stats["readable_processes"] += 1
                regions = list(memory.regions(handle))
                needles, candidates = set(), set()
                for base, data in memory.chunks(handle, regions):
                    position = data.find(CONFIG_NAME)
                    while position >= 0:
                        needles.add(base + position)
                        position = data.find(CONFIG_NAME, position + 1)
                    for match in KEY_LITERAL.finditer(data):
                        candidates.update(blob_candidates(match.group(0)))
                match_candidates(candidates, pages, found, deadline)
                candidates.clear()
                patterns = [struct.pack("<QQ", address, len(CONFIG_NAME)) for address in needles]
                seen_objects = set()
                if patterns:
                    for base, data in memory.chunks(handle, regions):
                        for pattern in patterns:
                            position = data.find(pattern)
                            while position >= 0:
                                node = memory.read(handle, base + position - 0x10, 0x50)
                                config = _u64(node, 0x28)
                                if 0x10000 <= config < MAX_ADDRESS and config not in seen_objects:
                                    seen_objects.add(config)
                                    obj = memory.read(handle, config + 0x88, 0x28)
                                    pointer, length = _u64(obj, 8), _u64(obj, 16)
                                    if 0x10000 <= pointer < MAX_ADDRESS and 0 < length <= 4096:
                                        blob = memory.read(handle, pointer, length)
                                        if len(blob) == length:
                                            stats["cipher_objects"] += 1
                                            new_candidates = set(blob_candidates(blob)) - candidates
                                            candidates.update(new_candidates)
                                            match_candidates(new_candidates, pages, found, deadline)
                                position = data.find(pattern, position + 1)
        except SourceError as exc:
            errors.append(str(exc))
            if time.monotonic() >= deadline:
                break
    if errors and not stats["readable_processes"]:
        raise SourceError(errors[0])
    stats["note"] = errors[0] if errors else ""
    return stats


def _existing_keys(pages, local_data):
    found, manifests = {}, {}
    for index, database in enumerate(pages):
        account = database.account.account
        if account not in manifests:
            path = find_key_manifest(local_data, account)
            manifests[account] = DatabaseKeys.load(path) if path else None
        manifest = manifests[account]
        if manifest:
            try:
                key = bytes.fromhex(manifest.key_for(Path(database.relative), database.salt))
                if verify_key(key, database.page):
                    found[index] = key
            except SourceError:
                pass
    return found


def _save_keys(pages, found, local_data):
    grouped = {}
    for index, key in found.items():
        database = pages[index]
        relative = _relative_db_name(database.relative)
        entries = grouped.setdefault(database.account.account, {})
        entry = {
            "enc_key": key.hex(), "salt": database.salt.hex(),
        }
        if relative in entries and entries[relative] != entry:
            raise SourceError("同一账号的多份数据库使用了不同密钥，请通过 WECHAT_DATA_DIR 指定需要读取的目录")
        entries[relative] = entry
    for account, entries in grouped.items():
        # Reuse account-path validation from the manifest reader.
        find_key_manifest(local_data, account)
        target = local_data.resolve() / account / "database-keys.json"
        if not target.resolve().is_relative_to(local_data.resolve()):
            raise SourceError("密钥文件路径必须位于 local-data 内")
        previous = find_key_manifest(local_data, account, allow_shared=False)
        if previous:
            raw = json.loads(previous.read_text(encoding="utf-8-sig"))
            prior = {name if name.startswith("_") or name in {"db_dir", "version"}
                     else _relative_db_name(name): value for name, value in raw.items()}
            entries = {**prior, **entries}
        target.parent.mkdir(parents=True, exist_ok=True)
        temporary = None
        try:
            with NamedTemporaryFile(mode="w", encoding="utf-8", dir=target.parent,
                                    suffix=".tmp", delete=False) as stream:
                temporary = Path(stream.name)
                json.dump(entries, stream, ensure_ascii=False, indent=2)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, target)
        finally:
            if temporary and temporary.exists():
                temporary.unlink()


def local_account_status(accounts: list[ReaderProfile], local_data: Path) -> dict:
    try:
        active = active_account_paths(accounts)
    except SourceError:
        active = set()
    result = {}
    for account in accounts:
        pages = collect_pages([account])
        try:
            found = _existing_keys(pages, local_data)
        except SourceError:
            found = {}
        readable = {pages[index].relative for index in found}
        result[(account.account, account.database_path)] = {
            "current_login": account.database_path in active,
            "keys_available": "contact/contact.db" in readable,
        }
    return result


def refresh_local_keys(accounts: list[ReaderProfile], local_data: Path, *, force=False) -> dict:
    started = time.monotonic()
    with _scan_lock:
        pages = collect_pages(accounts)
        found = _existing_keys(pages, local_data)
        previous_count = len(found)
        note = ""
        try:
            active = active_account_paths(accounts)
        except SourceError as exc:
            active = set()
            note = str(exc)
        missing = [index for index, page in enumerate(pages)
                   if index not in found and (not active or page.account.database_path in active)]
        # Valid saved keys remain usable when WeChat has exited. Missing keys for
        # historical, inactive accounts must not cause repeated process scans.
        scanned = bool(missing) and (bool(active) or not found or force)
        identity = (str(local_data.resolve()), tuple(sorted(active)),
                    tuple((page.account.database_path, page.relative, page.salt) for page in pages))
        cached = _last_scan.get(identity)
        if cached and (cached[0] >= started or (scanned and not force
                     and not cached[1]["recovered_databases"] and started - cached[0] < 60)):
            return cached[1]
        stats = {}
        if scanned:
            try:
                stats = scan_processes(pages, found)
                note = stats.pop("note", "")
                if not found and not note:
                    note = "未取得新的可用密钥，请确认目标账号已登录；当前微信版本也可能超出扫描器支持范围"
            except SourceError as exc:
                note = str(exc)
            if len(found) > previous_count:
                try:
                    _save_keys(pages, found, local_data)
                except OSError:
                    raise SourceError("密钥校验通过，但无法保存本地清单，请检查 local-data 目录权限") from None
        summaries = []
        for account in accounts:
            owned = [index for index, page in enumerate(pages) if page.account == account]
            count = sum(index in found for index in owned)
            summaries.append({**account.model_dump(), "verified_databases": count,
                              "missing_databases": len(owned) - count})
        result = {"accounts": summaries, "checked_databases": len(pages),
                  "recovered_databases": len(found) - previous_count, "scanned": scanned,
                  "note": note, **stats}
        _last_scan.clear()
        _last_scan[identity] = (time.monotonic(), result)
        return result
