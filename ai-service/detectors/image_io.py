"""Strict in-memory image decoding and validation (zero disk writes)."""

from __future__ import annotations

import base64
import binascii
import re
import struct
from typing import Tuple

import cv2
import numpy as np

from .base import FrameValidationError

MAX_IMAGE_BYTES = 512 * 1024  # 512 KB decoded
MAX_BASE64_CHARS = int(MAX_IMAGE_BYTES * 4 / 3) + 128
MIN_DIMENSION = 32
MAX_DIMENSION = 1920
MAX_PIXELS = 1920 * 1920
MAX_ANALYZE_EDGE = 640

_DATA_URL_RE = re.compile(
    r"^data:image/(jpeg|jpg|png|webp);base64,",
    re.IGNORECASE,
)


def _detect_format_and_dimensions(raw: bytes) -> Tuple[str, int, int] | None:
    """Inspect JPEG/PNG/WebP header dimensions without fully decoding pixel buffers."""
    n = len(raw)
    if n < 24:
        return None

    # PNG: 8-byte signature + IHDR chunk
    if raw[:8] == b"\x89PNG\r\n\x1a\n" and raw[12:16] == b"IHDR":
        width, height = struct.unpack(">II", raw[16:24])
        return ("png", width, height)

    # JPEG: walk markers until a Start-Of-Frame segment
    if raw[:3] == b"\xff\xd8\xff":
        idx = 2
        while idx + 4 < n:
            if raw[idx] != 0xFF:
                idx += 1
                continue
            while idx < n and raw[idx] == 0xFF:
                idx += 1
            if idx >= n:
                break
            marker = raw[idx]
            idx += 1
            if marker in (0xD8, 0xD9, 0x01) or (0xD0 <= marker <= 0xD7):
                continue
            if idx + 2 > n:
                break
            seg_len = struct.unpack(">H", raw[idx : idx + 2])[0]
            if seg_len < 2 or idx + seg_len > n:
                break
            if marker in (
                0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7,
                0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF,
            ):
                if seg_len < 7:
                    return None
                height, width = struct.unpack(">HH", raw[idx + 3 : idx + 7])
                return ("jpeg", width, height)
            idx += seg_len
        return None

    # WebP: RIFF....WEBP followed by VP8 / VP8L / VP8X
    if raw[:4] == b"RIFF" and raw[8:12] == b"WEBP" and n >= 30:
        chunk = raw[12:16]
        if chunk == b"VP8X":
            width = 1 + int.from_bytes(raw[24:27], "little")
            height = 1 + int.from_bytes(raw[27:30], "little")
            return ("webp", width, height)
        if chunk == b"VP8 " and raw[23:26] == b"\x9d\x01\x2a":
            width, height = struct.unpack("<HH", raw[26:30])
            return ("webp", width & 0x3FFF, height & 0x3FFF)
        if chunk == b"VP8L" and raw[20] == 0x2F and n >= 25:
            bits = struct.unpack("<I", raw[21:25])[0]
            width = (bits & 0x3FFF) + 1
            height = ((bits >> 14) & 0x3FFF) + 1
            return ("webp", width, height)
        return None

    return None


def decode_base64_image(image_base64: str) -> Tuple[np.ndarray, int, int]:
    """Validate and decode a base64 JPEG/PNG/WebP image strictly in memory.

    Returns (bgr_frame_resized_for_analysis, original_width, original_height).
    """
    if not isinstance(image_base64, str):
        raise FrameValidationError("Frame payload must be a base64-encoded image string.")

    trimmed = image_base64.strip()
    if not trimmed:
        raise FrameValidationError("Frame payload is empty.")

    if len(trimmed) > MAX_BASE64_CHARS:
        raise FrameValidationError(
            "Frame exceeds the 512 KB maximum size limit.",
            status_code=413,
            code="frame_too_large",
        )

    if trimmed.lower().startswith("data:"):
        match = _DATA_URL_RE.match(trimmed)
        if not match:
            raise FrameValidationError(
                "Unsupported image format. Only JPEG, PNG, and WebP frames are accepted.",
                status_code=400,
                code="unsupported_format",
            )
        b64_part = trimmed[match.end() :]
    else:
        b64_part = trimmed

    try:
        raw_bytes = base64.b64decode(b64_part, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise FrameValidationError("Invalid base64 image encoding.") from exc

    if not raw_bytes:
        raise FrameValidationError("Decoded image payload is empty.")

    if len(raw_bytes) > MAX_IMAGE_BYTES:
        raise FrameValidationError(
            "Frame exceeds the 512 KB maximum size limit.",
            status_code=413,
            code="frame_too_large",
        )

    header = _detect_format_and_dimensions(raw_bytes)
    if header is None:
        raise FrameValidationError(
            "Unsupported or corrupted image header. Provide a valid JPEG, PNG, or WebP frame.",
            status_code=400,
            code="invalid_frame",
        )

    _, header_w, header_h = header
    if header_w < MIN_DIMENSION or header_h < MIN_DIMENSION:
        raise FrameValidationError(
            f"Frame dimensions must be at least {MIN_DIMENSION}x{MIN_DIMENSION} pixels.",
            status_code=400,
            code="frame_too_small",
        )
    if (
        header_w > MAX_DIMENSION
        or header_h > MAX_DIMENSION
        or (header_w * header_h) > MAX_PIXELS
    ):
        raise FrameValidationError(
            f"Frame dimensions exceed the maximum {MAX_DIMENSION}x{MAX_DIMENSION} limit.",
            status_code=413,
            code="frame_dimensions_too_large",
        )

    np_buf = np.frombuffer(raw_bytes, dtype=np.uint8)
    decoded = cv2.imdecode(np_buf, cv2.IMREAD_COLOR)
    del np_buf
    del raw_bytes

    if decoded is None or decoded.size == 0 or decoded.ndim != 3:
        raise FrameValidationError("Unable to decode image frame.")

    orig_h, orig_w = int(decoded.shape[0]), int(decoded.shape[1])
    if orig_w < MIN_DIMENSION or orig_h < MIN_DIMENSION:
        del decoded
        raise FrameValidationError(
            f"Frame dimensions must be at least {MIN_DIMENSION}x{MIN_DIMENSION} pixels.",
        )

    max_edge = max(orig_w, orig_h)
    if max_edge > MAX_ANALYZE_EDGE:
        scale = MAX_ANALYZE_EDGE / float(max_edge)
        new_w = max(MIN_DIMENSION, int(round(orig_w * scale)))
        new_h = max(MIN_DIMENSION, int(round(orig_h * scale)))
        resized = cv2.resize(decoded, (new_w, new_h), interpolation=cv2.INTER_AREA)
        del decoded
        return resized, orig_w, orig_h

    return decoded, orig_w, orig_h
