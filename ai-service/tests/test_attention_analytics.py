"""Unit, directional, threshold, API, validation, and CPU tests for SYNORA Phase 4.2.1."""

from __future__ import annotations

import base64
import math
from pathlib import Path
import struct
import sys
import time
import zlib

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient

SERVICE_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = SERVICE_DIR.parent
if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

from app import create_app  # noqa: E402
from detectors import (  # noqa: E402
    AttentionAnalyticsService,
    COORDINATE_FRAME,
    FaceDetectionService,
    OrientationThresholds,
    compute_geometric_fit_score,
    load_orientation_thresholds_from_env,
)
from detectors.head_pose import (  # noqa: E402
    MODEL_POINTS_3D,
    classify_orientation,
    estimate_head_pose,
)


def _encode_jpeg_b64(frame: np.ndarray, as_data_url: bool = True, quality: int = 85) -> str:
    ok, buf = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), quality])
    assert ok
    b64 = base64.b64encode(buf.tobytes()).decode("ascii")
    return f"data:image/jpeg;base64,{b64}" if as_data_url else b64


def _project_model(yaw_deg: float, pitch_deg: float, roll_deg: float, w: int = 320, h: int = 240):
    ry = math.radians(yaw_deg)
    rx = math.radians(pitch_deg)
    rz = math.radians(roll_deg)
    rx_m = np.array([[1, 0, 0], [0, math.cos(rx), -math.sin(rx)], [0, math.sin(rx), math.cos(rx)]])
    ry_m = np.array([[math.cos(ry), 0, math.sin(ry)], [0, 1, 0], [-math.sin(ry), 0, math.cos(ry)]])
    rz_m = np.array([[math.cos(rz), -math.sin(rz), 0], [math.sin(rz), math.cos(rz), 0], [0, 0, 1]])
    r_true = ry_m @ rx_m @ rz_m

    cam_mat = np.array([[w, 0, w / 2.0], [0, w, h / 2.0], [0, 0, 1]], dtype=np.float64)
    pts_cam = (r_true @ MODEL_POINTS_3D.T).T
    pts_cam[:, 1] = -pts_cam[:, 1]
    pts_cam[:, 2] = -pts_cam[:, 2] + 1500.0
    pts_2d = (cam_mat @ pts_cam.T).T
    pts_2d = pts_2d[:, :2] / pts_2d[:, 2:3]
    return [(float(p[0]), float(p[1])) for p in pts_2d]


def _make_fake_png_header_b64(width: int, height: int) -> str:
    ihdr_data = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    ihdr_crc = zlib.crc32(b"IHDR" + ihdr_data) & 0xFFFFFFFF
    ihdr_chunk = struct.pack(">I", len(ihdr_data)) + b"IHDR" + ihdr_data + struct.pack(">I", ihdr_crc)
    raw = b"\x89PNG\r\n\x1a\n" + ihdr_chunk + b"\x00\x00\x00\x00IEND\xaeB`\x82"
    return "data:image/png;base64," + base64.b64encode(raw).decode("ascii")


@pytest.mark.parametrize(
    ("yaw", "pitch", "roll", "expected_turn", "expected_tilt", "expected_alignment", "expected_centered"),
    [
        # Frontal
        (0.0, 0.0, 0.0, "frontal", "level", "camera_aligned", True),
        (10.0, 5.0, -4.0, "frontal", "level", "camera_aligned", True),
        # Left turn (unmirrored camera left -> negative yaw)
        (-28.0, 2.0, 0.0, "left", "level", "off_axis", False),
        (-45.0, 0.0, 0.0, "left", "level", "turned_away", False),
        # Right turn (unmirrored camera right -> positive yaw)
        (28.0, 0.0, 0.0, "right", "level", "off_axis", False),
        (48.0, -9.0, 5.0, "right", "level", "turned_away", False),
        # Downward tilt (negative pitch)
        (0.0, -22.0, 0.0, "frontal", "downward", "tilted_downward", False),
        (0.0, -42.0, 0.0, "frontal", "downward", "turned_away", False),
        # Upward tilt (positive pitch)
        (0.0, 24.0, 0.0, "frontal", "upward", "off_axis", False),
        (0.0, 42.0, 0.0, "frontal", "upward", "turned_away", False),
        # Roll sign check (positive roll = viewer-left side drops down)
        (0.0, 0.0, 15.0, "frontal", "level", "camera_aligned", True),
    ],
)
def test_estimate_head_pose_recovers_angles_directions_and_alignment(
    yaw: float,
    pitch: float,
    roll: float,
    expected_turn: str,
    expected_tilt: str,
    expected_alignment: str,
    expected_centered: bool,
):
    pts = _project_model(yaw, pitch, roll)
    pose = estimate_head_pose(pts, 320, 240)
    assert pose is not None
    assert pose.yaw == pytest.approx(yaw, abs=0.8)
    assert pose.pitch == pytest.approx(pitch, abs=0.8)
    assert pose.roll == pytest.approx(roll, abs=0.8)
    assert pose.head_turn == expected_turn
    assert pose.vertical_tilt == expected_tilt
    assert pose.alignment == expected_alignment
    assert pose.is_centered is expected_centered
    assert pose.fit_confidence >= 0.9
    assert pose.eye_span_px > 20.0


def test_coordinate_convention_pixel_displacement_matches_signs():
    base = _project_model(0.0, 0.0, 0.0)
    left = _project_model(-25.0, 0.0, 0.0)
    right = _project_model(25.0, 0.0, 0.0)
    roll_pos = _project_model(0.0, 0.0, 15.0)

    def _nose_minus_eyemid_x(pts):
        return pts[0][0] - 0.5 * (pts[2][0] + pts[3][0])

    assert _nose_minus_eyemid_x(left) < _nose_minus_eyemid_x(base) < _nose_minus_eyemid_x(right)
    # Positive roll tilts viewer-left eye (idx 2) downward (+y) and viewer-right eye (idx 3) upward (-y)
    assert roll_pos[2][1] > base[2][1]
    assert roll_pos[3][1] < base[3][1]


def test_geometric_fit_score_formula_is_deterministic_and_bounded():
    assert compute_geometric_fit_score(0.0, 60.0) == pytest.approx(0.99)
    # 5% of eye span -> 1.0 - 0.9 * 0.05 = 0.955
    assert compute_geometric_fit_score(3.0, 60.0) == pytest.approx(0.955)
    # Huge reprojection error floors honestly at 0.10
    assert compute_geometric_fit_score(200.0, 60.0) == pytest.approx(0.10)


def test_configurable_orientation_thresholds_and_env_overrides(monkeypatch: pytest.MonkeyPatch):
    custom = OrientationThresholds(
        yaw_aligned_max_deg=25.0,
        yaw_away_min_deg=50.0,
        pitch_down_aligned_min_deg=-15.0,
        pitch_up_aligned_max_deg=20.0,
        pitch_away_abs_deg=45.0,
        roll_centered_max_deg=25.0,
    )
    # Yaw=20° is off_axis under defaults (15°) but camera_aligned under custom (25°)
    assert classify_orientation(20.0, 0.0, 0.0)[2] == "off_axis"
    assert classify_orientation(20.0, 0.0, 0.0, thresholds=custom)[2] == "camera_aligned"
    # Pitch=-12° is tilted_downward under defaults (-10°) but camera_aligned under custom (-15°)
    assert classify_orientation(0.0, -12.0, 0.0)[2] == "tilted_downward"
    assert classify_orientation(0.0, -12.0, 0.0, thresholds=custom)[2] == "camera_aligned"

    monkeypatch.setenv("HEAD_POSE_YAW_ALIGNED_MAX_DEG", "22")
    monkeypatch.setenv("HEAD_POSE_YAW_AWAY_MIN_DEG", "10")  # invalid ordering -> clamped >= 27
    monkeypatch.setenv("HEAD_POSE_PITCH_DOWN_ALIGNED_MIN_DEG", "not-a-number")  # fallback -10
    loaded = load_orientation_thresholds_from_env()
    assert loaded.yaw_aligned_max_deg == 22.0
    assert loaded.yaw_away_min_deg >= 27.0
    assert loaded.pitch_down_aligned_min_deg == -10.0


def test_estimate_head_pose_rejects_degenerate_inputs():
    assert estimate_head_pose([], 320, 240) is None
    assert estimate_head_pose([(0.0, 0.0)] * 6, 320, 240) is None
    assert estimate_head_pose([(float("nan"), 10.0)] * 6, 320, 240) is None
    assert estimate_head_pose(_project_model(0, 0, 0), 16, 16) is None


def test_classify_orientation_uses_neutral_physical_labels_only():
    forbidden_terms = ("note", "secondary", "screen", "distracted", "inattentive", "attentive")
    for yaw in (-60, -30, -10, 0, 10, 30, 60):
        for pitch in (-45, -20, -5, 5, 25, 45):
            _, _, alignment, _ = classify_orientation(yaw, pitch, 0.0)
            assert alignment in (
                "camera_aligned",
                "tilted_downward",
                "off_axis",
                "turned_away",
            )
            for term in forbidden_terms:
                assert term not in alignment


def test_health_reports_phase_4_2_1_metadata():
    app = create_app()
    with TestClient(app) as client:
        res = client.get("/health")
        assert res.status_code == 200
        body = res.json()
        assert "4.2" in body["phase"]
        assert body["attention"]["ready"] is True
        assert body["attention"]["poseSupported"] is True
        assert body["attention"]["backend"] == "mediapipe_face_mesh"
        assert body["attention"]["coordinateFrame"] == COORDINATE_FRAME
        assert body["attention"]["thresholds"]["yawAlignedMaxDeg"] == 15.0
        assert "reproj_error_px" in body["attention"]["fitFormula"]
        assert body["modules"]["attention_analytics"].startswith("active")
        assert body["privacy"]["storesFrames"] is False


def test_attention_real_frontal_face_flip_symmetry_and_multi_face():
    img_path = REPO_ROOT / "public" / "assets" / "aistudio" / "image_74c1a653.png"
    if not img_path.is_file():
        pytest.skip("Reference portrait image not available")

    img = cv2.imread(str(img_path))
    assert img is not None
    h, w = img.shape[:2]
    solo = img[int(h * 0.145) : int(h * 0.36), int(w * 0.25) : int(w * 0.47)]
    solo_flipped = cv2.flip(solo, 1)
    two = img[int(h * 0.145) : int(h * 0.36), int(w * 0.015) : int(w * 0.47)]

    app = create_app()
    with TestClient(app) as client:
        # Single frontal face without landmarks
        r1 = client.post("/analyze/attention", json={"imageBase64": _encode_jpeg_b64(solo)})
        assert r1.status_code == 200
        b1 = r1.json()
        assert b1["ok"] is True
        assert b1["phase"] == "4.2"
        assert b1["status"] == "orientation_detected"
        assert b1["alignment"] == "camera_aligned"
        assert b1["poseSupported"] is True
        assert b1["faceCount"] == 1
        assert b1["coordinateFrame"] == COORDINATE_FRAME
        assert abs(b1["orientation"]["yaw"]) <= 15.0
        assert -10.0 <= b1["orientation"]["pitch"] <= 15.0
        assert b1["privacy"]["storesFrames"] is False
        assert "landmarks" not in b1
        assert "cognitive attention" in b1["scopeNote"].lower()
        assert "not an attention percentage" in b1["fitMetricDescription"].lower()
        assert "secondary display" not in b1["message"].lower()
        assert "note-taking" not in b1["message"].lower()

        # Horizontal flip inverts roll sign cleanly (sanity check on real pixels)
        r_flip = client.post(
            "/analyze/attention", json={"imageBase64": _encode_jpeg_b64(solo_flipped)}
        )
        assert r_flip.status_code == 200
        b_flip = r_flip.json()
        assert b_flip["status"] == "orientation_detected"
        assert b_flip["orientation"]["roll"] * b1["orientation"]["roll"] < 0

        # Single frontal face with canonical 6 landmarks
        r1_lm = client.post(
            "/analyze/attention",
            json={"imageBase64": _encode_jpeg_b64(solo), "includeLandmarks": True},
        )
        assert r1_lm.status_code == 200
        b1_lm = r1_lm.json()
        assert len(b1_lm["landmarks"]) == 6

        # CPU latency check (warm call well under 250 ms)
        t0 = time.perf_counter()
        r_perf = client.post("/analyze/attention", json={"imageBase64": _encode_jpeg_b64(solo)})
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        assert r_perf.status_code == 200
        assert elapsed_ms < 250.0, f"Unexpectedly slow CPU inference: {elapsed_ms:.1f} ms"

        # Multiple faces must not attribute single-person orientation
        r2 = client.post("/analyze/attention", json={"imageBase64": _encode_jpeg_b64(two)})
        assert r2.status_code == 200
        b2 = r2.json()
        assert b2["status"] == "multiple_faces"
        assert b2["alignment"] == "multiple_faces"
        assert b2["orientation"] is None
        assert b2["faceCount"] >= 2


def test_attention_no_face_poor_lighting_and_invalid_frames():
    neutral = np.full((240, 320, 3), 135, dtype=np.uint8)
    cv2.rectangle(neutral, (25, 25), (110, 100), (170, 140, 120), -1)
    low_light = np.full((240, 320, 3), 48, dtype=np.uint8)
    dark = np.full((240, 320, 3), 8, dtype=np.uint8)
    bright = np.full((240, 320, 3), 252, dtype=np.uint8)

    app = create_app()
    with TestClient(app) as client:
        r_no = client.post("/analyze/attention", json={"imageBase64": _encode_jpeg_b64(neutral)})
        assert r_no.status_code == 200
        assert r_no.json()["status"] == "no_face"
        assert r_no.json()["alignment"] == "insufficient_data"
        assert r_no.json()["orientation"] is None

        r_low = client.post("/analyze/attention", json={"imageBase64": _encode_jpeg_b64(low_light)})
        assert r_low.status_code == 200
        assert r_low.json()["status"] == "poor_lighting"
        assert r_low.json()["lighting"]["status"] == "low_light"

        r_dark = client.post("/analyze/attention", json={"imageBase64": _encode_jpeg_b64(dark)})
        assert r_dark.status_code == 200
        assert r_dark.json()["status"] == "poor_lighting"
        assert r_dark.json()["lighting"]["status"] == "very_dark"

        r_bright = client.post("/analyze/attention", json={"imageBase64": _encode_jpeg_b64(bright)})
        assert r_bright.status_code == 200
        assert r_bright.json()["status"] == "poor_lighting"
        assert r_bright.json()["lighting"]["status"] == "overexposed"

        assert client.post("/analyze/attention", json={"imageBase64": "short"}).status_code == 422
        assert client.post("/analyze/attention", json={"imageBase64": "not-valid-base64!!!"}).status_code == 400
        assert (
            client.post("/analyze/attention", json={"imageBase64": _make_fake_png_header_b64(5000, 5000)}).status_code
            == 413
        )
        assert (
            client.post(
                "/analyze/attention",
                json={"imageBase64": _encode_jpeg_b64(neutral), "extra": True},
            ).status_code
            == 422
        )


def test_attention_fallback_without_face_mesh_is_honest():
    face_svc = FaceDetectionService(backend_preference="opencv")
    att_svc = AttentionAnalyticsService(face_service=face_svc, disable_face_mesh=True)
    try:
        meta = att_svc.get_metadata()
        assert meta["ready"] is True
        assert meta["poseSupported"] is False

        neutral = np.full((240, 320, 3), 135, dtype=np.uint8)
        res = att_svc.analyze_base64_frame(_encode_jpeg_b64(neutral))
        assert res.pose_supported is False
        assert res.orientation is None
        assert res.status == "no_face"
    finally:
        att_svc.close()
        face_svc.close()


def test_attention_internal_token_enforced(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("AI_SERVICE_INTERNAL_TOKEN", "phase42-test-secret")
    frame = np.full((120, 160, 3), 130, dtype=np.uint8)
    payload = _encode_jpeg_b64(frame)

    app = create_app()
    with TestClient(app) as client:
        assert client.post("/analyze/attention", json={"imageBase64": payload}).status_code == 401
        assert (
            client.post(
                "/analyze/attention",
                json={"imageBase64": payload},
                headers={"X-SYNORA-AI-Token": "wrong"},
            ).status_code
            == 401
        )
        assert (
            client.post(
                "/analyze/attention",
                json={"imageBase64": payload},
                headers={"X-SYNORA-AI-Token": "phase42-test-secret"},
            ).status_code
            == 200
        )
