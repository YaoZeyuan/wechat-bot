"""Workspace configuration and the one-time import from local JSON files."""

import json
import sqlite3
from contextlib import closing, contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4


MIGRATION = "workspace_config_v1"
SCHEMA = (
    "CREATE TABLE IF NOT EXISTS automation_migrations (name TEXT PRIMARY KEY)",
    """CREATE TABLE robot_identity (id INTEGER PRIMARY KEY CHECK(id=1), wxid TEXT NOT NULL)""",
    """CREATE TABLE plugin_defaults (plugin_id TEXT PRIMARY KEY, settings TEXT NOT NULL)""",
    """CREATE TABLE group_plugin_settings (group_id TEXT NOT NULL, plugin_id TEXT NOT NULL,
       settings TEXT NOT NULL, PRIMARY KEY(group_id, plugin_id))""",
    """CREATE TABLE group_model_routes (group_id TEXT NOT NULL, route_id TEXT NOT NULL,
       settings TEXT NOT NULL, PRIMARY KEY(group_id, route_id))""",
    """CREATE TABLE model_connections (purpose TEXT PRIMARY KEY CHECK(purpose IN ('default','trial')),
       settings TEXT NOT NULL)""",
)


def encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False)


def migrated(db):
    exists = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='automation_migrations'").fetchone()
    return exists and db.execute("SELECT 1 FROM automation_migrations WHERE name=?", (MIGRATION,)).fetchone()


def mapping(value):
    if not isinstance(value, dict):
        raise ValueError("Expected an object")
    return value


def plugin_rows(value):
    from .group_plugins import Defaults, Settings
    from .plugin.ai_chat import RouteUpdate

    for group, plugins in mapping(value).items():
        if group == "_robot_wxid":
            if not isinstance(plugins, str):
                raise ValueError("Expected an account ID")
            yield "INSERT INTO robot_identity VALUES (1, ?)", (plugins,)
        elif group == "_defaults":
            for plugin, settings in mapping(plugins).items():
                Defaults.model_validate(settings)
                yield "INSERT INTO plugin_defaults VALUES (?, ?)", (plugin, encode(settings))
        else:
            for plugin, settings in mapping(plugins).items():
                if plugin == "ai_chat_routes":
                    for route, patch in mapping(settings).items():
                        RouteUpdate.model_validate(patch)
                        yield "INSERT INTO group_model_routes VALUES (?, ?, ?)", (group, route, encode(patch))
                else:
                    # Only explicit overrides belong here. Materializing defaults would break inheritance.
                    Settings.model_validate({"enabled": False, **mapping(settings)})
                    yield "INSERT INTO group_plugin_settings VALUES (?, ?, ?)", (group, plugin, encode(settings))


class ConfigStore:
    def __init__(self, path: Path):
        self.path = path

    @contextmanager
    def database(self):
        with closing(sqlite3.connect(self.path)) as db, db:
            self.ensure(db)
            yield db

    def ensure(self, db):
        if migrated(db):
            return
        # Two server/CLI processes may start against the same old installation.
        with db:
            db.execute("BEGIN IMMEDIATE")
            if migrated(db):
                return
            directory = self.path.parent / "local-data"
            files = {}
            for name in ("group-plugins.json", "global-ai.json", "trial-ai.json"):
                try:
                    files[name] = (directory / name).read_bytes()
                except FileNotFoundError:
                    continue
            rows = []
            for name, raw in files.items():
                try:
                    value = json.loads(raw.decode("utf-8-sig"))
                    if name == "group-plugins.json":
                        rows.extend(plugin_rows(value))
                    else:
                        from .global_ai import model_settings

                        purpose = "trial" if name == "trial-ai.json" else "default"
                        model_settings(purpose, mapping(value))
                        rows.append(("INSERT INTO model_connections VALUES (?, ?)", (purpose, encode(value))))
                except (ValueError, TypeError):
                    # Validation errors may include complete input values and API credentials.
                    raise ValueError(f"配置迁移失败，请检查 local-data/{name} 的 JSON 格式和字段，修正后重试。") from None
            # Back up the committed database (including WAL pages) before modifying it.
            # The reserved write lock keeps the database and its backup at one revision.
            if files:
                self._backup(directory, files)
            for statement in SCHEMA:
                db.execute(statement)
            for statement, params in rows:
                db.execute(statement, params)
            db.execute("INSERT INTO automation_migrations(name) VALUES (?)", (MIGRATION,))

    def _backup(self, directory, files):
        parent = directory / "config-backups"
        parent.mkdir(exist_ok=True)
        with TemporaryDirectory(dir=parent) as staging:
            snapshot = Path(staging) / "snapshot"
            snapshot.mkdir()
            for name, content in files.items():
                (snapshot / name).write_bytes(content)
            with closing(sqlite3.connect(self.path)) as source, closing(sqlite3.connect(snapshot / "automation.db")) as target:
                source.backup(target)
            snapshot.rename(parent / f"before-{MIGRATION}-{uuid4().hex}")

    def plugin_data(self, group=None):
        with self.database() as db:
            db.execute("BEGIN")
            result = {"_defaults": {key: json.loads(raw) for key, raw in db.execute(
                "SELECT plugin_id, settings FROM plugin_defaults")}}
            if group is not None:
                plugins = {key: json.loads(raw) for key, raw in db.execute(
                    "SELECT plugin_id, settings FROM group_plugin_settings WHERE group_id=?", (group,))}
                plugins["ai_chat_routes"] = {key: json.loads(raw) for key, raw in db.execute(
                    "SELECT route_id, settings FROM group_model_routes WHERE group_id=?", (group,))}
                result[group] = plugins
            return result


DEFAULT_STORE = ConfigStore(Path(__file__).resolve().parents[1] / "automation.db")
