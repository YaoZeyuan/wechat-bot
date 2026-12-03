import unittest
from datetime import date
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import HTTPException, Response

from server import reader
from server.ciphertalk import SourceError
from server.local_accounts import ReaderProfile


class MomentsRouteTests(unittest.TestCase):
    def setUp(self):
        self.selected = ReaderProfile(account="fixture", database_path=str(Path.cwd() / "fixture-moments"))
        self.reference = reader.account_reference(self.selected.account, self.selected.database_path)
        self.source = SimpleNamespace(owner_username="fixture", root=Path(self.selected.database_path))
        self.selection = self.enter_patch("configured_selection", return_value=self.selected)
        self.open = self.enter_patch("open_local_account", return_value=self.source)
        self.contacts = self.enter_patch("moment_contacts", return_value={})

    def enter_patch(self, name, **options):
        replacement = patch.object(reader, name, **options)
        result = replacement.start()
        self.addCleanup(replacement.stop)
        return result

    def page(self, account=None):
        self.response = Response()
        return reader.browse_own_moments(self.response, account or self.reference, 20, None)

    def test_reports_bad_record_and_keeps_following_entries_and_cursor(self):
        xml = "<TimelineObject><username>fixture</username><contentDesc>合成动态</contentDesc></TimelineObject>"
        self.enter_patch("list_own_moments", return_value=([
            {"tid": -5, "content": "invalid"}, {"tid": -6, "content": xml},
        ], "-6"))
        result = self.page()
        self.assertEqual([row["id"] for row in result["items"]], ["-6"])
        self.assertEqual(result["items"][0]["text"], "合成动态")
        self.assertEqual(result["next_cursor"], "-6")
        self.assertTrue(result["warnings"])
        self.assertEqual(self.response.headers["Cache-Control"], "no-store")

    def test_stale_account_rejected_before_open_and_after_query(self):
        query = self.enter_patch("list_own_moments", return_value=([], None))
        with self.assertRaises(HTTPException) as stale:
            self.page("0" * 24)
        self.assertEqual(stale.exception.status_code, 409)
        self.open.assert_not_called()
        self.selection.side_effect = [self.selected, None]
        with self.assertRaises(HTTPException) as switched:
            self.page()
        self.assertEqual(switched.exception.status_code, 409)
        query.assert_called_once()

    def test_date_parameter_reaches_the_scoped_store(self):
        day = date(2026, 6, 5)
        query = self.enter_patch("list_own_moments", return_value=([], None))
        reader.browse_own_moments(Response(), self.reference, 200, None, day)
        query.assert_called_once_with(self.source, target_date=day, limit=200, cursor=None)

    def test_resolves_the_whole_page_against_only_the_current_address_book(self):
        xml = """<SnsDataItem><TimelineObject><contentDesc>合成动态</contentDesc></TimelineObject>
          <LocalExtraInfo><like_user_list><user_comment><username>friend</username>
          <nickname>旧昵称</nickname></user_comment></like_user_list></LocalExtraInfo></SnsDataItem>"""
        self.enter_patch("list_own_moments", return_value=([{"tid": i, "content": xml} for i in (6, 5)], None))
        self.contacts.return_value = {"fixture": {"remark": "", "nickname": "本人", "alias": "owner"},
                                     "friend": {"remark": "张同学", "nickname": "新昵称", "alias": "zhang"}}
        page = self.page()
        self.contacts.assert_called_once()
        self.assertEqual(set(self.contacts.call_args.args[1]), {"fixture", "friend"})
        for item in page["items"]:
            self.assertEqual(item["author_display"], "本人")
            self.assertEqual(item["likes"], ["张同学"])
            self.assertNotIn("friend", str(item))

    def test_unreadable_store_is_distinct_from_empty_timeline(self):
        query = self.enter_patch("list_own_moments", return_value=([], None))
        self.assertEqual(self.page(), {"items": [], "next_cursor": None, "warnings": []})
        query.side_effect = SourceError("缺少 sns/sns.db")
        with self.assertRaises(HTTPException) as missing:
            self.page()
        self.assertEqual(missing.exception.status_code, 502)
        self.assertIn("sns/sns.db", missing.exception.detail)

    def test_only_verifiable_assets_of_a_currently_visible_post_are_served(self):
        digest = "1" * 32
        item = {"id": "-9", "media": [{"kind": "image"}]}
        hints = [{"md5": "", "thumb_md5": digest}]
        row = {"tid": "-9", "content": "<xml/>"}
        self.enter_patch("parse_moment_with_media", return_value=(item, hints))
        get_row = self.enter_patch("get_own_moment", return_value=row)
        asset = self.enter_patch("local_moment_media", return_value=(Path("local-cover.png"), "image/png"))
        reader.attach_moment_media(self.source, self.reference, item, hints, ())
        url = item["media"][0]["url"]
        self.assertIn("post_id=-9", url)
        self.assertIn("thumbnail=1", url)
        self.assertNotIn(digest, url)
        response = reader.read_own_moment_media(self.reference, "-9", 0, True)
        self.assertEqual(response.media_type, "image/png")
        self.assertIn("no-store", response.headers["cache-control"])
        asset.assert_called_with(self.source, "image", digest, cache_roots=None)
        get_row.return_value = None
        asset.reset_mock()
        with self.assertRaises(HTTPException) as missing:
            reader.read_own_moment_media(self.reference, "-9", 0, True)
        self.assertEqual(missing.exception.status_code, 404)
        asset.assert_not_called()

    def test_fetch_requires_an_owned_post_and_an_explicit_download_then_reuses_disk(self):
        remote = {"url": "https://mmsns.qpic.cn/mmsns/aaaaaaaaaaaaaaaaaaaaaaaa/0", "token": "private-fixture"}
        hint = {"md5": "", "thumb_md5": "", "remote": remote}
        post = {"id": "-5", "media": [{"kind": "image"}]}
        row = {"tid": "-5", "content": "<xml/>"}
        self.enter_patch("get_own_moment", return_value=row)
        self.enter_patch("parse_moment_with_media", return_value=(post, [hint]))
        cached = self.enter_patch("cached_cdn_image", return_value=None)
        file = (Path("fetched.jpg"), "image/jpeg")
        fetch = self.enter_patch("fetch_cdn_image", return_value=file)
        reader.attach_moment_media(self.source, self.reference, post, [hint], ())
        self.assertIn("download=1", post["media"][0]["load_url"])
        self.assertNotIn("private-fixture", str(post))
        self.assertNotIn("qpic.cn", str(post))
        with self.assertRaises(HTTPException) as missing:
            reader.read_own_moment_media(self.reference, "-5", 0, False)
        self.assertEqual(missing.exception.status_code, 404)
        fetch.assert_not_called()
        self.assertEqual(reader.read_own_moment_media(self.reference, "-5", 0, False, True).media_type, "image/jpeg")
        fetch.assert_called_once()
        cached.return_value = file
        self.assertEqual(reader.read_own_moment_media(self.reference, "-5", 0, False).media_type, "image/jpeg")
        fetch.assert_called_once()

    def test_comment_asset_url_is_bound_to_the_visible_attachment(self):
        hint = {"md5": "", "thumb_md5": "", "remote": {"url": "https://mmsns.qpic.cn/one"}}
        post = {"id": "-5", "media": [], "comments": [{"media": [{"kind": "image"}]}]}
        def parse(*args, comment_media_hints, **kwargs):
            comment_media_hints[(0, 0)] = hint
            return post, []
        self.enter_patch("parse_moment_with_media", side_effect=parse)
        self.enter_patch("get_own_moment", return_value={"tid": "-5", "content": "<xml/>"})
        self.enter_patch("cached_cdn_image", return_value=None)
        fetch = self.enter_patch("fetch_cdn_image", return_value=(Path("picture.png"), "image/png"))
        reader.attach_moment_media(self.source, self.reference, post, [], (), {(0, 0): hint})
        asset_url = post["comments"][0]["media"][0]["load_url"]
        self.assertIn("comment=0", asset_url)
        signature = reader.moment_image_ref(hint)
        self.assertIn(signature, asset_url)
        self.assertEqual(reader.read_own_moment_media(self.reference, "-5", 0, False, True, 0, signature).media_type, "image/png")
        hint["remote"]["url"] += "-different"
        with self.assertRaises(HTTPException) as changed:
            reader.read_own_moment_media(self.reference, "-5", 0, False, True, 0, signature)
        self.assertEqual(changed.exception.status_code, 409)
        fetch.assert_called_once()
