"""Build an isolated workspace account shared by ASGI and browser verification."""

import hashlib
import sqlite3
from contextlib import closing, contextmanager
from datetime import datetime

from PIL import Image

from server.chat_transcript import BEIJING
from server.sqlcipher_reader import SqlCipherReader

SESSION = "fixture@chatroom"
ACCOUNT = "12" * 12
STAMP = int(datetime(2025, 3, 28, 11, tzinfo=BEIJING).timestamp())
CHAT_HASH = hashlib.md5(SESSION.encode(), usedforsecurity=False).hexdigest()


class FixtureSource(SqlCipherReader):
    def __init__(self, root):
        self.root = root
        self.account = "fixture-account"

    @contextmanager
    def open(self, path):
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
            db.row_factory = sqlite3.Row
            yield db


def fake_attachment(name, data):
    digest = hashlib.md5(data, usedforsecurity=False).hexdigest()
    return ('<msg><appmsg><type>6</type><title>' + name + '</title><appattach>'
            f'<totallen>{len(data)}</totallen><filemd5>{digest}</filemd5></appattach></appmsg></msg>')


def seed_workspace(directory, stamp=STAMP):
    root = directory / "wechat" / "db_storage"
    (root / "message").mkdir(parents=True)
    (root / "contact").mkdir()
    alpha, beta = b"document 1", b"document 2"
    with closing(sqlite3.connect(root / "message" / "message_0.db")) as db:
        db.execute("CREATE TABLE Name2Id(user_name TEXT)")
        db.execute("INSERT INTO Name2Id VALUES ('one')")
        db.execute(f'CREATE TABLE Msg_{CHAT_HASH}(create_time,sort_seq,local_id,local_type,message_content,real_sender_id)')
        db.executemany(f"INSERT INTO Msg_{CHAT_HASH} VALUES (?,?,?,?,?,1)", [
            (stamp, 1, 1, 1, "一行 <script>alert(1)</script>"),
            (stamp, 2, 2, (6 << 32) | 49, fake_attachment("同一个文件名.txt", alpha)),
            (stamp, 3, 3, (6 << 32) | 49, fake_attachment("同一个文件名.txt", beta)),
            (stamp, 4, 4, 3, '<msg><img md5="' + "1" * 32 + '"/></msg>'),
            (stamp, 5, 5, 3, '<msg><img md5="' + "2" * 32 + '"/></msg>'),
            (stamp, 6, 6, 34, '<msg><voicemsg voicelength="7500"/></msg>'),
        ])
        db.commit()
    with closing(sqlite3.connect(root / "contact" / "contact.db")) as db:
        db.execute("CREATE TABLE contact(id,username,remark,nick_name,alias,local_type)")
        db.executemany("INSERT INTO contact VALUES (?,?,?,?,?,?)", [
            (1, "one", '=公式, "引号"\n换行', "相同", "account-one", 1),
            (2, "two", None, "相同", "account-two", 1),
            (3, SESSION, None, "合成群聊", None, 2),
        ])
        db.execute("CREATE TABLE chat_room(id,username)")
        db.execute("INSERT INTO chat_room VALUES (1, ?)", (SESSION,))
        db.execute("CREATE TABLE chatroom_member(room_id,member_id)")
        db.execute("INSERT INTO chatroom_member VALUES (1,1)")
        db.commit()
    month = datetime.fromtimestamp(stamp, BEIJING).strftime("%Y-%m")
    files = root.parent / "msg" / "file" / month
    paths = ((files / "同一个文件名.txt", alpha), (files / "同一个文件名 (1).txt", beta))
    for path, payload in paths:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(payload)
    image = root.parent / "msg/attach" / CHAT_HASH / (datetime.fromtimestamp(stamp).strftime("%Y-%m")) / "Img"
    image.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (2, 2), "#328946").save(image / ("1" * 32 + ".png"))

    return FixtureSource(root), alpha, beta


def create_app(*, serve_frontend=True):
    """Serve the built workbench with real readers and a temporary synthetic account."""
    import shutil
    import tempfile
    from contextlib import ExitStack, asynccontextmanager
    from io import BytesIO
    import json
    from pathlib import Path
    from unittest.mock import patch

    from fastapi import APIRouter, FastAPI
    from fastapi.responses import FileResponse
    from fastapi.staticfiles import StaticFiles

    from server import business_logs, reader, runtime_logs
    from server.automation import Automation
    from server.business_logs import enable_business_logging
    from server.history_mcp import history_mcp_router
    from server.local_accounts import ReaderProfile
    from server.workspace_exports import mount_workspace_exports
    from server.workspace_plugins import workspace_plugin_router

    repository = Path(__file__).resolve().parents[1]
    assets = repository / "web" / "dist"
    if serve_frontend and not (assets / "index.html").is_file():
        raise RuntimeError("请先在 web 目录运行 pnpm build")
    fixture_directory = tempfile.TemporaryDirectory(prefix="wechat-bot-53-fixture-")
    directory = Path(fixture_directory.name).resolve()
    stamp = int(datetime.now(BEIJING).timestamp()) - 120
    source, _, _ = seed_workspace(directory, stamp=stamp)
    (source.root / "session").mkdir()
    with closing(sqlite3.connect(source.root / "session" / "session.db")) as db:
        db.execute("CREATE TABLE SessionTable(username,last_timestamp,sort_timestamp)")
        db.execute("INSERT INTO SessionTable VALUES (?,?,?)", (SESSION, stamp, stamp))
        db.commit()
    with closing(sqlite3.connect(source.root / "message" / "message_0.db")) as db:
        db.execute("INSERT INTO Name2Id VALUES ('two')")
        db.execute(f"INSERT INTO Msg_{CHAT_HASH} VALUES (?,?,?,?,?,2)", (stamp + 1, 7, 7, 1, "生成回执"))
        db.commit()
    with closing(sqlite3.connect(source.root / "contact" / "contact.db")) as db:
        db.execute("INSERT INTO chatroom_member VALUES (1,2)")
        db.commit()
    (source.root / "head_image").mkdir()
    avatar = BytesIO()
    Image.new("RGB", (48, 48), "#328946").save(avatar, format="PNG")
    with closing(sqlite3.connect(source.root / "head_image" / "head_image.db")) as db:
        db.execute("CREATE TABLE head_image(username,image_buffer)")
        db.execute("INSERT INTO head_image VALUES (?,?)", ("one", avatar.getvalue()))
        db.commit()
    automation = Automation(directory / "automation.sqlite")
    automation.set_group_monitoring(SESSION, "合成群聊", True)
    profile = ReaderProfile(account=source.account, database_path=str(source.root))
    ref = reader.local_account_id(source)
    shutil.copytree(repository / "plugins" / "example_receipt", directory / "plugins" / "example_receipt")
    timeout_plugin = directory / "plugins" / "fixture_timeout"
    timeout_plugin.mkdir()
    (timeout_plugin / "plugin.json").write_text(json.dumps({
        "version": 1, "id": "fixture_timeout", "name": "合成超时场景", "runtime": "python",
        "entry": "run.py", "triggers": ["验收超时"], "timeout_seconds": 1,
    }, ensure_ascii=False), encoding="utf-8")
    (timeout_plugin / "run.py").write_text("from time import sleep\nsleep(3)\n", encoding="utf-8")

    @asynccontextmanager
    async def lifespan(_):
        with ExitStack() as replacements:
            for key, value in {
                "history_source": lambda: source, "current_account_reference": lambda: ref,
                "automation": automation, "local_account_choices": lambda: ([profile], profile),
                "open_local_account": lambda *_: source, "image_options": lambda *args, **kwargs: ({}, None),
                "profile_path": directory / "reader-profile.json",
            }.items():
                replacements.enter_context(patch.object(reader, key, value))
            replacements.enter_context(patch.object(runtime_logs, "LOG_DIR", directory / "logs"))
            replacements.enter_context(patch.object(runtime_logs, "JOBS_DB", directory / "sender-jobs.sqlite"))
            replacements.enter_context(patch.object(business_logs, "_store", None))
            enable_business_logging(directory / "logs")
            try:
                yield
            finally:
                business_logs.shutdown_business_logging(timeout=None)
                fixture_directory.cleanup()

    app = FastAPI(title="任务 5.3 合成群聊验收", lifespan=lifespan)
    workspace = APIRouter(prefix="/api/reader")
    for path, endpoint in {
        "/history/conversations": reader.browse_conversations,
        "/history/details": reader.browse_details,
        "/history/messages": reader.browse_messages,
        "/history/avatar": reader.workspace_contact_avatar,
        "/recent/image": reader.preview_recent_image,
        "/recent/emoji": reader.preview_recent_emoji,
        "/monitored-groups": reader.list_monitored_groups,
        "/monitored-groups/{group_id}/members": reader.list_group_members,
        "/monitored-groups/{group_id}/plugins": reader.list_group_plugins,
        "/status": reader.status,
    }.items():
        workspace.add_api_route(path, endpoint, methods=["GET"])

    @workspace.get("/local-accounts")
    def list_accounts():
        selected = {**profile.model_dump(), "nickname": "合成账号", "wechat_id": "fixture-account",
                    "keys_available": True, "current_login": True, "account_ref": ref}
        return {"items": [selected], "selected": selected, "selected_account_ref": ref}

    mount_workspace_exports(workspace, history_source=lambda: source, local_account_id=reader.local_account_id,
                            list_group_members=reader.workspace_group_members, export_root=directory / "exports",
                            local_data=directory)
    app.include_router(workspace)
    app.include_router(history_mcp_router(reader.query_mcp_history))
    app.include_router(workspace_plugin_router(directory, automation.settings, lambda: ref))
    app.include_router(runtime_logs.router)
    if serve_frontend:
        app.mount("/assets", StaticFiles(directory=assets / "assets"))

    @app.get("/api/sender/status")
    def phone_status():
        return {"connected": False}

    def workbench():
        return FileResponse(assets / "index.html")

    if serve_frontend:
        for path in ("/", "/history", "/group", "/runtime-logs"):
            app.add_api_route(path, workbench, methods=["GET"])

    return app
