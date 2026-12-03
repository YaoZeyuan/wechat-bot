"""Render bracketed emoji names using user-provided local PNG assets only."""

import hashlib
import re
import shutil
from collections.abc import Mapping
from html import escape
from pathlib import Path


_TOKEN = re.compile(r"\[([^\[\]\r\n]{1,64})\]")
_FORBIDDEN = frozenset('/\\[]<>:"|?*')
_ASSET_NOTICE = """文字表情图片来自本机提供的 PNG 素材。
本项目使用的本机来源：WeFlow public/assets（wechat-emojis 1.0.2）。
上游声明图片版权归腾讯公司所有，仅供个人学习和非商业用途使用；
商业用途须事先取得腾讯公司的授权。图片不适用本项目的 MIT 许可。
资源仅更改导出文件名，没有修改图片内容。文件名由中文标签的 SHA-256 生成。
"""


def _valid_label(label: str) -> bool:
    return (
        isinstance(label, str)
        and 0 < len(label) <= 64
        and label == label.strip()
        and not label.endswith(".")
        and not any(char in _FORBIDDEN or ord(char) < 32 or ord(char) == 127 for char in label)
    )


def text_emoji_asset(label: str, local_data: Path) -> Path | None:
    """Resolve one exact filename without allowing paths outside the emoji folder."""
    if not _valid_label(label):
        return None
    try:
        root = (Path(local_data) / "text-emojis").resolve()
        asset = (root / f"{label}.png").resolve()
        if asset.parent == root and asset.is_file():
            return asset
    except (OSError, RuntimeError, ValueError):
        pass
    return None


def text_emoji_labels(local_data: Path) -> list[str]:
    """Return the available PNG basenames; no fixed emoji vocabulary is needed."""
    root = Path(local_data) / "text-emojis"
    try:
        candidates = list(root.iterdir())
    except OSError:
        return []
    return sorted({
        path.stem for path in candidates
        if path.suffix.lower() == ".png" and text_emoji_asset(path.stem, local_data) is not None
    })


def format_text_emoji_html(text: str, assets: Mapping[str, str]) -> str:
    """Escape message text, replacing only bracketed names present in assets."""
    if not assets or "[" not in text:
        return escape(text)
    parts = []
    position = 0
    for match in _TOKEN.finditer(text):
        label = match.group(1)
        source = assets.get(label)
        if not source:
            continue
        parts.append(escape(text[position:match.start()]))
        parts.append(
            f'<img class="text-emoji" src="{escape(source, quote=True)}" '
            f'alt="{escape(match.group(0), quote=True)}">'
        )
        position = match.end()
    parts.append(escape(text[position:]))
    return "".join(parts)


def text_emoji_names(text):
    return (match[1] for match in _TOKEN.finditer(text))


def copy_text_emoji_assets(folder: Path, local_data: Path, *, labels=None) -> dict[str, str]:
    """Copy each local asset once per export and return safe package-relative URLs."""
    destination = Path(folder) / "resource" / "text-emoji"
    assets = {}
    for label in text_emoji_labels(local_data) if labels is None else labels:
        source = text_emoji_asset(label, local_data)
        if source is None:
            continue
        destination.mkdir(parents=True, exist_ok=True)
        name = hashlib.sha256(label.encode("utf-8")).hexdigest() + ".png"
        shutil.copyfile(source, destination / name)
        assets[label] = f"resource/text-emoji/{name}"
    if assets and not (destination / "README.txt").exists():
        (destination / "README.txt").write_text(_ASSET_NOTICE, encoding="utf-8")
    return assets
