"""Default model configuration for plugins without a dedicated model route."""

import json
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field, HttpUrl, SecretStr

from .plugin.ai_chat import ChatError, Model, Provider, complete
from .config_store import DEFAULT_STORE, encode

DEFAULT_PROMPT = (Path(__file__).parent / "plugin" / "chat_summary" / "default_prompt.md").read_text(encoding="utf-8")


class Settings(BaseModel):
    provider: Literal["deepseek", "doubao", "compatible"] = "deepseek"
    base_url: HttpUrl = HttpUrl("https://api.deepseek.com")
    api_key: SecretStr = SecretStr("")
    model: str = Field(default="", max_length=256)
    thinking: Literal["disabled", "enabled"] | None = "disabled"
    timeout_seconds: float = Field(default=600, gt=0, le=600)
    summary_prompt: str = Field(default=DEFAULT_PROMPT, min_length=1, max_length=16000)


def model_settings(purpose, data):
    if purpose == "trial":
        if data is None:
            return Settings(provider="compatible", model="qwen3.7-flash", thinking=None, timeout_seconds=600)
        data = {"model": "qwen3.7-flash", "timeout_seconds": 600, **data, "thinking": None}
    return Settings.model_validate(data if data is not None else {})


def load(purpose="default", *, store=DEFAULT_STORE) -> Settings:
    with store.database() as db:
        row = db.execute("SELECT settings FROM model_connections WHERE purpose=?", (purpose,)).fetchone()
    try:
        return model_settings(purpose, json.loads(row[0]) if row else None)
    except (TypeError, ValueError):
        raise ChatError("无法读取模型配置") from None


def save(settings: Settings, purpose="default", *, store=DEFAULT_STORE):
    with store.database() as db:
        db.execute("BEGIN IMMEDIATE")
        data = settings.model_dump(mode="json", exclude={"api_key"})
        row = db.execute("SELECT settings FROM model_connections WHERE purpose=?", (purpose,)).fetchone()
        previous = json.loads(row[0]) if row else {}
        data["api_key"] = settings.api_key.get_secret_value() or previous.get("api_key", "")
        db.execute("INSERT INTO model_connections VALUES (?, ?) ON CONFLICT(purpose) "
                   "DO UPDATE SET settings=excluded.settings", (purpose, encode(data)))


def public_settings(purpose="default", *, include_api_key=False, store=DEFAULT_STORE) -> dict:
    settings = load(purpose, store=store)
    return {**settings.model_dump(mode="json", exclude={"api_key"}),
            "has_api_key": bool(settings.api_key.get_secret_value()),
            **({"api_key": settings.api_key.get_secret_value()} if include_api_key else {})}


def summarize(transcript: str, request_id: str) -> str:
    return generate(transcript, request_id, summary=True)[0]


def generate(prompt: str, request_id: str, *, summary=False, model_id=None, trial=False,
             on_request=None, response_format=None):
    settings = load("trial" if trial else "default")
    if trial and not settings.api_key.get_secret_value().strip():
        raise ChatError("请在插件管理 → 审判中配置聚合 API 的密钥")
    model = Model(id=(model_id or settings.model).strip(), thinking=settings.thinking)
    provider = Provider(base_url=settings.base_url, api_key=settings.api_key, models={},
                        timeout_seconds=settings.timeout_seconds)
    answer, elapsed = complete(provider, model, settings.provider, prompt, settings.summary_prompt if summary else "",
                           request_id=request_id, on_request=on_request, response_format=response_format)
    return answer, model.id, elapsed
