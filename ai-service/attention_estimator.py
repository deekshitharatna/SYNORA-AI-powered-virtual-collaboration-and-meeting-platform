"""Phase 4.2 Attention Analytics Foundation contract and service re-export.

Real-time head-pose estimation (yaw, pitch, roll via MediaPipe Face Mesh + OpenCV
solvePnP) lives in `detectors/head_pose.py` and `detectors/attention_service.py`.

Head orientation describes physical camera alignment only and does not prove
cognitive attention, comprehension, or meeting engagement. Eye-gaze estimation
remains reserved for a future phase.
"""

from dataclasses import dataclass
from typing import Literal

from detectors.attention_service import AttentionAnalysisResult, AttentionAnalyticsService
from detectors.head_pose import HeadPoseAngles, OrientationAlignment, estimate_head_pose

FocusState = Literal["focused", "distracted", "away", "insufficient_visibility"]


@dataclass
class AttentionEstimate:
    """Legacy contract retained for backwards compatibility with Phase 1 docs."""

    face_detected: bool
    yaw: float
    pitch: float
    roll: float
    horizontal_gaze_ratio: float
    vertical_gaze_ratio: float
    focus_score: float
    focus_state: FocusState
    model_confidence: float


__all__ = [
    "AttentionAnalysisResult",
    "AttentionAnalyticsService",
    "AttentionEstimate",
    "FocusState",
    "HeadPoseAngles",
    "OrientationAlignment",
    "estimate_head_pose",
]
