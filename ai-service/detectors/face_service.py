"""Orchestrator for Phase 4.1 in-memory face detection and visibility monitoring."""

from __future__ import annotations

import logging
import os
import time
from typing import Literal

from .base import FaceDetectionResult, FaceDetectionStatus, FaceDetectorBackend
from .image_io import decode_base64_image
from .lighting import assess_lighting

BackendPreference = Literal["auto", "mediapipe", "opencv"]
logger = logging.getLogger("synora.ai")


class FaceDetectionService:
    """Loads the preferred available face detector and analyzes frames strictly in memory."""

    def __init__(
        self,
        backend_preference: BackendPreference | None = None,
        detector_override: FaceDetectorBackend | None = None,
    ) -> None:
        self._available_backends: list[str] = []
        self._init_errors: dict[str, str] = {}
        self._backend: FaceDetectorBackend | None = None

        if detector_override is not None:
            self._backend = detector_override
            self._available_backends = [detector_override.backend_id]
            return

        pref_raw = (
            backend_preference
            or os.environ.get("AI_FACE_DETECTOR_BACKEND", "auto")
        ).strip().lower()
        order: list[str]
        if pref_raw == "mediapipe":
            order = ["mediapipe"]
        elif pref_raw == "opencv":
            order = ["opencv"]
        else:
            order = ["mediapipe", "opencv"]

        for candidate in order:
            detector = self._try_load(candidate)
            if detector is not None:
                self._available_backends.append(candidate)
                if self._backend is None:
                    self._backend = detector
                else:
                    detector.close()

        # Also probe alternate backend availability for health metadata without keeping it loaded
        for other in ("mediapipe", "opencv"):
            if other not in order and other not in self._available_backends:
                probe = self._try_load(other)
                if probe is not None:
                    self._available_backends.append(other)
                    probe.close()

    def _try_load(self, name: str) -> FaceDetectorBackend | None:
        try:
            if name == "mediapipe":
                from .mediapipe_detector import MediaPipeFaceDetector

                return MediaPipeFaceDetector()
            if name == "opencv":
                from .opencv_detector import OpenCVHaarFaceDetector

                return OpenCVHaarFaceDetector()
        except Exception as exc:
            self._init_errors[name] = type(exc).__name__
            logger.warning(
                "Face detector backend '%s' could not be loaded (%s: %s)",
                name,
                type(exc).__name__,
                exc,
            )
        return None

    @property
    def is_ready(self) -> bool:
        return self._backend is not None

    @property
    def active_backend_id(self) -> str | None:
        return self._backend.backend_id if self._backend else None

    def get_metadata(self) -> dict[str, object]:
        if self._backend is None:
            return {
                "ready": False,
                "backend": None,
                "modelName": None,
                "confidenceType": None,
                "availableBackends": list(self._available_backends),
            }
        return {
            "ready": True,
            "backend": self._backend.backend_id,
            "modelName": self._backend.model_name,
            "confidenceType": self._backend.confidence_type,
            "availableBackends": list(self._available_backends),
        }

    def analyze_base64_frame(self, image_base64: str) -> FaceDetectionResult:
        if self._backend is None:
            raise RuntimeError("No face detection backend is available.")

        started = time.perf_counter()
        frame, orig_w, orig_h = decode_base64_image(image_base64)
        try:
            analyzed_h, analyzed_w = int(frame.shape[0]), int(frame.shape[1])
            lighting = assess_lighting(frame)

            enhance = lighting.status in ("low_light", "very_dark")
            faces = self._backend.detect(frame, enhance_contrast=False)
            if not faces and enhance:
                faces = self._backend.detect(frame, enhance_contrast=True)
        finally:
            # Explicitly release frame reference immediately after inference
            del frame

        elapsed_ms = (time.perf_counter() - started) * 1000.0
        face_count = len(faces)
        top_confidence = faces[0].confidence if faces else None

        status: FaceDetectionStatus
        message: str
        if face_count == 1:
            status = "face_detected"
            if lighting.warning:
                message = f"Face detected. {lighting.warning}"
            else:
                message = "One face is clearly visible in the sampled frame."
        elif face_count > 1:
            status = "multiple_faces"
            message = f"{face_count} faces detected in the sampled frame."
        elif lighting.status in ("very_dark", "low_light", "overexposed"):
            status = "poor_lighting"
            message = lighting.warning or "Lighting is too poor to reliably detect a face."
        else:
            status = "no_face"
            message = "No face detected in the sampled frame."

        return FaceDetectionResult(
            status=status,
            face_detected=face_count > 0,
            face_count=face_count,
            multiple_faces=face_count > 1,
            confidence=top_confidence,
            confidence_type=self._backend.confidence_type,
            detector_backend=self._backend.backend_id,
            model_name=self._backend.model_name,
            lighting=lighting,
            processing_ms=elapsed_ms,
            frame_width=orig_w,
            frame_height=orig_h,
            analyzed_width=analyzed_w,
            analyzed_height=analyzed_h,
            faces=faces,
            message=message,
        )

    def close(self) -> None:
        if self._backend is not None:
            self._backend.close()
            self._backend = None
