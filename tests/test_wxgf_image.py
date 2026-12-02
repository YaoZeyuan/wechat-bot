import base64
import io
import struct
import subprocess
import unittest
from unittest.mock import patch

from PIL import Image

from server.wxgf_image import decode_wxgf_still


# One 40x32 solid red HEVC frame from FFmpeg's color source and libx265 (info=0).
FRAME = base64.b64decode(
    "AAAAAUABDAH//wFgAAADAJAAAAMAAAMAHpWYCQAAAAFCAQEBYAAAAwCQAAADAAADAB6gUghZZWa5"
    "MrwFoCAAAAMAIAAAAwAhAAAAAUQBwXPQiQAAASgBrxOA9SSj/+SVH/2F54eu576BYppw"
)


def photo(width=40, height=31, frame=FRAME):
    return b"wxgf" + struct.pack(">BHHH", 19, 2, width, height) + bytes(8) + frame


class WxgfTests(unittest.TestCase):
    def test_converts_real_frame_preserving_visible_size_and_reuses_result(self):
        data = photo()
        jpeg = decode_wxgf_still(data)
        self.assertIsNotNone(jpeg)
        with Image.open(io.BytesIO(jpeg)) as image:
            self.assertEqual((image.format, image.size), ("JPEG", (40, 31)))
            red, green, blue = image.convert("RGB").getpixel((20, 15))
            self.assertGreater(red, max(green, blue) + 150)
        with patch("server.wxgf_image.subprocess.run", side_effect=AssertionError("decoded twice")):
            self.assertEqual(decode_wxgf_still(data), jpeg)

    def test_wrong_header_excessive_pixels_or_multiple_streams_do_not_launch_decoder(self):
        with patch("server.wxgf_image.subprocess.run", side_effect=AssertionError("unexpected decoder")):
            for data in (b"wxgf", photo(0), photo(16000, 16000), photo(frame=b"unknown"), photo(frame=FRAME * 2)):
                self.assertIsNone(decode_wxgf_still(data))

    def test_corrupt_payload_and_timeout_allow_thumbnail_fallback(self):
        self.assertIsNone(decode_wxgf_still(photo(frame=FRAME[:12])))
        with patch("server.wxgf_image.subprocess.run", side_effect=subprocess.TimeoutExpired("ffmpeg", 6)):
            self.assertIsNone(decode_wxgf_still(photo(39, 31)))
