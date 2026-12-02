"""Offline counterparts of the workspace's structured activity message cards."""

import re
from html import escape
from pathlib import PurePosixPath
from urllib.parse import urlsplit

from .sqlcipher_reader import SqlCipherReader


ACTIVITY_STYLES = """
.activity-card { box-sizing: border-box; max-width: calc(100% - 12px); margin-inline: 6px;
  overflow-wrap: anywhere; line-height: 1.4; }
.activity-tailed { position: relative; background: var(--activity-fill); border-radius: 5px; }
.activity-tailed::before { content: ''; position: absolute; top: 17px; left: -4px;
  width: 8px; height: 8px; background: var(--activity-fill); transform: rotate(45deg); }
.outgoing .activity-tailed::before { left: auto; right: -4px; }
.activity-share { --activity-fill: #fff; width: fit-content; display: flex; align-items: center;
  gap: 11px; padding: 10px 17px; color: #66736b; font-size: 18px; }
.outgoing .activity-share { --activity-fill: #98e96c; color: #497932; }
.activity-share svg { width: 18px; height: 21px; flex-shrink: 0; }
.activity-share-ended { width: 100%; text-align: center; color: #85898e; font-size: 14px; line-height: 1.6; }
.activity-place { --activity-fill: #fff; width: 272px; padding: 6px; }
.activity-place-header { display: grid; gap: 4px; padding: 4px 6px 9px; min-width: 0; }
.activity-place-header strong, .activity-place-header span, .activity-song-copy strong, .activity-song-copy span {
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.activity-place-header strong { color: #17191a; font-size: 17px; font-weight: 500; }
.activity-place-header span { color: #727579; font-size: 14px; }
.activity-map { aspect-ratio: 2.45; overflow: hidden; border-radius: 3px; background: #eff2ef; }
.activity-map img, .activity-album img { display: block; width: 100%; height: 100%; object-fit: cover; }
.activity-map-missing { display: grid; place-content: center; justify-items: center; gap: 4px;
  height: 100%; color: #63776d; font-size: 11px; }
.activity-map-missing svg { width: 22px; height: 26px; }
.activity-transfer, .activity-gift { width: 268px; min-height: 114px; display: flex;
  flex-direction: column; justify-content: space-between; }
.activity-transfer { --activity-fill: #fa9e3d; padding: 10px 11px 8px; color: #fff; }
.activity-transfer-main, .activity-gift-main { display: flex; gap: 9px; align-items: flex-start; }
.activity-transfer-main svg { flex: 0 0 48px; width: 48px; height: 48px; }
.activity-transfer-copy, .activity-gift-copy { min-width: 0; display: grid; align-content: center; }
.activity-transfer-copy { min-height: 48px; }
.activity-transfer-copy strong { font-size: 16px; font-weight: 500; }
.activity-transfer-copy b { font-size: 18px; font-weight: 600; }
.activity-transfer-copy span, .activity-gift-copy span { font-size: 14px; white-space: pre-line; }
.activity-footer { margin-top: 6px; color: #fff; opacity: .86; font-size: 12px; line-height: 1.3; }
.activity-gift { --activity-fill: #1c427e; padding: 0 11px 9px; color: #f0d399;
  background-image: radial-gradient(1px 1px at 14px 15px, #ffffff45 55%, transparent 100%),
    radial-gradient(1px 1px at 40px 31px, #ffe0ab55 55%, transparent 100%);
  background-size: 67px 53px, 89px 61px; }
.activity-gift-main { align-items: center; gap: 13px; }
.activity-gift-main svg { width: 52px; height: 85px; flex: 0 0 52px;
  background: linear-gradient(transparent, #eac98e 32%, #eac98e 70%, transparent) center / 3px 100% no-repeat; }
.activity-gift-copy { gap: 1px; }
.activity-gift-copy strong { font-weight: 500; font-size: 18px; }
.activity-gift .activity-footer { margin-top: 1px; }
.activity-music { width: 308px; }
.activity-song-body { display: grid; grid-template-columns: 31.5% minmax(0, 1fr) 14%; align-items: center;
  overflow: hidden; border-radius: 5px; background: #8f9986; color: #fff; }
.activity-album { aspect-ratio: 1; width: 100%; overflow: hidden; background: #6c7866; }
.activity-missing-art { display: grid; place-items: center; height: 100%; font-size: 34px; color: #dfe6da; }
.activity-song-copy { min-width: 0; padding-left: 9px; display: grid; gap: 3px; }
.activity-song-copy strong { font-size: 16px; font-weight: 500; }
.activity-song-copy span { font-size: 14px; color: #eeefe9; }
.activity-song-open, .activity-song-sign { display: grid; width: 100%; height: 100%; place-items: center; color: #fff; }
.activity-song-open:focus-visible { outline: 2px solid #fff; outline-offset: -3px; }
.activity-triangle { border-block: 7px solid transparent; border-left: 12px solid currentColor; }
.activity-music-source { margin-top: 5px; display: flex; align-items: center; gap: 5px; font-size: 13px; color: #666b6e; }
.activity-source-note { display: grid; place-items: center; width: 16px; height: 16px; flex: 0 0 16px;
  border-radius: 3px; background: white; color: #39825a; font: bold 16px/1 sans-serif; }
.activity-source-note.qq-music { color: #19ad70; background: radial-gradient(circle at 48% 54%, #ffe360 52%, white 55%); }
@media (max-width: 360px) {
  .activity-transfer-main svg { flex-basis: 36px; width: 36px; height: 36px; }
  .activity-gift-main { gap: 8px; } .activity-gift-main svg { flex-basis: 38px; width: 38px; }
}
"""

PIN = ('<svg viewBox="0 0 24 28" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">'
       '<path d="M21 11c0 6-9 15-9 15S3 17 3 11a9 9 0 0 1 18 0Z"/><circle cx="12" cy="11" r="3"/></svg>')
TRANSFER = ('<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true">'
            '<circle cx="24" cy="24" r="21.5"/><path d="m20 13-7 7h22m-7 15 7-7H13" '
            'stroke-linejoin="round" stroke-linecap="round"/></svg>')
GIFT = ('<svg viewBox="0 0 52 86" fill="none" aria-hidden="true">'
        '<path d="M26 39c-2-5-7-16-14-16-8 0-9 13 2 13h24c11 0 10-13 2-13-7 0-11 12-14 16Z'
        'm0 0c-4 6-8 11-14 15m14-15c4 6 8 11 14 15" stroke="currentColor" stroke-width="2.5" '
        'stroke-linecap="round" stroke-linejoin="round"/></svg>')
TRIANGLE = '<span class="activity-triangle" aria-hidden="true"></span>'


def _text(value):
    return escape(str(value or ""), quote=True)


def _local_cover(value):
    if (not isinstance(value, str) or not value.startswith("resource/") or "\\" in value
            or any(ord(char) < 32 for char in value) or ".." in PurePosixPath(value).parts):
        return None
    return value


def _optional(tag, value, **attributes):
    if not value:
        return ""
    attrs = "".join(f' {name}="{_text(item)}"' for name, item in attributes.items())
    return f"<{tag}{attrs}>{_text(value)}</{tag}>"


def render_activity_card(stream, row, cover=None):
    """Render only known activity cards; all image sources stay within the ZIP."""
    text = str(row.get("text") or "")
    lines = text.strip().splitlines()
    title, detail = (lines[0] if lines else ""), "\n".join(lines[1:])
    kind, label = row.get("kind"), row.get("message_label")
    cover = _local_cover(cover)
    if kind == "location_share":
        if row.get("is_system_notice") is True:
            stream.write(f'<div class="activity-share-ended">{_text(text or "位置共享已经结束")}</div>')
        else:
            stream.write(f'<div class="activity-card activity-tailed activity-share"><span>{_text(text or "位置共享")}</span>{PIN}</div>')
        return True

    location = row.get("location_card")
    if not isinstance(location, dict) and kind == "location":
        location = {"name": title, "address": detail}
    if isinstance(location, dict):
        name, address = location.get("name") or "位置", location.get("address")
        image = (f'<img src="{_text(cover)}" alt="位置地图预览" loading="lazy">' if cover else
                 f'<div class="activity-map-missing">{PIN}<span>暂无地图预览</span></div>')
        stream.write('<div class="activity-card activity-tailed activity-place"><div class="activity-place-header">'
                     f'{_optional("strong", name, title=name)}{_optional("span", address, title=address)}</div>'
                     f'<div class="activity-map">{image}</div></div>')
        return True

    transfer = row.get("transfer_card")
    if not isinstance(transfer, dict) and kind == "transfer":
        transfer = ({"amount": title, "note": detail} if re.fullmatch(r"[¥￥$€£]?\s*\d[\d,.]*\s*(?:元)?", title)
                    else {"amount": "", "note": text})
    if isinstance(transfer, dict):
        stream.write(f'<div class="activity-card activity-tailed activity-transfer"><div class="activity-transfer-main">{TRANSFER}'
                     f'<div class="activity-transfer-copy">{_optional("strong", transfer.get("title"))}'
                     f'{_optional("b", transfer.get("amount"))}{_optional("span", transfer.get("note"))}</div></div>'
                     '<small class="activity-footer">转账</small></div>')
        return True

    gift = row.get("gift_card")
    if not isinstance(gift, dict) and label == "微信礼物":
        gift = {"title": title, "description": detail}
    if isinstance(gift, dict):
        stream.write(f'<div class="activity-card activity-tailed activity-gift"><div class="activity-gift-main">{GIFT}'
                     f'<div class="activity-gift-copy">{_optional("strong", gift.get("title") or "礼物")}'
                     f'{_optional("span", gift.get("description"))}</div></div><small class="activity-footer">礼物</small></div>')
        return True

    music = row.get("music_card")
    if not isinstance(music, dict) and label == "音乐":
        music = {"title": title, "artist": detail}
    if not isinstance(music, dict):
        return False
    title = music.get("title") or "音乐"
    image = (f'<img src="{_text(cover)}" alt="专辑封面" loading="lazy">' if cover else
             '<span class="activity-missing-art" aria-label="暂无专辑封面" role="img">♫</span>')
    url = music.get("url")
    valid = isinstance(url, str) and SqlCipherReader.is_web_url(url)
    if valid:
        parts = urlsplit(url)
        valid = parts.username is None and parts.password is None
    action = (f'<a href="{_text(url)}" target="_blank" rel="noopener noreferrer" class="activity-song-open" '
              f'aria-label="打开音乐分享页 {_text(title)}" title="打开音乐分享页">{TRIANGLE}</a>' if valid else
              f'<span class="activity-song-sign" aria-hidden="true">{TRIANGLE}</span>')
    source = music.get("source")
    footer = ""
    if source:
        qq = " qq-music" if re.sub(r"\s", "", str(source)) == "QQ音乐" else ""
        footer = f'<small class="activity-music-source"><span class="activity-source-note{qq}" aria-hidden="true">♪</span>{_text(source)}</small>'
    stream.write(f'<div class="activity-card activity-music"><div class="activity-song-body"><div class="activity-album">{image}</div>'
                 f'<div class="activity-song-copy">{_optional("strong", title, title=title)}'
                 f'{_optional("span", music.get("artist"), title=music.get("artist"))}</div>{action}</div>{footer}</div>')
    return True
