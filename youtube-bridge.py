import json
import re
import struct
import sys
from urllib.parse import urlsplit


VIDEO_ID = re.compile(r"[A-Za-z0-9_-]{11}\Z")
MAX_MESSAGE = 64 * 1024


class QuietLog:
    def debug(self, _message):
        pass

    warning = error = debug


def resolve(video_id):
    from yt_dlp import YoutubeDL

    if not isinstance(video_id, str) or not VIDEO_ID.fullmatch(video_id):
        raise ValueError("Invalid YouTube video ID.")

    with YoutubeDL({
        "quiet": True,
        "skip_download": True,
        "noplaylist": True,
        "cachedir": False,
        "socket_timeout": 10,
        "logger": QuietLog(),
    }) as downloader:
        info = downloader.extract_info("https://www.youtube.com/watch?v=" + video_id, download=False)

    if info.get("id") != video_id or info.get("is_live") or info.get("availability") not in (None, "public", "unlisted"):
        return {"formats": [], "adaptive": []}

    result = {"formats": [], "adaptive": []}
    for entry in info.get("formats", []):
        media_url = entry.get("url") or ""
        url = urlsplit(media_url)
        if (
            entry.get("protocol") != "https"
            or entry.get("has_drm")
            or entry.get("ext") not in ("mp4", "m4a", "webm")
            or url.scheme != "https"
            or not (url.hostname or "").endswith(".googlevideo.com")
            or url.path != "/videoplayback"
        ):
            continue
        has_video = entry.get("vcodec") not in (None, "none")
        has_audio = entry.get("acodec") not in (None, "none")
        if not (has_video or has_audio):
            continue
        kind = "video" if has_video else "audio"
        container = "mp4" if entry["ext"] in ("mp4", "m4a") else "webm"
        bitrate = entry.get("tbr") or entry.get("abr") or 0
        result["formats" if has_video and has_audio else "adaptive"].append({
            "url": media_url, "mime": kind + "/" + container,
            "width": entry.get("width"), "height": entry.get("height"),
            "fps": entry.get("fps"), "bitrate": int(bitrate * 1000),
            "size": entry.get("filesize") or entry.get("filesize_approx"),
        })
    return result


def main():
    header = sys.stdin.buffer.read(4)
    if len(header) != 4:
        return
    size = struct.unpack("<I", header)[0]
    if not 0 < size <= MAX_MESSAGE:
        return
    try:
        request = json.loads(sys.stdin.buffer.read(size))
        response = {"ok": True, **resolve(request.get("videoId"))}
    except Exception:
        response = {"ok": False}

    payload = json.dumps(response, ensure_ascii=True, separators=(",", ":")).encode("utf-8")
    if len(payload) > 512 * 1024:
        payload = b'{"ok":false}'
    sys.stdout.buffer.write(struct.pack("<I", len(payload)))
    sys.stdout.buffer.write(payload)
    sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
