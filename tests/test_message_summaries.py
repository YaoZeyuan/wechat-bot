"""Structured message projection and TXT export using synthetic rows."""

import unittest
from unittest.mock import Mock

import zstandard

from server.chat_transcript import format_transcript
from server.sqlcipher_reader import LOCATION_SHARE_TYPE, MAX_XML_SIZE, SqlCipherReader


class MessageSummaryTests(unittest.TestCase):
    def setUp(self):
        self.reader = object.__new__(SqlCipherReader)
        self.reader.account = "fixture-self"
        self.source = Mock()
        self.source.conversation_details.return_value = {}

    def project(self, type_code, content):
        return self.reader.message({
            "local_id": 1, "local_type": type_code, "create_time": 1_796_083_200,
            "user_name": "fixture-user", "message_content": content, "message_source": None,
        }, "message_0")

    def check_summary(self, type_code, content, expected):
        message = self.project(type_code, content)
        self.assertEqual((message["kind"], message["message_label"], message["text"]), expected)
        self.assertIsNone(message["link"])
        self.assertIsNone(message["file_name"])
        self.assertEqual(message["type_code"], type_code)
        self.assertFalse(message["is_system_notice"])
        transcript = format_transcript(self.source, "fixture@chatroom", [message], "合成测试消息")
        formatted = f"[{expected[1]}]" + (f" {expected[2]}" if expected[2] else "")
        self.assertIn(formatted + "\n", transcript)
        self.assertNotIn("<msg", transcript)
        return message

    def test_voice_duration_uses_milliseconds_in_text_and_compressed_xml(self):
        for value, label in (("7500", "7.5"), ("2000", "2"), ("500", "0.5"), ("2800.2", "2.8")):
            with self.subTest(value=value):
                raw = f'fixture-user:\n<msg><voicemsg voicelength="{value}"/></msg>'
                for content in (raw, raw.encode(), zstandard.ZstdCompressor().compress(raw.encode())):
                    self.check_summary(34, content, ("voice", f"语音消息:{label}秒", ""))
        self.check_summary(34, '\ufeff<voicemsg voicelength="7500"/>'.encode(),
                           ("voice", "语音消息:7.5秒", ""))

    def test_invalid_missing_and_oversized_voice_metadata_fall_back_to_typed_summary(self):
        oversize = '<msg><voicemsg voicelength="7500"/><!--' + ("x" * MAX_XML_SIZE) + "--></msg>"
        for raw in (
            '<msg><voicemsg length="7500"/></msg>',
            '<msg><voicemsg voicelength="0"/></msg>',
            '<msg><voicemsg voicelength="-7500"/></msg>',
            '<msg><voicemsg voicelength="7s"/></msg>',
            '<msg><voicemsg voicelength="7500">',
            zstandard.ZstdCompressor().compress(oversize.encode()),
            zstandard.ZstdCompressor(write_content_size=False).compress(oversize.encode()),
        ):
            self.check_summary(34, raw, ("voice", "语音消息", ""))

    def test_video_duration_uses_playlength_seconds_and_accumulates_minutes(self):
        for duration, expected in ((5, "00:05"), (12, "00:12"), (59, "00:59"),
                                   (60, "01:00"), (75, "01:15"),
                                   (3600, "60:00"), (3661, "61:01")):
            with self.subTest(duration=duration):
                raw = f'fixture-user:\n<msg><videomsg playlength="{duration}"/></msg>'
                for content in (raw, raw.encode(), zstandard.ZstdCompressor().compress(raw.encode())):
                    message = self.check_summary(43, content, ("video", f"视频: {expected}", ""))
                    self.assertEqual(message["video_card"], {"duration": expected})
        for raw in ('<videomsg duration="12"/>', '<videomsg playlength="0"/>', '<videomsg playlength="12.5"/>',
                    '<videomsg playlength="-12"/>', '<videomsg playlength="12">', ""):
            message = self.check_summary(43, raw, ("video", "视频", ""))
            self.assertEqual(message["video_card"], {})

    def test_app_video_preserves_title_and_text_label_with_validated_cover(self):
        raw = '''<msg><appmsg><type>53</type><title>测试片段</title>
            <thumburl>http://mmbiz.qpic.cn/fixture-cover</thumburl>
            <videomsg playlength="125"/>
            <url>https://video.qq.com/private-playback</url></appmsg></msg>'''
        for code in (49, (53 << 32) | 49):
            message = self.check_summary(code, raw, ("other", "视频", "测试片段"))
            self.assertEqual(message["video_card"], {
                "duration": "02:05", "cover_url": "https://mmbiz.qpic.cn/fixture-cover",
            })
        invalid = raw.replace("mmbiz.qpic.cn", "mmbiz.qpic.cn.invalid").replace('playlength="125"', 'duration="125"')
        message = self.check_summary(49, invalid, ("other", "视频", "测试片段"))
        self.assertEqual(message["video_card"], {})

    def test_web_share_resolves_app_source_and_optional_thumbnail(self):
        raw = """<msg><appmsg><type>5</type><title>分享笔记</title><des>摘要</des>
            <url>https://www.xiaohongshu.com/discovery/item/example</url>
            <thumburl>https://sns-webpic.xhscdn.com/fixture</thumburl>
            <appattach><cdnthumbmd5>0123456789abcdef0123456789abcdef</cdnthumbmd5></appattach>
            </appmsg></msg>"""
        link = self.project(49, raw)["link"]
        self.assertEqual((link["source"], link["cover"], link["has_local_thumbnail"]),
                         ("小红书", "https://sns-webpic.xhscdn.com/fixture", True))
        other = raw.replace("xiaohongshu.com", "xiaohongshu.com.example.test").replace(
            "sns-webpic.xhscdn.com", "sns-webpic.xhscdn.com.example.test",
        ).replace("</msg>", "<appinfo><appname>示例应用</appname></appinfo></msg>")
        link = self.project(49, other)["link"]
        self.assertEqual((link["source"], link["cover"]), ("示例应用", ""))

    def test_unknown_message_label_exposes_readable_type_without_raw_content(self):
        xml = '<msg><appmsg><type>9876</type><title>原始内容</title></appmsg></msg>'
        for code, content, expected_id in (
            (9999, "原始内容", "9999"), (-9999, "原始内容", "-9999"),
            (49, "原始内容", "49"), (49, xml, "49 / 9876"),
            ((9877 << 32) | 49, xml, "49 / 9876"),
            ((9877 << 32) | 49, "原始内容", "49 / 9877"),
        ):
            with self.subTest(code=code, expected_id=expected_id):
                self.check_summary(code, content, ("other", f"其他消息 · 类型 ID {expected_id}", ""))

    def test_transcript_recovers_type_id_for_legacy_unknown_labels(self):
        for code, stale_label, expected in (
            (-9999, None, "其他消息 · 类型 ID -9999"),
            (9999, "其他消息", "其他消息 · 类型 ID 9999"),
            (49, "链接或文件", "其他消息 · 类型 ID 49"),
            ((9877 << 32) | 49, "链接或文件", "其他消息 · 类型 ID 49 / 9877"),
            (3, None, "图片"), ((53 << 32) | 49, None, "视频"),
        ):
            with self.subTest(code=code, stale_label=stale_label):
                message = self.project(code, "")
                message["message_label"] = stale_label
                transcript = format_transcript(self.source, "fixture@chatroom", [message], "合成测试消息")
                self.assertIn(f"[{expected}]\n", transcript)

    def test_recognized_messages_keep_their_standard_labels(self):
        image = self.project(3, '<img/>')
        self.assertIsNone(image["message_label"])
        self.assertEqual(self.project(47, '<emoji/>')["message_label"], "自定义表情")
        self.check_summary(49, '<appmsg><type>5</type></appmsg>', ("other", "网页链接", ""))
        self.check_summary(49, '<appmsg><type>6</type></appmsg>', ("other", "文件", ""))
        self.check_summary((53 << 32) | 49, "", ("other", "视频", ""))

    def test_forwarded_items_annotate_numeric_unknown_datatype(self):
        xml = '''<appmsg><type>19</type><title>测试转发</title><recorditem><recordinfo><datalist>
            <dataitem datatype="9999"><datatitle>测试标题</datatitle></dataitem>
            <dataitem datatype="02"/><dataitem datatype="unknown"/>
            </datalist></recordinfo></recorditem></appmsg>'''
        message = self.check_summary(49, xml, ("other", "合并转发的聊天记录", "测试转发"))
        self.assertEqual([part["text"] for part in message["forwarded"]], [
            "[其他消息 · 类型 ID 9999] 测试标题", "[图片]", "[其他消息]",
        ])
        transcript = format_transcript(self.source, "fixture@chatroom", [message], "合成测试消息")
        self.assertIn("> [其他消息 · 类型 ID 9999] 测试标题\n", transcript)

    def test_contact_and_location_only_expose_display_fields(self):
        contact = '<msg nickname="林 &amp; 陈" username="raw-contact-id" bigheadimgurl="https://example.test/a"/>'
        self.check_summary(42, contact, ("contact_card", "服务号名片", "林 & 陈"))
        self.check_summary(66, contact, ("contact_card", "个人名片", "林 & 陈"))
        self.check_summary(42, '<msg username="raw-contact-id"/>', ("contact_card", "服务号名片", ""))
        location = self.check_summary(48, '<msg><location x="1.23" y="4.56" poiname="公园" label="公园北门"/></msg>',
                                      ("location", "位置", "公园\n公园北门"))
        self.assertEqual(location["location_card"], {"name": "公园", "address": "公园北门"})
        self.check_summary(48, '<location label="公园北门"/>', ("location", "位置", "公园北门"))
        self.check_summary(48, '<location poiname="公园" label="公园"/>', ("location", "位置", "公园"))

    def test_location_sharing_preserves_confirmed_start_and_end_text(self):
        for type_code in (-1879048186, LOCATION_SHARE_TYPE):
            self.check_summary(type_code, "<msg>我发起了位置共享</msg>",
                               ("location_share", "位置共享", "我发起了位置共享"))
            self.check_summary(type_code, "成员发起位置共享！",
                               ("location_share", "位置共享", "成员发起位置共享！"))
            self.check_summary(type_code, '<location x="1.23" y="4.56"/>',
                               ("location_share", "位置共享", ""))
        native_end = self.project(-1879048186, "位置共享已经结束")
        self.assertEqual((native_end["kind"], native_end["text"], native_end["is_system_notice"]),
                         ("location_share", "位置共享已经结束", True))
        system_end = self.project(10000, "<sysmsg><content_template><plain>位置共享已结束。</plain></content_template></sysmsg>")
        self.assertEqual((system_end["kind"], system_end["message_label"], system_end["is_system_notice"]),
                         ("location_share", "系统消息", True))
        plain = self.project(1, "位置共享已经结束")
        self.assertEqual((plain["kind"], plain["is_system_notice"]), ("text", False))
        other_notice = self.project(10000, "成员说位置共享已经结束")
        self.assertEqual(other_notice["kind"], "other")

    def test_native_profile_cards_keep_type_name_and_validated_avatar(self):
        raw = (
            '<msg nickname="测试公众号" username="gh_fixture" alias="服务别名" '
            'bigheadimgurl="https://qlogo.cn.invalid/image" '
            'smallheadimgurl="http://wx.qlogo.cn/preview" opaque="private-id"/>'
        )
        projected = self.check_summary(42, raw, ("contact_card", "公众号名片", "测试公众号\n服务别名"))
        self.assertEqual(projected["profile_card"], {
            "name": "测试公众号", "subtitle": "服务别名", "avatar_url": "https://wx.qlogo.cn/preview",
        })
        personal = self.check_summary(66, '<msg nickname="朋友" alias="朋友"/>', ("contact_card", "个人名片", "朋友"))
        self.assertEqual(personal["profile_card"], {"name": "朋友"})
        fallback = self.check_summary(42, "<invalid>", ("contact_card", "服务号名片", ""))
        self.assertEqual(fallback["profile_card"], {"name": ""})

    def test_finder_post_picks_image_urls_without_exposing_video_metadata(self):
        raw = """<appmsg><type>51</type><title>通用标题</title><finderFeed>
            <desc><![CDATA[测试内容 & 细节]]></desc><nickname>测试创作者</nickname><mediaList>
            <media><coverUrl>https://video.qq.com.invalid/rejected</coverUrl></media>
            <media><coverUrl>http://finder.video.qq.com/cover</coverUrl>
            <thumbUrl>https://mmbiz.qpic.cn/thumb</thumbUrl>
            <url>https://video.qq.com/private-playback</url></media></mediaList></finderFeed></appmsg>"""
        projected = self.check_summary(49, raw, ("channel_post", "视频号卡片", "测试内容 & 细节"))
        self.assertEqual(projected["channel_post"], {
            "title": "测试内容 & 细节", "author": "测试创作者",
            "cover_url": "https://finder.video.qq.com/cover", "thumbnail_url": "https://mmbiz.qpic.cn/thumb",
        })
        self.assertNotIn("private-playback", str(projected))
        for url in ("https://user@finder.video.qq.com/cover", "https://video.qq.com:8443/cover",
                    "https://bad.invalid\\@video.qq.com/cover", "http://127.0.0.1/image", "//video.qq.com/img"):
            rejected = raw.replace("http://finder.video.qq.com/cover", url)
            card = self.project(49, rejected)["channel_post"]
            self.assertNotIn("cover_url", card)
            self.assertEqual(card["thumbnail_url"], "https://mmbiz.qpic.cn/thumb")

    def test_finder_profile_uses_optional_description_and_avatar(self):
        raw = """<appmsg><type>50</type><findernamecard><nickname>项目演示号</nickname>
            <username>fixture@finder</username><desc>演示内容介绍</desc>
            <avatar>https://wx.qlogo.cn/avatar</avatar></findernamecard></appmsg>"""
        message = self.check_summary((50 << 32) | 49, raw,
                                     ("contact_card", "视频号名片", "项目演示号 · 演示内容介绍"))
        self.assertEqual(message["profile_card"], {
            "name": "项目演示号", "subtitle": "演示内容介绍", "avatar_url": "https://wx.qlogo.cn/avatar",
        })
        fallback = self.project(49, raw.replace("<desc>演示内容介绍</desc>", "").replace("wx.qlogo.cn", "invalid.test"))
        self.assertEqual(fallback["profile_card"], {"name": "项目演示号"})
        without_name = raw.replace("<nickname>项目演示号</nickname>", "")
        without_name = without_name.replace("<type>50</type>", "<type>50</type><title>fixture@finder</title>")
        self.assertEqual(self.project(49, without_name)["profile_card"]["name"], "")

    def test_finder_profile_extracts_native_certification_and_public_job(self):
        raw = """<msg><appmsg><title>项目演示号</title><type>50</type><findernamecard>
            <username>fixture@finder</username><nickname>项目演示号</nickname>
            <auth_job><![CDATA[视频创作者]]></auth_job><auth_icon>1</auth_icon>
            <auth_icon_url>https://example.invalid/remote-icon</auth_icon_url>
            <avatar>https://wx.qlogo.cn/avatar</avatar></findernamecard></appmsg></msg>"""
        message = self.check_summary((50 << 32) | 49, raw,
                                     ("contact_card", "视频号名片", "项目演示号 · 视频创作者"))
        self.assertEqual(message["profile_card"], {
            "name": "项目演示号", "subtitle": "视频创作者", "avatar_url": "https://wx.qlogo.cn/avatar", "verified": True,
        })
        self.assertNotIn("@finder", str(message))
        self.assertNotIn("verified", self.project(49, raw.replace("<auth_icon>1", "<auth_icon>0"))["profile_card"])

    def test_call_only_uses_explicit_video_type_and_readable_text(self):
        self.check_summary(50, '<voipmsg><room_type>0</room_type><msg><![CDATA[通话时长 00:12]]></msg></voipmsg>',
                           ("call", "视频通话", "通话时长 00:12"))
        self.check_summary(50, '<voipmsg><room_type>9</room_type><msg>未接通</msg><opaque>RAW</opaque></voipmsg>',
                           ("call", "通话", "未接通"))
        self.check_summary(50, "<msg>通话时长 00:12</msg>", ("call", "通话", "通话时长 00:12"))
        self.check_summary(50, "通话时长 00:12", ("call", "通话", "通话时长 00:12"))
        self.check_summary(50, "<invalid>", ("call", "通话", ""))

    def test_transfer_uses_amount_description_and_memo_without_payment_metadata(self):
        raw = """<msg><appmsg><type>2000</type><title>请在手机操作</title><wcpayinfo>
            <feedesc>￥12.50</feedesc><pay_memo><![CDATA[午饭 & 茶水]]></pay_memo>
            <paysubtype>10</paysubtype><transcationid>payment-id</transcationid>
            <nativeurl>wxpay://fixture/private-token</nativeurl></wcpayinfo></appmsg></msg>"""
        for type_code in (49, (2000 << 32) | 49):
            projected = self.check_summary(type_code, raw, ("transfer", "转账", "￥12.50\n午饭 & 茶水"))
            self.assertEqual(projected["transfer_card"], {"amount": "￥12.50", "note": "午饭 & 茶水"})
            self.assertNotIn("private-token", str(projected))
            explicit_heading = self.project(type_code, raw.replace("请在手机操作", "向测试接收者转账"))
            self.assertEqual(explicit_heading["transfer_card"]["title"], "向测试接收者转账")
        self.check_summary(49, "<appmsg><type>2000</type></appmsg>", ("transfer", "转账", ""))

    def test_gift_and_music_cards_keep_display_fields_and_filter_untrusted_images(self):
        gift = self.check_summary(49, "<appmsg><type>115</type><skutitle>礼物</skutitle><wishmessage>节日快乐</wishmessage></appmsg>",
                                  ("other", "微信礼物", "礼物\n节日快乐"))
        self.assertEqual(gift["gift_card"], {"title": "礼物", "description": "节日快乐"})
        music_xml = """<msg><appmsg><type>3</type><title>歌曲</title><des>歌手</des>
            <songalbumurl>http://y.gtimg.cn/music/photo_new/demo.jpg</songalbumurl>
            <url>https://example.test/private-stream</url></appmsg><appinfo><appname>QQ音乐</appname></appinfo></msg>"""
        music = self.check_summary(49, music_xml, ("other", "音乐", "歌曲\n歌手"))
        self.assertEqual(music["music_card"], {"title": "歌曲", "artist": "歌手", "source": "QQ音乐",
                                               "cover_url": "https://y.gtimg.cn/music/photo_new/demo.jpg"})
        self.assertNotIn("private-stream", str(music))
        unknown_host = self.project(49, music_xml.replace("y.gtimg.cn", "y.gtimg.cn.invalid"))
        self.assertNotIn("cover_url", unknown_host["music_card"])

    def test_app_summaries_and_invalid_link_title_never_require_opening_the_payload(self):
        for sub, fields, label, title in (
            (3, "<title>歌曲名称</title><des>音乐人</des>", "音乐", "歌曲名称\n音乐人"),
            (87, "<textannouncement>周五前确认</textannouncement>", "群公告", "周五前确认"),
            (115, "<skutitle>礼物</skutitle><wishmessage>节日快乐</wishmessage>", "微信礼物", "礼物\n节日快乐"),
            (5, "<title>过期链接</title><url>失效</url>", "网页链接", "过期链接"),
            (4, "<title>地址异常</title><url>http://[</url>", "网页链接", "地址异常"),
        ):
            raw = f"<appmsg><type>{sub}</type>{fields}</appmsg>"
            self.check_summary(49, raw, ("other", label, title))
        unknown = self.project(9999, "<msg>不可识别</msg>")
        self.assertEqual((unknown["kind"], unknown["message_label"], unknown["text"]),
                         ("other", "其他消息 · 类型 ID 9999", ""))


if __name__ == "__main__":
    unittest.main()
