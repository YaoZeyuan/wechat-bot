"""Read presentation fields from a single local SnsTimeLine XML document."""

import re
from urllib.parse import urlsplit
from xml.etree import ElementTree as ET


_XML_LIMIT = 8 * 1024 * 1024
_UNSAFE_XML = re.compile(r"<!\s*(?:ENTITY|DOCTYPE)\b", re.I)
_XML_DECLARATION = re.compile(r"^<\?xml\s+[^?]*\?>\s*", re.I)
_LIKE_LISTS = {"likeuserlist", "likelist"}
_COMMENT_LISTS = {"commentuserlist", "commentlist"}
_COUNTS = {"likecount": "likes", "likenum": "likes", "commentcount": "comments", "commentnum": "comments"}
_CARRIERS = {"record", "xml", "msg", "snsdataitem", "content", "objectdesc", "timelineobject", "localextrainfo"}
_ATTACHMENTS = {"emojiinfo": "[表情]", "imageinfo": "[图片]"}
_INTERACTION_ALIASES = {"commentid": "cmtid", "id": "cmtid", "replynickname": "refnickname",
                        "replycommentid": "refcommentid", "replyusername": "refusername"}
_NATIVE_TIME_HEADER = re.compile(
    r"^\s*<SnsDataItem>\s*<TimelineObject>\s*<id>[^<]*</id>\s*"
    r"<username>[^<]*</username>\s*<createTime>\s*([0-9]{1,11})\s*</createTime>"
)


class MomentContactNames:
    """Keep account-scoped display slots until this page's contacts have been read."""

    def __init__(self):
        self._slots = {}

    @property
    def usernames(self) -> list[str]:
        return list(self._slots)

    @property
    def comment_usernames(self) -> list[str]:
        return [username for username, slots in self._slots.items()
                if any(field == "author" for _, _, field in slots)]

    def remember(self, username, nickname, target, field):
        if username:
            self._slots.setdefault(username, []).append((nickname, target, field))

    def apply(self, contacts, *, avatar_url_for=None, include_contact_avatars=False):
        for username, slots in self._slots.items():
            profile = contacts.get(username, {})
            display = (profile.get("remark") or "").strip() or (profile.get("nickname") or "").strip()
            alias = (profile.get("alias") or "").strip()
            avatar = None
            if avatar_url_for and any(field == "author" for _, _, field in slots):
                avatar = avatar_url_for(username)
            for nickname, target, field in slots:
                if display or alias:
                    target[field] = display or nickname or alias
                if field == "author" and avatar and avatar.startswith("/api/reader/"):
                    target["avatar_url"] = avatar
                if include_contact_avatars and field in {"author", "author_display"} and profile.get("avatar_url"):
                    target["avatar_url"] = profile["avatar_url"]


def _xml(text):
    if not isinstance(text, str) or len(text) > _XML_LIMIT or _UNSAFE_XML.search(text):
        raise ValueError("无法解析朋友圈记录")
    text = _XML_DECLARATION.sub("", text.lstrip("\ufeff \r\n\t"), count=1)
    try:
        # Some records contain adjacent TimelineObject and LocalExtraInfo roots.
        return ET.fromstring("<record>" + text + "</record>")
    except (ET.ParseError, ValueError):
        raise ValueError("无法解析朋友圈记录") from None


def _name(tag):
    return tag.rsplit("}", 1)[-1].lower().replace("_", "")


def _child(node, *names):
    if node is not None:
        return next((child for child in node if _name(child.tag) in names), None)
    return None


def _text(node, *names):
    child = _child(node, *names)
    return (child.text or "").strip() if child is not None else ""


def _document(content):
    if isinstance(content, bytes):
        if len(content) > _XML_LIMIT:
            raise ValueError("朋友圈记录过大")
        try:
            encoding = "utf-16" if content.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig"
            content = content.decode(encoding)
        except UnicodeDecodeError:
            raise ValueError("无法解析朋友圈记录编码") from None
    carriers = [_xml(content)]
    # Descend only through structural fields. A comment may literally contain XML.
    for node in carriers:
        if _name(node.tag) in {"content", "objectdesc", "timelineobject", "localextrainfo"}:
            embedded = (node.text or "").lstrip()
            if embedded.startswith("<"):
                node.extend(_xml(embedded))
        carriers.extend(child for child in node if _name(child.tag) in _CARRIERS)
    return carriers


def _index_comment(index, key, identity):
    if key and key != "0":
        # A reused or inconsistent ID cannot identify a unique reply target.
        old = index.get(key, identity)
        index[key] = identity if old == identity else None


def _interactions(carriers, names, comment_media_hints):
    likes = []
    pending = []
    by_id = {}
    by_long_id = {}
    by_username = {}
    expected = {}
    listed = {}
    for group in (child for parent in carriers for child in parent):
        tag = _name(group.tag)
        if tag in _COUNTS:
            value = (group.text or "").strip()
            if re.fullmatch(r"[0-9]{1,10}", value):
                expected[_COUNTS[tag]] = int(value)
        if tag not in _LIKE_LISTS | _COMMENT_LISTS:
            continue
        category = "likes" if tag in _LIKE_LISTS else "comments"
        listed.setdefault(category, 0)
        for item in group:
            if _name(item.tag) not in {"likeuser", "commentuser", "comment", "usercomment"}:
                continue
            listed[category] += 1
            # Each interaction stores many sibling fields. Read them once,
            # retaining the first value in document order for aliased tags.
            fields = {}
            for child in item:
                key = _name(child.tag)
                fields.setdefault(_INTERACTION_ALIASES.get(key, key), (child.text or "").strip())
            if fields.get("bdeleted", "") not in {"", "0", "false"}:
                continue
            user = fields.get("username", "")
            name = fields.get("nickname", "")
            if name and user:
                by_username[user] = name
            if tag in _LIKE_LISTS:
                if name or user:
                    if names is not None:
                        names.remember(user, name, likes, len(likes))
                    likes.append(name or user)
                continue
            author = name or user or "未知用户"
            _index_comment(by_id, fields.get("cmtid"), (user, name))
            _index_comment(by_long_id, fields.get("comment64id"), (user, name))
            text = fields.get("content", "")
            labels, media = _comment_attachments(item, len(pending), comment_media_hints)
            comment = {"author": author, "text": " ".join(filter(None, [text, *labels]))}
            if media:
                comment["media"] = media
            stamp = _unix_seconds(fields.get("createtime", ""))
            if stamp:
                comment["created_at"] = stamp
            if names is not None:
                names.remember(user, name, comment, "author")
            pending.append((
                comment,
                fields.get("refnickname", ""),
                fields.get("refcommentid", ""),
                fields.get("refcomment64id", ""),
                fields.get("refusername", ""),
            ))
    comments = []
    for comment, explicit_name, ref_id, ref_long_id, ref_user in pending:
        matched_user, matched_name = by_long_id.get(ref_long_id) or by_id.get(ref_id) or ("", "")
        if ref_user and matched_user != ref_user:
            matched_name = ""
        username = ref_user or matched_user
        nickname = explicit_name or matched_name or by_username.get(username, "")
        if nickname or username:
            comment["reply_to"] = nickname or username
            if names is not None:
                names.remember(username, nickname, comment, "reply_to")
        comments.append(comment)
    # A local snapshot can omit either list altogether. A missing tag alone
    # does not tell us that any entries are missing. Count stored entries
    # before filtering deleted comments so they cannot create a false gap.
    gaps = {key: count - listed.get(key, 0) for key, count in expected.items()
            if count > listed.get(key, 0)}
    status_known = bool(gaps) or all(key in listed or key in expected for key in ("likes", "comments"))
    return likes, comments, status_known, gaps


def _unix_seconds(value):
    return int(value) if re.fullmatch(r"[0-9]{1,11}", value) else 0


def _timeline(carriers):
    return next((node for node in carriers if _name(node.tag) == "timelineobject"
                 and _child(node, "contentdesc", "contentobject", "createtime") is not None), None)


def native_moment_time_header(prefix):
    # The native format places this metadata before the post body. Other
    # layouts (including embedded XML and UTF-16 blobs) use the full parser.
    if isinstance(prefix, bytes):
        prefix = prefix.decode("utf-8", errors="replace")
    match = _NATIVE_TIME_HEADER.match(prefix) if isinstance(prefix, str) else None
    return int(match[1]) if match else None


def moment_created_at(content):
    """Extract the post's own publication time, excluding comment and share timestamps."""
    try:
        return _unix_seconds(_text(_timeline(_document(content)), "createtime"))
    except ValueError:
        return 0


def _link(timeline, node):
    finder = _child(node, "finderfeed")
    if finder is not None:
        publisher = _text(finder, "nickname")
        result = {"kind": "channel", "title": _text(finder, "desc") or publisher or "视频号", "url": ""}
        if publisher:
            result["source"] = publisher
        return result
    type_code = _text(node, "type")
    if type_code not in {"", "3", "42"}:
        return None
    title = _text(node, "title")
    music = _child(node, "musicshareitem")
    if not title:
        title = _text(_child(music, "media"), "title") or _text(music, "title")
    url = _text(node, "contenturl")
    if not title and not url:
        return None
    try:
        parts = urlsplit(url)
        if not (parts.scheme in {"http", "https"} and parts.hostname and parts.username is None
                and parts.password is None and "\\" not in url and not re.search(r"[\x00-\x1f\x7f]", url)):
            url = ""
    except ValueError:
        url = ""
    if not title and not url:
        return None
    source = _text(timeline, "sourcenickname")
    kind = "link"
    if type_code == "42" or music is not None:
        kind = "music"
    elif url and (parts.hostname == "b23.tv" or parts.hostname == "bilibili.com"
                  or parts.hostname.endswith(".bilibili.com")):
        kind = "video_link"
    elif _child(node, "mmreadershare") is not None or (url and parts.hostname == "mp.weixin.qq.com"):
        kind = "article"
    result = {"kind": kind, "title": title or "网页链接", "url": url}
    publisher = source or _text(_child(timeline, "appinfo"), "appname")
    if kind == "video_link" and not publisher:
        publisher = "哔哩哔哩"
    if publisher:
        result["source"] = publisher
    return result


def _digest(*candidates):
    return next((item.lower() for item in candidates if item and re.fullmatch(r"[a-fA-F0-9]{32}", item)), "")


def _remote_image(node):
    if node is None:
        return None
    url = (node.text or "").strip()
    if not url.lower().startswith(("http://", "https://")) or len(url) > 8192:
        return None
    attrs = {_name(key): value for key, value in node.attrib.items()}
    # The original and thumbnail are independent resources. Never mix their
    # metadata. Destination and transport checks belong to the HTTP reader.
    return {"url": url, "token": attrs.get("token", ""), "key": attrs.get("key", ""),
            "enc_idx": attrs.get("encidx", ""), "md5": _digest(attrs.get("md5"))}


def _comment_attachments(item, comment_index, private_hints):
    labels, media = [], []
    entries = (child for group in item if _name(group.tag) in {"imagelist", "emojilist"} for child in group)
    for entry in entries:
        tag = _name(entry.tag)
        if tag not in _ATTACHMENTS:
            continue
        image = entry if tag == "imageinfo" else _child(entry, "snsemojidata")
        hint = {"md5": _digest(_text(entry, "md5")), "thumb_md5": _digest(_text(image, "thumbmd5"))}
        for field, url_tag, token_tag, key_tag, enc_tag in (
                ("remote", "url", "token", "key", "encidx"),
                ("remote_thumb", "thumburl", "thumburltoken", "thumbkey", "thumbencidx")):
            variant = _remote_image(_child(image, url_tag))
            if variant:
                variant["md5"] = hint["md5" if field == "remote" else "thumb_md5"]
                if tag == "imageinfo":
                    for field_name, tag_name in (("token", token_tag), ("key", key_tag), ("enc_idx", enc_tag)):
                        variant[field_name] = _text(image, tag_name) or variant[field_name]
                hint[field] = variant
        if not any(hint.values()):
            labels.append(_ATTACHMENTS[tag])
            continue
        if private_hints is not None:
            private_hints[(comment_index, len(media))] = hint
        media.append({"kind": "image", "label": "表情"} if tag == "emojiinfo" else {"kind": "image"})
    return labels, media


def _media(obj):
    result = []
    hashes = []
    finder = _child(obj, "finderfeed")
    music = _text(obj, "type") == "42" or _child(obj, "musicshareitem") is not None
    media_list = _child(finder if finder is not None else obj, "medialist")
    if media_list is None:
        return result, hashes
    for item in media_list:
        if _name(item.tag) != "media":
            continue
        kind = _text(item, "type")
        url = _text(item, "url").lower()
        if finder is not None or kind in {"6", "15"} or _text(obj, "type") == "15" or ".mp4" in url or "snsvideodownload" in url:
            media_kind = "video"
        elif music or kind == "2" or (not kind and (_text(item, "url", "thumb") or _child(item, "size") is not None)):
            media_kind = "image"
        else:
            continue
        result.append({"kind": media_kind})
        # A song's main URL points to the audio file. A Finder feed's main
        # URL is a video stream. Neither identifies a downloadable cover.
        source = None
        digest = ""
        if not music and finder is None:
            source = _child(item, "url")
            attrs = {_name(key): value for key, value in source.attrib.items()} if source is not None else {}
            digest = _digest(attrs.get("videomd5") if media_kind == "video" else "",
                             attrs.get("md5"), _text(item, "md5"))
        thumb = _child(item, "thumb")
        if finder is not None:
            thumb = _child(item, "coverurl" if _text(item, "coverurl") else "thumburl")
        elif music and not _text(item, "thumb"):
            thumb = _child(item, "songalbumurl")
        thumb_digest = _digest(thumb.get("md5") if thumb is not None else "", _text(item, "thumbmd5"))
        hint = {"md5": digest, "thumb_md5": thumb_digest if thumb_digest != digest else ""}
        thumbnail = _remote_image(thumb)
        if thumbnail:
            hint["remote_thumb"] = thumbnail
        if media_kind == "image" and source is not None:
            original = _remote_image(source)
            if original:
                hint["remote"] = original
        hashes.append(hint)
    return result, hashes


def parse_moment_with_media(tid: str, content: str | bytes, *, author: str,
                            names: MomentContactNames | None = None,
                            comment_media_hints: dict | None = None) -> tuple[dict, list[dict]]:
    """Return the public post and its ordered, server-only media lookup metadata."""
    carriers = _document(content)
    timeline = _timeline(carriers)
    if timeline is None:
        raise ValueError("不支持的朋友圈记录结构")
    owner = _text(timeline, "username")
    if owner and owner != author:
        raise ValueError("朋友圈记录作者与所选账号不一致")
    body = _text(timeline, "contentdesc")
    created_at = _unix_seconds(_text(timeline, "createtime"))
    location_node = _child(timeline, "location")
    location = ""
    if location_node is not None:
        attributes = {_name(key): value for key, value in location_node.attrib.items()}
        for key in ("poiname", "label", "poiaddress", "city"):
            location = (attributes.get(key) or _text(location_node, key)).strip()
            if location:
                break
    obj = _child(timeline, "contentobject")
    media, hashes = _media(obj)
    link = _link(timeline, obj)
    if not body and not media and not link:
        raise ValueError("无法识别这条朋友圈的内容")
    likes, comments, status_known, gaps = _interactions(carriers, names, comment_media_hints)
    post = {"id": str(tid), "created_at": created_at, "text": body, "location": location,
            "media": media, "likes": likes, "comments": comments}
    if status_known:
        post["interactions_available"] = not gaps
    if gaps:
        post["interaction_gaps"] = gaps
    if link:
        post["link"] = link
    if names is not None:
        names.remember(author, "", post, "author_display")
    return post, hashes


def parse_moment(tid: str, content: str | bytes, *, author: str) -> dict:
    post, _ = parse_moment_with_media(tid, content, author=author)
    return post
