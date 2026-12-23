"""Independent unit & API tests for SYNORA Phase 4.1 Python AI microservice."""

from __future__ import annotations

import base64
import struct
import sys
import zlib
from pathlib import Path
from typing import List

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient

SERVICE_DIR = Path(__file__).resolve().parent.parent
if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

from app import create_app  # noqa: E402
from detectors import (  # noqa: E402
    DetectedFace,
    FaceBoundingBox,
    FaceDetectionService,
    FaceDetectorBackend,
)


class StubFaceDetector(FaceDetectorBackend):
    """Deterministic detector backend used to verify multi-face and single-face response mapping."""

    backend_id = "stub"
    model_name = "Stub Deterministic Detector"
    confidence_type = "model"

    def __init__(self, faces: List[DetectedFace]) -> None:
        self._faces = faces

    def detect(self, bgr_frame: np.ndarray, enhance_contrast: bool = False) -> List[DetectedFace]:
        return list(self._faces)


def _encode_jpeg_b64(frame: np.ndarray, as_data_url: bool = True, quality: int = 85) -> str:
    ok, buf = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), quality])
    assert ok
    b64 = base64.b64encode(buf.tobytes()).decode("ascii")
    return f"data:image/jpeg;base64,{b64}" if as_data_url else b64


def _make_fake_png_header_b64(width: int, height: int) -> str:
    """Create a tiny valid-header PNG claiming oversized dimensions (decompression bomb guard)."""
    ihdr_data = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    ihdr_crc = zlib.crc32(b"IHDR" + ihdr_data) & 0xFFFFFFFF
    ihdr_chunk = struct.pack(">I", len(ihdr_data)) + b"IHDR" + ihdr_data + struct.pack(">I", ihdr_crc)
    raw = b"\x89PNG\r\n\x1a\n" + ihdr_chunk + b"\x00\x00\x00\x00IEND\xaeB`\x82"
    return "data:image/png;base64," + base64.b64encode(raw).decode("ascii")


def test_health_endpoint_reports_phase_4_1_and_privacy():
    app = create_app()
    with TestClient(app) as client:
        res = client.get("/health")
        assert res.status_code == 200
        body = res.json()
        assert body["service"] == "SYNORA Python AI Microservice"
        assert "4.1" in body["phase"]
        assert body["experimental"] is True
        assert body["status"] == "ok"
        assert body["detector"]["ready"] is True
        assert body["detector"]["backend"] in ("mediapipe", "opencv")
        assert body["privacy"] == {
            "storesFrames": False,
            "inMemoryOnly": True,
            "externalCalls": False,
        }


def test_future_phase_endpoints_return_501():
    app = create_app()
    with TestClient(app) as client:
        assert client.post("/analyze/toxicity", json={}).status_code == 501


def test_blank_neutral_frame_returns_no_face():
    frame = np.full((240, 320, 3), 135, dtype=np.uint8)
    # Add mild geometric texture (not a face)
    cv2.rectangle(frame, (30, 30), (110, 100), (170, 140, 120), -1)
    cv2.rectangle(frame, (200, 140), (290, 210), (95, 110, 130), -1)
    payload = _encode_jpeg_b64(frame)

    app = create_app()
    with TestClient(app) as client:
        res = client.post("/analyze/face", json={"imageBase64": payload})
        assert res.status_code == 200
        body = res.json()
        assert body["ok"] is True
        assert body["status"] == "no_face"
        assert body["faceDetected"] is False
        assert body["faceCount"] == 0
        assert body["multipleFaces"] is False
        assert body["confidence"] is None
        assert body["privacy"]["frameStored"] is False


def test_very_dark_frame_returns_poor_lighting():
    frame = np.full((240, 320, 3), 8, dtype=np.uint8)
    payload = _encode_jpeg_b64(frame, as_data_url=False)

    app = create_app()
    with TestClient(app) as client:
        res = client.post("/analyze/face", json={"imageBase64": payload})
        assert res.status_code == 200
        body = res.json()
        assert body["status"] == "poor_lighting"
        assert body["faceDetected"] is False
        assert body["lighting"]["status"] == "very_dark"
        assert body["lighting"]["warning"]


def test_overexposed_frame_returns_poor_lighting():
    frame = np.full((240, 320, 3), 250, dtype=np.uint8)
    payload = _encode_jpeg_b64(frame)

    app = create_app()
    with TestClient(app) as client:
        res = client.post("/analyze/face", json={"imageBase64": payload})
        assert res.status_code == 200
        body = res.json()
        assert body["status"] == "poor_lighting"
        assert body["lighting"]["status"] == "overexposed"


def test_single_and_multiple_face_contract_mapping():
    frame = np.full((240, 320, 3), 130, dtype=np.uint8)
    payload = _encode_jpeg_b64(frame)

    one_face = [DetectedFace(box=FaceBoundingBox(0.3, 0.2, 0.35, 0.45), confidence=0.91)]
    svc_one = FaceDetectionService(detector_override=StubFaceDetector(one_face))
    with TestClient(create_app(face_service=svc_one)) as client:
        res = client.post("/analyze/face", json={"imageBase64": payload, "includeBoxes": True})
        assert res.status_code == 200
        body = res.json()
        assert body["status"] == "face_detected"
        assert body["faceDetected"] is True
        assert body["faceCount"] == 1
        assert body["multipleFaces"] is False
        assert body["confidence"] == pytest.approx(0.91, abs=0.001)
        assert len(body["faces"]) == 1

    two_faces = [
        DetectedFace(box=FaceBoundingBox(0.1, 0.2, 0.25, 0.35), confidence=0.88),
        DetectedFace(box=FaceBoundingBox(0.6, 0.2, 0.25, 0.35), confidence=0.79),
    ]
    svc_two = FaceDetectionService(detector_override=StubFaceDetector(two_faces))
    with TestClient(create_app(face_service=svc_two)) as client:
        res = client.post("/analyze/face", json={"imageBase64": payload, "includeBoxes": False})
        assert res.status_code == 200
        body = res.json()
        assert body["status"] == "multiple_faces"
        assert body["faceDetected"] is True
        assert body["faceCount"] == 2
        assert body["multipleFaces"] is True
        assert body["confidence"] == pytest.approx(0.88, abs=0.001)
        assert "faces" not in body


def test_invalid_frames_rejected():
    app = create_app()
    with TestClient(app) as client:
        # Invalid base64
        r1 = client.post("/analyze/face", json={"imageBase64": "not-valid-base64!!!"})
        assert r1.status_code == 400
        assert r1.json()["code"] == "invalid_frame"

        # Unsupported SVG data URI
        svg_b64 = base64.b64encode(b"<svg xmlns='http://www.w3.org/2000/svg'/>").decode("ascii")
        r2 = client.post("/analyze/face", json={"imageBase64": f"data:image/svg+xml;base64,{svg_b64}"})
        assert r2.status_code == 400
        assert r2.json()["code"] == "unsupported_format"

        # Non-image random bytes with JPEG prefix
        junk = base64.b64encode(b"hello world this is not a jpeg image payload").decode("ascii")
        r3 = client.post("/analyze/face", json={"imageBase64": f"data:image/jpeg;base64,{junk}"})
        assert r3.status_code == 400

        # Too-small image
        tiny = np.full((16, 16, 3), 120, dtype=np.uint8)
        r4 = client.post("/analyze/face", json={"imageBase64": _encode_jpeg_b64(tiny)})
        assert r4.status_code == 400
        assert r4.json()["code"] == "frame_too_small"

        # Oversized claimed PNG dimensions (decompression bomb guard)
        r5 = client.post("/analyze/face", json={"imageBase64": _make_fake_png_header_b64(5000, 5000)})
        assert r5.status_code == 413
        assert r5.json()["code"] == "frame_dimensions_too_large"

        # Unexpected extra field rejected
        r6 = client.post(
            "/analyze/face",
            json={"imageBase64": _encode_jpeg_b64(np.full((64, 64, 3), 120, dtype=np.uint8)), "extra": 1},
        )
        assert r6.status_code == 422


def test_internal_token_enforced_when_configured(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("AI_SERVICE_INTERNAL_TOKEN", "test-internal-secret-value")
    frame = np.full((120, 160, 3), 130, dtype=np.uint8)
    payload = _encode_jpeg_b64(frame)

    app = create_app()
    with TestClient(app) as client:
        # Health stays reachable for liveness probes
        assert client.get("/health").status_code == 200
        # Missing or wrong token rejected
        assert client.post("/analyze/face", json={"imageBase64": payload}).status_code == 401
        assert (
            client.post(
                "/analyze/face",
                json={"imageBase64": payload},
                headers={"X-SYNORA-AI-Token": "wrong"},
            ).status_code
            == 401
        )
        # Valid token succeeds
        ok = client.post(
            "/analyze/face",
            json={"imageBase64": payload},
            headers={"X-SYNORA-AI-Token": "test-internal-secret-value"},
        )
        assert ok.status_code == 200
