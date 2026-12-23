"""SYNORA Python AI Microservice — Phase 4.1–4.4.

FastAPI service providing stateless, in-memory local AI capabilities:
- Phase 4.1: Face visibility detection (`POST /analyze/face`)
- Phase 4.2.1: 3D physical head-pose orientation (`POST /analyze/attention`)
- Phase 4.4: Local NLP toxicity classification (`POST /analyze/toxicity`)
- Phase 4.4: Local Speech-to-Text + toxicity pipeline (`POST /analyze/speech-toxicity`)

Privacy guarantees:
- Zero external cloud AI API calls.
- Video frames, facial landmarks, audio buffers, chat text, and transcripts are
  processed strictly in memory and never stored on disk or logged.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
import hmac
import logging
import os
from pathlib import Path
import sys
from typing import Any, Literal

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

# Ensure local modules resolve whether launched from /ai-service or repo root
SERVICE_DIR = Path(__file__).resolve().parent
if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

from detectors import (  # noqa: E402
    AttentionAnalyticsService,
    FaceDetectionService,
    FrameValidationError,
)
from detectors.image_io import MAX_BASE64_CHARS  # noqa: E402
from speech_transcriber import (  # noqa: E402
    MAX_AUDIO_BASE64_CHARS,
    TARGET_SAMPLE_RATE,
    AudioValidationError,
    LocalSpeechTranscriber,
    SpeechTranscriberBusyError,
)
from toxicity_detector import (  # noqa: E402
    MAX_TEXT_CHARS,
    ToxicBertClassifier,
    ToxicityValidationError,
)

# Keep request logging minimal; never log frame payloads, audio, transcripts, or chat text
logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
logger = logging.getLogger("synora.ai")

SERVICE_NAME = "SYNORA Python AI Microservice"
SERVICE_PHASE = (
    "Phase 4.1–4.5 — Face Visibility, Head-Pose Orientation, Chat & Spoken Toxicity Moderation"
)


class FaceAnalyzeRequest(BaseModel):
    """Strict payload for stateless single-frame face detection."""

    model_config = ConfigDict(extra="forbid")

    imageBase64: str = Field(
        ...,
        min_length=16,
        max_length=MAX_BASE64_CHARS + 64,
        description="Base64-encoded JPEG, PNG, or WebP frame (max 512 KB decoded).",
    )
    includeBoxes: bool = Field(
        default=False,
        description="When true, include normalized bounding boxes for detected faces.",
    )


class AttentionAnalyzeRequest(BaseModel):
    """Strict payload for stateless single-frame Phase 4.2 head-pose analysis."""

    model_config = ConfigDict(extra="forbid")

    imageBase64: str = Field(
        ...,
        min_length=16,
        max_length=MAX_BASE64_CHARS + 64,
        description="Base64-encoded JPEG, PNG, or WebP frame (max 512 KB decoded).",
    )
    includeLandmarks: bool = Field(
        default=False,
        description="When true, include the 6 canonical pose-reference landmarks (in-memory only).",
    )


class ToxicityAnalyzeRequest(BaseModel):
    """Strict payload for stateless local NLP toxicity classification."""

    model_config = ConfigDict(extra="forbid")

    text: str = Field(
        ...,
        max_length=MAX_TEXT_CHARS,
        description="Text message or temporary transcript segment to analyze in memory.",
    )
    channel: Literal["chat", "voice_transcript"] = Field(
        default="chat",
        description="Origin channel so chat pre-send warnings stay distinct from spoken indicators.",
    )


class SpeechToxicityAnalyzeRequest(BaseModel):
    """Strict payload for stateless local speech-to-text + toxicity classification."""

    model_config = ConfigDict(extra="forbid")

    audioBase64: str = Field(
        ...,
        min_length=16,
        max_length=MAX_AUDIO_BASE64_CHARS,
        description="Base64-encoded 16 kHz mono Int16 PCM segment (0.5s–12s, in-memory only).",
    )
    sampleRate: int = Field(
        default=TARGET_SAMPLE_RATE,
        ge=8000,
        le=48000,
        description="Audio sample rate in Hz (must be 16000).",
    )
    languageHint: str | None = Field(
        default=None,
        max_length=8,
        description="Optional ISO language hint ('en' or 'te').",
    )


class SpeechTranscribeRequest(BaseModel):
    """Strict payload for consented Phase 5 local speech-to-text segment transcription."""

    model_config = ConfigDict(extra="forbid")

    audioBase64: str = Field(
        ...,
        min_length=16,
        max_length=MAX_AUDIO_BASE64_CHARS,
        description="Base64-encoded 16 kHz mono Int16 PCM segment (0.5s–12s, in-memory only).",
    )
    sampleRate: int = Field(
        default=TARGET_SAMPLE_RATE,
        ge=8000,
        le=48000,
        description="Audio sample rate in Hz (must be 16000).",
    )
    languageHint: str | None = Field(
        default=None,
        max_length=8,
        description="Optional ISO language hint ('en' or 'te').",
    )


def _verify_internal_token(provided_token: str | None) -> None:
    """Require X-SYNORA-AI-Token when AI_SERVICE_INTERNAL_TOKEN is configured."""
    expected = os.environ.get("AI_SERVICE_INTERNAL_TOKEN", "").strip()
    if not expected:
        return
    if not provided_token or not hmac.compare_digest(provided_token.strip(), expected):
        raise HTTPException(
            status_code=401,
            detail={
                "error": "Unauthorized",
                "code": "invalid_internal_token",
                "message": "Missing or invalid internal service token.",
            },
        )


def create_app(
    face_service: FaceDetectionService | None = None,
    attention_service: AttentionAnalyticsService | None = None,
    toxicity_service: ToxicBertClassifier | None = None,
    speech_service: LocalSpeechTranscriber | None = None,
) -> FastAPI:
    """Factory creating the FastAPI microservice (accepts injected services for testing)."""

    @asynccontextmanager
    async def lifespan(application: FastAPI):
        service = face_service or FaceDetectionService()
        att_service = attention_service or AttentionAnalyticsService(face_service=service)
        tox_service = toxicity_service or ToxicBertClassifier()
        asr_service = speech_service or LocalSpeechTranscriber()
        application.state.face_service = service
        application.state.attention_service = att_service
        application.state.toxicity_service = tox_service
        application.state.speech_service = asr_service
        meta = service.get_metadata()
        att_meta = att_service.get_metadata()
        tox_meta = tox_service.get_metadata()
        asr_meta = asr_service.get_metadata()
        logger.info(
            "SYNORA AI ready: face=%s (%s) pose=%s (%s) toxicity=%s (%s) asr=%s (%s)",
            meta.get("ready"),
            meta.get("backend"),
            att_meta.get("poseSupported"),
            att_meta.get("backend"),
            tox_meta.get("ready"),
            tox_meta.get("backend"),
            asr_meta.get("ready"),
            asr_meta.get("backend"),
        )
        try:
            yield
        finally:
            if speech_service is None:
                asr_service.close()
            if toxicity_service is None:
                tox_service.close()
            if attention_service is None:
                att_service.close()
            if face_service is None:
                service.close()

    application = FastAPI(
        title=SERVICE_NAME,
        version="0.4.5",
        description=(
            "Local, in-memory face visibility, head-pose estimation, chat toxicity detection, "
            "and spoken-language toxicity analysis microservice for SYNORA."
        ),
        lifespan=lifespan,
    )

    raw_origins = os.environ.get("AI_SERVICE_CORS_ORIGINS", "").strip()
    if raw_origins:
        origins = [o.strip() for o in raw_origins.split(",") if o.strip() and o.strip() != "*"]
        if origins:
            application.add_middleware(
                CORSMiddleware,
                allow_origins=origins,
                allow_credentials=False,
                allow_methods=["GET", "POST"],
                allow_headers=["Content-Type", "X-SYNORA-AI-Token"],
            )

    @application.exception_handler(FrameValidationError)
    async def handle_frame_validation_error(
        _request: Request, exc: FrameValidationError
    ) -> JSONResponse:
        return JSONResponse(
            status_code=exc.status_code,
            content={
                "ok": False,
                "error": "Invalid frame",
                "code": exc.code,
                "message": exc.message,
            },
        )

    @application.get("/health")
    def health(request: Request) -> dict[str, Any]:
        service: FaceDetectionService | None = getattr(request.app.state, "face_service", None)
        att_service: AttentionAnalyticsService | None = getattr(
            request.app.state, "attention_service", None
        )
        tox_service: ToxicBertClassifier | None = getattr(
            request.app.state, "toxicity_service", None
        )
        asr_service: LocalSpeechTranscriber | None = getattr(
            request.app.state, "speech_service", None
        )

        detector_meta = service.get_metadata() if service else {"ready": False, "backend": None}
        att_meta = (
            att_service.get_metadata()
            if att_service
            else {"ready": False, "poseSupported": False, "backend": None}
        )
        tox_meta = tox_service.get_metadata() if tox_service else {"ready": False, "backend": None}
        asr_meta = asr_service.get_metadata() if asr_service else {"ready": False, "backend": None}

        is_ready = bool(detector_meta.get("ready"))
        att_ready = bool(att_meta.get("ready"))
        att_pose = bool(att_meta.get("poseSupported"))
        tox_ready = bool(tox_meta.get("ready"))
        asr_ready = bool(asr_meta.get("ready"))

        backend_label = detector_meta.get("backend") or "unavailable"
        att_backend_label = att_meta.get("backend") or "unavailable"
        tox_backend_label = tox_meta.get("backend") or "unavailable"
        asr_backend_label = asr_meta.get("backend") or "unavailable"

        return {
            "service": SERVICE_NAME,
            "phase": SERVICE_PHASE,
            "status": "ok" if is_ready else "degraded",
            "experimental": True,
            "detector": detector_meta,
            "attention": att_meta,
            "toxicity": tox_meta,
            "speech": asr_meta,
            "modules": {
                "face_detection": f"active ({backend_label})" if is_ready else "unavailable",
                "attention_analytics": (
                    f"active ({att_backend_label})"
                    if (att_ready and att_pose)
                    else f"basic_visibility_only ({att_backend_label})"
                    if att_ready
                    else "unavailable"
                ),
                "toxicity_detection": (
                    f"active ({tox_backend_label})" if tox_ready else "unavailable"
                ),
                "speech_toxicity": (
                    f"active ({asr_backend_label} + {tox_backend_label})"
                    if (asr_ready and tox_ready)
                    else "unavailable"
                ),
                "speech_transcription": (
                    f"active ({asr_backend_label})" if asr_ready else "unavailable"
                ),
            },
            "privacy": {
                "storesFrames": False,
                "storesAudio": False,
                "storesTranscripts": False,
                "storesMessages": False,
                "inMemoryOnly": True,
                "externalCalls": False,
            },
        }

    @application.post("/analyze/face")
    def analyze_face(
        payload: FaceAnalyzeRequest,
        request: Request,
        x_synora_ai_token: str | None = Header(default=None, alias="X-SYNORA-AI-Token"),
    ) -> JSONResponse:
        _verify_internal_token(x_synora_ai_token)

        service: FaceDetectionService | None = getattr(request.app.state, "face_service", None)
        if service is None or not service.is_ready:
            return JSONResponse(
                status_code=503,
                content={
                    "ok": False,
                    "error": "Detector unavailable",
                    "code": "detector_unavailable",
                    "message": "Face detection backend is not initialized.",
                },
            )

        try:
            result = service.analyze_base64_frame(payload.imageBase64)
            return JSONResponse(
                status_code=200,
                content=result.to_api_dict(include_boxes=payload.includeBoxes),
            )
        except FrameValidationError as exc:
            return JSONResponse(
                status_code=exc.status_code,
                content={
                    "ok": False,
                    "error": "Invalid frame",
                    "code": exc.code,
                    "message": exc.message,
                },
            )
        except Exception:
            logger.exception("Unexpected error during face detection inference")
            return JSONResponse(
                status_code=500,
                content={
                    "ok": False,
                    "error": "Inference error",
                    "code": "inference_error",
                    "message": "Unable to process frame right now.",
                },
            )

    @application.post("/analyze/attention")
    def analyze_attention(
        payload: AttentionAnalyzeRequest,
        request: Request,
        x_synora_ai_token: str | None = Header(default=None, alias="X-SYNORA-AI-Token"),
    ) -> JSONResponse:
        _verify_internal_token(x_synora_ai_token)

        att_service: AttentionAnalyticsService | None = getattr(
            request.app.state, "attention_service", None
        )
        if att_service is None or not att_service.is_ready:
            return JSONResponse(
                status_code=503,
                content={
                    "ok": False,
                    "error": "Attention estimator unavailable",
                    "code": "attention_unavailable",
                    "message": "Head-pose estimation backend is not initialized.",
                },
            )

        try:
            result = att_service.analyze_base64_frame(
                payload.imageBase64,
                include_landmarks=payload.includeLandmarks,
            )
            return JSONResponse(
                status_code=200,
                content=result.to_api_dict(include_landmarks=payload.includeLandmarks),
            )
        except FrameValidationError as exc:
            return JSONResponse(
                status_code=exc.status_code,
                content={
                    "ok": False,
                    "error": "Invalid frame",
                    "code": exc.code,
                    "message": exc.message,
                },
            )
        except Exception:
            logger.exception("Unexpected error during head-pose estimation inference")
            return JSONResponse(
                status_code=500,
                content={
                    "ok": False,
                    "error": "Inference error",
                    "code": "inference_error",
                    "message": "Unable to process frame right now.",
                },
            )

    @application.post("/analyze/toxicity")
    def analyze_toxicity(
        payload: ToxicityAnalyzeRequest,
        request: Request,
        x_synora_ai_token: str | None = Header(default=None, alias="X-SYNORA-AI-Token"),
    ) -> JSONResponse:
        _verify_internal_token(x_synora_ai_token)

        tox_service: ToxicBertClassifier | None = getattr(
            request.app.state, "toxicity_service", None
        )
        if tox_service is None or not tox_service.is_ready:
            return JSONResponse(
                status_code=503,
                content={
                    "ok": False,
                    "error": "Toxicity classifier unavailable",
                    "code": "toxicity_unavailable",
                    "message": "Local toxicity classifier is not initialized.",
                },
            )

        try:
            result = tox_service.analyze(payload.text, channel=payload.channel)
            return JSONResponse(status_code=200, content=result.to_api_dict())
        except ToxicityValidationError as exc:
            return JSONResponse(
                status_code=exc.status_code,
                content={
                    "ok": False,
                    "error": "Invalid text",
                    "code": exc.code,
                    "message": exc.message,
                },
            )
        except Exception:
            # Never log payload.text on error
            logger.exception("Unexpected error during toxicity inference")
            return JSONResponse(
                status_code=500,
                content={
                    "ok": False,
                    "error": "Inference error",
                    "code": "inference_error",
                    "message": "Unable to analyze text right now.",
                },
            )

    @application.post("/analyze/speech-toxicity")
    def analyze_speech_toxicity(
        payload: SpeechToxicityAnalyzeRequest,
        request: Request,
        x_synora_ai_token: str | None = Header(default=None, alias="X-SYNORA-AI-Token"),
    ) -> JSONResponse:
        _verify_internal_token(x_synora_ai_token)

        asr_service: LocalSpeechTranscriber | None = getattr(
            request.app.state, "speech_service", None
        )
        tox_service: ToxicBertClassifier | None = getattr(
            request.app.state, "toxicity_service", None
        )
        if asr_service is None or not asr_service.is_ready:
            return JSONResponse(
                status_code=503,
                content={
                    "ok": False,
                    "error": "Speech recognizer unavailable",
                    "code": "speech_unavailable",
                    "message": "Local speech-to-text model is not initialized.",
                },
            )
        if tox_service is None or not tox_service.is_ready:
            return JSONResponse(
                status_code=503,
                content={
                    "ok": False,
                    "error": "Toxicity classifier unavailable",
                    "code": "toxicity_unavailable",
                    "message": "Local toxicity classifier is not initialized.",
                },
            )

        try:
            transcription = asr_service.transcribe_pcm16_base64(
                payload.audioBase64,
                sample_rate=payload.sampleRate,
                language_hint=payload.languageHint,
            )
        except AudioValidationError as exc:
            return JSONResponse(
                status_code=exc.status_code,
                content={
                    "ok": False,
                    "error": "Invalid audio",
                    "code": exc.code,
                    "message": exc.message,
                },
            )
        except SpeechTranscriberBusyError:
            logger.warning("speech_toxicity stage=asr status=busy code=speech_busy")
            return JSONResponse(
                status_code=429,
                content={
                    "ok": False,
                    "error": "Analyzer busy",
                    "code": "speech_busy",
                    "message": "Previous speech segment is still processing; skipping to preserve audio smoothness.",
                },
            )
        except Exception:
            logger.exception("Unexpected error during local speech transcription")
            return JSONResponse(
                status_code=500,
                content={
                    "ok": False,
                    "error": "Inference error",
                    "code": "asr_error",
                    "message": "Unable to transcribe speech segment right now.",
                },
            )

        # If no reliable speech was transcribed, return honest status without running toxicity scoring
        if transcription.status != "ok" or not transcription.text:
            logger.info(
                "speech_toxicity stage=asr_skipped status=%s dur=%.2fs rms=%.4f vad=%s vadSegs=%s lang=%s asrConf=%.3f mode=%s ms=%.1f",
                transcription.status,
                transcription.duration_seconds,
                transcription.rms_level,
                transcription.vad_speech_detected,
                transcription.vad_segment_count,
                transcription.language,
                transcription.recognition_confidence,
                transcription.asr_pass_mode,
                transcription.inference_ms,
            )
            return JSONResponse(
                status_code=200,
                content={
                    "ok": True,
                    "channel": "voice_transcript",
                    "transcription": transcription.to_meta_dict(),
                    "transcriptLength": 0,
                    "wordCount": 0,
                    "toxicity": None,
                    "totalInferenceMs": round(transcription.inference_ms, 2),
                    "privacy": {
                        "localInferenceOnly": True,
                        "storesAudio": False,
                        "storesTranscripts": False,
                        "returnsTranscripts": False,
                        "externalCalls": False,
                        "automaticPunishment": False,
                    },
                },
            )

        try:
            transcript_text = transcription.text
            transcript_length = len(transcript_text)
            transcript_word_count = len(transcript_text.split()) if transcript_text else 0
            assessment = tox_service.analyze(
                transcript_text,
                channel="voice_transcript",
                asr_language=transcription.language,
            )
            # Clear temporary transcript reference immediately after scoring
            transcription.text = ""
            transcript_text = ""
            tox_dict = assessment.to_api_dict()
            logger.info(
                "speech_toxicity stage=complete status=ok dur=%.2fs rms=%.4f vad=%s lang=%s asrConf=%.3f complete=%s mode=%s words=%d toxScore=%.4f sev=%s unc=%s tier=%s cats=%s asrMs=%.1f toxMs=%.1f",
                transcription.duration_seconds,
                transcription.rms_level,
                transcription.vad_speech_detected,
                transcription.language,
                transcription.recognition_confidence,
                transcription.is_complete_segment,
                transcription.asr_pass_mode,
                transcript_word_count,
                tox_dict["toxicityScore"],
                tox_dict["severity"],
                tox_dict["uncertainty"],
                tox_dict["assessmentTier"],
                ",".join(tox_dict["labels"]) or "none",
                transcription.inference_ms,
                assessment.inference_ms,
            )
            return JSONResponse(
                status_code=200,
                content={
                    "ok": True,
                    "channel": "voice_transcript",
                    "transcription": transcription.to_meta_dict(),
                    # Never return raw transcripts outside the AI service memory boundary
                    "transcriptLength": transcript_length,
                    "wordCount": transcript_word_count,
                    "toxicity": tox_dict,
                    "totalInferenceMs": round(
                        transcription.inference_ms + assessment.inference_ms, 2
                    ),
                    "privacy": {
                        "localInferenceOnly": True,
                        "storesAudio": False,
                        "storesTranscripts": False,
                        "returnsTranscripts": False,
                        "externalCalls": False,
                        "automaticPunishment": False,
                    },
                },
            )
        except Exception:
            logger.exception("Unexpected error during spoken transcript toxicity inference")
            return JSONResponse(
                status_code=500,
                content={
                    "ok": False,
                    "error": "Inference error",
                    "code": "inference_error",
                    "message": "Speech was transcribed in memory, but toxicity classification failed.",
                },
            )

    @application.post("/transcribe/segment")
    def transcribe_segment(
        payload: SpeechTranscribeRequest,
        request: Request,
        x_synora_ai_token: str | None = Header(default=None, alias="X-SYNORA-AI-Token"),
    ) -> JSONResponse:
        _verify_internal_token(x_synora_ai_token)

        asr_service: LocalSpeechTranscriber | None = getattr(
            request.app.state, "speech_service", None
        )
        if asr_service is None or not asr_service.is_ready:
            return JSONResponse(
                status_code=503,
                content={
                    "ok": False,
                    "error": "Speech recognizer unavailable",
                    "code": "speech_unavailable",
                    "message": "Local speech-to-text model is not initialized.",
                },
            )

        try:
            transcription = asr_service.transcribe_pcm16_base64(
                payload.audioBase64,
                sample_rate=payload.sampleRate,
                language_hint=payload.languageHint,
            )
        except AudioValidationError as exc:
            return JSONResponse(
                status_code=exc.status_code,
                content={
                    "ok": False,
                    "error": "Invalid audio",
                    "code": exc.code,
                    "message": exc.message,
                },
            )
        except SpeechTranscriberBusyError:
            return JSONResponse(
                status_code=429,
                content={
                    "ok": False,
                    "error": "Recognizer busy",
                    "code": "speech_busy",
                    "message": "Previous speech segment is still processing; skipping segment.",
                },
            )
        except Exception:
            logger.exception("Unexpected error during meeting segment transcription")
            return JSONResponse(
                status_code=500,
                content={
                    "ok": False,
                    "error": "Inference error",
                    "code": "asr_error",
                    "message": "Unable to transcribe speech segment right now.",
                },
            )

        transcript_text = transcription.text.strip() if transcription.status == "ok" else ""
        word_count = len(transcript_text.split()) if transcript_text else 0
        meta_dict = transcription.to_meta_dict()
        inference_ms = round(transcription.inference_ms, 2)
        # Release temporary transcription string buffer from dataclass immediately
        transcription.text = ""

        return JSONResponse(
            status_code=200,
            content={
                "ok": True,
                "transcription": meta_dict,
                "text": transcript_text,
                "wordCount": word_count,
                "inferenceMs": inference_ms,
                "privacy": {
                    "localInferenceOnly": True,
                    "storesAudio": False,
                    "storesTranscripts": False,
                    "externalCalls": False,
                },
            },
        )

    return application


app = create_app()


def main() -> None:
    import uvicorn

    host = os.environ.get("AI_SERVICE_HOST", "127.0.0.1").strip() or "127.0.0.1"
    port = int(os.environ.get("AI_SERVICE_PORT", "8001"))
    uvicorn.run(app, host=host, port=port, log_level="info", access_log=False)


if __name__ == "__main__":
    main()
