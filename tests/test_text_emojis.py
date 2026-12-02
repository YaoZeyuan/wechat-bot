import hashlib
import tempfile
import unittest
from pathlib import Path

from server.text_emojis import (
    copy_text_emoji_assets,
    format_text_emoji_html,
    text_emoji_asset,
    text_emoji_labels,
)


class TextEmojiTests(unittest.TestCase):
    def test_labels_follow_local_filenames_and_reject_path_components(self):
        with tempfile.TemporaryDirectory() as directory:
            local_data = Path(directory)
            self.assertEqual(text_emoji_labels(local_data), [])
            root = local_data / "text-emojis"
            root.mkdir()
            for label in ("破涕为笑", "捂脸", "皱眉", "Emm"):
                (root / f"{label}.png").write_bytes(b"local png")
            (root / "README.txt").write_text("notice", encoding="utf-8")
            (root / "目录.png").mkdir()
            self.assertEqual(text_emoji_labels(local_data), sorted(["破涕为笑", "捂脸", "皱眉", "Emm"]))
            self.assertEqual(text_emoji_asset("捂脸", local_data), root / "捂脸.png")
            for label in ("../secret", "..\\secret", "/secret", "C:secret", "[捂脸]", "", "捂脸.", "捂脸 ", "x\x00", "x" * 65):
                with self.subTest(label=label):
                    self.assertIsNone(text_emoji_asset(label, local_data))
            self.assertIsNone(text_emoji_asset("不存在", local_data))

    def test_only_available_tokens_are_replaced_and_all_text_is_escaped(self):
        assets = {"捂脸": "resource/text-emoji/face.png", "皱眉": "resource/text-emoji/frown.png"}
        rendered = format_text_emoji_html('<script>"&[捂脸][未知]\n[皱眉]</script>', assets)
        self.assertEqual(rendered,
            '&lt;script&gt;&quot;&amp;<img class="text-emoji" src="resource/text-emoji/face.png" alt="[捂脸]">'
            '[未知]\n<img class="text-emoji" src="resource/text-emoji/frown.png" alt="[皱眉]">&lt;/script&gt;')
        self.assertEqual(format_text_emoji_html("[捂脸] & <文字>", {}), "[捂脸] &amp; &lt;文字&gt;")
        self.assertEqual(format_text_emoji_html("", assets), "")

    def test_export_uses_unique_safe_names_and_preserves_image_bytes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            local_data = root / "local"
            source = local_data / "text-emojis"
            source.mkdir(parents=True)
            images = {"破涕为笑": b"laughing image", "捂脸": b"facepalm image"}
            for label, data in images.items():
                (source / f"{label}.png").write_bytes(data)
            output = root / "export"
            assets = copy_text_emoji_assets(output, local_data)
            self.assertEqual(set(assets), set(images))
            for label, data in images.items():
                expected = "resource/text-emoji/" + hashlib.sha256(label.encode("utf-8")).hexdigest() + ".png"
                self.assertEqual(assets[label], expected)
                self.assertEqual((output / expected).read_bytes(), data)
            self.assertEqual(len(list((output / "resource/text-emoji").glob("*.png"))), 2)
            self.assertIn("腾讯", (output / "resource/text-emoji/README.txt").read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
