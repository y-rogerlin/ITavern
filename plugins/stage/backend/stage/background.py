"""Validation for per-story custom backgrounds (persisted by the stage store)."""
from __future__ import annotations

import base64
import binascii
import re

MAX_BACKGROUND_BYTES = 8 * 1024 * 1024
MIME_EXT = {"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif"}


def _detect_mime(data: bytes) -> str:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return ""


def clean_filename(filename: str, mime: str) -> str:
    name = str(filename or "").replace("\\", "/").rsplit("/", 1)[-1]
    name = re.sub(r"[\x00-\x1f\x7f]", "", name).strip()[:120]
    return name or ("background" + MIME_EXT[mime])


def validate_background(mime: str, data: bytes, filename: str = "") -> tuple[str, str, bytes]:
    """Return canonical (mime, filename, bytes), rejecting spoofed or oversized inputs."""
    if not isinstance(data, (bytes, bytearray)):
        raise ValueError("背景图片数据无效")
    raw = bytes(data)
    if not raw:
        raise ValueError("背景图片为空")
    if len(raw) > MAX_BACKGROUND_BYTES:
        raise ValueError("背景图片不能超过 8 MB")
    detected = _detect_mime(raw)
    if detected not in MIME_EXT:
        raise ValueError("仅支持 PNG、JPEG、WebP 或 GIF 图片")
    declared = str(mime or detected).strip().lower()
    if declared == "image/jpg":
        declared = "image/jpeg"
    if declared != detected:
        raise ValueError("图片声明格式与实际内容不一致")
    return detected, clean_filename(filename, detected), raw


def parse_data_url(text: str, filename: str = "") -> tuple[str, str, bytes]:
    if not isinstance(text, str) or len(text) > (MAX_BACKGROUND_BYTES + 2) // 3 * 4 + 256:
        raise ValueError("背景图片不能超过 8 MB")
    match = re.fullmatch(r"data:(image/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)", text)
    if not match:
        raise ValueError("请上传有效的本地图片文件")
    try:
        raw = base64.b64decode(re.sub(r"\s+", "", match.group(2)), validate=True)
    except (binascii.Error, ValueError):
        raise ValueError("背景图片的 Base64 内容无效")
    return validate_background(match.group(1), raw, filename)
