"""Lightweight frame lighting and exposure checks for face visibility monitoring."""

from __future__ import annotations

import cv2
import numpy as np

from .base import LightingAssessment

VERY_DARK_MEAN_THRESHOLD = 28.0
LOW_LIGHT_MEAN_THRESHOLD = 52.0
OVEREXPOSED_MEAN_THRESHOLD = 232.0
VERY_DARK_RATIO_THRESHOLD = 0.78
OVEREXPOSED_RATIO_THRESHOLD = 0.72
LOW_CONTRAST_THRESHOLD = 8.0


def assess_lighting(bgr_frame: np.ndarray) -> LightingAssessment:
    """Evaluate frame luminance and contrast on an in-memory BGR frame."""
    gray = cv2.cvtColor(bgr_frame, cv2.COLOR_BGR2GRAY)
    try:
        mean_brightness = float(np.mean(gray))
        contrast_std = float(np.std(gray))
        total_pixels = float(gray.size) if gray.size > 0 else 1.0
        dark_ratio = float(np.count_nonzero(gray < 35)) / total_pixels
        bright_ratio = float(np.count_nonzero(gray > 235)) / total_pixels
    finally:
        del gray

    if (
        mean_brightness < VERY_DARK_MEAN_THRESHOLD
        or (dark_ratio > VERY_DARK_RATIO_THRESHOLD and contrast_std < 28.0)
    ):
        return LightingAssessment(
            status="very_dark",
            mean_brightness=mean_brightness,
            contrast_std=contrast_std,
            dark_pixel_ratio=dark_ratio,
            bright_pixel_ratio=bright_ratio,
            warning="Frame is very dark. Increase lighting so your face is clearly visible.",
        )

    if mean_brightness < LOW_LIGHT_MEAN_THRESHOLD and contrast_std < 38.0:
        return LightingAssessment(
            status="low_light",
            mean_brightness=mean_brightness,
            contrast_std=contrast_std,
            dark_pixel_ratio=dark_ratio,
            bright_pixel_ratio=bright_ratio,
            warning="Low lighting detected. Face detection accuracy may be reduced.",
        )

    if (
        mean_brightness > OVEREXPOSED_MEAN_THRESHOLD
        and (bright_ratio > OVEREXPOSED_RATIO_THRESHOLD or contrast_std < LOW_CONTRAST_THRESHOLD)
    ):
        return LightingAssessment(
            status="overexposed",
            mean_brightness=mean_brightness,
            contrast_std=contrast_std,
            dark_pixel_ratio=dark_ratio,
            bright_pixel_ratio=bright_ratio,
            warning="Frame appears overexposed. Reduce direct backlight or glare.",
        )

    return LightingAssessment(
        status="ok",
        mean_brightness=mean_brightness,
        contrast_std=contrast_std,
        dark_pixel_ratio=dark_ratio,
        bright_pixel_ratio=bright_ratio,
        warning=None,
    )
