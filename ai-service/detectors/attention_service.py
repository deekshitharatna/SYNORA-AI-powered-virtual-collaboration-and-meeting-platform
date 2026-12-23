"""Phase 4.2 attention-analytics foundation orchestrator (strictly in-memory).

Combines MediaPipe Face Mesh (468-point facial landmarks) with OpenCV solvePnP
to estimate physical head orientation (yaw, pitch, roll) relative to the camera.

Falls back honestly to basic face visibility when MediaPipe Face Mesh cannot be
loaded on a host platform (never fabricating head-pose angles).
"""

from __future__ import annotations

from dataclasses import dataclass
import logging
import threading
import time
from typing import Any, Literal

import cv2
import numpy as np

from .base import LightingAssessment
from .face_service import FaceDetectionService
from .head_pose import (
    CANONICAL_LANDMARK_IDS,
    CANONICAL_LANDMARK_NAMES,
    COORDINATE_FRAME,
    DEFAULT_THRESHOLDS,
    FIT_METRIC_DESCRIPTION,
    FIT_SCORE_FORMULA,
    HeadPoseAngles,
    OrientationAlignment,
    OrientationThresholds,
    estimate_head_pose,
    load_orientation_thresholds_from_env,
)
from .image_io import decode_base64_image
from .lighting import assess_lighting

logger = logging.getLogger("synora.ai")

AttentionApiStatus = Literal[
    "orientation_detected",
    "basic_visibility_only",
    "multiple_faces",
    "no_face",
    "poor_lighting",
    "insufficient_data",
]

ALIGNMENT_MESSAGES: dict[OrientationAlignment, str] = {
    "camera_aligned": "Head orientation is aligned near the camera axis.",
    "tilted_downward": "Head is tilted downward relative to the camera axis.",
    "off_axis": "Head is oriented off-axis relative to the camera.",
    "turned_away": "Head is turned strongly away from the camera axis.",
    "multiple_faces": "Multiple faces are visible in the sampled frame; orientation is not attributed to one participant.",
    "insufficient_data": "Insufficient facial visibility to estimate head orientation.",
}

SCOPE_NOTE = (
    "Experimental physical head orientation only (unmirrored camera frame). "
    "Head direction and geometric fit score do NOT measure cognitive attention, "
    "comprehension, or engagement."
)


@dataclass(frozen=True)
class CanonicalLandmarkPoint:
    """Normalized [0, 1] coordinate of a single canonical pose landmark."""

    name: str
    x: float
    y: float

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "x": round(self.x, 4),
            "y": round(self.y, 4),
        }


@dataclass(frozen=True)
class AttentionAnalysisResult:
    """Structured Phase 4.2 response (zero raw frames or persistent biometrics)."""

    status: AttentionApiStatus
    alignment: OrientationAlignment
    face_count: int
    confidence: float | None
    confidence_type: Literal["geometric_fit", "model", "heuristic"] | None
    pose_supported: bool
    backend: str
    model_name: str
    lighting: LightingAssessment
    processing_ms: float
    frame_width: int
    frame_height: int
    analyzed_width: int
    analyzed_height: int
    message: str
    orientation: HeadPoseAngles | None = None
    landmarks: list[CanonicalLandmarkPoint] | None = None
    thresholds: OrientationThresholds = DEFAULT_THRESHOLDS

    def to_api_dict(self, include_landmarks: bool = False) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "ok": True,
            "phase": "4.2",
            "experimental": True,
            "status": self.status,
            "alignment": self.alignment,
            "poseSupported": self.pose_supported,
            "orientation": self.orientation.to_orientation_dict() if self.orientation else None,
            "faceDetected": self.face_count > 0,
            "faceCount": self.face_count,
            "multipleFaces": self.face_count > 1,
            "confidence": round(self.confidence, 4) if self.confidence is not None else None,
            "confidenceType": self.confidence_type,
            "coordinateFrame": COORDINATE_FRAME,
            "thresholds": self.thresholds.to_dict(),
            "fitMetricDescription": (
                FIT_METRIC_DESCRIPTION if self.confidence_type == "geometric_fit" else None
            ),
            "detector": {
                "backend": self.backend,
                "modelName": self.model_name,
            },
            "lighting": {
                "status": self.lighting.status,
                "meanBrightness": round(self.lighting.mean_brightness, 1),
                "contrastStd": round(self.lighting.contrast_std, 1),
                "darkPixelRatio": round(self.lighting.dark_pixel_ratio, 3),
                "brightPixelRatio": round(self.lighting.bright_pixel_ratio, 3),
                "warning": self.lighting.warning,
            },
            "diagnostics": (
                self.orientation.to_diagnostics_dict()
                if self.orientation
                else {
                    "headTurn": "unavailable",
                    "verticalTilt": "unavailable",
                    "coordinateFrame": COORDINATE_FRAME,
                }
            ),
            "frame": {
                "width": self.frame_width,
                "height": self.frame_height,
                "analyzedWidth": self.analyzed_width,
                "analyzedHeight": self.analyzed_height,
            },
            "privacy": {
                "storesFrames": False,
                "frameStored": False,
                "inMemoryOnly": True,
                "externalServiceUsed": False,
            },
            "processingMs": round(self.processing_ms, 1),
            "message": self.message,
            "scopeNote": SCOPE_NOTE,
        }
        if include_landmarks and self.landmarks:
            payload["landmarks"] = [pt.to_dict() for pt in self.landmarks]
        return payload


class AttentionAnalyticsService:
    """Thread-safe in-memory head-pose estimation backed by MediaPipe Face Mesh + solvePnP."""

    def __init__(
        self,
        face_service: FaceDetectionService | None = None,
        disable_face_mesh: bool = False,
        min_detection_confidence: float = 0.5,
        thresholds: OrientationThresholds | None = None,
    ) -> None:
        self._lock = threading.Lock()
        self._face_mesh: Any = None
        self._face_service = face_service
        self._owns_face_service = False
        self._backend_id = "unavailable"
        self._model_name = "Unavailable"
        self._pose_supported = False
        self._init_error: str | None = None
        self._thresholds = (
            thresholds if thresholds is not None else load_orientation_thresholds_from_env()
        )

        if not disable_face_mesh:
            self._init_face_mesh(min_detection_confidence)

        if self._face_mesh is None:
            if self._face_service is None:
                self._face_service = FaceDetectionService()
                self._owns_face_service = True
            if self._face_service.is_ready:
                meta = self._face_service.get_metadata()
                self._backend_id = str(meta.get("backend") or "fallback")
                self._model_name = str(meta.get("modelName") or "Basic Face Visibility")
                self._pose_supported = False

    def _init_face_mesh(self, min_detection_confidence: float) -> None:
        try:
            import mediapipe as mp  # type: ignore[import-untyped]

            solutions = getattr(mp, "solutions", None)
            face_mesh_mod = getattr(solutions, "face_mesh", None) if solutions else None
            if face_mesh_mod is None:
                raise RuntimeError("Installed MediaPipe does not expose mp.solutions.face_mesh.")

            self._face_mesh = face_mesh_mod.FaceMesh(
                static_image_mode=True,
                max_num_faces=3,
                refine_landmarks=False,
                min_detection_confidence=min_detection_confidence,
            )
            self._backend_id = "mediapipe_face_mesh"
            self._model_name = "MediaPipe Face Mesh (468 landmarks) + OpenCV solvePnP"
            self._pose_supported = True
        except Exception as exc:
            self._init_error = type(exc).__name__
            logger.warning(
                "MediaPipe Face Mesh could not be initialized (%s: %s). "
                "Head-pose estimation will fall back to basic visibility only.",
                type(exc).__name__,
                exc,
            )

    @property
    def is_ready(self) -> bool:
        return self._face_mesh is not None or bool(
            self._face_service is not None and self._face_service.is_ready
        )

    @property
    def pose_supported(self) -> bool:
        return self._pose_supported

    def get_metadata(self) -> dict[str, Any]:
        return {
            "ready": self.is_ready,
            "poseSupported": self._pose_supported,
            "backend": self._backend_id if self.is_ready else None,
            "modelName": self._model_name if self.is_ready else None,
            "confidenceType": "geometric_fit" if self._pose_supported else None,
            "coordinateFrame": COORDINATE_FRAME,
            "fitFormula": FIT_SCORE_FORMULA if self._pose_supported else None,
            "fitMetricDescription": FIT_METRIC_DESCRIPTION if self._pose_supported else None,
            "thresholds": self._thresholds.to_dict(),
            "fallbackReason": self._init_error,
        }

    def _enhance_contrast(self, bgr_frame: np.ndarray) -> np.ndarray:
        lab = cv2.cvtColor(bgr_frame, cv2.COLOR_BGR2LAB)
        l_chan, a_chan, b_chan = cv2.split(lab)
        clahe = cv2.createCLAHE(clipLimit=2.2, tileGridSize=(8, 8))
        l_eq = clahe.apply(l_chan)
        merged = cv2.merge((l_eq, a_chan, b_chan))
        out = cv2.cvtColor(merged, cv2.COLOR_LAB2BGR)
        del lab, l_chan, a_chan, b_chan, l_eq, merged
        return out

    def _run_face_mesh(self, bgr_frame: np.ndarray) -> list[Any]:
        rgb = cv2.cvtColor(bgr_frame, cv2.COLOR_BGR2RGB)
        try:
            rgb.flags.writeable = False
            with self._lock:
                if self._face_mesh is None:
                    raise RuntimeError("Face Mesh backend is closed.")
                results = self._face_mesh.process(rgb)
        finally:
            del rgb
        return list(getattr(results, "multi_face_landmarks", None) or [])

    def analyze_base64_frame(
        self,
        image_base64: str,
        include_landmarks: bool = False,
    ) -> AttentionAnalysisResult:
        if not self.is_ready:
            raise RuntimeError("No attention or face detection backend is available.")

        started = time.perf_counter()
        frame, orig_w, orig_h = decode_base64_image(image_base64)
        try:
            analyzed_h, analyzed_w = int(frame.shape[0]), int(frame.shape[1])
            lighting = assess_lighting(frame)

            if not self._pose_supported or self._face_mesh is None:
                # Honest fallback: do not synthesize head-pose angles when Face Mesh is unavailable
                assert self._face_service is not None
                del frame
                basic = self._face_service.analyze_base64_frame(image_base64)
                elapsed_ms = (time.perf_counter() - started) * 1000.0
                if basic.face_count > 1:
                    status: AttentionApiStatus = "multiple_faces"
                    alignment: OrientationAlignment = "multiple_faces"
                    message = ALIGNMENT_MESSAGES["multiple_faces"]
                elif basic.face_count == 1:
                    status = "basic_visibility_only"
                    alignment = "insufficient_data"
                    message = (
                        "Face detected, but 3D head-pose estimation is unavailable in this environment."
                    )
                elif basic.lighting.status in ("very_dark", "low_light", "overexposed"):
                    status = "poor_lighting"
                    alignment = "insufficient_data"
                    message = basic.lighting.warning or ALIGNMENT_MESSAGES["insufficient_data"]
                else:
                    status = "no_face"
                    alignment = "insufficient_data"
                    message = "No face detected in the sampled frame."
                return AttentionAnalysisResult(
                    status=status,
                    alignment=alignment,
                    face_count=basic.face_count,
                    confidence=basic.confidence,
                    confidence_type=basic.confidence_type,
                    pose_supported=False,
                    backend=self._backend_id,
                    model_name=self._model_name,
                    lighting=basic.lighting,
                    processing_ms=elapsed_ms,
                    frame_width=orig_w,
                    frame_height=orig_h,
                    analyzed_width=analyzed_w,
                    analyzed_height=analyzed_h,
                    message=message,
                    orientation=None,
                    landmarks=None,
                )

            detected_meshes = self._run_face_mesh(frame)
            if not detected_meshes and lighting.status in ("low_light", "very_dark"):
                enhanced = self._enhance_contrast(frame)
                try:
                    detected_meshes = self._run_face_mesh(enhanced)
                finally:
                    del enhanced

            face_count = len(detected_meshes)
            orientation: HeadPoseAngles | None = None
            canonical_pts: list[CanonicalLandmarkPoint] | None = None

            if face_count == 1:
                raw_landmarks = detected_meshes[0].landmark
                pts_px = [
                    (float(raw_landmarks[idx].x) * analyzed_w, float(raw_landmarks[idx].y) * analyzed_h)
                    for idx in CANONICAL_LANDMARK_IDS
                ]
                orientation = estimate_head_pose(
                    pts_px, analyzed_w, analyzed_h, thresholds=self._thresholds
                )
                if include_landmarks:
                    canonical_pts = [
                        CanonicalLandmarkPoint(
                            name=name,
                            x=max(0.0, min(1.0, float(raw_landmarks[idx].x))),
                            y=max(0.0, min(1.0, float(raw_landmarks[idx].y))),
                        )
                        for name, idx in zip(CANONICAL_LANDMARK_NAMES, CANONICAL_LANDMARK_IDS)
                    ]
                del raw_landmarks
            del detected_meshes
        finally:
            if "frame" in locals():
                del frame

        elapsed_ms = (time.perf_counter() - started) * 1000.0

        if face_count > 1:
            return AttentionAnalysisResult(
                status="multiple_faces",
                alignment="multiple_faces",
                face_count=face_count,
                confidence=None,
                confidence_type=None,
                pose_supported=True,
                backend=self._backend_id,
                model_name=self._model_name,
                lighting=lighting,
                processing_ms=elapsed_ms,
                frame_width=orig_w,
                frame_height=orig_h,
                analyzed_width=analyzed_w,
                analyzed_height=analyzed_h,
                message=ALIGNMENT_MESSAGES["multiple_faces"],
                orientation=None,
                landmarks=None,
            )

        if face_count == 0:
            is_poor_light = lighting.status in ("very_dark", "low_light", "overexposed")
            return AttentionAnalysisResult(
                status="poor_lighting" if is_poor_light else "no_face",
                alignment="insufficient_data",
                face_count=0,
                confidence=None,
                confidence_type=None,
                pose_supported=True,
                backend=self._backend_id,
                model_name=self._model_name,
                lighting=lighting,
                processing_ms=elapsed_ms,
                frame_width=orig_w,
                frame_height=orig_h,
                analyzed_width=analyzed_w,
                analyzed_height=analyzed_h,
                message=(
                    lighting.warning or "Lighting is too poor to estimate head orientation."
                    if is_poor_light
                    else "No face detected in the sampled frame."
                ),
                orientation=None,
                landmarks=None,
            )

        if orientation is None:
            return AttentionAnalysisResult(
                status="insufficient_data",
                alignment="insufficient_data",
                face_count=1,
                confidence=None,
                confidence_type=None,
                pose_supported=True,
                backend=self._backend_id,
                model_name=self._model_name,
                lighting=lighting,
                processing_ms=elapsed_ms,
                frame_width=orig_w,
                frame_height=orig_h,
                analyzed_width=analyzed_w,
                analyzed_height=analyzed_h,
                message=ALIGNMENT_MESSAGES["insufficient_data"],
                orientation=None,
                landmarks=canonical_pts,
            )

        msg = ALIGNMENT_MESSAGES[orientation.alignment]
        if lighting.warning:
            msg = f"{msg} {lighting.warning}"

        return AttentionAnalysisResult(
            status="orientation_detected",
            alignment=orientation.alignment,
            face_count=1,
            confidence=orientation.fit_confidence,
            confidence_type="geometric_fit",
            pose_supported=True,
            backend=self._backend_id,
            model_name=self._model_name,
            lighting=lighting,
            processing_ms=elapsed_ms,
            frame_width=orig_w,
            frame_height=orig_h,
            analyzed_width=analyzed_w,
            analyzed_height=analyzed_h,
            message=msg,
            orientation=orientation,
            landmarks=canonical_pts,
            thresholds=self._thresholds,
        )

    def close(self) -> None:
        with self._lock:
            if self._face_mesh is not None:
                try:
                    self._face_mesh.close()
                except Exception:
                    pass
                self._face_mesh = None
        if self._owns_face_service and self._face_service is not None:
            self._face_service.close()
            self._face_service = None
