"""Render the workbench's structured message cards in an offline HTML export."""

import re
from html import escape


CARD_STYLES = """
.packet-card, .mini-card, .profile-card { width: min(296px, 100%); border-radius: 7px; }
.packet-card { --fill: #fa9d3b; padding: 12px 16px 10px; color: white; white-space: normal; }
.outgoing .packet-card { --fill: #fa9d3b; }
.packet-body, .mini-name, .profile-identity { display: flex; align-items: center; }
.packet-body { gap: 14px; }
.packet-envelope { position: relative; display: grid; place-items: center; flex: 0 0 42px; height: 53px;
  overflow: hidden; border-radius: 3px; background: #e04b48; }
.packet-envelope::before { content: ''; position: absolute; inset: 0 -3px 52%; border-radius: 0 0 50% 50%; background: #fa5955; }
.packet-coin { position: relative; display: grid; place-items: center; width: 14px; height: 14px; border-radius: 50%;
  color: #865113; background: #ffd363; font: 700 11px/1 sans-serif; }
.packet-label { display: block; margin-top: 9px; font-size: 13px; }
.mini-card, .profile-card { padding: 12px; background: #ededf0; color: #202126; }
.mini-name, .mini-type, .profile-type, .profile-copy small { color: #686c74; font-size: 14px; }
.mini-name { gap: 5px; margin-bottom: 9px; }
.mini-avatar { display: grid; place-items: center; flex: 0 0 23px; height: 23px; border-radius: 50%;
  color: #376aa4; background: white; font-size: 12px; }
.mini-title, .profile-copy strong { display: block; font-weight: 400; }
.mini-title { margin-bottom: 9px; }
.mini-cover, .mini-preview { display: block; width: 100%; aspect-ratio: 5 / 4; object-fit: contain; border-radius: 4px; background: #f6f7f8; }
.mini-preview { display: grid; place-items: center; background: #e3e9f3; color: #516887; font-size: 30px; }
.mini-preview.docs { background: #e5f6ef; color: #187758; }
.mini-type, .profile-type { margin-top: 8px; }
.profile-identity { gap: 10px; }
.profile-avatar { display: grid; flex: 0 0 48px; height: 48px; place-items: center; overflow: hidden;
  border-radius: 50%; color: #315c83; background: #e5eef8; }
.profile-avatar.personal { border-radius: 7px; }
.profile-avatar img { width: 100%; height: 100%; object-fit: cover; }
.profile-copy { min-width: 0; }
.profile-heading { display: flex; align-items: center; gap: 5px; }
.profile-heading strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.profile-verified { display: grid; flex: 0 0 16px; height: 16px; place-items: center;
  background: #e5a316; clip-path: polygon(50% 0,64% 12%,85% 15%,88% 36%,100% 50%,88% 64%,85% 85%,64% 88%,50% 100%,36% 88%,15% 85%,12% 64%,0 50%,12% 36%,15% 15%,36% 12%); }
.profile-verified::before { content: ''; width: 7px; height: 4px; border: solid white; border-width: 0 0 1.5px 1.5px;
  transform: translateY(-1px) rotate(-45deg); }
.detail-card { display: flex; gap: 11px; width: min(286px, 100%); padding: 11px 13px; border: 1px solid #dce5ee;
  border-radius: 8px; background: #f8fbff; color: #263649; }
.detail-icon { display: grid; flex: 0 0 32px; height: 32px; place-items: center; border-radius: 8px; background: #e5eef8; color: #285782; }
.detail-card.call .detail-icon { background: #ebecfa; color: #4d528d; }
.detail-card strong { color: #285782; font-size: 12px; }
.detail-text { font-size: 14px; white-space: pre-wrap; }
.channel-post { width: min(222px, 100%); margin: 0; overflow: hidden; border-radius: 6px; }
.channel-media { position: relative; display: grid; place-items: center; aspect-ratio: 3 / 4; overflow: hidden; background: #dbe6f4; }
.channel-media img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
.channel-placeholder { position: absolute; inset: 10px 10px auto; color: #3e5979; font-size: 14px; }
.play-symbol { z-index: 1; display: grid; place-items: center; width: 46px; height: 46px;
  border: 1.5px solid white; border-radius: 50%; background: #0003; }
.play-symbol::after { content: ''; margin-inline-start: 3px; border-block: 9px solid transparent; border-inline-start: 15px solid white; }
.channel-author, .video-duration { position: absolute; z-index: 1; color: white; }
.channel-author { inset: auto 0 0; padding: 15px 11px 9px; background: linear-gradient(transparent, #121419b8); font-size: 14px; }
.video-duration { inset: auto 8px 7px auto; padding: 1px 5px; border-radius: 3px; background: #0009;
  font-size: 12px; font-variant-numeric: tabular-nums; }
.channel-post figcaption { padding: 5px 0; color: #273345; font-size: 13px; }
.video-fallback { max-width: 100%; padding: 10px 13px; border: 1px solid #e8edf3; border-radius: 0 10px 10px;
  color: #273345; background: white; font-size: 13px; white-space: pre-wrap; }
.outgoing .video-fallback { border-color: #dce7ff; border-radius: 10px 0 10px 10px; background: #eaf1ff; }
"""


def _image(path, alt="", css_class=""):
    return f'<img class="{css_class}" src="{escape(path)}" alt="{escape(alt)}" loading="lazy">'


def _packet(stream, text):
    title = text.strip() or "微信红包"
    stream.write('<div class="bubble packet-card"><div class="packet-body">'
                 '<span class="packet-envelope" aria-hidden="true"><span class="packet-coin">¥</span></span>'
                 f'<span>{escape(title)}</span></div>')
    if title != "微信红包":
        stream.write('<span class="packet-label">微信红包</span>')
    stream.write('</div>')


def _mini_program(stream, card, cover):
    name = card.get("name") or ""
    title = card.get("title") or ""
    stream.write('<div class="mini-card">')
    if name:
        stream.write(f'<div class="mini-name"><span class="mini-avatar" aria-hidden="true">{escape(name[0])}</span>{escape(name)}</div>')
    if title:
        stream.write(f'<strong class="mini-title">{escape(title)}</strong>')
    if cover:
        stream.write(_image(cover, "小程序封面", "mini-cover"))
    else:
        docs = name == "腾讯文档"
        stream.write(f'<span class="mini-preview{" docs" if docs else ""}" aria-hidden="true">{"▤" if docs else "▦"}</span>')
    stream.write('<div class="mini-type">小程序</div></div>')


def _profile(stream, card, cover, label):
    name = card.get("name") or ""
    subtitle = card.get("subtitle") or ""
    shape = " personal" if label == "个人名片" else ""
    stream.write(f'<div class="profile-card"><div class="profile-identity"><span class="profile-avatar{shape}" aria-hidden="true">')
    stream.write(_image(cover) if cover else escape((name or "名")[0]))
    stream.write('</span><div class="profile-copy">')
    if name:
        stream.write(f'<div class="profile-heading"><strong>{escape(name)}</strong>')
        if card.get("verified") is True:
            stream.write('<span class="profile-verified" role="img" title="已认证" aria-label="已认证"></span>')
        stream.write('</div>')
    if subtitle:
        stream.write(f'<small>{escape(subtitle)}</small>')
    stream.write(f'</div></div><div class="profile-type">{escape(label or "名片")}</div></div>')


def _detail(stream, kind, label, text):
    call = kind == "call"
    stream.write(f'<div class="detail-card{ " call" if call else ""}"><span class="detail-icon" aria-hidden="true">'
                 f'{"☎" if call else "人"}</span><div><strong>{escape(label or ("通话" if call else "名片"))}</strong>')
    if text:
        stream.write(f'<div class="detail-text">{escape(text)}</div>')
    stream.write('</div></div>')


def _duration(card, label):
    if not (value := card.get("duration")):
        match = re.fullmatch(r"视频\s*[:：]\s*(.*)", label)
        value = match[1] if match else ""
    if not re.fullmatch(r"[0-9]{1,12}(?::[0-5][0-9]){0,2}", value.strip()):
        return ""
    seconds = 0
    for part in value.strip().split(":"):
        seconds = seconds * 60 + int(part)
    if seconds <= 0 or seconds > 2**53 - 1:
        return ""
    return f"{seconds // 60:02}:{seconds % 60:02}"


def _video(stream, post, cover, label, card, text):
    duration = "" if post else _duration(card, label)
    if not post and not cover:
        caption = f"[视频: {duration}]" if duration else "[视频]"
        stream.write(f'<div class="video-fallback"><strong>{caption}</strong>{" " + escape(text) if text else ""}</div>')
        return
    title = (post.get("title") or "视频号") if post else (text or "视频")
    stream.write(f'<figure class="channel-post" aria-label="{escape(title)}"><div class="channel-media">')
    if cover:
        stream.write(_image(cover, "视频号封面" if post else "视频封面"))
    else:
        stream.write(f'<span class="channel-placeholder">{escape(title)}</span>')
    stream.write('<span class="play-symbol" aria-hidden="true"></span>')
    if post and post.get("author"):
        stream.write(f'<span class="channel-author">{escape(post["author"])}</span>')
    if duration:
        stream.write(f'<span class="video-duration">{duration}</span>')
    stream.write('</div>')
    if text and not post:
        stream.write(f'<figcaption>{escape(text)}</figcaption>')
    stream.write('</figure>')


def render_message_card(stream, row, cover, native):
    kind = row.get("kind")
    label = row.get("message_label") or ""
    text = row.get("text") or ""
    video = row.get("video_card")
    if kind == "red_packet":
        _packet(stream, text)
    elif program := row.get("mini_program"):
        _mini_program(stream, program, cover)
    elif (post := row.get("channel_post")) or video or kind == "video" or native == 43 or re.match(r"^视频(?:$|\s*[:：])", label):
        _video(stream, post, cover, label, video or {}, text)
    elif profile := row.get("profile_card"):
        _profile(stream, profile, cover, label)
    elif kind in {"contact_card", "call"}:
        _detail(stream, kind, label, text)
    else:
        return False
    return True
