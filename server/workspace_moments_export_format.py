"""Write the account's published Moments as monthly Markdown or a virtualized HTML archive."""

import re
from contextlib import ExitStack, closing
from datetime import date, datetime
from html import escape
from pathlib import Path
from time import monotonic
from urllib.parse import urlsplit

from .chat_transcript import BEIJING
from .text_emojis import format_text_emoji_html
from .workspace_moments_assets import MomentAssets, write_moments_resources
from .wechat_cdn_cache import _HOSTS, _safe_url
from .workspace_export_navigation import render_date_navigation
from .workspace_export_pages import HTML_PAGE_BYTE_LIMIT, inert_json
from .workspace_export_preview import IMAGE_PREVIEW_HTML
from .workspace_moments_contacts import MOMENT_AVATAR_HOSTS, moment_export_avatar_url
from .workspace_moments_export_data import iter_export_moments


MOMENTS_PAGE_NAME_RE = re.compile(r"moments-(?:[0-9]{4}|unknown)-[0-9]{3,}\.html", re.ASCII)
_BODY_TOKEN = re.compile(r'https?://[^\s<>"“”，。！？、；（）【】]+|#[\w]+#?')
_LINK_NAMES = {"article": "公众号文章", "channel": "视频号", "music": "音乐",
               "video_link": "视频分享", "link": "网页分享"}


def _stamp(value):
    return datetime.fromtimestamp(value, BEIJING) if value else None


def _web_url(value):
    if not value or re.search(r"[\\\s\x00-\x1f\x7f]", value):
        return ""
    try:
        parts = urlsplit(value)
        if parts.scheme in {"https", "http"} and parts.hostname and not (parts.username or parts.password):
            return value
    except ValueError:
        pass
    return ""


def _picture_url(value):
    parts = _safe_url(value, upgrade=True)
    return parts.geturl() if parts else ""


def _linked_text(text, emoji):
    parts, start = [], 0
    for match in _BODY_TOKEN.finditer(text):
        value = match[0].rstrip(".,!?;:")
        parts.append(format_text_emoji_html(text[start:match.start()], emoji))
        if value.startswith("#"):
            parts.append(f'<span class="topic">{escape(value)}</span>')
        elif _web_url(value):
            parts.append(f'<a href="{escape(value)}" target="_blank" rel="noopener noreferrer">{escape(value)}</a>')
        else:
            parts.append(escape(value))
        start = match.start() + len(value)
    parts.append(format_text_emoji_html(text[start:], emoji))
    return "".join(parts)


def _avatar(name, url, kind):
    src = moment_export_avatar_url(url)
    if src:
        return (f'<span class="avatar {kind}" aria-hidden="true">{escape(name[:1])}'
                f'<img loading="lazy" src="{escape(src)}" alt=""></span>')
    return f'<span class="avatar {kind}" aria-hidden="true">{escape(name[:1])}</span>'


def _image_tag(cached, original, thumbnail, label):
    src = cached or original or thumbnail
    if not src:
        return ""
    cdn = f' data-cdn="{escape(original)}"' if cached and original else ""
    fallback = f' data-thumbnail="{escape(thumbnail)}"' if thumbnail and thumbnail not in (src, original) else ""
    return f'<img loading="lazy" src="{escape(src)}" alt="{escape(label)}" data-moment-picture{cdn}{fallback}>'


def _source_link(url):
    return (f'<a class="media-source-link" href="{escape(url)}" target="_blank" '
            'rel="noopener noreferrer">查看 CDN 原图</a>') if url else ""


def _media(item, *, channel=False):
    video = item["kind"] == "video" or channel
    label = item.get("label") or ("视频" if video else "图片")
    src = _picture_url(item.get("poster_url") if video else item.get("url"))
    if channel and not src and item["kind"] == "image":
        src = _picture_url(item.get("url"))
    thumbnail = _picture_url(item.get("thumbnail_url"))
    if item.get("_media_unavailable"):
        return (f'<span class="missing-tile media-unavailable">{escape(label)}未收录'
                f'{_source_link(src or thumbnail)}</span>')
    picture = _image_tag(item.get("archive_image"), src, thumbnail, label)
    if not picture:
        return f'<span class="missing-tile">{escape(label)}未记录可用的图片地址</span>'
    if video:
        return picture + '<span class="poster-play" aria-label="视频封面"></span>'
    return f'<button class="photo media-preview" type="button" aria-haspopup="dialog" aria-label="放大{escape(label)}">{picture}</button>'


def _share(link, media):
    title = escape(link.get("title") or _LINK_NAMES.get(link.get("kind"), "分享"))
    cover = '<span aria-hidden="true">▤</span>'
    missing_url = ""
    for item in media:
        thumbnail = _picture_url(item.get("thumbnail_url"))
        src = _picture_url(item.get("url") or item.get("poster_url"))
        if item.get("_media_unavailable"):
            missing_url = missing_url or src or thumbnail
            continue
        picture = _image_tag(item.get("archive_image"), src, thumbnail, "")
        if picture:
            cover = picture
            missing_url = ""
            break
    play = '<span class="cover-play" aria-hidden="true"></span>' if link.get("kind") == "video_link" else ""
    body = f'<span class="article-cover">{cover}{play}</span><span class="share-title">{title}</span>'
    url = _web_url(link.get("url"))
    if url:
        return f'<a class="shared article-share" href="{escape(url)}" target="_blank" rel="noopener noreferrer">{body}</a>' + _source_link(missing_url)
    return f'<div class="shared article-share">{body}</div>' + _source_link(missing_url)


def _source(link):
    kind = {"article": "公众号", "channel": "视频号"}.get(link.get("kind"))
    return " · ".join(filter(None, (kind, link.get("source"))))


def _gaps(post):
    gaps = post.get("interaction_gaps", {})
    if gaps.get("likes"):
        yield f"有 {gaps['likes']} 个赞缺少本地明细"
    if gaps.get("comments"):
        yield f"有 {gaps['comments']} 条评论缺少本地明细"


def _moment_html(post, owner, stamp, emoji):
    author = post.get("author_display") or owner
    media = post["media"]
    link = post.get("link", {})
    parts = ['<article class="moment-card">', _avatar(author, post.get("avatar_url"), "author-avatar"),
             f'<div class="post-body"><header class="byline"><strong>{escape(author)}</strong></header>']
    if post["text"]:
        parts.append(f'<p class="moment-text">{_linked_text(post["text"], emoji)}</p>')
    channel = link.get("kind") == "channel"
    if link and not channel:
        parts.append(_share(link, media))
    elif media:
        layout = " single" if len(media) == 1 else " pairs" if len(media) in {2, 4} else ""
        parts.append(f'<div class="media-grid{layout}">')
        for item in media:
            tile = " video-tile" if item["kind"] == "video" or channel else ""
            parts.append(f'<div class="media-tile{tile}">{_media(item, channel=channel)}</div>')
        parts.append("</div>")
    elif channel:
        parts.append(f'<p>{escape(link.get("title") or "视频号")}</p>')
    if post.get("location"):
        parts.append(f'<div class="location">{escape(post["location"])}</div>')
    timestamp = stamp.strftime("%Y年%m月%d日 %H:%M") if stamp else "发布时间未知"
    parts.append(f'<div class="post-meta"><time>{timestamp}</time><span class="share-source">{escape(_source(link))}</span></div>')
    if post["likes"] or post["comments"]:
        parts.append('<section class="interactions" aria-label="点赞与评论">')
        if post["likes"]:
            parts.append(f'<div class="likes"><img class="interaction-icon" src="resource/heart.svg" width="16" height="16" alt="点赞"><span class="like-names">{escape("、".join(post["likes"]))}</span></div>')
        if post["comments"]:
            parts.append('<div class="comment-section"><img class="interaction-icon" src="resource/comment.svg" width="16" height="16" alt="评论"><ul class="comments">')
            for comment in post["comments"]:
                name = comment.get("author") or "名称未知"
                parts.append("<li>" + _avatar(name, comment.get("avatar_url"), "comment-avatar"))
                parts.append(f'<div class="comment-body"><div class="comment-header"><strong>{escape(name)}</strong>')
                when = _stamp(comment.get("created_at"))
                if when:
                    parts.append(f'<time>{when:%Y年%m月%d日 %H:%M}</time>')
                parts.append("</div>")
                reply = comment.get("reply_to")
                text = format_text_emoji_html(comment.get("text", ""), emoji)
                if reply:
                    text = f'回复 <span class="reply-to">{escape(reply)}</span>：' + text
                if text:
                    parts.append(f'<p class="comment-text">{text}</p>')
                if comment.get("media"):
                    parts.append('<div class="comment-media">' + "".join(_media(m) for m in comment["media"]) + "</div>")
                parts.append("</div></li>")
            parts.append("</ul></div>")
        parts.append("</section>")
    parts.extend(f'<p class="muted">{gap}</p>' for gap in _gaps(post))
    parts.append("</div></article>")
    return "".join(parts)


def _md_text(value):
    # Literal user text must not introduce month headings, links, images or raw HTML.
    value = value.replace("<", "&lt;").replace(">", "&gt;")
    value = re.sub(r"\[(?=[^\]\n]*\](?:\(|\[))", r"\\[", value)
    return re.sub(r"^(\s{0,3})([#=+\-|]|\d+[.)](?=\s))", r"\1\\\2", value, flags=re.M)


def _markdown_post(post, owner, stamp):
    title = stamp.strftime("%Y-%m-%d %H:%M") if stamp else "发布时间未知"
    lines = [f'## {title} · {_md_text(post.get("author_display") or owner)}', ""]
    if post["text"]:
        lines += [_md_text(post["text"]), ""]
    link = post.get("link", {})
    if link:
        lines.append(f'[{_LINK_NAMES.get(link.get("kind"), "分享")}] {_md_text(link.get("title", ""))}')
        if link.get("source"):
            lines.append("来源：" + _md_text(link["source"]))
        if url := _web_url(link.get("url")):
            lines.append(url)
    else:
        for item in post["media"]:
            lines.append("[视频]" if item["kind"] == "video" else "[图片]")
    if post.get("location"):
        lines.append("地点：" + _md_text(post["location"]))
    if post["likes"]:
        lines.append("点赞：" + _md_text("、".join(post["likes"])))
    if post["comments"]:
        lines.extend(["", "评论"])
        for comment in post["comments"]:
            name = _md_text(comment.get("author") or "名称未知")
            when = _stamp(comment.get("created_at"))
            reply = "回复 " + _md_text(comment["reply_to"]) + "：" if comment.get("reply_to") else ""
            content = _md_text(comment.get("text", ""))
            labels = " ".join("[" + m.get("label", "图片") + "]" for m in comment.get("media", ()))
            caption = " ".join(filter(None, (content, labels))).replace("\n", "\n  ")
            lines.append(f'- {name}{" · " + when.strftime("%Y-%m-%d %H:%M") if when else ""}：{reply}{caption}')
    lines.extend(_gaps(post))
    return "\n".join(lines).rstrip() + "\n\n"


def _html_start(stream, title, *, timeline):
    images = " ".join("https://" + host for host in sorted(_HOSTS | MOMENT_AVATAR_HOSTS))
    policy = (f"default-src 'none'; img-src 'self' {images}; script-src 'self'; "
              "style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'")
    stream.write('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
                 '<meta name="viewport" content="width=device-width,initial-scale=1">'
                 '<meta name="referrer" content="no-referrer">'
                 f'<meta http-equiv="Content-Security-Policy" content="{policy}">'
                 f'<title>{escape(title)}</title>')
    if timeline:
        stream.write('<link rel="stylesheet" href="resource/timeline.css"><link rel="stylesheet" href="resource/reader.css">')
    else:
        stream.write('<link rel="stylesheet" href="resource/catalog.css">')
    stream.write('</head><body>')


def _months_navigation(days):
    # The writer receives newest first. Each link targets the month's first visible post,
    # including months whose latest post was published before month-end.
    groups = {}
    for day in days:
        year, month, _ = day.split("-")
        groups.setdefault(year, {}).setdefault(month, day)
    if not groups:
        return ""
    pieces = ['<aside class="month-rail" id="month-menu">'
              '<p class="month-heading">月份目录</p><nav aria-label="按月份浏览">']
    for year, months in groups.items():
        pieces.append(f'<section><h2>{year} 年</h2><ul>')
        for month, day in months.items():
            label = f"{int(month)} 月"
            pieces.append(f'<li><a href="#day-{day}" data-index="{days[day]}" '
                          f'aria-label="{year} 年 {label}">{label}</a></li>')
        pieces.append("</ul></section>")
    pieces.append("</nav></aside>")
    return "".join(pieces)


class _TimelineFile:
    """Stream the entries array for one reader, retaining only a first-row index per day."""

    def __init__(self, stream, title, scope, *, complete=False):
        self.stream = stream
        self.scope = scope
        self.complete = complete
        self.days = {}
        self.count = 0
        self.byte_size = 2
        _html_start(stream, title, timeline=True)
        stream.write('<header class="chat-title"><div class="reader-bar"><div class="reader-heading">'
                     f'<h1 title="{escape(title)}">{escape(title)}</h1><p title="{escape(scope)}">{escape(scope)}</p></div>'
                     '<nav class="reader-links" aria-label="阅读导航">')
        stream.write('<a href="index.html">年份目录</a>')
        if not complete:
            stream.write('<a href="total.html">查看全部动态</a>')
        action_label = "日期与搜索" if complete else "跳转日期"
        stream.write(f'<details id="reader-actions"><summary>{action_label}</summary><div class="reader-tools">'
                     + render_date_navigation())
        if complete:
            stream.write('<form id="export-search" role="search"><label for="reader-query">全文搜索</label>'
                         '<input id="reader-query" type="search" name="query" aria-label="查找全部动态" '
                         'placeholder="正文、姓名或评论" required><button>查找下一个</button>'
                         '<output aria-live="polite"></output></form>')
        stream.write('</div></details></nav></div></header><div class="reader-layout"><main id="chat-virtual" '
                     'data-calendar="nearest" aria-label="朋友圈动态"></main>'
                     '<noscript>启用 JavaScript 后可浏览动态。</noscript>' + IMAGE_PREVIEW_HTML
                     + '<script type="application/json" id="chat-export-config">{"visibleMessages":500}</script>'
                     '<script type="application/json" id="chat-page-data">{"rows":[')

    def append(self, encoded, size, day):
        if day:
            self.days.setdefault(day, self.count)
        if self.count:
            self.stream.write(",")
        self.stream.write(encoded)
        self.byte_size += size + bool(self.count)
        self.count += 1

    def finish(self, previous="", following=""):
        self.stream.write('],"days":' + inert_json(sorted(self.days.items())) + "}</script>")
        if self.complete:
            self.stream.write(_months_navigation(self.days))
        self.stream.write('</div>')
        if previous or following:
            self.stream.write('<nav class="page-links" aria-label="翻页">')
            for name, label in [(previous, "上一页"), (following, "下一页")]:
                if name:
                    self.stream.write(f'<a href="{escape(name)}">{label}</a>')
            self.stream.write("</nav>")
        if self.count:
            self.stream.write(f'<footer class="reader-end">共 {self.count:,} 条动态</footer>')
        else:
            self.stream.write('<p class="reader-empty">所选范围没有动态。</p>')
        # Register image fallbacks before mounting rows, including cached failed loads.
        for name in ("media", "timeline", "navigation"):
            self.stream.write(f'<script src="resource/{name}.js"></script>')
        self.stream.write("</body></html>\n")


def _catalog_dates(span):
    if span == "日期未知":
        return span
    labels = []
    for value in span.split(" 至 "):
        day = date.fromisoformat(value)
        labels.append(f'<time datetime="{value}">{day.month} 月 {day.day} 日</time>')
    return '<span class="date-dash"> 至 </span>'.join(labels)


def _catalog(folder, title, scope, pages, count):
    volumes = {}
    for year, number, name, page_count, span in pages:
        volumes.setdefault(year, []).append((number, name, page_count, span))
    annual_counts = [(year, sum(part[2] for part in parts)) for year, parts in reversed(volumes.items())
                     if year != "unknown"]
    with (folder / "index.html").open("x", encoding="utf-8", newline="\n") as stream:
        _html_start(stream, title, timeline=False)
        stream.write('<main class="catalog"><header class="catalog-cover"><div class="cover-heading">'
                     f'<p>{escape(scope)}</p><h1>{escape(title)}</h1>'
                     '<a class="catalog-open" href="total.html">查看全部动态</a></div>'
                     f'<div class="cover-stats"><p><strong>{count:,}</strong> 条动态</p>')
        if len(annual_counts) > 1:
            peak = max(n for _, n in annual_counts)
            stream.write('<figure><figcaption>年度分布</figcaption>'
                         f'<div class="year-chart" style="--years:{len(annual_counts)}" aria-hidden="true">')
            for year, n in annual_counts:
                stream.write(f'<i style="height:{100 * n / peak:.2f}%" title="{year} 年 · {n:,} 条动态"></i>')
            stream.write('</div><div class="chart-axis" aria-hidden="true">'
                         f'<span>{annual_counts[0][0]}</span><span>{annual_counts[-1][0]}</span></div></figure>')
        stream.write('</div></header>')
        if volumes:
            stream.write('<div class="catalog-caption"><p>年份目录</p>'
                         f'<span>{len(pages)} 个分卷</span></div><div class="catalog-timeline">')
            for year, parts in volumes.items():
                label = "发布时间未知" if year == "unknown" else year + " 年"
                year_html = label if year == "unknown" else year + '<small> 年</small>'
                stream.write(f'<section class="catalog-year"><h2>{year_html}</h2><ul>')
                for number, name, page_count, span in parts:
                    volume = f'第 {number} 卷' if len(parts) > 1 else ''
                    stream.write('<li class="catalog-entry"><div class="entry-period">')
                    if volume:
                        stream.write(f'<span class="volume-number">{volume}</span>')
                    stream.write(f'<span class="entry-dates">{_catalog_dates(span)}</span></div>'
                                 f'<span class="entry-count">{page_count:,} 条动态</span>'
                                 f'<a class="entry-open" href="{escape(name)}" '
                                 f'aria-label="阅读{label}{volume}">阅读</a></li>')
                stream.write('</ul></section>')
            stream.write('</div>')
        else:
            stream.write('<p class="catalog-empty">所选范围没有动态。</p>')
        stream.write("</main></body></html>\n")


def _write_html(folder, owner, scope, posts, notify, check, *, byte_limit, stamp_for_post, local_data):
    title = f"{owner}的朋友圈"
    write_moments_resources(folder)
    assets = MomentAssets(folder, local_data, check)
    catalog = []
    part = None
    year = None
    number = 0
    filename = ""
    missing = 0
    last_progress = monotonic()

    def close_part(following=""):
        previous = catalog[-1][2] if catalog else ""
        part.finish(previous, following)
        days = list(part.days)
        span = "日期未知" if not days else days[0] if len(days) == 1 else f"{days[-1]} 至 {days[0]}"
        catalog.append((year, number, filename, part.count, span))
        part_files.close()

    with (folder / "total.html").open("x", encoding="utf-8", newline="\n") as full, ExitStack() as part_files:
        total = _TimelineFile(full, title, scope, complete=True)
        for post in posts:
            check()
            stamp = stamp_for_post(post["created_at"])
            day = stamp.date().isoformat() if stamp else None
            next_year = day[:4] if day else "unknown"
            attachments = assets.prepare(post)
            row = inert_json(_moment_html(post, owner, stamp, assets.emoji))
            size = len(row.encode("utf-8"))
            if part is None or year != next_year or part.byte_size + 1 + size > byte_limit:
                next_number = number + 1 if year == next_year else 1
                next_filename = f"moments-{next_year}-{next_number:03}.html"
                if part:
                    close_part(next_filename)
                year, number, filename = next_year, next_number, next_filename
                stream = part_files.enter_context((folder / filename).open("x", encoding="utf-8", newline="\n"))
                part = _TimelineFile(stream, title, scope)
            part.append(row, size, day)
            total.append(row, size, day)
            missing += sum(1 for item in attachments if not item.get("archive_image"))
            if monotonic() - last_progress >= 1:
                notify(total.count, missing)
                last_progress = monotonic()
        if part:
            close_part()
        total.finish()
    check()
    _catalog(folder, title, scope, catalog, total.count)
    return total.count, missing


def write_moments_export(source, request, bounds, folder, *, title, on_total, notify, check_account, cancellation,
                         on_first_day=None, local_data=None, on_image_progress=None):
    start, end, scope = bounds
    last_check = monotonic()
    first_stamp = None

    def record_stamp(value):
        nonlocal first_stamp
        stamp = _stamp(value)
        if stamp and (first_stamp is None or stamp < first_stamp):
            first_stamp = stamp
        return stamp

    stamp_for_post = record_stamp if on_first_day is not None else _stamp

    def check():
        nonlocal last_check
        if cancellation:
            cancellation.check()
        if monotonic() - last_check >= 0.5:
            check_account()
            last_check = monotonic()

    check_account()
    posts = iter_export_moments(source, start_seconds=start, end_seconds=end, include_undated=request.range == "all",
                                format=request.format, check_cancel=check, on_total=on_total, local_data=local_data,
                                download_media=request.format == "html" and local_data is not None,
                                on_image_progress=on_image_progress)
    with closing(posts):
        if request.format == "html":
            count, missing = _write_html(folder, title, scope, posts, notify, check, byte_limit=HTML_PAGE_BYTE_LIMIT,
                                         stamp_for_post=stamp_for_post, local_data=local_data)
        else:
            count = missing = 0
            previous_month = None
            last_progress = monotonic()
            with (folder / "moments.md").open("x", encoding="utf-8", newline="\n") as stream:
                for post in posts:
                    check()
                    stamp = stamp_for_post(post["created_at"])
                    month = stamp.strftime("%Y-%m") if stamp else "发布时间未知"
                    if month != previous_month:
                        stream.write(f"# {month}\n\n")
                        previous_month = month
                    stream.write(_markdown_post(post, title, stamp))
                    count += 1
                    if monotonic() - last_progress >= 1:
                        notify(count, 0)
                        last_progress = monotonic()
                if not count:
                    stream.write("所选范围没有动态。\n")
    check()
    check_account()
    if on_first_day is not None:
        on_first_day(first_stamp.date() if first_stamp else None)
    notify(count, missing)
    return count, missing
