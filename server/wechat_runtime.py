"""Identify account databases currently held by Windows WeChat.

Uses the Restart Manager resource-query API and process image metadata.
Reference: https://learn.microsoft.com/windows/win32/api/restartmanager/nf-restartmanager-rmgetlist
"""

import ctypes
import os
from pathlib import Path

from .ciphertalk import SourceError
from .local_accounts import ReaderProfile, storage_path


class FileTime(ctypes.Structure):
    _fields_ = [("low", ctypes.c_uint32), ("high", ctypes.c_uint32)]


class UniqueProcess(ctypes.Structure):
    _fields_ = [("pid", ctypes.c_uint32), ("started", FileTime)]


class ProcessInfo(ctypes.Structure):
    _fields_ = [
        ("process", UniqueProcess),
        ("application", ctypes.c_wchar * 256),
        ("service", ctypes.c_wchar * 64),
        ("application_type", ctypes.c_uint32),
        ("status", ctypes.c_uint32),
        ("session_id", ctypes.c_uint32),
        ("restartable", ctypes.c_int32),
    ]


class RestartManager:
    def __init__(self):
        self.api = ctypes.WinDLL("rstrtmgr", use_last_error=True)
        self.kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        integer = ctypes.c_uint32
        integers = ctypes.POINTER(integer)
        names = ctypes.POINTER(ctypes.c_wchar_p)
        self.api.RmStartSession.argtypes = [integers, integer, ctypes.c_wchar_p]
        self.api.RmStartSession.restype = integer
        self.api.RmRegisterResources.argtypes = [
            integer, integer, names, integer, ctypes.POINTER(UniqueProcess), integer, names,
        ]
        self.api.RmRegisterResources.restype = integer
        self.api.RmGetList.argtypes = [integer, integers, integers, ctypes.POINTER(ProcessInfo), integers]
        self.api.RmGetList.restype = integer
        self.api.RmEndSession.argtypes = [integer]
        self.api.RmEndSession.restype = integer
        self.kernel.OpenProcess.argtypes = [integer, ctypes.c_int32, integer]
        self.kernel.OpenProcess.restype = ctypes.c_void_p
        self.kernel.QueryFullProcessImageNameW.argtypes = [
            ctypes.c_void_p, integer, ctypes.c_wchar_p, integers,
        ]
        self.kernel.QueryFullProcessImageNameW.restype = ctypes.c_int32
        self.kernel.GetProcessTimes.argtypes = [ctypes.c_void_p] + [ctypes.POINTER(FileTime)] * 4
        self.kernel.GetProcessTimes.restype = ctypes.c_int32
        self.kernel.CloseHandle.argtypes = [ctypes.c_void_p]
        self.kernel.CloseHandle.restype = ctypes.c_int32

    def users(self, files: list[Path]) -> list[UniqueProcess]:
        handle = ctypes.c_uint32()
        session_key = ctypes.create_unicode_buffer(33)
        if self.api.RmStartSession(ctypes.byref(handle), 0, session_key):
            raise SourceError("无法开始微信数据文件使用状态查询")
        try:
            names = (ctypes.c_wchar_p * len(files))(*(str(path) for path in files))
            if self.api.RmRegisterResources(handle, len(files), names, 0, None, 0, None):
                raise SourceError("无法登记微信数据文件使用状态查询")
            needed, count, reasons = ctypes.c_uint32(), ctypes.c_uint32(), ctypes.c_uint32()
            records = None
            for _ in range(4):
                status = self.api.RmGetList(handle, ctypes.byref(needed), ctypes.byref(count),
                                           records, ctypes.byref(reasons))
                if status == 0:
                    return [UniqueProcess.from_buffer_copy(record.process) for record in (records or [])[:count.value]]
                if status != 234 or not 0 < needed.value <= 4096:
                    raise SourceError("无法查询微信数据文件当前由哪些进程使用")
                records = (ProcessInfo * needed.value)()
                count.value = needed.value
            raise SourceError("微信进程状态正在变化，请刷新后重试")
        finally:
            self.api.RmEndSession(handle)

    def is_wechat(self, process: UniqueProcess) -> bool:
        handle = self.kernel.OpenProcess(0x1000, False, process.pid)
        if not handle:
            return False
        try:
            name = ctypes.create_unicode_buffer(32768)
            length = ctypes.c_uint32(len(name))
            if not self.kernel.QueryFullProcessImageNameW(handle, 0, name, ctypes.byref(length)):
                return False
            if Path(name.value).name.casefold() != "weixin.exe":
                return False
            created, ended, kernel, user = FileTime(), FileTime(), FileTime(), FileTime()
            if not self.kernel.GetProcessTimes(handle, ctypes.byref(created), ctypes.byref(ended),
                                               ctypes.byref(kernel), ctypes.byref(user)):
                return False
            return (created.low, created.high) == (process.started.low, process.started.high)
        finally:
            self.kernel.CloseHandle(handle)


def active_account_paths(accounts: list[ReaderProfile]) -> set[str]:
    if os.name != "nt" or not accounts:
        return set()
    try:
        manager = RestartManager()
        active = set()
        for account in accounts:
            root = storage_path(Path(account.database_path))
            databases = [root / "contact/contact.db", root / "session/session.db"]
            databases.extend(sorted((root / "message").glob("message_*.db")))
            files = [path for database in databases for path in
                     (database, database.with_name(database.name + "-wal"),
                      database.with_name(database.name + "-shm"))
                     if path.is_file() and path.resolve().is_relative_to(root)]
            if files and any(manager.is_wechat(process) for process in manager.users(files)):
                active.add(account.database_path)
        return active
    except OSError:
        raise SourceError("无法查询 Windows 微信当前使用的账号目录") from None
