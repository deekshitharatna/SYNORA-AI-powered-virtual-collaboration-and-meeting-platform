"""MediaPipe BlazeFace short-range face detection backend (in-memory only)."""

from __future__ import annotations

import threading
from typing import Any

import cv2
import numpy as np

from .base import DetectedFace, FaceBoundingBox, FaceDetectorBackend


def _clamp01(value: float) -> float:
    return max(0.0, min(1.0, float(value)))


class MediaPipeFaceDetector(FaceDetectorBackend):
    """Wraps MediaPipe FaceDetection (BlazeFace short-range, model_selection=0)."""

    backend_id = "mediapipe"
    model_name = "MediaPipe FaceDetection (BlazeFace short-range)"
    confidence_type = "model"

    def __init__(self, min_detection_confidence: float = 0.5) -> None:
        import mediapipe as mp  # type: ignore[import-untyped]

        solutions = getattr(mp, "solutions", None)
        face_detection_mod = getattr(solutions, "face_detection", None) if solutions else None
        if face_detection_mod is None:
            raise RuntimeError(
                "Installed MediaPipe version does not expose mp.solutions.face_detection."
            )

        self._lock = threading.Lock()
        self._detector: Any = face_detection_mod.FaceDetection(
            model_selection=0,
            min_detection_confidence=min_detection_confidence,
        )

    def detect(self, bgr_frame: np.ndarray, enhance_contrast: bool = False) -> list[DetectedFace]:
        if bgr_frame is None or bgr_frame.size == 0:
            return []

        work_frame = bgr_frame
        created_work = False
        if enhance_contrast:
            lab = cv2.cvtColor(bgr_frame, cv2.COLOR_BGR2LAB)
            l_chan, a_chan, b_chan = cv2.split(lab)
            clahe = cv2.createCLAHE(clipLimit=2.2, tileGridSize=(8, 8))
            l_eq = clahe.apply(l_chan)
            merged = cv2.merge((l_eq, a_chan, b_chan))
            work_frame = cv2.cvtColor(merged, cv2.COLOR_LAB2BGR)
            created_work = True
            del lab, l_chan, a_chan, b_chan, l_eq, merged

        rgb_frame = cv2.cvtColor(work_frame, cv2.COLOR_BGR2RGB)
        if created_work:
            del work_frame

        try:
            rgb_frame.flags.writeable = False
            with self._lock:
                results = self._detector.process(rgb_frame)
        finally:
            del rgb_frame

        detections = getattr(results, "detections", None) or []
        faces: list[DetectedFace] = []
        for det in detections:
            scores = getattr(det, "score", None) or []
            confidence = _clamp01(scores[0]) if scores else 0.0
            rel_box = det.location_data.relative_bounding_box
            x = _clamp01(rel_box.xmin)
            y = _clamp01(rel_box.ymin)
            w = _clamp01(min(rel_box.width, 1.0 - x))
            h = _clamp01(min(rel_box.height, 1.0 - y))
            if w <= 0.01 or h <= 0.01:
                continue
            faces.append(
                DetectedFace(
                    box=FaceBoundingBox(x=x, y=y, width=w, height=h),
                    confidence=confidence,
                )
            )

        faces.sort(key=lambda f: (f.confidence, f.box.width * f.box.height), reverse=True)
        return faces

    def close(self) -> None:
        with self._lock:
            if self._detector is not None:
                try:
                    self._detector.close()
                except Exception:
                    pass
                self._detector = None
