import unittest
from xml.sax.saxutils import escape

from server.workspace_moments_content import MomentContactNames, parse_moment, parse_moment_with_media


OWNER = "fixture-owner"


def parse(body, extra="", owner=OWNER):
    content = f"""<SnsDataItem><TimelineObject><username>{owner}</username>
        <createTime>1700000000</createTime>{body}</TimelineObject>
        <LocalExtraInfo>{extra}</LocalExtraInfo></SnsDataItem>"""
    return parse_moment("-7100000000000000012", content.encode(), author=OWNER)


class MomentContentTests(unittest.TestCase):
    def test_post_images_markers_and_place(self):
        body = """<contentDesc><![CDATA[散步 & 看书
第二行]]></contentDesc><location city="上海" poiName="测试公园"/>
            <ContentObject><type>1</type><mediaList>
              <media><type>2</type><url>https://fixture.invalid/image</url></media>
              <media><type>2</type><thumb>https://fixture.invalid/thumbnail</thumb></media>
            </mediaList></ContentObject>"""
        result = parse(body, "<like_user_list/><comment_user_list/>")
        self.assertEqual(result, {
            "id": "-7100000000000000012", "created_at": 1700000000, "text": "散步 & 看书\n第二行",
            "location": "测试公园", "media": [{"kind": "image"}, {"kind": "image"}],
            "likes": [], "comments": [], "interactions_available": True,
        })

    def test_replies_likes_media_and_deleted_comments(self):
        result = parse("<contentDesc>合成正文</contentDesc>", """
            <like_user_list><user_comment><nickname>小树</nickname></user_comment></like_user_list>
            <comment_user_list>
              <user_comment><username>fixture-b</username><nickname>小花</nickname>
               <ref_comment_64id>64001</ref_comment_64id><content>同意</content></user_comment>
              <user_comment><username>fixture-a</username><nickname>小河</nickname>
               <comment_id>1</comment_id><comment_64id>64001</comment_64id><content>好</content></user_comment>
              <user_comment><nickname>小花</nickname><ref_username>fixture-a</ref_username>
               <ref_comment_id>0</ref_comment_id><imagelist><imageinfo><url>private</url></imageinfo></imagelist>
               <emojilist><emojiinfo><md5>private</md5></emojiinfo></emojilist></user_comment>
              <user_comment><b_deleted>1</b_deleted><nickname>历史内容</nickname><content>已删除</content></user_comment>
            </comment_user_list>""")
        self.assertEqual(result["likes"], ["小树"])
        self.assertEqual(result["comments"], [
            {"author": "小花", "text": "同意", "reply_to": "小河"},
            {"author": "小河", "text": "好"},
            {"author": "小花", "text": "[图片] [表情]", "reply_to": "小河"},
        ])

    def test_source_url_is_distinct_from_preview_resource(self):
        result = parse("""<ContentObject><type>3</type><title>一篇文章</title>
            <contentUrl>https://example.org/?a=1&amp;b=2</contentUrl>
            <mediaList><media><type>2</type><url>https://example.invalid/cover</url></media></mediaList>
            </ContentObject>""")
        self.assertEqual(result["link"], {"kind": "link", "title": "一篇文章", "url": "https://example.org/?a=1&b=2"})
        self.assertNotIn("example.invalid", str(result))
        self.assertNotIn("interactions_available", result)
        self.assertNotIn("interaction_gaps", result)
        result = parse("<ContentObject><type>3</type><title>标题</title><contentUrl>javascript:alert(1)</contentUrl></ContentObject>")
        self.assertEqual(result["link"], {"kind": "link", "title": "标题", "url": ""})

    def test_video_and_finder(self):
        result = parse("<ContentObject><type>15</type><mediaList><media><type>6</type></media></mediaList></ContentObject>")
        self.assertEqual(result["media"], [{"kind": "video"}])
        result = parse("""<ContentObject><type>28</type><finderFeed><desc>样例标题</desc>
            <mediaList><media><url>https://example.invalid/clip</url></media></mediaList></finderFeed></ContentObject>""")
        self.assertEqual(result["link"], {"kind": "channel", "title": "样例标题", "url": ""})
        self.assertNotIn("example.invalid", str(result))

    def test_covers_do_not_use_the_media_stream_as_an_image(self):
        for type_code, inner, expected_kind, expected_url in (
            ("15", "<mediaList><media><type>6</type><thumb>https://vweixinthumb.tc.qq.com/cover</thumb>"
                   "<url>https://example.org/private.mp4</url></media></mediaList>", "video", "https://vweixinthumb.tc.qq.com/cover"),
            ("28", "<finderFeed><nickname>测试博主</nickname><mediaList><media>"
                   "<coverUrl>https://wxapp.tc.qq.com/cover</coverUrl><thumbUrl>https://wxapp.tc.qq.com/thumb</thumbUrl>"
                   "<url>https://example.org/private-stream</url></media></mediaList></finderFeed>", "video", "https://wxapp.tc.qq.com/cover"),
            ("42", "<title>测试歌曲</title><mediaList><media><type>5</type><url>https://example.org/private-song</url>"
                   "<thumb>https://mmsns.qpic.cn/album</thumb></media></mediaList>", "image", "https://mmsns.qpic.cn/album"),
        ):
            with self.subTest(type_code=type_code):
                post, hints = parse_moment_with_media("1", "<TimelineObject><ContentObject>"
                    f"<type>{type_code}</type>{inner}</ContentObject></TimelineObject>", author=OWNER)
                self.assertEqual(post["media"], [{"kind": expected_kind}])
                self.assertNotIn("remote", hints[0])
                self.assertEqual(hints[0]["remote_thumb"]["url"], expected_url)
                self.assertNotIn("https://", str(post))
        bilibili = parse("<ContentObject><type>3</type><contentUrl>https://m.bilibili.com/video/BVtest</contentUrl>"
                         "<title>合成视频</title></ContentObject>")["link"]
        self.assertEqual((bilibili["kind"], bilibili["source"]), ("video_link", "哔哩哔哩"))

    def test_article_uses_the_publisher_field_and_exact_official_host(self):
        def shared(host, extra=""):
            return parse(f"""<sourceNickName>合成刊物</sourceNickName>
                <appInfo><appName>合成客户端</appName></appInfo><ContentObject><type>3</type>
                <title>合成文章</title><contentUrl>https://{host}/s/test</contentUrl>{extra}</ContentObject>""")["link"]
        self.assertEqual(shared("mp.weixin.qq.com"), {
            "kind": "article", "title": "合成文章", "source": "合成刊物", "url": "https://mp.weixin.qq.com/s/test"})
        self.assertEqual(shared("mp.weixin.qq.com.example.org")["kind"], "link")
        self.assertEqual(shared("example.org", "<mmreadershare/>")["kind"], "article")
        self.assertEqual(shared("example.org", "<musicShareItem/>")["kind"], "music")
        post = parse("<ContentObject><type>28</type><finderFeed><nickname>测试频道</nickname><desc>片段</desc>"
                     "</finderFeed></ContentObject>")
        self.assertEqual(post["link"]["source"], "测试频道")

    def test_music_share_and_local_media_hints(self):
        result = parse("""<ContentObject><type>42</type><contentUrl>https://example.org/song</contentUrl>
            <musicShareItem><media><title>合成歌曲</title></media></musicShareItem></ContentObject>""")
        self.assertEqual(result["link"], {"kind": "music", "title": "合成歌曲", "url": "https://example.org/song"})
        digest = "DEADBEEF" * 4
        thumbnail = "BEEFDEAD" * 4
        post, hints = parse_moment_with_media("1", f"""<TimelineObject><ContentObject><mediaList>
            <media><type>2</type><url md5="{digest}"/><thumb md5="{digest}"/></media>
            <media><type>5</type><url md5="{digest}"/></media>
            <media><type>2</type><url md5="../example"/></media>
            <media><type>6</type><url videomd5="{digest}"/><thumb md5="{thumbnail}"/></media>
            </mediaList></ContentObject></TimelineObject>""", author=OWNER)
        self.assertEqual(hints, [
            {"md5": digest.lower(), "thumb_md5": ""}, {"md5": "", "thumb_md5": ""},
            {"md5": digest.lower(), "thumb_md5": thumbnail.lower()},
        ])
        self.assertEqual(post["media"], [{"kind": "image"}, {"kind": "image"}, {"kind": "video"}])
        self.assertNotIn(digest.lower(), str(post).lower())
        self.assertNotIn(thumbnail.lower(), str(post).lower())

    def test_embedded_and_sibling_documents(self):
        inner = "<TimelineObject><contentDesc>你好</contentDesc></TimelineObject>"
        for xml in (
            f"<SnsDataItem><objectDesc>{escape(inner)}</objectDesc><LocalExtraInfo><likeList/><comment_count>0</comment_count></LocalExtraInfo></SnsDataItem>",
            '<?xml version="1.0"?>' + inner + "<LocalExtraInfo><likeList/><commentList/></LocalExtraInfo>",
        ):
            with self.subTest(xml=xml):
                result = parse_moment("3", xml.encode("utf-16"), author=OWNER)
                self.assertEqual(result["text"], "你好")
                self.assertTrue(result["interactions_available"])
        comment_xml = "<LocalExtraInfo><likeList><LikeUser><nickname>伪造</nickname></LikeUser></likeList></LocalExtraInfo>"
        result = parse("<contentDesc>例子</contentDesc>", f"""<commentList><comment><nickname>小树</nickname>
            <content>{escape(comment_xml)}</content></comment></commentList>""")
        self.assertEqual(result["likes"], [])
        self.assertEqual(result["comments"][0]["text"], comment_xml)

    def test_image_variants_keep_separate_private_metadata(self):
        md5 = "abcd" * 8
        xml = f"""<SnsDataItem><TimelineObject><contentDesc>合成图片</contentDesc>
            <ContentObject><type>1</type><mediaList>
              <media><type>2</type>
                <url type="1" token="orig-secret" key="101" enc_idx="1" md5="{md5}">
                  <![CDATA[http://shmmsns.qpic.cn/synthetic/original?x=1&y=2]]></url>
                <thumb type="1" token="thumb-secret" key="202" enc_idx="2">
                  http://shmmsns.qpic.cn/synthetic/thumb?x=1&amp;y=2</thumb>
              </media>
              <media><type>2</type><thumb>https://mmsns.qpic.cn/synthetic/only-thumb</thumb></media>
              <media><type>2</type><url>file:///not-a-web-resource</url></media>
              <media><type>6</type><url>https://shmmsns.qpic.cn/synthetic/video</url></media>
            </mediaList></ContentObject></TimelineObject></SnsDataItem>"""
        post, hints = parse_moment_with_media("2", xml, author=OWNER)
        self.assertEqual(hints[0]["remote"], {
            "url": "http://shmmsns.qpic.cn/synthetic/original?x=1&y=2", "token": "orig-secret",
            "key": "101", "enc_idx": "1", "md5": md5})
        self.assertEqual(hints[0]["remote_thumb"], {
            "url": "http://shmmsns.qpic.cn/synthetic/thumb?x=1&y=2", "token": "thumb-secret",
            "key": "202", "enc_idx": "2", "md5": ""})
        self.assertNotIn("remote", hints[1])
        self.assertEqual(hints[1]["remote_thumb"]["token"], "")
        for hint in hints[2:]:
            self.assertNotIn("remote", hint)
            self.assertNotIn("remote_thumb", hint)
        self.assertNotIn("qpic.cn", str(post))
        self.assertNotIn("secret", str(post))
        self.assertNotIn(md5, str(post))

    def test_omitted_optional_list_does_not_imply_missing_interactions(self):
        for group in ("", "<likeList/>", "<comment_user_list/>",
                      "<like_num>0</like_num><comment_count>unknown</comment_count>"):
            with self.subTest(group=group):
                post = parse("<contentDesc>文字</contentDesc>", group)
                self.assertNotIn("interaction_gaps", post)
                self.assertNotIn("interactions_available", post)
        post = parse("<contentDesc>文字</contentDesc>", "<like_num>0</like_num><comment_count>0</comment_count>")
        self.assertTrue(post["interactions_available"])
        self.assertNotIn("interaction_gaps", post)

    def test_only_declared_shortfalls_are_reported_for_each_interaction(self):
        comments = """<comment_user_list><user_comment><content>合成评论</content></user_comment>
                      <user_comment><b_deleted>1</b_deleted></user_comment></comment_user_list>"""
        for totals, expected in (
            ("<like_count>2</like_count>", {"likes": 2}),
            ("<commentCount>3</commentCount>", {"comments": 1}),
            ("<likeCount>3</likeCount><commentNum>5</commentNum>", {"likes": 3, "comments": 3}),
        ):
            with self.subTest(totals=totals):
                post = parse("<contentDesc>文字</contentDesc>", comments + totals)
                self.assertFalse(post["interactions_available"])
                self.assertEqual(post["interaction_gaps"], expected)
                self.assertEqual(len(post["comments"]), 1)
        post = parse("<contentDesc>文字</contentDesc>", comments + "<comment_count>2</comment_count>")
        self.assertNotIn("interaction_gaps", post)

    def test_page_contact_names_cover_all_roles_and_keep_xml_name_before_alias(self):
        names = MomentContactNames()
        xml = """<TimelineObject><contentDesc>合成动态</contentDesc></TimelineObject>
            <LocalExtraInfo><likeList>
                <LikeUser><username>person-a</username><nickname>同名</nickname></LikeUser>
                <LikeUser><username>person-b</username><nickname>同名</nickname></LikeUser>
                <LikeUser><username>person-c</username><nickname>记录昵称</nickname></LikeUser>
                <LikeUser><username>person-d</username></LikeUser>
                <LikeUser><username>person-e</username></LikeUser>
            </likeList><commentList>
                <comment><username>person-a</username><nickname>旧昵称</nickname><comment_64id>123</comment_64id></comment>
                <comment><username>person-b</username><ref_comment_64id>123</ref_comment_64id></comment>
                <comment><nickname>仅姓名</nickname><ref_username>person-c</ref_username><ref_nickname>回复昵称</ref_nickname></comment>
            </commentList></LocalExtraInfo>"""
        page = [parse_moment_with_media(tid, xml, author=OWNER, names=names)[0] for tid in ("1", "2")]
        self.assertEqual(set(names.usernames), {OWNER, "person-a", "person-b", "person-c", "person-d", "person-e"})
        self.assertEqual(len(names.usernames), 6)
        names.apply({OWNER: {"nickname": "我的昵称"},
                     "person-a": {"remark": "甲的备注", "nickname": "甲的昵称", "alias": "alias-a"},
                     "person-b": {"remark": " ", "nickname": "乙的现昵称", "alias": "alias-b"},
                     "person-c": {"alias": "alias-c"}, "person-d": {"alias": "alias-d"}})
        for post in page:
            self.assertEqual(post["author_display"], "我的昵称")
            self.assertEqual(post["likes"], ["甲的备注", "乙的现昵称", "记录昵称", "alias-d", "person-e"])
            self.assertEqual(post["comments"], [{"author": "甲的备注", "text": ""},
                                               {"author": "乙的现昵称", "text": "", "reply_to": "甲的备注"},
                                               {"author": "仅姓名", "text": "", "reply_to": "回复昵称"}])
            self.assertNotIn("person-a", str(post))

    def test_reply_without_unique_identity_keeps_explicit_name(self):
        names = MomentContactNames()
        post, _ = parse_moment_with_media("1", """<TimelineObject><contentDesc>测试</contentDesc></TimelineObject>
            <LocalExtraInfo><commentList>
                <comment><username>x</username><nickname>同名</nickname><id>1</id><comment_64id>3</comment_64id></comment>
                <comment><username>y</username><nickname>同名</nickname><id>1</id></comment>
                <comment><nickname>测试者</nickname><refnickname>同名</refnickname><ref_comment_id>1</ref_comment_id></comment>
                <comment><nickname>测试者</nickname><refnickname>同名</refnickname></comment>
                <comment><nickname>测试者</nickname><ref_username>y</ref_username><ref_comment_64id>3</ref_comment_64id></comment>
            </commentList></LocalExtraInfo>""", author=OWNER, names=names)
        names.apply({"x": {"remark": "甲的备注"}, "y": {"remark": "乙的备注"}})
        self.assertNotIn("author_display", post)
        self.assertEqual([c.get("reply_to") for c in post["comments"][2:]], ["同名", "同名", "乙的备注"])

    def test_local_comment_avatars_and_actual_times(self):
        names = MomentContactNames()
        post, _ = parse_moment_with_media("1", """<TimelineObject><contentDesc>测试</contentDesc>
            <createTime>1600000000</createTime></TimelineObject><LocalExtraInfo>
            <likeList><LikeUser><username>likes-only</username></LikeUser></likeList>
            <commentList><comment><username>a</username><create_time>1700000001</create_time></comment>
            <comment><username>a</username><create_time>0</create_time></comment>
            <comment><username>b</username><create_time>unknown</create_time></comment>
            <comment><nickname>只有昵称</nickname><create_time>1700000002</create_time></comment>
            </commentList></LocalExtraInfo>""", author=OWNER, names=names)
        self.assertEqual(names.comment_usernames, ["a", "b"])
        seen = []
        def avatar_for(username):
            seen.append(username)
            return "/api/reader/history/avatar?local=test" if username == "a" else "https://example.org/avatar"
        names.apply({}, avatar_url_for=avatar_for)
        self.assertEqual(seen, ["a", "b"])
        self.assertNotIn("like_avatars", post)
        self.assertEqual(post["likes"], ["likes-only"])
        self.assertEqual([c.get("created_at") for c in post["comments"]], [1700000001, None, None, 1700000002])
        self.assertEqual([c.get("avatar_url") for c in post["comments"]],
                         ["/api/reader/history/avatar?local=test"] * 2 + [None, None])

    def test_comment_images_keep_original_and_thumbnail_bound_to_visible_comment(self):
        hints = {}
        post, primary = parse_moment_with_media("1", """<TimelineObject><contentDesc>测试</contentDesc></TimelineObject>
          <LocalExtraInfo><commentList><comment><b_deleted>1</b_deleted><content>已移除</content></comment>
          <comment><content>带图片</content><imagelist><imageinfo>
          <url>https://mmsns.qpic.cn/o</url><token>original-only</token><key>12</key><enc_idx>1</enc_idx>
          <thumb_url>http://mmsns.qpic.cn/t</thumb_url><thumb_url_token>thumb-only</thumb_url_token>
          <thumb_key>24</thumb_key><thumb_enc_idx>2</thumb_enc_idx></imageinfo></imagelist>
          <emojilist><emojiinfo><sns_emoji_data><url>https://wxapp.tc.qq.com/plain</url>
          <encrypt_url>https://example.invalid/encrypted</encrypt_url><aes_key>never-used</aes_key>
          </sns_emoji_data></emojiinfo></emojilist></comment></commentList></LocalExtraInfo>""",
          author=OWNER, comment_media_hints=hints)
        self.assertEqual(primary, [])
        self.assertEqual(list(hints), [(0, 0), (0, 1)])
        self.assertEqual(post["comments"][0]["media"], [{"kind": "image"}, {"kind": "image", "label": "表情"}])
        self.assertEqual(post["comments"][0]["text"], "带图片")
        first = hints[(0, 0)]
        self.assertEqual((first["remote"]["key"], first["remote"]["token"], first["remote"]["enc_idx"]), ("12", "original-only", "1"))
        self.assertEqual((first["remote_thumb"]["key"], first["remote_thumb"]["token"], first["remote_thumb"]["enc_idx"]), ("24", "thumb-only", "2"))
        self.assertNotIn("never-used", str(hints))
        self.assertNotIn("/encrypted", str(hints))
        self.assertNotIn("https://", str(post))

    def test_corruption_and_unsupported_or_foreign_rows(self):
        for value in [None, b"\x80\xfe", "<TimelineObject>", "<unknown/>", "<!DOCTYPE xml><TimelineObject/>"]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                parse_moment("3", value, author=OWNER)
        with self.assertRaises(ValueError):
            parse("<ContentObject><type>999</type></ContentObject>")
        with self.assertRaises(ValueError):
            parse("<contentDesc>测试</contentDesc>", owner="fixture-other")
