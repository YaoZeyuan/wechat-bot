"""Convert a local WXGF still-image partition to a browser-readable JPEG."""

import hashlib
import struct
import subprocess
from collections import OrderedDict
from threading import Lock

MAX_INPUT_BYTES = 64 * 1024 * 1024
MAX_PIXELS = 32_000_000
CACHE_BYTES = 24 * 1024 * 1024
CACHE_ENTRIES = 48
_cache = OrderedDict()
_cache_size = 0
_lock = Lock()
_VPS = b"\x00\x00\x01\x40\x01"


def decode_wxgf_still(data: bytes) -> bytes | None:
    """Decode a single HEVC image at its declared WXGF dimensions, through pipes."""
    if not data.startswith(b"wxgf") or not 12 <= len(data) <= MAX_INPUT_BYTES:
        return None
    header_size = data[4]
    width, height = struct.unpack_from(">HH", data, 7)
    if not 11 <= header_size < len(data) or not 0 < width * height <= MAX_PIXELS:
        return None
    # Each independent payload starts with an Annex B video parameter set.
    # This reader handles still photos, not animated multi-partition stickers.
    start = data.find(_VPS, header_size)
    if start == -1 or data.find(_VPS, start + len(_VPS)) != -1:
        return None
    key = hashlib.sha256(data).digest()
    global _cache_size
    with _lock:
        if key in _cache:
            _cache.move_to_end(key)
            return _cache[key]
        try:
            from imageio_ffmpeg import get_ffmpeg_exe

            args = [
                get_ffmpeg_exe(), "-hide_banner", "-nostdin", "-loglevel", "error",
                "-protocol_whitelist", "pipe", "-max_pixels", str(MAX_PIXELS),
                "-threads", "1", "-f", "hevc", "-i", "pipe:0",
                "-map", "0:v:0", "-frames:v", "1",
                "-vf", f"crop={width}:{height}:0:0:exact=1",
                "-threads", "1", "-c:v", "mjpeg", "-q:v", "2",
                "-f", "image2pipe", "pipe:1",
            ]
            result = subprocess.run(args, input=memoryview(data)[start:],
                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                    timeout=6, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        except (ImportError, OSError, RuntimeError, subprocess.TimeoutExpired):
            return None
        jpeg = result.stdout
        if result.returncode or not jpeg.startswith(b"\xff\xd8\xff") or not jpeg.endswith(b"\xff\xd9"):
            return None
        if len(jpeg) <= CACHE_BYTES:
            while _cache and (len(_cache) >= CACHE_ENTRIES or _cache_size + len(jpeg) > CACHE_BYTES):
                _cache_size -= len(_cache.popitem(last=False)[1])
            _cache[key] = jpeg
            _cache_size += len(jpeg)
        return jpeg
