"""OpenCV Haar cascade face detection backend (in-memory only, zero extra model downloads)."""

from __future__ import annotations

import math
import os

import cv2
import numpy as np

from .base import DetectedFace, FaceBoundingBox, FaceDetectorBackend


def _weight_to_heuristic_confidence(level_weight: float) -> float:
    """Map OpenCV Haar cascade stage weight to a bounded heuristic score in [0.15, 0.99]."""
    z = max(-8.0, min(8.0, (float(level_weight) - 1.8) * 0.7))
    return max(0.15, min(0.99, 1.0 / (1.0 + math.exp(-z))))


def _iou(a: FaceBoundingBox, b: FaceBoundingBox) -> float:
    x1 = max(a.x, b.x)
    y1 = max(a.y, b.y)
    x2 = min(a.x + a.width, b.x + b.width)
    y2 = min(a.y + a.height, b.y + b.height)
    inter_w = max(0.0, x2 - x1)
    inter_h = max(0.0, y2 - y1)
    inter = inter_w * inter_h
    if inter <= 0.0:
        return 0.0
    union = (a.width * a.height) + (b.width * b.height) - inter
    return inter / union if union > 0.0 else 0.0


class OpenCVHaarFaceDetector(FaceDetectorBackend):
    """Frontal face detector using OpenCV's bundled Haar cascade classifier."""

    backend_id = "opencv"
    model_name = "OpenCV Haar Cascade (haarcascade_frontalface_default)"
    confidence_type = "heuristic"

    def __init__(self) -> None:
        cascade_path = os.path.join(
            cv2.data.haarcascades,
            "haarcascade_frontalface_default.xml",
        )
        classifier = cv2.CascadeClassifier(cascade_path)
        if classifier.empty():
            raise RuntimeError("Failed to load OpenCV frontal face Haar cascade.")
        self._classifier = classifier

    def detect(self, bgr_frame: np.ndarray, enhance_contrast: bool = False) -> list[DetectedFace]:
        if bgr_frame is None or bgr_frame.size == 0:
            return []

        frame_h, frame_w = int(bgr_frame.shape[0]), int(bgr_frame.shape[1])
        gray = cv2.cvtColor(bgr_frame, cv2.COLOR_BGR2GRAY)
        try:
            if enhance_contrast:
                clahe = cv2.createCLAHE(clipLimit=2.5, tileGridSize=(8, 8))
                proc = clahe.apply(gray)
            else:
                proc = cv2.equalizeHist(gray)

            min_side = max(28, int(min(frame_w, frame_h) * 0.09))
            rects, _reject_levels, level_weights = self._classifier.detectMultiScale3(
                proc,
                scaleFactor=1.1,
                minNeighbors=5,
                minSize=(min_side, min_side),
                flags=cv2.CASCADE_SCALE_IMAGE,
                outputRejectLevels=True,
            )
        finally:
            del gray
            if "proc" in locals():
                del proc

        if len(rects) == 0:
            return []

        weights_flat = np.asarray(level_weights).reshape(-1) if len(level_weights) > 0 else []
        candidates: list[DetectedFace] = []
        for idx, (x, y, w, h) in enumerate(rects):
            nx = max(0.0, min(1.0, float(x) / float(frame_w)))
            ny = max(0.0, min(1.0, float(y) / float(frame_h)))
            nw = max(0.0, min(1.0 - nx, float(w) / float(frame_w)))
            nh = max(0.0, min(1.0 - ny, float(h) / float(frame_h)))
            raw_weight = float(weights_flat[idx]) if idx < len(weights_flat) else 1.5
            candidates.append(
                DetectedFace(
                    box=FaceBoundingBox(x=nx, y=ny, width=nw, height=nh),
                    confidence=_weight_to_heuristic_confidence(raw_weight),
                )
            )

        candidates.sort(key=lambda f: (f.confidence, f.box.width * f.box.height), reverse=True)
        # Suppress heavily overlapping duplicate detections
        filtered: list[DetectedFace] = []
        for cand in candidates:
            if all(_iou(cand.box, kept.box) < 0.45 for kept in filtered):
                filtered.append(cand)
        return filtered
