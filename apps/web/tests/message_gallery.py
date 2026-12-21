"""Synthetic history responses for reviewing the production message renderer."""

from copy import deepcopy


GALLERY_PATH = "/message-gallery"

PICTURE = "/api/__fixtures__/picture.svg"
THUMBNAIL = "/api/__fixtures__/thumbnail.svg"
AVATAR_A = "/api/__fixtures__/avatar-a.svg"
AVATAR_B = "/api/__fixtures__/avatar-b.svg"
EMOJI = "/api/__fixtures__/emoji.gif"
MISSING_EMOJI = "/api/__fixtures__/missing.gif"
MINI_COVER = "/api/reader/recent/mini-program-cover?message_id=gallery_cover"
MISSING_MINI_COVER = "/api/reader/recent/mini-program-cover?message_id=gallery_missing_cover"
LINK_EXAMPLE = "/__test__/link-example?source=message-gallery&sample=web-preview"


def sample(type_code, *, kind="other", text="", **fields):
    return {"kind": kind, "type_code": type_code, "text": text, **fields}


def app(subtype, **fields):
    return sample((subtype << 32) | 49, **fields)


def quote(sender, text):
    return {"sender": sender, "text": text}


def forwarded(text, *, sender, time, quotes=(), **fields):
    return {"text": text, "sender": sender, "time": time, "quotes": list(quotes), **fields}


def image(status, url=None):
    resource = {"status": status}
    if url is not None:
        resource["url"] = url
    return sample(3, image=resource)


def emoji(label, url):
    return sample(47, kind="emoji", message_label=label, emoji={"label": label, "url": url})


def web_link(subtype, title, description, *, cover=""):
    return app(subtype, kind="link", link={
        "url": LINK_EXAMPLE, "title": title, "description": description, "source": "验收示例", "cover": cover,
    })


def mini_program(subtype, name, title, cover_url):
    return app(subtype, kind="mini_program", text=title, message_label="小程序",
               mini_program={"name": name, "title": title, "cover_url": cover_url})


def red_packet(text, *, outgoing=False):
    return app(2001, kind="red_packet", text=text, message_label="微信红包", direction="out" if outgoing else "in")


# Records contain the same normalized kinds, raw type numbers and labels as
# the history API. The gallery uses these fixtures directly in ChatHistory.
CATEGORIES = (
    ("text", "文字与 @", [
        sample(1, kind="text", text="明天一起核对项目清单。"),
        sample(1, kind="text", text="@测试员甲 我已更新清单。\n请看第二页。", direction="out",
               mentioned_user_ids=["fixture_gallery_reader_a"]),
        sample(1, kind="text"),
    ]),
    ("images", "图片 · 原图与预览", [
        image("original", PICTURE),
        image("preview", PICTURE),
        image("thumbnail", THUMBNAIL),
    ]),
    ("image_status", "图片 · 缺失与格式提示", [
        image("missing"),
        image("locked"),
        image("unsupported"),
    ]),
    ("emoji", "表情 · 自定义与商店", [
        emoji("自定义表情", EMOJI),
        emoji("摊手", EMOJI),
        emoji("商店表情", MISSING_EMOJI),
    ]),
    ("voice", "语音", [
        sample(34, kind="voice", message_label="语音消息:7.5秒"),
    ]),
    ("video", "视频", [
        sample(43, kind="video", message_label="视频: 00:12",
               video_card={"duration": "00:12", "cover_url": "/api/reader/recent/video-cover?message_id=gallery_video"}),
        app(53, text="会议片段（测试）", message_label="视频"),
    ]),
    ("links", "网页链接", [
        web_link(4, "会议议程（有封面）", "打开本机验收示例。", cover=PICTURE),
        web_link(5, "会议议程（无封面）", "只有标题、摘要和来源的卡片。"),
        app(5, text="会议议程（地址不可用）", message_label="网页链接"),
    ]),
    ("files", "文件", [
        app(6, file_name="项目会议纪要（测试版）.pdf"),
    ]),
    ("quotes", "引用与嵌套引用", [
        app(57, kind="quote", text="这项我来核对。", quotes=[
            quote("测试员甲", "周五提交第一版。"),
        ]),
        app(57, kind="quote", text="我也看到了，稍后补充。", quotes=[
            quote("测试员乙", "已经更新到共享文档。"),
            quote("测试员甲", "清单放在第二页。"),
            quote("", "[图片]"),
        ]),
        app(57, kind="quote", text="原消息已经无法查看。", quotes=[]),
    ]),
    ("forwards", "合并转发", [
        app(19, text="测试员的聊天记录", message_label="合并转发的聊天记录", forwarded=[
            forwarded("午后确认会议室。", sender="测试员甲", time="08:30"),
            forwarded("[文件] 议程.pdf", sender="测试员乙", time="08:31"),
        ]),
        app(19, text="含嵌套和引用的聊天记录", message_label="合并转发的聊天记录", forwarded=[
            forwarded("筹备组的聊天记录", sender="测试员乙", time="08:32", kind="record", forwarded=[
                forwarded("看这份旧清单。", sender="测试员甲", time="08:25",
                          quotes=[quote("测试员乙", "去年的准备流程在第一页。")]),
            ]),
        ]),
    ]),
    ("mini_programs", "小程序 · 封面与占位", [
        mini_program(33, "腾讯文档", "测试小组任务表", MINI_COVER),
        mini_program(36, "验收日历", "本周计划（无可用封面）", MISSING_MINI_COVER),
    ]),
    ("red_packets", "微信红包", [
        red_packet("祝大家周末愉快"),
        red_packet("开工顺利", outgoing=True),
        red_packet(""),
    ]),
    ("notices", "系统通知、撤回和拍一拍", [
        sample(10000, text="测试员甲邀请测试员乙加入群聊。", message_label="系统消息", is_system_notice=True),
        sample(10002, text="测试员乙撤回了一条消息。", message_label="系统消息", is_system_notice=True),
        app(62, text='"测试员甲" 拍了拍 "测试员乙"', message_label="拍一拍", is_system_notice=True),
    ]),
    ("channels", "视频号卡片与名片", [
        app(51, kind="channel_post", text="本地验收短片", message_label="视频号卡片",
            channel_post={"title": "本地验收短片", "author": "测试视频号",
                          "cover_url": PICTURE, "thumbnail_url": THUMBNAIL}),
        app(50, kind="contact_card", text="项目演示号 · 图文分享与项目演示", message_label="视频号名片",
            profile_card={"name": "项目演示号", "subtitle": "图文分享与项目演示", "avatar_url": AVATAR_A}),
    ]),
    ("legacy_apps", "应用内文字与旧版表情", [
        app(1, text="来自应用消息的文字。", message_label=""),
        app(8, message_label="自定义表情"),
    ]),
    ("contact", "服务号与联系人名片", [
        sample(42, kind="contact_card", text="测试服务号", message_label="服务号名片",
               profile_card={"name": "测试服务号", "avatar_url": AVATAR_A}),
        sample(66, kind="contact_card", text="测试联系人", message_label="个人名片",
               profile_card={"name": "测试联系人", "avatar_url": AVATAR_B}),
    ]),
    ("location", "位置", [
        sample(48, kind="location", text="春溪图书馆\n示例市学苑路 18 号春溪公园东门", message_label="位置",
               direction="out", location_card={"name": "春溪图书馆", "address": "示例市学苑路 18 号春溪公园东门",
                                               "map_url": "/api/reader/recent/location-map?message_id=gallery_map"}),
    ]),
    ("other", "通话、转账和未知类型", [
        sample(50, kind="call", text="通话时长 00:12", message_label="视频通话"),
        app(2000, kind="transfer", text="¥18.00\n周末读书会", message_label="转账", direction="out",
            transfer_card={"title": "向测试员甲转账", "amount": "¥18.00", "note": "周末读书会"}),
        sample(9999),
    ]),
    ("app_shares", "音乐、群公告与礼物", [
        app(3, text="晴日来信\n岸边乐队", message_label="音乐", direction="out",
            music_card={"title": "晴日来信", "artist": "岸边乐队", "source": "QQ音乐",
                        "cover_url": "/api/__fixtures__/album-cover.png"}),
        app(87, text="请在周五前确认清单。", message_label="群公告"),
        app(115, text="礼物抽奖\n一起来抽奖", message_label="微信礼物", direction="out",
            gift_card={"title": "礼物抽奖", "description": "一起来抽奖"}),
    ]),
    ("official_card", "公众号名片", [
        sample(42, kind="contact_card", text="测试公众号", message_label="公众号名片",
               profile_card={"name": "测试公众号", "avatar_url": AVATAR_B}),
    ]),
    ("location_share", "位置共享", [
        sample(-1879048186, kind="location_share", text="我发起了位置共享", message_label="位置共享",
               direction="out"),
        sample(10000, kind="location_share", text="位置共享已经结束", message_label="系统消息",
               is_system_notice=True),
    ]),
    # Append new examples here to preserve message IDs already used in review.
    ("video", "视频", [
        sample(43, kind="video", message_label="视频: 01:05",
               video_card={"duration": "01:05", "cover_url": "/api/reader/recent/video-cover?message_id=gallery_missing_video"}),
    ]),
    ("group_join", "入群通知与参与人名单", [
        sample(10000, text="测试员甲邀请你加入了群聊，群聊参与人还有：测试员乙、测试员丙、测试员丁。",
               message_label="系统消息", is_system_notice=True),
        sample(570425393, text="测试员甲邀请测试员乙、测试员丙加入了群聊。",
               message_label="系统消息", is_system_notice=True),
    ]),
)


def gallery_sections(account, base_ms):
    """Keep each synthetic message's original ID and timestamp across renders."""
    sections = {}
    number = 0
    for slug, title, samples in CATEGORIES:
        section = sections.setdefault(slug, {"id": slug, "title": title, "messages": []})
        for fixture in samples:
            number += 1
            row = deepcopy(fixture)
            direction = row.get("direction", "in")
            system = row.get("is_system_notice", False)
            suffix = "a" if number % 2 else "b"
            if system:
                sender = {"username": None, "display_name": None}
            elif direction == "out":
                sender = {"username": account, "display_name": "本机测试账号"}
            else:
                sender = {
                    "username": f"fixture_gallery_reader_{suffix}",
                    "display_name": "测试员甲" if suffix == "a" else "测试员乙",
                }
            row.update(messageId=f"{account}:gallery:{number}", timestampMs=base_ms - number * 60_000,
                       direction=direction, sender=sender, is_system_notice=system)
            section["messages"].append(row)
    return list(sections.values())
