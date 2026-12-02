import asyncio
import hashlib
import json
import sqlite3
import unittest
from contextlib import ExitStack, closing, contextmanager, nullcontext
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from fastapi import FastAPI

from server.history_mcp import history_mcp_router
from server.history_query import HistoryQueryError, query_history
from server.sqlcipher_reader import SqlCipherReader


GROUP = "fixture-room@chatroom"
MEMBER = "fixture-member"
FORMER = "fixture-former"
ACCOUNT = "0" * 24
OTHER_ACCOUNT = "1" * 24
STAMP = 1_790_000_000
TABLE = "Msg_" + hashlib.md5(GROUP.encode(), usedforsecurity=False).hexdigest()


class LocalFixture(SqlCipherReader):
    def __init__(self, root):
        self.root = Path(root)
        self.account = "fixture-self"

    @contextmanager
    def open(self, path):
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
            db.row_factory = sqlite3.Row
            yield db

    def load_group(self):
        path = self.root / "contact" / "contact.db"
        path.parent.mkdir()
        with closing(sqlite3.connect(path)) as db:
            db.execute(
                "CREATE TABLE contact(id INTEGER, username TEXT, nick_name TEXT, remark TEXT, alias TEXT, small_head_url TEXT)"
            )
            db.executemany("INSERT INTO contact VALUES (?, ?, ?, ?, ?, ?)", [
                (1, MEMBER, "同名", "本机备注", "fixture-alias", "http://wx.qlogo.cn/example"),
                (2, "fixture-other", "同名", "", "", "https://example.invalid/avatar.png"),
            ])
            db.execute("CREATE TABLE chat_room(id INTEGER, username TEXT, ext_buffer BLOB)")
            db.execute("CREATE TABLE chatroom_member(room_id INTEGER, member_id INTEGER)")
            db.execute("INSERT INTO chatroom_member VALUES (1,1),(1,2)")
            group_names = ((MEMBER, "群内甲"), ("fixture-other", "群内乙"), (FORMER, "已退群"))
            encoded = b"".join(text_field(1, text_field(1, username) + text_field(2, nickname))
                               for username, nickname in group_names)
            db.execute("INSERT INTO chat_room VALUES (1, ?, ?)", (GROUP, encoded))
            db.commit()

    def shard(self, index, rows):
        path = self.root / f"message/message_{index}.db"
        path.parent.mkdir(exist_ok=True)
        with closing(sqlite3.connect(path)) as db:
            db.execute("CREATE TABLE Name2Id(user_name TEXT)")
            db.execute("INSERT INTO Name2Id VALUES (?), (?), (?)", (MEMBER, FORMER, "fixture-other"))
            db.execute(
                f'CREATE TABLE "{TABLE}"(local_id INTEGER PRIMARY KEY, sort_seq INTEGER, create_time INTEGER, '
                "local_type INTEGER, real_sender_id INTEGER, message_content TEXT)"
            )
            db.executemany(f'INSERT INTO "{TABLE}" VALUES (?, ?, ?, 1, ?, ?)', rows)
            db.commit()


def text_field(field, value):
    data = value.encode() if isinstance(value, str) else value
    return bytes([field << 3 | 2, len(data)]) + data


async def asgi_request(app, payload, *, host="127.0.0.1:8000", origin=None, peer="127.0.0.1", method="POST"):
    headers = [(b"host", host.encode()), (b"content-type", b"application/json")]
    if origin:
        headers.append((b"origin", origin.encode()))
    scope = {
        "type": "http", "method": method, "path": "/mcp", "root_path": "", "scheme": "http",
        "query_string": b"", "headers": headers, "client": (peer, 12345),
    }
    events = []
    delivered = False

    async def receive():
        nonlocal delivered
        if not delivered:
            delivered = True
            return {"type": "http.request", "body": json.dumps(payload).encode(), "more_body": False}
        return {"type": "http.disconnect"}

    async def send(event):
        events.append(event)

    await app(scope, receive, send)
    status = events[0]["status"]
    data = b"".join(event.get("body", b"") for event in events)
    return status, json.loads(data) if data else None


class HistoryWorkbenchTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.source = LocalFixture(temp.name)
        self.source.load_group()
        self.source.shard(0, [(1, 1, STAMP, 1, "先"), (2, 2, STAMP, 2, "旧成员")])
        self.source.shard(1, [(2, 2, STAMP, 1, "跨分库"), (4, 4, STAMP + 1, 3, "次日")])

    def history(self, *, account_ref=ACCOUNT, **filters):
        return query_history(self.source, account_ref=account_ref, current_account_ref=ACCOUNT,
                             session_id=GROUP, **filters)

    def test_pages_use_the_complete_cross_shard_position_and_keep_ties(self):
        first = self.history(limit=2)
        self.assertEqual([row["messageId"] for row in first["items"]], ["message_1:4", "message_1:2"])
        self.assertTrue(first["has_more"])
        self.source.shard(3, [(1, 7, STAMP + 2, 1, "刚到达")])
        second = self.history(limit=2, cursor=first["next_cursor"])
        self.assertEqual([row["messageId"] for row in second["items"]], ["message_0:2", "message_0:1"])
        self.assertIsNone(second["next_cursor"])
        self.assertTrue(all("_position" not in row for row in first["items"] + second["items"]))
        for options, expected in [
            ({"account_ref": OTHER_ACCOUNT}, 409),
            ({"verify_account": lambda: OTHER_ACCOUNT}, 409),
            ({"cursor": first["next_cursor"], "member_id": MEMBER}, 409),
            ({"cursor": "broken"}, 422),
        ]:
            with self.subTest(options=options), self.assertRaises(HistoryQueryError) as error:
                self.history(**options)
            self.assertEqual(error.exception.status, expected)

    def test_filters_export_order_and_member_identity(self):
        before = self.history(end_ms=STAMP * 1000 + 1)
        self.assertEqual([row["text"] for row in before["items"]], ["跨分库", "旧成员", "先"])
        former = self.history(member_id=FORMER)["items"][0]
        self.assertEqual(former["sender"]["display_name"], "已退群")
        member = self.history(member_id=MEMBER)["items"][0]["sender"]
        self.assertEqual(member["display_name"], "本机备注")
        self.assertEqual(member["group_nickname"], "群内甲")
        self.assertEqual(member["original_name"], "同名")
        self.assertEqual(member["wechat_id"], "fixture-alias")
        self.assertEqual(member["avatar_url"], "https://wx.qlogo.cn/example")
        self.assertEqual({m["id"] for m in self.source.group_member_profiles(GROUP)}, {"fixture-other", MEMBER})
        self.assertEqual(self.history(member_id="missing")["items"], [])
        after = self.history(start_ms=STAMP * 1000 + 1)
        self.assertEqual([row["text"] for row in after["items"]], ["次日"])
        exported = self.source.iter_messages_in_range(GROUP, start_seconds=STAMP, batch_size=1)
        self.assertEqual([row["text"] for row in exported], ["先", "旧成员", "跨分库", "次日"])

    def test_export_total_and_rows_share_the_same_shard_snapshots(self):
        paths = sorted((self.source.root / "message").glob("message_*.db"))
        for path in paths:
            with closing(sqlite3.connect(path)) as db:
                db.execute("PRAGMA journal_mode=WAL").fetchone()

        totals = []

        def insert_after_total(total):
            totals.append(total)
            for path in paths:
                with closing(sqlite3.connect(path)) as db, db:
                    db.execute(f'INSERT INTO "{TABLE}" VALUES (8, 8, ?, 1, 1, ?)', (STAMP, "晚到"))

        bounds = {"start_seconds": STAMP, "end_seconds": STAMP + 1, "batch_size": 100_000}
        with closing(self.source.iter_messages_in_range(GROUP, **bounds, on_total=insert_after_total)) as exported:
            self.assertEqual(next(exported)["text"], "先")
            self.assertEqual(totals, [3])
            self.assertEqual([row["text"] for row in exported], ["旧成员", "跨分库"])
        self.assertEqual(len(list(self.source.iter_messages_in_range(GROUP, **bounds))), 5)
        self.assertEqual(list(self.source.iter_messages_in_range("empty@chatroom", **bounds, on_total=totals.append)), [])
        self.assertEqual(totals, [3, 0])

    def test_export_reuses_profiles_and_nicknames_only_within_one_job(self):
        with closing(sqlite3.connect(self.source.root / "message/message_1.db")) as db, db:
            db.execute("INSERT INTO Name2Id VALUES ('fixture-unknown')")
            db.executemany(f'INSERT INTO "{TABLE}" VALUES (?, ?, ?, 1, ?, ?)', [
                (5, 5, STAMP + 2, 4, "未知一"), (6, 6, STAMP + 2, 4, "未知二"),
                (7, 7, STAMP + 2, 99, "无发送者"),
            ])
        with (
            patch.object(self.source, "group_nicknames", wraps=self.source.group_nicknames) as nicknames,
            patch.object(self.source, "contact_profiles", wraps=self.source.contact_profiles) as profiles,
            closing(self.source.iter_messages_in_range(GROUP, batch_size=1)) as rows,
        ):
            first = next(rows)
            with closing(sqlite3.connect(self.source.root / "contact/contact.db")) as db, db:
                db.execute("UPDATE contact SET remark=? WHERE username=?", ("已更新的备注", MEMBER))
            senders = [row["sender"] for row in [first, *rows]]
            nicknames.assert_called_once_with(GROUP)
            self.assertEqual([call.args[0] for call in profiles.call_args_list],
                             [{MEMBER}, {FORMER}, {"fixture-other"}, {"fixture-unknown"}])
        self.assertEqual([sender["display_name"] for sender in senders],
                         ["本机备注", "已退群", "本机备注", "群内乙", "fixture-unknown", "fixture-unknown", None])
        self.assertEqual(senders[0], senders[2])
        self.assertEqual(senders[0]["avatar_url"], "https://wx.qlogo.cn/example")
        with closing(self.source.iter_messages_in_range(GROUP, batch_size=1)) as fresh_rows:
            self.assertEqual(next(fresh_rows)["sender"]["display_name"], "已更新的备注")

    def test_shared_shard_opener_releases_only_snapshots_started_by_the_stream(self):
        with ExitStack() as connections:
            databases = {}
            def open_shard(path):
                if path not in databases:
                    databases[path] = connections.enter_context(self.source.open(path))
                return nullcontext(databases[path])

            with closing(self.source.iter_messages_in_range(GROUP, batch_size=1, open_database=open_shard)) as rows:
                self.assertEqual(next(rows)["text"], "先")
                self.assertEqual({path.name for path in databases}, {"message_0.db", "message_1.db"})
                self.assertTrue(all(db.in_transaction for db in databases.values()))
            self.assertTrue(all(not db.in_transaction for db in databases.values()))
            shared = next(iter(databases.values()))
            shared.execute("BEGIN")
            self.assertEqual(len(list(self.source.iter_messages_in_range(GROUP, open_database=open_shard))), 4)
            self.assertTrue(shared.in_transaction)

    def test_mcp_discovery_pagination_and_peer_validation(self):
        app = FastAPI()

        def query(**values):
            return query_history(self.source, current_account_ref=ACCOUNT, **values)

        app.include_router(history_mcp_router(query))

        def request(method, params=None, **transport):
            message = {"jsonrpc": "2.0", "method": method}
            if method != "notifications/initialized":
                message["id"] = 1
            if params is not None:
                message["params"] = params
            return asyncio.run(asgi_request(app, message, **transport))

        self.assertEqual(request("initialize", {"protocolVersion": "2025-06-18"})[1]["result"]["protocolVersion"],
                         "2025-06-18")
        self.assertEqual(request("notifications/initialized"), (202, None))
        tools = request("tools/list")[1]["result"]["tools"]
        self.assertEqual([tool["name"] for tool in tools], ["query_group_history", "query_group_member_history"])
        self.assertIn("member_id", tools[1]["inputSchema"]["required"])
        self.assertIn("items", tools[0]["outputSchema"]["required"])
        params = {"account_ref": ACCOUNT, "group_id": GROUP, "limit": 1}
        group = lambda arguments: request("tools/call", {"name": "query_group_history", "arguments": arguments})[1]["result"]
        first = group(params)["structuredContent"]
        self.assertEqual(first["items"][0]["text"], "次日")
        second = group({**params, "cursor": first["next_cursor"]})["structuredContent"]
        self.assertEqual(second["items"][0]["text"], "跨分库")
        self.assertTrue(group({**params, "limit": 999})["isError"])
        self.assertTrue(group({**params, "account_ref": OTHER_ACCOUNT})["isError"])
        self.assertEqual(group({**params, "group_id": "other@chatroom"})["structuredContent"]["items"], [])
        status, empty = request("tools/call", {"name": "query_group_member_history",
                                             "arguments": {**params, "member_id": "missing"}})
        self.assertEqual(status, 200)
        self.assertEqual(empty["result"]["structuredContent"]["items"], [])
        for transport in ({"origin": "https://example.invalid"}, {"host": "example.invalid"},
                          {"peer": "192.0.2.1"}):
            self.assertEqual(request("tools/list", **transport)[0], 403)


if __name__ == "__main__":
    unittest.main()
