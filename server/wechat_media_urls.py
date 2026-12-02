"""Validate image URLs before exposing them to the browser."""

from urllib.parse import urlsplit


AVATAR_HOSTS = ("qlogo.cn", "qpic.cn")
COVER_HOSTS = ("qpic.cn", "video.qq.com", "wxapp.tc.qq.com", "vweixinf.tc.qq.com")
MUSIC_COVER_HOSTS = COVER_HOSTS + ("y.gtimg.cn",)


def wechat_image_url(value: object, allowed_hosts: tuple[str, ...]) -> str:
    if not isinstance(value, str) or len(value) > 4096:
        return ""
    if "\\" in value or any(ord(char) < 32 or ord(char) == 127 for char in value):
        return ""
    try:
        parts = urlsplit(value.strip())
        if (parts.scheme not in ("http", "https") or parts.username is not None
                or parts.port is not None or not parts.hostname):
            return ""
        if not any(parts.hostname == host or parts.hostname.endswith("." + host) for host in allowed_hosts):
            return ""
        return parts._replace(scheme="https").geturl()
    except ValueError:
        return ""


def wechat_avatar_url(value: object) -> str:
    return wechat_image_url(value, AVATAR_HOSTS)


def wechat_cover_url(value: object) -> str:
    return wechat_image_url(value, COVER_HOSTS)


def wechat_music_cover_url(value: object) -> str:
    return wechat_image_url(value, MUSIC_COVER_HOSTS)
