"""3D head-pose estimation via OpenCV solvePnP on 6 canonical facial landmarks.

Coordinate convention (in-memory only, right-handed anthropometric model,
evaluated on the UNMIRRORED camera image frame):
  - X: right in image space (nose shifted toward viewer's right -> positive yaw)
  - Y: up relative to face (nose tilted upward -> positive pitch; downward -> negative)
  - Z: outward from face toward camera (positive roll tilts viewer-left side down / CCW)

Important: Because local selfie previews are typically mirrored horizontally
(CSS scaleX(-1)), a user turning toward their own physical left appears to
turn toward image-right (+yaw) in the raw unmirrored camera stream. Head
orientation describes physical alignment relative to the camera lens ONLY.
It does NOT measure cognitive attention, focus, engagement, or comprehension.
"""

from __future__ import annotations

from dataclasses import dataclass
import math
import os
from typing import Literal, Sequence

import cv2
import numpy as np

HeadTurn = Literal["frontal", "left", "right"]
VerticalTilt = Literal["level", "downward", "upward"]
OrientationAlignment = Literal[
    "camera_aligned",
    "tilted_downward",
    "off_axis",
    "turned_away",
    "multiple_faces",
    "insufficient_data",
]

COORDINATE_FRAME = "unmirrored_camera"
FIT_SCORE_FORMULA = "clamp(1.0 - 0.9 * (rms_reproj_error_px / eye_span_px), 0.10, 0.99)"
FIT_METRIC_DESCRIPTION = (
    "Geometric 3D-to-2D landmark reprojection fit normalized by eye spacing. "
    "Measures how closely 6 facial landmarks match the generic 3D head model only; "
    "it is NOT an attention percentage or cognitive confidence score."
)

# MediaPipe Face Mesh canonical landmark indices matching MODEL_POINTS_3D order
CANONICAL_LANDMARK_IDS: tuple[int, ...] = (1, 152, 33, 263, 61, 291)
CANONICAL_LANDMARK_NAMES: tuple[str, ...] = (
    "nose_tip",
    "chin",
    "left_eye_outer",
    "right_eye_outer",
    "mouth_left",
    "mouth_right",
)

# Standard anthropometric 3D face model points (millimeter-scale arbitrary units)
MODEL_POINTS_3D = np.array(
    [
        (0.0, 0.0, 0.0),          # Nose tip (1)
        (0.0, -330.0, -65.0),     # Chin (152)
        (-225.0, 170.0, -135.0),  # Left eye outer corner in viewer frame (33)
        (225.0, 170.0, -135.0),   # Right eye outer corner in viewer frame (263)
        (-150.0, -150.0, -125.0), # Left mouth corner in viewer frame (61)
        (150.0, -150.0, -125.0),  # Right mouth corner in viewer frame (291)
    ],
    dtype=np.float64,
)

# Rotation matrix aligning the face model frame (+Y up, +Z toward camera)
# with OpenCV's camera frame (+Y down, +Z forward into scene).
_MODEL_TO_CAMERA_FLIP = np.diag([1.0, -1.0, -1.0])


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


@dataclass(frozen=True)
class OrientationThresholds:
    """Configurable degree thresholds for physical head-orientation classification."""

    yaw_aligned_max_deg: float = 15.0
    yaw_away_min_deg: float = 40.0
    pitch_down_aligned_min_deg: float = -10.0
    pitch_up_aligned_max_deg: float = 15.0
    pitch_away_abs_deg: float = 35.0
    roll_centered_max_deg: float = 20.0

    def __post_init__(self) -> None:
        yaw_aligned = _clamp(float(self.yaw_aligned_max_deg), 5.0, 45.0)
        yaw_away = _clamp(float(self.yaw_away_min_deg), yaw_aligned + 5.0, 80.0)
        pitch_down = _clamp(float(self.pitch_down_aligned_min_deg), -40.0, -2.0)
        pitch_up = _clamp(float(self.pitch_up_aligned_max_deg), 2.0, 40.0)
        pitch_away = _clamp(
            float(self.pitch_away_abs_deg),
            max(abs(pitch_down), abs(pitch_up)) + 5.0,
            75.0,
        )
        roll_max = _clamp(float(self.roll_centered_max_deg), 5.0, 45.0)

        object.__setattr__(self, "yaw_aligned_max_deg", yaw_aligned)
        object.__setattr__(self, "yaw_away_min_deg", yaw_away)
        object.__setattr__(self, "pitch_down_aligned_min_deg", pitch_down)
        object.__setattr__(self, "pitch_up_aligned_max_deg", pitch_up)
        object.__setattr__(self, "pitch_away_abs_deg", pitch_away)
        object.__setattr__(self, "roll_centered_max_deg", roll_max)

    def to_dict(self) -> dict[str, float]:
        return {
            "yawAlignedMaxDeg": self.yaw_aligned_max_deg,
            "yawAwayMinDeg": self.yaw_away_min_deg,
            "pitchDownAlignedMinDeg": self.pitch_down_aligned_min_deg,
            "pitchUpAlignedMaxDeg": self.pitch_up_aligned_max_deg,
            "pitchAwayAbsDeg": self.pitch_away_abs_deg,
            "rollCenteredMaxDeg": self.roll_centered_max_deg,
        }


DEFAULT_THRESHOLDS = OrientationThresholds()

# Backward-compatible module constants reflecting defaults
YAW_ALIGNED_MAX_DEG = DEFAULT_THRESHOLDS.yaw_aligned_max_deg
YAW_AWAY_MIN_DEG = DEFAULT_THRESHOLDS.yaw_away_min_deg
PITCH_DOWN_ALIGNED_MIN_DEG = DEFAULT_THRESHOLDS.pitch_down_aligned_min_deg
PITCH_UP_ALIGNED_MAX_DEG = DEFAULT_THRESHOLDS.pitch_up_aligned_max_deg
PITCH_AWAY_ABS_DEG = DEFAULT_THRESHOLDS.pitch_away_abs_deg
ROLL_CENTERED_MAX_DEG = DEFAULT_THRESHOLDS.roll_centered_max_deg


def _read_env_float(name: str, fallback: float) -> float:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return fallback
    try:
        val = float(raw)
        return val if math.isfinite(val) else fallback
    except ValueError:
        return fallback


def load_orientation_thresholds_from_env() -> OrientationThresholds:
    """Build validated thresholds from HEAD_POSE_* environment variables (with safe defaults)."""
    return OrientationThresholds(
        yaw_aligned_max_deg=_read_env_float(
            "HEAD_POSE_YAW_ALIGNED_MAX_DEG", DEFAULT_THRESHOLDS.yaw_aligned_max_deg
        ),
        yaw_away_min_deg=_read_env_float(
            "HEAD_POSE_YAW_AWAY_MIN_DEG", DEFAULT_THRESHOLDS.yaw_away_min_deg
        ),
        pitch_down_aligned_min_deg=_read_env_float(
            "HEAD_POSE_PITCH_DOWN_ALIGNED_MIN_DEG", DEFAULT_THRESHOLDS.pitch_down_aligned_min_deg
        ),
        pitch_up_aligned_max_deg=_read_env_float(
            "HEAD_POSE_PITCH_UP_ALIGNED_MAX_DEG", DEFAULT_THRESHOLDS.pitch_up_aligned_max_deg
        ),
        pitch_away_abs_deg=_read_env_float(
            "HEAD_POSE_PITCH_AWAY_ABS_DEG", DEFAULT_THRESHOLDS.pitch_away_abs_deg
        ),
        roll_centered_max_deg=_read_env_float(
            "HEAD_POSE_ROLL_CENTERED_MAX_DEG", DEFAULT_THRESHOLDS.roll_centered_max_deg
        ),
    )


@dataclass(frozen=True)
class HeadPoseAngles:
    """Estimated 3D Euler orientation angles in degrees plus geometric fit quality."""

    yaw: float
    pitch: float
    roll: float
    fit_confidence: float
    reprojection_error_px: float
    eye_span_px: float
    is_centered: bool
    head_turn: HeadTurn
    vertical_tilt: VerticalTilt
    alignment: OrientationAlignment

    def to_orientation_dict(self) -> dict[str, float | bool]:
        return {
            "yaw": round(self.yaw, 1),
            "pitch": round(self.pitch, 1),
            "roll": round(self.roll, 1),
            "isCentered": self.is_centered,
        }

    def to_diagnostics_dict(self) -> dict[str, str | float]:
        return {
            "headTurn": self.head_turn,
            "verticalTilt": self.vertical_tilt,
            "reprojectionErrorPx": round(self.reprojection_error_px, 2),
            "eyeSpanPx": round(self.eye_span_px, 1),
            "coordinateFrame": COORDINATE_FRAME,
            "fitFormula": FIT_SCORE_FORMULA,
        }


def _decompose_euler_yxz(rotation_matrix: np.ndarray) -> tuple[float, float, float]:
    """Decompose normalized rotation matrix (Ry @ Rx @ Rz) into (yaw, pitch, roll) degrees.

    Avoids the ±180° flips produced by raw cv2.RQDecomp3x3 on OpenCV's camera frame.
    """
    r_norm = _MODEL_TO_CAMERA_FLIP @ rotation_matrix
    sin_pitch = _clamp(-float(r_norm[1, 2]), -1.0, 1.0)
    pitch_rad = math.asin(sin_pitch)
    cos_pitch = math.cos(pitch_rad)

    if abs(cos_pitch) > 1e-4:
        yaw_rad = math.atan2(float(r_norm[0, 2]), float(r_norm[2, 2]))
        roll_rad = math.atan2(float(r_norm[1, 0]), float(r_norm[1, 1]))
    else:
        # Gimbal lock fallback when looking nearly straight up/down
        yaw_rad = math.atan2(-float(r_norm[2, 0]), float(r_norm[0, 0]))
        roll_rad = 0.0

    yaw = _clamp(math.degrees(yaw_rad), -90.0, 90.0)
    pitch = _clamp(math.degrees(pitch_rad), -90.0, 90.0)
    roll = _clamp(math.degrees(roll_rad), -90.0, 90.0)
    return yaw, pitch, roll


def classify_orientation(
    yaw: float,
    pitch: float,
    roll: float,
    thresholds: OrientationThresholds = DEFAULT_THRESHOLDS,
) -> tuple[HeadTurn, VerticalTilt, OrientationAlignment, bool]:
    """Map continuous head angles to neutral, physical-only orientation labels."""
    if yaw < -thresholds.yaw_aligned_max_deg:
        head_turn: HeadTurn = "left"
    elif yaw > thresholds.yaw_aligned_max_deg:
        head_turn = "right"
    else:
        head_turn = "frontal"

    if pitch < thresholds.pitch_down_aligned_min_deg:
        vertical_tilt: VerticalTilt = "downward"
    elif pitch > thresholds.pitch_up_aligned_max_deg:
        vertical_tilt = "upward"
    else:
        vertical_tilt = "level"

    is_centered = (
        abs(yaw) <= thresholds.yaw_aligned_max_deg
        and thresholds.pitch_down_aligned_min_deg <= pitch <= thresholds.pitch_up_aligned_max_deg
        and abs(roll) <= thresholds.roll_centered_max_deg
    )

    if (
        abs(yaw) > thresholds.yaw_away_min_deg
        or pitch < -thresholds.pitch_away_abs_deg
        or pitch > thresholds.pitch_away_abs_deg
    ):
        alignment: OrientationAlignment = "turned_away"
    elif pitch < thresholds.pitch_down_aligned_min_deg:
        alignment = "tilted_downward"
    elif abs(yaw) > thresholds.yaw_aligned_max_deg or pitch > thresholds.pitch_up_aligned_max_deg:
        alignment = "off_axis"
    else:
        alignment = "camera_aligned"

    return head_turn, vertical_tilt, alignment, is_centered


def compute_geometric_fit_score(reprojection_error_px: float, eye_span_px: float) -> float:
    """Normalized 3D-to-2D landmark reprojection fit score in [0.10, 0.99].

    Formula: clamp(1.0 - 0.9 * (rms_reproj_error_px / max(eye_span_px, 1.0)), 0.10, 0.99)
    This reflects geometric landmark fit quality only — NOT cognitive attention.
    """
    normalized_err = max(0.0, reprojection_error_px) / max(eye_span_px, 1.0)
    return _clamp(1.0 - (normalized_err * 0.9), 0.10, 0.99)


def estimate_head_pose(
    landmarks_2d_px: Sequence[tuple[float, float]],
    frame_width: int,
    frame_height: int,
    thresholds: OrientationThresholds | None = None,
) -> HeadPoseAngles | None:
    """Solve 3D head pose from 6 canonical 2D pixel landmarks (CANONICAL_LANDMARK_IDS order).

    Returns None when the frame geometry or PnP solution is degenerate.
    """
    if len(landmarks_2d_px) != len(CANONICAL_LANDMARK_IDS):
        return None
    if frame_width < 32 or frame_height < 32:
        return None

    image_points = np.asarray(landmarks_2d_px, dtype=np.float64)
    if image_points.shape != (6, 2) or not np.all(np.isfinite(image_points)):
        return None

    # Require non-degenerate eye spacing so tiny/corrupted boxes cannot produce random angles
    eye_span = float(np.linalg.norm(image_points[3] - image_points[2]))
    min_face_span = max(8.0, min(frame_width, frame_height) * 0.035)
    if eye_span < min_face_span:
        return None

    focal_length = float(frame_width)
    camera_matrix = np.array(
        [
            [focal_length, 0.0, frame_width / 2.0],
            [0.0, focal_length, frame_height / 2.0],
            [0.0, 0.0, 1.0],
        ],
        dtype=np.float64,
    )
    dist_coeffs = np.zeros((4, 1), dtype=np.float64)

    ok, rvec, tvec = cv2.solvePnP(
        MODEL_POINTS_3D,
        image_points,
        camera_matrix,
        dist_coeffs,
        flags=cv2.SOLVEPNP_ITERATIVE,
    )
    if not ok or rvec is None or tvec is None:
        return None
    if not (np.all(np.isfinite(rvec)) and np.all(np.isfinite(tvec))):
        return None

    # Reject solutions placed behind the camera plane
    if float(tvec[2, 0]) <= 0.0:
        return None

    rotation_matrix, _ = cv2.Rodrigues(rvec)
    yaw, pitch, roll = _decompose_euler_yxz(rotation_matrix)
    if not (math.isfinite(yaw) and math.isfinite(pitch) and math.isfinite(roll)):
        return None

    projected, _ = cv2.projectPoints(MODEL_POINTS_3D, rvec, tvec, camera_matrix, dist_coeffs)
    proj_pts = projected.reshape(6, 2)
    reproj_error_px = float(np.sqrt(np.mean(np.sum((proj_pts - image_points) ** 2, axis=1))))

    fit_confidence = compute_geometric_fit_score(reproj_error_px, eye_span)
    active_thresholds = thresholds if thresholds is not None else DEFAULT_THRESHOLDS

    head_turn, vertical_tilt, alignment, is_centered = classify_orientation(
        yaw, pitch, roll, thresholds=active_thresholds
    )
    return HeadPoseAngles(
        yaw=yaw,
        pitch=pitch,
        roll=roll,
        fit_confidence=fit_confidence,
        reprojection_error_px=reproj_error_px,
        eye_span_px=eye_span,
        is_centered=is_centered,
        head_turn=head_turn,
        vertical_tilt=vertical_tilt,
        alignment=alignment,
    )
