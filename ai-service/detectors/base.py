"""Shared data contracts for SYNORA Phase 4.1 face detection modules."""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import asdict, dataclass, field
from typing import Any, Literal

import numpy as np

FaceDetectionStatus = Literal[
    "face_detected",
    "multiple_faces",
    "no_face",
    "poor_lighting",
]
LightingStatus = Literal["ok", "low_light", "very_dark", "overexposed"]
ConfidenceType = Literal["model", "heuristic"]


class FrameValidationError(ValueError):
    """Raised when an incoming video frame fails validation before inference."""

    def __init__(self, message: str, status_code: int = 400, code: str = "invalid_frame") -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code
        self.code = code


@dataclass(frozen=True)
class FaceBoundingBox:
    """Normalized [0, 1] bounding box relative to the analyzed frame."""

    x: float
    y: float
    width: float
    height: float

    def to_dict(self) -> dict[str, float]:
        return {
            "x": round(self.x, 4),
            "y": round(self.y, 4),
            "width": round(self.width, 4),
            "height": round(self.height, 4),
        }


@dataclass(frozen=True)
class DetectedFace:
    """Single detected face bounding box and detection confidence."""

    box: FaceBoundingBox
    confidence: float

    def to_dict(self) -> dict[str, Any]:
        return {
            "box": self.box.to_dict(),
            "confidence": round(self.confidence, 4),
        }


@dataclass(frozen=True)
class LightingAssessment:
    """Frame luminance and contrast assessment for visibility diagnostics."""

    status: LightingStatus
    mean_brightness: float
    contrast_std: float
    dark_pixel_ratio: float
    bright_pixel_ratio: float
    warning: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "status": self.status,
            "meanBrightness": round(self.mean_brightness, 1),
            "contrastStd": round(self.contrast_std, 1),
            "darkPixelRatio": round(self.dark_pixel_ratio, 3),
            "brightPixelRatio": round(self.bright_pixel_ratio, 3),
            "warning": self.warning,
        }


@dataclass(frozen=True)
class FaceDetectionResult:
    """Structured Phase 4.1 face visibility response (never contains raw image data)."""

    status: FaceDetectionStatus
    face_detected: bool
    face_count: int
    multiple_faces: bool
    confidence: float | None
    confidence_type: ConfidenceType
    detector_backend: str
    model_name: str
    lighting: LightingAssessment
    processing_ms: float
    frame_width: int
    frame_height: int
    analyzed_width: int
    analyzed_height: int
    faces: list[DetectedFace] = field(default_factory=list)
    message: str = ""

    def to_api_dict(self, include_boxes: bool = False) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "ok": True,
            "phase": "4.1",
            "experimental": True,
            "status": self.status,
            "faceDetected": self.face_detected,
            "faceCount": self.face_count,
            "multipleFaces": self.multiple_faces,
            "confidence": round(self.confidence, 4) if self.confidence is not None else None,
            "confidenceType": self.confidence_type,
            "detector": {
                "backend": self.detector_backend,
                "modelName": self.model_name,
            },
            "lighting": self.lighting.to_dict(),
            "processingMs": round(self.processing_ms, 1),
            "frame": {
                "width": self.frame_width,
                "height": self.frame_height,
                "analyzedWidth": self.analyzed_width,
                "analyzedHeight": self.analyzed_height,
            },
            "privacy": {
                "frameStored": False,
                "inMemoryOnly": True,
                "externalServiceUsed": False,
            },
            "message": self.message,
            "scopeNote": (
                "Experimental face visibility detection only. "
                "Does not measure 3D head pose, eye gaze, or comprehension."
            ),
        }
        if include_boxes:
            payload["faces"] = [face.to_dict() for face in self.faces]
        return payload

    def to_raw_dict(self) -> dict[str, Any]:
        return asdict(self)


class FaceDetectorBackend(ABC):
    """Abstract interface for interchangeable face detection backends."""

    backend_id: str
    model_name: str
    confidence_type: ConfidenceType

    @abstractmethod
    def detect(self, bgr_frame: np.ndarray, enhance_contrast: bool = False) -> list[DetectedFace]:
        """Detect faces in an in-memory BGR image array without persisting it."""

    def close(self) -> None:
        """Release underlying model resources if held."""
