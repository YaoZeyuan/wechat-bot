"""Single-turn chat with an OpenAI-compatible model provider."""
import json
import re
from threading import Lock
from pathlib import Path
from time import perf_counter
from typing import Literal
from urllib.error import HTTPError, URLError
from urllib.request import Request, build_opener

from pydantic import BaseModel, ConfigDict, Field, HttpUrl, SecretStr
import structlog

from ...business_logs import business_operation
from ...ciphertalk import NoRedirect

PLUGIN_ID = "ai_chat"
METADATA = {
    "name": "AI 问答", "description": "按配置的触发前缀调用模型（不区分大小写）",
    "default_enabled": False, "version": "1.0.0", "capability": "模型 API、手机发送",
}
CONFIG = Path(__file__).resolve().parents[3] / "plugins" / "ai_chat" / "config.json"
CONFIG_LOCK = Lock()
log = structlog.get_logger("wechat_bot.ai_chat")
PREFIX_SEPARATORS = re.compile(r"^[\s,，、.。｡!！?？:：;；…‥—–－-]+")


class ChatError(RuntimeError):
    pass


class Model(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str
    thinking: Literal["disabled", "enabled"] | None = "disabled"
    web_search: bool = False


class Provider(BaseModel):
    model_config = ConfigDict(extra="forbid")
    base_url: HttpUrl
    api_key: SecretStr
    models: dict[str, str | Model]
    timeout_seconds: float = Field(default=600, gt=0, le=600)


class ModelRoute(BaseModel):
    model_config = ConfigDict(extra="forbid")
    provider: str
    model: str
    prefixes: list[str] | None = None
    strip_prefixes: list[str] = Field(default_factory=list)


class Settings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version: int = Field(ge=1, le=1)
    reply_prefix: str = Field(default="", max_length=200)
    providers: dict[str, Provider]
    routes: dict[str, ModelRoute]


class RouteUpdate(BaseModel):
    base_url: HttpUrl
    model: Model
    prefixes: list[str]
    strip_prefixes: list[str]
    timeout_seconds: float = Field(gt=0, le=600)


def editable_settings() -> Settings:
    path = CONFIG if CONFIG.exists() else CONFIG.with_name("config.example.json")
    return Settings.model_validate_json(path.read_text(encoding="utf-8-sig"))


def route_settings(overrides=None) -> list[dict]:
    settings = editable_settings()
    return [
        {"id": route_id, "provider": route.provider, "model_alias": route.model,
         "base_url": str(provider.base_url), "timeout_seconds": provider.timeout_seconds,
         "prefixes": [route_id] if route.prefixes is None else route.prefixes, "strip_prefixes": route.strip_prefixes,
         "has_api_key": bool(provider.api_key.get_secret_value()),
         "model": Model(id=model).model_dump() if isinstance(model, str) else model.model_dump(),
         **(overrides or {}).get(route_id, {})}
        for route_id, route in settings.routes.items()
        for provider in [settings.providers[route.provider]]
        for model in [provider.models[route.model]]
    ]


def update_route(route_id: str, patch: RouteUpdate):
    if patch.base_url.scheme != "https" or patch.base_url.username or patch.base_url.password or patch.base_url.query or patch.base_url.fragment:
        raise ValueError("请输入 HTTPS API Base，且地址中不能包含凭据、查询参数或片段")
    with CONFIG_LOCK:
        settings = editable_settings()
        route = settings.routes[route_id]
        provider = settings.providers[route.provider]
        route.prefixes = patch.prefixes
        route.strip_prefixes = patch.strip_prefixes
        provider.base_url = patch.base_url
        provider.timeout_seconds = patch.timeout_seconds
        provider.models[route.model] = patch.model
        data = settings.model_dump(mode="json")
        for key, entry in settings.providers.items():
            data["providers"][key]["api_key"] = entry.api_key.get_secret_value()
        pending = CONFIG.with_suffix(".json.tmp")
        try:
            pending.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            pending.replace(CONFIG)
        finally:
            pending.unlink(missing_ok=True)


def trigger(text: str, *, overrides=None) -> tuple[str, str] | None:
    try:
        settings = Settings.model_validate_json(CONFIG.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return None
    candidates = []
    for route_id, route in settings.routes.items():
        if overrides and route_id in overrides:
            patch = RouteUpdate.model_validate(overrides[route_id])
            route = route.model_copy(update={"prefixes": patch.prefixes, "strip_prefixes": patch.strip_prefixes})
        strip_prefixes = {alias.strip().casefold() for alias in route.strip_prefixes}
        prefixes = [route_id] if route.prefixes is None else route.prefixes
        for alias in [*prefixes, *route.strip_prefixes]:
            alias = alias.strip()
            if not alias:
                continue
            match = re.match(re.escape(alias) + r"\s*", text, re.IGNORECASE)
            if match:
                strip_alias = alias.casefold() in strip_prefixes
                prompt = text[match.end():]
                if strip_alias:
                    prompt = PREFIX_SEPARATORS.sub("", prompt)
                if not prompt.strip():
                    continue
                content = prompt if strip_alias else text
                candidates.append((len(alias), route_id, content))
    if candidates:
        longest = max(length for length, _, _ in candidates)
        matches = {(route_id, prompt) for length, route_id, prompt in candidates if length == longest}
        if len(matches) == 1:
            return matches.pop()
    return None


def format_question(text: str, display_name: str, quotes: list[dict[str, str]]) -> str:
    sender = display_name or "提问者"
    return with_quotes(f"{sender}: {text}", quotes)


def with_quotes(prompt: str, quotes: list[dict[str, str]]) -> str:
    if not quotes:
        return prompt
    lines = [prompt, ""]
    for index, quote in enumerate(quotes[:3], 1):
        sender = f'{quote["sender"]}：' if quote.get("sender") else ""
        marker = ">" * index
        lines.extend(f"{marker} {line}" for line in (sender + quote["text"]).split("\n"))
    return "\n".join(lines)


def answer(prefix: str, prompt: str, *, request_id: str | None = None, overrides=None) -> str:
    try:
        settings = Settings.model_validate_json(CONFIG.read_text(encoding="utf-8-sig"))
        route = settings.routes[prefix]
        provider = settings.providers[route.provider]
        model = provider.models[route.model]
        if isinstance(model, str):
            model = Model(id=model)
        if overrides and prefix in overrides:
            patch = RouteUpdate.model_validate(overrides[prefix])
            provider = provider.model_copy(update={"base_url": patch.base_url, "timeout_seconds": patch.timeout_seconds})
            model = patch.model
    except (OSError, ValueError, KeyError):
        raise ChatError("请检查本地 plugins/ai_chat/config.json 中的服务商、触发词和模型配置") from None
    reply, elapsed = complete(provider, model, route.provider, prompt, settings.reply_prefix, request_id=request_id)
    return f"{reply}\n\n🕛模型:{model.id}; 耗时{int(elapsed + 0.5)} 秒"


def completion_payload(provider_id, model, prompt, system_prompt):
    messages = []
    if system_prompt:
        messages.append({"role": "system", "content": system_prompt})
    messages.append({"role": "user", "content": prompt})
    payload = {"model": model.id, "messages": messages}
    if model.thinking is not None:
        payload["thinking"] = {"type": model.thinking}
    if provider_id == "doubao" and model.web_search:
        payload["web_search_options"] = {}
    return payload


def complete(provider: Provider, model: Model, provider_id: str, prompt: str, system_prompt: str,
             *, request_id: str | None = None, log_bodies: bool = True, on_request=None,
             response_format: dict[str, str] | None = None) -> tuple[str, float]:
    key = provider.api_key.get_secret_value().strip()
    if not key or not model.id.strip():
        raise ChatError("请先在本地配置 API Key 和模型 ID")
    if provider.base_url.scheme != "https" or provider.base_url.username or provider.base_url.password or provider.base_url.query or provider.base_url.fragment:
        raise ChatError("模型 API 地址应为 HTTPS Base URL")
    payload = completion_payload(provider_id, model, prompt, system_prompt)
    if response_format is not None:
        payload["response_format"] = response_format
    body = json.dumps(payload, ensure_ascii=False)
    endpoint = str(provider.base_url).rstrip("/") + "/chat/completions"
    request = Request(
        endpoint,
        data=body.encode("utf-8"),
        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
        method="POST",
    )
    business = {"model_request_id": request_id, "provider": provider_id, "model": model.id,
                "timeout_seconds": provider.timeout_seconds, "bytes": len(request.data)}
    record_body = log_bodies and key not in body
    if record_body:
        business["body"] = body
    with business_operation("model.complete", business) as audit:
        context = log.bind(request_id=request_id, provider=provider_id, model=model.id,
                           business_run_id=audit.run_id if audit.store else None)
        reply, elapsed = _complete(request, context, provider.timeout_seconds, key, log_bodies, on_request, audit)
        audit.result({"elapsed_seconds": elapsed, "reply_chars": len(reply)})
        return reply, elapsed


def _complete(request, context, timeout, key, log_bodies, on_request, audit):
    def raw_fields(data, **fields):
        value = data.decode("utf-8", errors="replace")
        body = value if log_bodies and key not in value else None
        raw_id = audit.record("response", dict(fields, body=body, bytes=len(data)))
        return {"business_event_id": raw_id, "response_body": body if audit.store is None else None}

    request_text = request.data.decode("utf-8")
    context.info("ai_chat_request", msg="正在请求模型", method="POST", url=request.full_url,
                 request_bytes=len(request.data), business_event_id=audit.request_event,
                 request_body=request_text if audit.store is None and log_bodies and key not in request_text else None)
    started = perf_counter()
    if on_request is not None:
        on_request()
    try:
        with build_opener(NoRedirect()).open(request, timeout=timeout) as response:
            data = response.read(256 * 1024 + 1)
        elapsed = perf_counter() - started
        context.info("ai_chat_response", msg="已收到模型响应", status=response.status,
                     elapsed_seconds=round(elapsed, 3), response_bytes=len(data),
                     **raw_fields(data[:256 * 1024], status=response.status, truncated=len(data) > 256 * 1024))
        if len(data) > 256 * 1024:
            raise ChatError("模型回复超出大小限制")
        text = json.loads(data)["choices"][0]["message"]["content"]
    except HTTPError as exc:
        with exc:
            try:
                error_data = exc.read(8192)
            except OSError:
                error_data = b""
        context.warning("ai_chat_http_error", msg="模型接口返回错误", status=exc.code,
                        elapsed_seconds=round(perf_counter() - started, 3), **raw_fields(error_data, status=exc.code))
        failure = ChatError(f"模型接口返回 HTTP {exc.code}")
        try:
            detail = json.loads(error_data)["error"]["message"]
            if isinstance(detail, str):
                failure.add_note(detail[:1000])
        except (ValueError, KeyError, TypeError):
            pass
        raise failure from None
    except (URLError, OSError) as exc:
        cause = exc.reason if isinstance(exc, URLError) else exc
        context.warning("ai_chat_transport_error", msg="模型接口连接失败或超时",
                        error_type=type(cause).__name__,
                        elapsed_seconds=round(perf_counter() - started, 3))
        raise ChatError("模型接口连接失败或超时") from None
    except (ValueError, KeyError, IndexError, TypeError) as exc:
        context.warning("ai_chat_response_parse_failed", msg="模型响应解析失败",
                        expected_field="choices[0].message.content",
                        error_type=type(exc).__name__, error=str(exc))
        raise ChatError("模型接口返回了无法识别的回复") from None
    if not isinstance(text, str) or not text.strip():
        context.warning("ai_chat_response_content_invalid", msg="模型响应正文为空或类型不符",
                        content_type=type(text).__name__)
        raise ChatError("模型返回了空回复")
    return text.rstrip(), elapsed
