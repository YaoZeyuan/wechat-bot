"""Serve the built UI with isolated, in-memory fixtures for browser regression.

Run from any directory: python web/tests/preview_server.py --port 8135
Workbench scenarios require an existing web/dist build. The fixture server
runs in memory and serves local synthetic records and media.

POST /__test__/scenario with {"scenario":"partial", "delay_ms":600} resets
workbench fixtures. Scenarios: ready, empty, partial, error. Optional
selected_account (string or null), device_connected, fail_paths (exact API
paths), and monitoring overrides permit targeted tests. GET /__test__/state
exposes test state and recent request records.

Build the standalone UI with pnpm --dir web run build:message-gallery. Start
the server with --scenario message-gallery and open /message-gallery.
"""

from __future__ import annotations

import argparse
from copy import deepcopy
import csv
from datetime import datetime, timezone
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import StringIO
import json
import mimetypes
from pathlib import Path
import re
import threading
import time
from urllib.parse import parse_qs, quote, unquote, urlsplit
from uuid import uuid4

from message_gallery import GALLERY_PATH, gallery_sections


TEST_DIR = Path(__file__).resolve().parent
DIST = TEST_DIR.parent / "dist"
GALLERY_DIST = TEST_DIR / "message-gallery" / "dist"
GALLERY_FIXTURES = TEST_DIR / "message-gallery" / "fixtures"
SCENARIOS = {"ready", "empty", "partial", "error", "missing-shard"}
MISSING_SHARD = "逐库密钥清单缺少 message/message_10.db"
GALLERY_SCENARIO = "message-gallery"


def fixture_emoji_gif():
    """A two-frame animated GIF made from synthetic colored pixels, no assets."""
    size = 48
    data = bytearray(b"GIF89a" + size.to_bytes(2, "little") * 2 + b"\x81\x00\x00")
    data.extend(bytes.fromhex("ffffff3264dce9b64bf0f4ff"))
    data.extend(b"\x21\xff\x0bNETSCAPE2.0\x03\x01\x00\x00\x00")
    for left, color in ((6, 1), (24, 2)):
        data.extend(b"\x21\xf9\x04\x04\x32\x00\x00\x00")
        data.extend(b"," + b"\x00" * 4 + size.to_bytes(2, "little") * 2 + b"\x00\x02")
        # A clear code before each pixel keeps the LZW code width at three bits.
        codes = []
        for y in range(size):
            for x in range(size):
                pixel = color if left <= x < left + 18 and 15 <= y < 33 else 3
                codes.extend((4, pixel))
        codes.append(5)
        packed = bytearray()
        bits = value = 0
        for code in codes:
            value |= code << bits
            bits += 3
            while bits >= 8:
                packed.append(value & 255)
                value >>= 8
                bits -= 8
        if bits:
            packed.append(value)
        for offset in range(0, len(packed), 255):
            block = packed[offset:offset + 255]
            data.extend(bytes([len(block)]) + block)
        data.append(0)
    return bytes(data + b";")


EMOJI_GIF = fixture_emoji_gif()
BASE_MS = 1_796_083_200_000
ACCOUNTS = [
    {"account": "fixture_alice", "database_path": "D:/fixture-only/alice/db_storage",
     "nickname": "林知夏（测试）", "wechat_id": "fixture-alice", "current_login": True,
     "keys_available": True, "avatar_url": "/api/__fixtures__/avatar-a.svg"},
    {"account": "fixture_bob", "database_path": "D:/fixture-only/bob/db_storage",
     "nickname": "陈一舟（测试）", "wechat_id": "fixture-bob", "current_login": False,
     "keys_available": True, "avatar_url": "/api/__fixtures__/avatar-b.svg"},
]
CONVERSATIONS = [
    {"id": "fixture_design@chatroom", "name": "产品设计讨论组", "kind": "group", "timestamp_ms": BASE_MS},
    {"id": "fixture_reading@chatroom", "name": "周末读书会", "kind": "group", "timestamp_ms": BASE_MS - 180_000},
    {"id": "fixture_frontend@chatroom", "name": "前端学习小组", "kind": "group", "timestamp_ms": BASE_MS - 360_000},
    {"id": "fixture_friend", "name": "许见山（测试）", "kind": "private", "timestamp_ms": BASE_MS - 540_000},
]
MEMBERS = [
    {"id": "fixture_alice", "name": "知夏", "group_nickname": "知夏", "original_name": "林知夏（测试）", "remark": ""},
    {"id": "fixture_friend", "name": "见山", "group_nickname": "见山", "original_name": "许见山（测试）", "remark": "设计伙伴"},
    {"id": "fixture_bob", "name": "一舟", "group_nickname": "一舟", "original_name": "陈一舟（测试）", "remark": ""},
]


def field(key, label, kind="input", **extra):
    return {"key": key, "label": label, "type": kind, "max_length": 4000,
            "placeholder": "", **extra}


PLUGINS = [
    {"id": "self_intro", "name": "机器人介绍", "description": "收到呼唤时介绍自己的能力，让群友知道可以如何使用机器人。",
     "group": "基础能力", "enabled": True, "assistant_name": "小知", "intro_reply": "你好，我是群里的小助手。",
     "fields": [field("assistant_name", "机器人称呼"), field("intro_reply", "介绍内容", "textarea")]},
    {"id": "activity_stats", "name": "发言统计", "description": "查看群成员的每日活跃情况，了解群里的讨论节奏。", "group": "基础能力", "enabled": True, "fields": []},
    {"id": "group_order", "name": "群聊秩序", "description": "管理本群管理员与处理记录，帮助维护清晰的群聊规则。", "group": "群管理", "enabled": False, "admin_ids": ["fixture_alice"], "fields": []},
    {"id": "chat_trial", "name": "群聊审判", "description": "根据群规则核对消息与证据，生成可查看的审判报告。", "group": "AI 能力", "enabled": False,
     "trial_hours": 1, "trial_limit": 300, "trial_cooldown": 120, "trial_warning_hours": 24, "trial_auto_warn": False,
     "trial_judges": "", "trial_clerk": "", "trial_intro": "请根据群规判断。", "trial_prompt": "不得重复处罚已经处理的发言。", "trial_summary": "清晰列出证据。",
     "fields": [field("trial_hours", "消息时间范围（小时）", "number", max=24), field("trial_limit", "最多消息条数", "number", max=5000),
                field("trial_cooldown", "触发间隔（秒）", "number", max=86400), field("trial_auto_warn", "自动记录警告", "switch"),
                field("trial_intro", "介绍", "textarea"), field("trial_prompt", "群规", "textarea"), field("trial_summary", "汇总要求", "textarea")]},
    {"id": "ai_chat", "name": "AI 对话", "description": "按本群的触发词与模型设置回复对话。", "group": "AI 能力", "enabled": False, "fields": []},
    {"id": "chat_summary", "name": "聊天梳理", "description": "按日期梳理群聊主题，生成便于回顾的内容。", "group": "AI 能力", "enabled": False, "global_enabled": False, "fields": []},
]
for plugin in PLUGINS:
    plugin.setdefault("global_enabled", True)
    plugin.update(version="fixture", capability="fixture", order=0)


def svg_asset(name):
    if name == "thumbnail.svg":
        return '<svg xmlns="http://www.w3.org/2000/svg" width="116" height="68"><rect width="116" height="68" rx="8" fill="#edf3fc"/><path d="m16 53 20-23 14 11 16-20 34 32z" fill="#adc2e6"/><circle cx="86" cy="21" r="7" fill="#e9b64b"/></svg>'
    if name == "picture.svg":
        return '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="260" viewBox="0 0 480 260"><rect width="480" height="260" rx="20" fill="#edf3fc"/><rect x="28" y="28" width="106" height="204" rx="12" fill="#d6e2f5"/><rect x="154" y="28" width="298" height="46" rx="10" fill="white"/><rect x="154" y="90" width="298" height="142" rx="10" fill="white"/><path d="M180 121h110m-110 26h238m-238 26h190" stroke="#adc2e6" stroke-width="10" stroke-linecap="round"/><text x="30" y="252" font-size="11" fill="#687386">SYNTHETIC UI FIXTURE</text></svg>'
    letter, background = ("A", "#dfe9fb") if name == "avatar-a.svg" else ("B", "#dcf0e6")
    return f'<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" rx="16" fill="{background}"/><text x="32" y="43" text-anchor="middle" fill="#45648b" font-family="sans-serif" font-size="30">{letter}</text></svg>'


def fixture_asset(path):
    if path in ("/api/__fixtures__/avatar-a.svg", "/api/__fixtures__/avatar-b.svg",
                "/api/__fixtures__/picture.svg", "/api/__fixtures__/thumbnail.svg"):
        return 200, svg_asset(path.rsplit("/", 1)[-1]).encode(), "image/svg+xml"
    if path == "/api/__fixtures__/emoji.gif":
        return 200, EMOJI_GIF, "image/gif"


class Fixtures:
    def __init__(self, scenario="ready", delay_ms=0):
        self.lock = threading.RLock()
        self.reset(scenario, delay_ms)

    def reset(self, scenario, delay_ms=0):
        if scenario not in SCENARIOS:
            raise ValueError("Unknown fixture scenario")
        self.scenario = scenario
        self.delay_ms = max(0, min(int(delay_ms), 10_000))
        self.accounts = deepcopy(ACCOUNTS) if scenario != "empty" else []
        for account in self.accounts:
            identity = account["account"] + "\0" + account["database_path"]
            account["account_ref"] = hashlib.sha256(identity.encode()).hexdigest()[:24]
        if scenario == "partial":
            self.accounts[1]["keys_available"] = False
        self.selected_account = self.accounts[0]["account"] if self.accounts else None
        self.groups = [{"group_id": item["id"], "name": item["name"], "original_name": item["name"], "remark": "", "enabled": index == 0}
                       for index, item in enumerate(CONVERSATIONS[:2])] if self.accounts else []
        self.plugins = {}
        self.defaults = deepcopy(PLUGINS)
        self.status = {"enabled": False, "running": False, "error": None, "last_success_at": None,
                       "interval_seconds": 5, "mock_enabled": False}
        self.pending_success = False
        self.robot = {"wxid": "fixture_alice"}
        self.ai = {"provider": "compatible", "base_url": "https://fixture.invalid/v1", "model": "fixture-model",
                   "thinking": None, "timeout_seconds": 60, "summary_prompt": "按主题梳理对话。", "has_api_key": False, "api_key": ""}
        self.trial_ai = {**self.ai, "model": "fixture-trial", "api_key": ""}
        self.device_connected = False
        self.qr_polls = 0
        self.config = {"default_target": "文件传输助手", "step_delay": 0.6, "dry_run": True}
        self.history = []
        self.jobs = {}
        if scenario != "empty":
            self.add_job("00000000-0000-4000-8000-000000000002", "manual", "uncertain", CONVERSATIONS[1]["name"])
            self.add_job("00000000-0000-4000-8000-000000000001", "chat_trial", "completed", CONVERSATIONS[0]["name"])
        self.routes = {}
        self.fail_paths = set()
        self.requests = []
        self.refreshed_at = datetime.now(timezone.utc).isoformat()

    @property
    def selected(self):
        return next((account for account in self.accounts if account["account"] == self.selected_account), None)

    def warnings(self):
        return ["测试场景：一份消息分库缺少密钥，当前仅展示可读取的记录。"] if self.scenario == "partial" else []

    def add_job(self, job_id, source, status, target, item_count=1, dry_run=False):
        if job_id not in self.jobs:
            created = BASE_MS + len(self.history) * 1000
            self.history.insert(0, {"id": job_id, "created_ms": created,
                                    "source": source, "status": status, "target": {"name": target}})
            steps = ["已创建任务", "HTML 报告已生成，正在发送到原群" if source == "chat_trial" else "已准备消息"]
            if status == "completed":
                steps.append("演练完成" if dry_run else "发送完成")
                item_status = "checked" if dry_run else "sent"
            else:
                steps.append("发送结果待核对")
                item_status = status
            self.jobs[job_id] = {"request_id": job_id, "status": status, "steps": steps,
                                 "step_times_ms": [created, created + 450, created + 760],
                                 "items": [item_status] * item_count, "screens": []}
        return self.jobs[job_id]

    def messages(self, session):
        texts = ["今天先把账号准备流程走通，再核对群机器人的状态反馈。", "好的，添加群后先完成配置，再明确启用。", "这里是新的页面布局，大家可以看看信息是否清楚。",
                 "搜索和返回时能保留上下文，使用起来会顺畅很多。", "图片暂时缺失时，文字内容仍然应当可以阅读。", "我补充了群规则，稍后一起核对。"]
        items = []
        mini_index = 2 if self.selected_account == "fixture_bob" else 6
        for index in range(42):
            member = MEMBERS[index % len(MEMBERS)]
            message = {"messageId": f"{self.selected_account}:{session}:{index}", "timestampMs": BASE_MS - index * 120_000,
                       "direction": "out" if member["id"] == self.selected_account else "in", "kind": "text", "type_code": 1, "is_system_notice": False,
                       "sender": {"username": member["id"], "display_name": member["name"]}, "text": texts[index % len(texts)]}
            if self.selected_account == "fixture_bob":
                message["text"] = "[备用测试账号] " + message["text"]
            if index in (2, 15) and index != mini_index:
                message.update(kind="other", type_code=3, text="")
                message["image"] = ({"status": "missing", "detail": "测试场景中的本地图片不存在"} if self.scenario == "partial"
                                    else {"status": "original", "url": "/api/__fixtures__/picture.svg"})
            if index == 5:
                message.update(kind="quote", type_code=49, text="这条建议已经记录。", quotes=[{"sender": "见山", "text": "先确认群配置，再启动监听。"}])
            if index == mini_index:
                cover_url = f"/api/reader/recent/mini-program-cover?message_id=fixture_{index}"
                message.update(kind="mini_program", type_code=(33 << 32) | 49, text="小组阅读书目",
                               message_label="小程序", mini_program={"name": "腾讯文档", "title": "小组阅读书目",
                                                                   "cover_url": cover_url})
            if index == 4:
                message.update(kind="red_packet", type_code=(2001 << 32) | 49, text="祝大家周末愉快", message_label="微信红包")
            if index == 7:
                message.update(kind="link", type_code=(5 << 32) | 49, text="", link={
                    "title": "测试小组共享报告", "source": "合成验收",
                    "description": "点击查看结果\n发起人：测试成员甲\n2026年12月02日 17点43分",
                    "url": "https://example.test/reports/2026-12-02/workbench-preview", "cover": "",
                })
            if index == 0:
                message.update(kind="other", type_code=(62 << 32) | 49, message_label="拍一拍",
                               direction="in", sender={"username": None, "display_name": None}, is_system_notice=True,
                               text='"小明（测试）" 拍了拍 "阿青（测试）"')
            if index in (1, 3):
                caption = "自定义表情" if index == 1 else "摊手"
                message.update(kind="emoji", type_code=47, text="", message_label=caption,
                               emoji={"label": caption, "url": f"/api/reader/recent/emoji?message_id=fixture_{index}"})
            items.append(message)
        return items

    def handle(self, method, path, query, body):
        """Return status, JSON or bytes, media type and optional attachment filename."""
        if path == "/__test__/scenario" and method == "POST":
            self.reset(body.get("scenario", "ready"), body.get("delay_ms", 0))
            if "selected_account" in body:
                self.selected_account = body["selected_account"]
            self.fail_paths = set(body.get("fail_paths", []))
            self.device_connected = bool(body.get("device_connected", False))
            self.status.update({key: value for key, value in body.get("monitoring", {}).items() if key in self.status})
            return 200, {"scenario": self.scenario, "fixture_only": True}, None
        if path == "/__test__/state" and method == "GET":
            return 200, {"scenario": self.scenario, "selected_account": self.selected_account, "monitoring": self.status,
                         "groups": self.groups, "requests": self.requests, "fixture_only": True}, None
        logged = {k: ("***" if k in {"api_key", "code"} and v else v) for k, v in body.items()}
        self.requests.append({"method": method, "path": path, "body": logged})
        self.requests = self.requests[-200:]
        if path in self.fail_paths or (self.scenario == "error" and path.startswith("/api/reader/")):
            return 503, {"detail": "测试场景：读取服务暂时不可用，请重试。"}, None
        if "account_ref" in query and path.startswith(("/api/reader/history/", "/api/reader/exports/")):
            if not self.selected or query["account_ref"][0] != self.selected["account_ref"]:
                return 409, {"detail": "当前读取账号已切换，请重新获取账号引用"}, None
        if method == "GET" and (asset := fixture_asset(path)):
            return asset
        if path == "/api/workspace/location" and method == "GET":
            return 200, {"repository_path": str(TEST_DIR.parents[1]), "server_path": str(Path(__file__).resolve())}, None
        if path == "/api/reader/local-accounts" and method == "GET":
            return 200, {"items": self.accounts, "selected": self.selected, "note": "", "cached": True, "refreshed_at": self.refreshed_at}, None
        if path == "/api/reader/local-accounts/refresh" and method == "POST":
            self.refreshed_at = datetime.now(timezone.utc).isoformat()
            return 200, {"items": self.accounts, "selected": self.selected, "note": "", "cached": False, "refreshed_at": self.refreshed_at}, None
        if path == "/api/reader/local-account/check" and method == "GET":
            if not self.selected:
                return 422, {"detail": "请先选择读取账号"}, None
            if not self.selected["keys_available"]:
                return 422, {"detail": "测试账号缺少可用的联系人或会话索引密钥"}, None
            return 200, {"account": self.selected_account, "database_path": self.selected["database_path"], "readable": True, "warnings": []}, None
        if path == "/api/reader/local-account" and method == "PUT":
            candidate = next((item for item in self.accounts if item["account"] == body.get("account") and item["database_path"] == body.get("database_path")), None)
            if not candidate:
                return 404, {"detail": "测试账号不存在"}, None
            if self.status["enabled"] or self.status["running"]:
                return 409, {"detail": "切换账号前请先停止后台监听"}, None
            self.selected_account = candidate["account"]
            self.status["last_success_at"] = None
            return 200, candidate, None
        if path == "/api/reader/local-keys/refresh" and method == "POST":
            for account in self.accounts:
                account["keys_available"] = True
            return 200, {"accounts": [], "checked_databases": 3, "recovered_databases": 0, "scanned": False, "note": "仅测试内存状态，未读取任何进程或数据库。"}, None
        if path == "/api/reader/recent" and method == "GET":
            if not self.selected:
                return 409, {"detail": "请先选择读取账号"}, None
            session_id = CONVERSATIONS[0]["id"]
            recent = [{"session_id": session_id, "source_message_id": item["messageId"], "sender": item["sender"]["display_name"] or "",
                       "timestamp_ms": item["timestampMs"], "text": item["text"], "kind": item["kind"], "image": item.get("image"),
                       "emoji": item.get("emoji"), "mini_program": item.get("mini_program"),
                       "message_label": item.get("message_label"), "is_system_notice": item.get("is_system_notice", False)}
                      for item in self.messages(session_id)[:int(query.get("limit", [5])[0])]]
            return 200, {"account": self.selected_account, "database_path": self.selected["database_path"], "items": recent, "warnings": self.warnings()}, None
        if path == "/api/reader/recent/emoji" and method == "GET":
            if self.scenario == "partial":
                return 404, {"detail": "合成场景：表情资源暂不可用"}, None
            return 200, EMOJI_GIF, "image/gif"
        if path == "/api/reader/recent/mini-program-cover" and method == "GET":
            if self.scenario == "partial":
                return 404, {"detail": "合成场景：本地封面暂不可用"}, None
            return 200, svg_asset("picture.svg").encode(), "image/svg+xml"
        if path == "/api/reader/history/conversations" and method == "GET":
            term, kind = query.get("q", [""])[0].lower(), query.get("kind", ["all"])[0]
            items = [item for item in CONVERSATIONS if self.accounts and (kind == "all" or item["kind"] == kind) and term in (item["name"] + item["id"]).lower()]
            offset = int(query.get("offset", [0])[0])
            return 200, {"items": items[offset:offset + 20], "has_more": offset + 20 < len(items)}, None
        if path == "/api/reader/history/details" and method == "GET":
            item = next((item for item in CONVERSATIONS if item["id"] == query.get("session_id", [""])[0]), None)
            return (200, {**item, "original_name": item["name"], "remark": ""}, None) if item else (404, {"detail": "会话不存在"}, None)
        if path == "/api/reader/history/messages" and method == "GET":
            if self.scenario == "missing-shard":
                return 502, {"detail": MISSING_SHARD}, None
            if not self.selected:
                return 409, {"detail": "请先选择读取账号"}, None
            session = query.get("session_id", [CONVERSATIONS[0]["id"]])[0]
            member = query.get("member_id", [None])[0]
            start = int(query.get("start_ms", [0])[0])
            end = int(query.get("end_ms", [253402300799999])[0])
            if not 0 <= start < end or (member and not session.endswith("@chatroom")):
                return 422, {"detail": "无效的日期区间或发言人条件"}, None
            items = [item for item in self.messages(session) if start <= item["timestampMs"] < end
                     and (not member or item["sender"]["username"] == member)]
            offset = int(query.get("cursor", query.get("offset", [0]))[0])
            limit = int(query.get("limit", [18])[0])
            if offset < 0 or not 1 <= limit <= 100:
                return 422, {"detail": "无效的分页条件"}, None
            next_offset = offset + limit
            return 200, {"items": items[offset:next_offset], "has_more": next_offset < len(items),
                         "next_cursor": str(next_offset) if next_offset < len(items) else None,
                         "warnings": self.warnings(), "account_ref": self.selected["account_ref"]}, None
        if method == "GET" and path.startswith("/api/reader/exports/"):
            if not query.get("account_ref"):
                return 422, {"detail": "请选择读取账号"}, None
            if path == "/api/reader/exports/chat":
                return 200, [], None
            if path in ("/api/reader/exports/group-members", "/api/reader/exports/contacts"):
                group = None
                if path.endswith("/group-members"):
                    group = next((item for item in CONVERSATIONS if item["kind"] == "group"
                                  and item["id"] == query.get("group_id", [None])[0]), None)
                    if not group:
                        return 404, {"detail": "测试群不存在"}, None
                people = MEMBERS if group else [person for person in MEMBERS if person["id"] != self.selected_account]
                buffer = StringIO(newline="")
                writer = csv.writer(buffer, quoting=csv.QUOTE_ALL)
                writer.writerow(["内部 ID", "显示名", "联系人备注", "微信昵称", "微信号"] + (["群 ID", "群昵称"] if group else ["标签", "星标"]))
                for person in people:
                    writer.writerow([person["id"], person["name"], person["remark"], person["original_name"], person.get("wechat_id", "")]
                                    + ([group["id"], person["group_nickname"]] if group else ["", ""]))
                name = self.selected["nickname"]
                scope = f'{group["name"]}-{group["id"]}-成员导出' if group else "联系人"
                filename = f"{name}-{scope}-共{len(people)}人-导出时间-{datetime.now().date()}.csv"
                return 200, buffer.getvalue().encode("utf-8-sig"), "text/csv; charset=utf-8", filename
        if path == "/api/reader/history/export" and method == "GET":
            return 200, "# 合成聊天记录\n\n本文件仅来自开发回归测试内存 fixture。\n".encode(), "text/plain; charset=utf-8"
        if path == "/api/reader/status":
            if method == "PUT":
                enabled = bool(body.get("enabled"))
                if enabled and not any(group["enabled"] for group in self.groups):
                    return 409, {"detail": "请先启用至少一个监听群"}, None
                if enabled != self.status["enabled"]:
                    self.status["last_success_at"] = None
                self.status.update(enabled=enabled, running=False, error=None)
                if "interval_seconds" in body:
                    interval = int(body["interval_seconds"])
                    if not 1 <= interval <= 100:
                        return 422, {"detail": "读取间隔需在 1–100 秒之间"}, None
                    self.status["interval_seconds"] = interval
                self.pending_success = enabled
                return 200, self.status, None
            if method == "GET":
                if self.pending_success and self.status["enabled"]:
                    self.status["last_success_at"] = datetime.now(timezone.utc).isoformat()
                    self.pending_success = False
                return 200, self.status, None
        if path == "/api/reader/monitored-groups":
            if method == "GET":
                return 200, self.groups, None
            if method == "PUT":
                group = {key: body[key] for key in ("group_id", "name", "enabled")}
                self.groups = [item for item in self.groups if item["group_id"] != group["group_id"]] + [group]
                return 200, group, None
        match = re.fullmatch(r"/api/reader/monitored-groups/([^/]+)(?:/(.*))?", path)
        if match:
            group_id, suffix = match.groups()
            if suffix is None and method == "DELETE":
                self.groups = [group for group in self.groups if group["group_id"] != group_id]
                self.plugins.pop(group_id, None)
                return 200, {"ok": True}, None
            if suffix == "members" and method == "GET":
                return 200, MEMBERS, None
            plugins = self.plugins.setdefault(group_id, deepcopy(self.defaults))
            if suffix == "plugins" and method == "GET":
                return 200, plugins, None
            if suffix and suffix.startswith("plugins/ai_chat/routes"):
                routes = self.routes.setdefault(group_id, [{"id": "default", "provider": "compatible", "model_alias": "默认模型", "has_api_key": False,
                    "base_url": "https://fixture.invalid/v1", "timeout_seconds": 60, "prefixes": ["小知"], "strip_prefixes": [],
                    "model": {"id": "fixture-model", "thinking": None, "web_search": False}}])
                if method == "PUT" and suffix.endswith("/default"):
                    routes[0].update(body)
                if method in ("GET", "PUT"):
                    return 200, routes, None
            if suffix and suffix.startswith("plugins/") and method == "PUT":
                plugin = next((item for item in plugins if item["id"] == suffix.split("/")[1]), None)
                if plugin:
                    plugin.update({key: value for key, value in body.items() if value is not None})
                    return 200, plugin, None
        if path == "/api/reader/robot-contacts" and method == "GET":
            contacts = [{"id": m["id"], "nickname": m["original_name"], "remark": m["remark"]} for m in MEMBERS]
            term = query.get("q", [""])[0].casefold()
            return 200, [contact for contact in contacts if any(term in value.casefold() for value in contact.values())], None
        if path == "/api/reader/robot-account" and method in ("GET", "PUT"):
            if method == "PUT":
                self.robot.update(wxid=body.get("wxid", ""))
            return 200, self.robot, None
        if path in ("/api/reader/global-ai", "/api/reader/trial-ai") and method in ("GET", "PUT"):
            model = self.trial_ai if path.endswith("trial-ai") else self.ai
            if method == "PUT":
                model.update({key: value for key, value in body.items() if key != "api_key"})
                if body.get("api_key"):
                    model["has_api_key"] = True
                    model["api_key"] = body["api_key"]
            return 200, model, None
        if path == "/api/reader/plugins" and method == "GET":
            return 200, [{**item, "default_enabled": item["enabled"]} for item in self.defaults], None
        plugin_match = re.fullmatch(r"/api/reader/plugins/([^/]+)", path)
        if plugin_match and method == "PUT":
            plugin = next((p for p in self.defaults if p["id"] == plugin_match[1]), None)
            if not plugin:
                return 404, {"detail": "测试插件不存在"}, None
            plugin.update(body)
            return 200, {**plugin, "default_enabled": plugin["enabled"]}, None
        if path == "/api/reader/trial-preview/status" and method == "GET":
            return 200, {"status": "idle", "steps": []}, None
        if path == "/api/reader/trial-request-preview" and method == "GET":
            return 200, {"text": "仅用于检查参数预览界面的合成文本，不会调用模型。"}, None
        device = {"serial": "fixture-device", "state": "device", "model": "测试手机"}
        if path == "/api/sender/history" and method == "GET":
            offset = int(query.get("offset", [0])[0])
            return 200, self.history[offset:offset + 50], None
        if path == "/api/sender/jobs" and method == "POST":
            return 202, self.add_job(body["request_id"], "manual", "completed", body["target"]["name"],
                                     len(body["messages"]), body["mode"] == "dry_run"), None
        job_match = re.fullmatch(r"/api/sender/jobs/([^/]+)", path)
        if job_match and method == "GET" and job_match[1] in self.jobs:
            return 200, self.jobs[job_match[1]], None
        report = re.fullmatch(r"/api/sender/history/([^/]+)/(ai|trial-html|retry)", path)
        if report and report[1] in self.jobs:
            if method == "GET" and report[2] == "ai":
                return 200, [{"msg": "测试模型响应", "model": "fixture-trial", "status": 200}], None
            if method == "GET" and report[2] == "trial-html":
                return 200, "<p>测试审判报告</p>".encode(), "text/html; charset=utf-8"
            if method == "POST" and report[2] == "retry":
                original = next(item for item in self.history if item["id"] == report[1])
                return 202, self.add_job(str(uuid4()), "retry", "completed", original["target"]["name"]), None
        if path.startswith("/api/sender/assets/") and method == "PUT":
            return 200, {"asset_id": path.rsplit("/", 1)[1]}, None
        if path == "/api/sender/screen" and method == "GET" and self.device_connected:
            return 200, EMOJI_GIF, "image/gif"
        if path == "/api/config" and method == "PATCH":
            self.config.update(body)
            return 200, {"ok": True, "changed": body, "config": self.config}, None
        if path == "/api/sender/adb/restart" and method == "POST":
            return 200, {"connected": self.device_connected}, None
        if path == "/api/sender/adb/qr" and method == "POST":
            self.qr_polls = 0
            return 200, {"id": "fixture-qr", "expires_in": 120, "image": "/api/__fixtures__/picture.svg"}, None
        if path == "/api/sender/adb/qr/fixture-qr/poll" and method == "POST":
            self.qr_polls += 1
            if self.qr_polls == 1:
                return 200, {"status": "waiting"}, None
            self.device_connected = True
            return 200, {"status": "paired", "device": device, "device_count": 1}, None
        if path in ("/api/sender/adb/connect", "/api/sender/adb/pair") and method == "POST":
            self.device_connected = True
            return 200, {"device": device, "device_count": 1}, None
        readonly = {
            "/api/sender/status": {"connected": self.device_connected}, "/api/sender/progress": {"running": False, "steps": []},
            "/api/sender/health": {"adb": {"status": "ready" if self.device_connected else "unknown", "detail": "测试连接状态"}},
            "/api/health": {"ok": True, "python": "fixture", "uiautomator2": "fixture", "fastapi": "fixture", "database": "fixture-memory", "database_exists": False},
            "/api/config": self.config,
            "/api/logs": {"items": []}, "/api/stats": {"total": 0, "ok": 0, "dry_run": 0},
            "/api/devices": {"adb": "fixture-adb", "devices": [device] if self.device_connected else [], "ready": self.device_connected, "hint": "隔离测试设备"}, "/api/reader/deliveries": {"items": []},
        }
        if method == "GET" and path in readonly:
            return 200, readonly[path], None
        return (404 if method == "GET" else 405), {"detail": "此隔离测试服务未实现该接口；请求不会转发到真实服务。"}, None


def make_handler(fixtures):
    gallery = fixtures is None
    dist = GALLERY_DIST if gallery else DIST
    sections = gallery_sections(ACCOUNTS[0]["account"], BASE_MS) if gallery else []

    class Handler(BaseHTTPRequestHandler):
        def respond(self, status, data, content_type=None, filename=None):
            payload = data if isinstance(data, bytes) else json.dumps(data, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", content_type or "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Fixture-Only", "true")
            if filename:
                self.send_header("Content-Disposition", "attachment; filename*=UTF-8''" + quote(filename, safe=""))
            if status == 502 and isinstance(data, dict) and data.get("detail") == MISSING_SHARD:
                self.send_header("X-Request-ID", "a" * 32)
            self.end_headers()
            if self.command != "HEAD":
                try:
                    self.wfile.write(payload)
                except (BrokenPipeError, ConnectionResetError):
                    pass

        def serve_static(self, path, *, fallback=False):
            target = (dist / path.lstrip("/")).resolve()
            if not target.is_relative_to(dist.resolve()):
                return self.respond(403, {"detail": "Path outside built UI"})
            if fallback and not target.is_file() and not target.suffix:
                target = dist / "index.html"
            if not target.is_file():
                return self.respond(404, {"detail": "测试页面资源不存在，请检查前端构建。"})
            kind = {".js": "application/javascript", ".css": "text/css", ".svg": "image/svg+xml"}.get(target.suffix)
            return self.respond(200, target.read_bytes(), kind or mimetypes.guess_type(target.name)[0] or "application/octet-stream")

        def dispatch_gallery(self, path, query):
            if self.command not in ("GET", "HEAD"):
                return self.respond(405, {"detail": "消息验收场景仅提供合成记录的读取。"})
            if path == "/history":
                self.send_response(302)
                self.send_header("Location", GALLERY_PATH)
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Fixture-Only", "true")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if path in ("/", GALLERY_PATH, GALLERY_PATH + "/"):
                return self.serve_static("/index.html")
            if path.startswith("/assets/"):
                return self.serve_static(path)
            if path == "/__test__/message-gallery":
                return self.respond(200, {"sections": sections})
            if asset := fixture_asset(path):
                return self.respond(*asset)
            if path == "/api/reader/recent/location-map" and query.get("message_id") == ["gallery_map"]:
                return self.respond(200, (GALLERY_FIXTURES / "location-map.png").read_bytes(), "image/png")
            if path == "/api/__fixtures__/album-cover.png":
                return self.respond(200, (GALLERY_FIXTURES / "album-cover.png").read_bytes(), "image/png")
            if path == "/api/reader/recent/mini-program-cover" and query.get("message_id") == ["gallery_cover"]:
                return self.respond(200, svg_asset("picture.svg").encode(), "image/svg+xml")
            if path == "/api/reader/recent/video-cover" and query.get("message_id") == ["gallery_video"]:
                return self.respond(200, svg_asset("picture.svg").encode(), "image/svg+xml")
            if path == "/__test__/link-example":
                html = ('<!doctype html><html lang="zh-CN"><meta charset="utf-8">'
                        '<title>合成网页链接</title><h1>合成网页链接</h1><p>用于验收消息卡片打开目标页面。</p></html>')
                return self.respond(200, html.encode(), "text/html; charset=utf-8")
            return self.respond(404, {"detail": "消息验收页未提供此资源。"})

        def dispatch(self):
            parsed = urlsplit(self.path)
            path = unquote(parsed.path)
            if gallery:
                return self.dispatch_gallery(path, parse_qs(parsed.query))
            if path.startswith(("/api/", "/__test__/")):
                try:
                    length = int(self.headers.get("Content-Length", 0))
                    if not 0 <= length <= 1_000_000:
                        return self.respond(413, {"detail": "Test request too large"})
                    data = self.rfile.read(length)
                    if self.command == "PUT" and path.startswith("/api/sender/assets/"):
                        body = {"bytes": length}
                    else:
                        body = json.loads(data) if length else {}
                    if not isinstance(body, dict):
                        raise ValueError("Expected a JSON object")
                    with fixtures.lock:
                        delay = fixtures.delay_ms if path.startswith("/api/") else 0
                    if delay:
                        time.sleep(delay / 1000)
                    with fixtures.lock:
                        response = deepcopy(fixtures.handle(self.command, path, parse_qs(parsed.query), body))
                    return self.respond(*response)
                except (ValueError, KeyError, TypeError) as exc:
                    return self.respond(400, {"detail": f"Invalid fixture request: {exc}"})
            if self.command not in ("GET", "HEAD"):
                return self.respond(405, {"detail": "Only fixture API writes are allowed"})
            return self.serve_static(path, fallback=True)

        do_GET = dispatch
        do_HEAD = dispatch
        do_POST = dispatch
        do_PUT = dispatch
        do_PATCH = dispatch
        do_DELETE = dispatch

    return Handler


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--port", type=int, default=8135)
    parser.add_argument("--scenario", choices=sorted(SCENARIOS | {GALLERY_SCENARIO}), default="ready")
    parser.add_argument("--delay-ms", type=int, default=0)
    args = parser.parse_args()
    gallery = args.scenario == GALLERY_SCENARIO
    if gallery and not (GALLERY_DIST / "index.html").is_file():
        parser.error("Build the message gallery first with pnpm --dir web run build:message-gallery")
    if not gallery and not (DIST / "index.html").is_file():
        parser.error("web/dist/index.html is missing; build the frontend first")
    fixtures = None if gallery else Fixtures(args.scenario, args.delay_ms)
    server = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(fixtures))
    print(f"Fixture-only browser test server: http://127.0.0.1:{args.port} ({args.scenario})", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
