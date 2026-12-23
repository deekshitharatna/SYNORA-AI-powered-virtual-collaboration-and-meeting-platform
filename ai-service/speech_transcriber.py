"""SYNORA Phase 4.4 — Local Speech-to-Text Transcriber (faster-whisper INT8 CPU).

Processes short, consented, in-memory 16 kHz mono Int16 PCM segments from live
meeting audio using `Systran/faster-whisper-tiny` (MIT license, CTranslate2 INT8).

Privacy & Safety guarantees:
- Zero external cloud API calls.
- Zero disk writes and zero audio recordings retained.
- Raw PCM buffers are zero-filled in a `finally:` block immediately after inference.
- Energy/RMS silence pre-gate prevents shouting, loudness, or silence from being
  confused with toxic language.
- Single-flight lock rejects overlapping ASR calls rather than starving WebRTC CPU.
"""

from __future__ import annotations

import base64
import binascii
from dataclasses import dataclass
import math
import os
from pathlib import Path
import re
import threading
import time
from typing import Any, Protocol

import numpy as np

SERVICE_DIR = Path(__file__).resolve().parent
DEFAULT_ASR_MODEL_DIR = SERVICE_DIR / ".models" / "faster-whisper-tiny"

TARGET_SAMPLE_RATE = 16_000
MIN_AUDIO_SECONDS = 0.5
MAX_AUDIO_SECONDS = 12.0
BYTES_PER_SAMPLE_INT16 = 2
MAX_PCM_BYTES = int(TARGET_SAMPLE_RATE * MAX_AUDIO_SECONDS * BYTES_PER_SAMPLE_INT16)
MAX_AUDIO_BASE64_CHARS = ((MAX_PCM_BYTES + 2) // 3) * 4 + 64

# Low energy gate: below this RMS (~-50.5 dBFS) treat segment as silence/background hum
MIN_SIGNAL_RMS = 0.003


class AudioValidationError(Exception):
    def __init__(self, message: str, code: str = "invalid_audio", status_code: int = 400):
        super().__init__(message)
        self.message = message
        self.code = code
        self.status_code = status_code


class SpeechTranscriberBusyError(Exception):
    pass


# Common Whisper hallucination strings emitted on pure noise, breathing, or silence
_WHISPER_HALLUCINATION_RE = re.compile(
    r"^(?:\[.*\]|\(.*\)|thank you\.?|thanks for watching\.?|please subscribe\.?|"
    r"subtitles by .*|amara\.org|you\.?|bye\.?|hello\.?|music\.?|\.{2,}|-+)$",
    re.IGNORECASE,
)


def compute_recognition_confidence(
    avg_logprob: float | None,
    avg_no_speech_prob: float | None,
    language_probability: float,
) -> float:
    """Derive a conservative [0, 1] ASR reliability score from Whisper statistics."""
    if avg_logprob is None:
        return 0.0
    # Convert mean token log-prob to approximate probability (exp(-1.35) ~= 0.26, exp(-0.15) ~= 0.86)
    token_prob = max(0.0, min(1.0, math.exp(max(-4.0, min(0.0, avg_logprob)))))
    speech_prob = 1.0 - max(0.0, min(1.0, avg_no_speech_prob if avg_no_speech_prob is not None else 1.0))
    lang_prob = max(0.0, min(1.0, language_probability))
    return max(0.0, min(1.0, round(0.55 * token_prob + 0.30 * speech_prob + 0.15 * lang_prob, 4)))


def is_incomplete_transcript(text: str, word_count: int) -> bool:
    """Detect clearly truncated/incomplete speech fragments that lack context."""
    cleaned = text.strip()
    if not cleaned:
        return True
    if word_count <= 1:
        return True
    if cleaned.endswith("...") or cleaned.endswith("…") or cleaned.endswith("-"):
        return True
    return False


@dataclass
class TranscriptionResult:
    status: str  # ok | no_speech | short_segment | insufficient_confidence | unsupported_language
    text: str
    language: str | None
    language_probability: float
    avg_logprob: float | None
    avg_no_speech_prob: float | None
    duration_seconds: float
    rms_level: float
    inference_ms: float
    recognition_confidence: float = 0.0
    is_complete_segment: bool = True
    message: str | None = None
    vad_speech_detected: bool | None = None
    vad_segment_count: int | None = None
    vad_speech_seconds: float | None = None
    asr_pass_mode: str | None = None

    def to_meta_dict(self) -> dict[str, Any]:
        return {
            "status": self.status,
            "language": self.language,
            "languageProbability": round(self.language_probability, 4),
            "avgLogProb": round(self.avg_logprob, 4) if self.avg_logprob is not None else None,
            "avgNoSpeechProb": (
                round(self.avg_no_speech_prob, 4) if self.avg_no_speech_prob is not None else None
            ),
            "recognitionConfidence": round(self.recognition_confidence, 4),
            "isCompleteSegment": self.is_complete_segment,
            "durationSeconds": round(self.duration_seconds, 2),
            "rmsLevel": round(self.rms_level, 4),
            "inferenceMs": round(self.inference_ms, 2),
            "vadSpeechDetected": self.vad_speech_detected,
            "vadSegmentCount": self.vad_segment_count,
            "vadSpeechSeconds": (
                round(self.vad_speech_seconds, 2) if self.vad_speech_seconds is not None else None
            ),
            "asrPassMode": self.asr_pass_mode,
            "message": self.message,
        }


class SpeechRecognizerProvider(Protocol):
    """Provider interface allowing local Whisper or future self-hosted ASR swaps."""

    @property
    def is_ready(self) -> bool: ...

    def get_metadata(self) -> dict[str, Any]: ...

    def transcribe_pcm16_base64(
        self,
        audio_base64: str,
        sample_rate: int = TARGET_SAMPLE_RATE,
        language_hint: str | None = None,
    ) -> TranscriptionResult: ...

    def close(self) -> None: ...


def _env_float(name: str, default: float, lo: float = 0.0, hi: float = 1.0) -> float:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        val = float(raw.strip())
    except ValueError:
        return default
    return max(lo, min(hi, val))


def decode_pcm16_base64(audio_base64: str, sample_rate: int) -> tuple[np.ndarray, float]:
    """Decode base64-encoded mono Int16 PCM into a float32 array in [-1, 1]."""
    if sample_rate != TARGET_SAMPLE_RATE:
        raise AudioValidationError(
            f"Unsupported sampleRate {sample_rate}. Send {TARGET_SAMPLE_RATE} Hz mono Int16 PCM.",
            code="unsupported_sample_rate",
        )
    if not isinstance(audio_base64, str):
        raise AudioValidationError("audioBase64 must be a string.", code="invalid_audio")

    normalized = audio_base64.strip()
    if len(normalized) < 16:
        raise AudioValidationError("Audio payload is empty.", code="empty_audio")
    if len(normalized) > MAX_AUDIO_BASE64_CHARS:
        raise AudioValidationError(
            f"Audio segment exceeds {MAX_AUDIO_SECONDS:.0f}s maximum length.",
            code="audio_too_large",
            status_code=413,
        )

    try:
        raw_bytes = base64.b64decode(normalized, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise AudioValidationError("Invalid base64 audio payload.", code="invalid_audio") from exc

    if len(raw_bytes) > MAX_PCM_BYTES:
        raise AudioValidationError(
            f"Audio segment exceeds {MAX_AUDIO_SECONDS:.0f}s maximum length.",
            code="audio_too_large",
            status_code=413,
        )
    if len(raw_bytes) % BYTES_PER_SAMPLE_INT16 != 0:
        raise AudioValidationError(
            "PCM16 audio payload must contain an even number of bytes.",
            code="invalid_audio",
        )

    pcm_i16 = np.frombuffer(bytearray(raw_bytes), dtype=np.int16).copy()
    if pcm_i16.size == 0:
        raise AudioValidationError("Audio payload is empty.", code="empty_audio")

    duration_s = float(pcm_i16.size) / float(TARGET_SAMPLE_RATE)
    samples = pcm_i16.astype(np.float32) / 32768.0
    pcm_i16.fill(0)
    return samples, duration_s


class LocalSpeechTranscriber:
    """Thread-safe local faster-whisper INT8 CPU transcriber with explicit Silero VAD."""

    MODEL_LICENSE = "MIT"
    SUPPORTED_HIGH_CONF_LANGS = {"en"}
    LIMITED_LANGS = {"te"}

    def __init__(self, model_dir: Path | str | None = None) -> None:
        self.model_size = os.environ.get("AI_ASR_MODEL_SIZE", "tiny").strip() or "tiny"
        self.compute_type = os.environ.get("AI_ASR_COMPUTE_TYPE", "int8").strip() or "int8"
        self.min_lang_prob = _env_float("AI_ASR_MIN_SPEECH_PROB", 0.35)
        self.max_no_speech_prob = _env_float("AI_ASR_MAX_AVG_NO_SPEECH_PROB", 0.65)

        raw_dir = model_dir or os.environ.get("AI_ASR_MODEL_DIR", "").strip()
        if raw_dir:
            candidate = Path(raw_dir)
            if not candidate.is_absolute():
                candidate = (SERVICE_DIR.parent / candidate).resolve()
            self.model_dir = candidate
        else:
            self.model_dir = DEFAULT_ASR_MODEL_DIR

        self._lock = threading.Lock()
        self._vad_lock = threading.Lock()
        self._model: Any = None
        self._ready = False
        self._fallback_reason: str | None = None
        self._model_size_mb: float | None = None
        self._load_model()

    def _load_model(self) -> None:
        model_bin = self.model_dir / "model.bin"
        if not model_bin.is_file():
            self._fallback_reason = (
                f"Local ASR model not found in {self.model_dir}. "
                "Run python3 ai-service/bootstrap.py to download Systran/faster-whisper-tiny."
            )
            return

        try:
            from faster_whisper import WhisperModel

            threads = max(1, min(2, os.cpu_count() or 1))
            self._model = WhisperModel(
                str(self.model_dir),
                device="cpu",
                compute_type=self.compute_type,
                cpu_threads=threads,
                local_files_only=True,
            )
            self._model_size_mb = round(model_bin.stat().st_size / (1024 * 1024), 1)
            self._ready = True
            self._fallback_reason = None
        except Exception as exc:
            self._ready = False
            self._fallback_reason = f"Failed to initialize faster-whisper ASR model: {exc}"

    @property
    def is_ready(self) -> bool:
        return self._ready

    def get_metadata(self) -> dict[str, Any]:
        return {
            "ready": self._ready,
            "backend": "faster_whisper_ctranslate2_cpu" if self._ready else None,
            "modelName": f"Systran/faster-whisper-{self.model_size} ({self.compute_type})",
            "modelSizeMb": self._model_size_mb,
            "license": self.MODEL_LICENSE,
            "computeType": self.compute_type,
            "sampleRateHz": TARGET_SAMPLE_RATE,
            "minSegmentSeconds": MIN_AUDIO_SECONDS,
            "maxSegmentSeconds": MAX_AUDIO_SECONDS,
            "supportedLanguages": ["en"],
            "limitedLanguages": ["te"],
            "languageNote": (
                "Whisper tiny lists 99 languages including Telugu, but accuracy on Telugu and "
                "Telugu-English code-mixed speech is limited and requires live validation."
            ),
            "fallbackReason": self._fallback_reason,
        }

    def _run_silero_vad(self, samples: np.ndarray) -> tuple[np.ndarray | None, int, float]:
        """Run Silero VAD v6 directly so speech presence is verified & reported before Whisper."""
        from faster_whisper.vad import VadOptions, collect_chunks, get_speech_timestamps

        vad_opts = VadOptions(
            threshold=0.28,
            neg_threshold=0.18,
            min_speech_duration_ms=120,
            min_silence_duration_ms=220,
            speech_pad_ms=200,
        )
        speech_chunks = get_speech_timestamps(
            samples,
            vad_options=vad_opts,
            sampling_rate=TARGET_SAMPLE_RATE,
        )
        if not speech_chunks:
            return None, 0, 0.0

        speech_samples = sum(max(0, int(c["end"]) - int(c["start"])) for c in speech_chunks)
        vad_speech_seconds = float(speech_samples) / float(TARGET_SAMPLE_RATE)
        audio_chunks, _ = collect_chunks(samples, speech_chunks, sampling_rate=TARGET_SAMPLE_RATE)
        if not audio_chunks:
            return None, 0, 0.0

        merged = np.concatenate(audio_chunks).astype(np.float32, copy=False)
        # Ensure minimum 0.5s padded window so Whisper encoder sees stable context
        min_samples = int(0.5 * TARGET_SAMPLE_RATE)
        if merged.size < min_samples:
            padded = np.zeros(min_samples, dtype=np.float32)
            padded[: merged.size] = merged
            merged.fill(0.0)
            merged = padded
        return merged, len(speech_chunks), vad_speech_seconds

    def _run_whisper_pass(
        self, speech_audio: np.ndarray, lang: str | None
    ) -> tuple[str, str | None, float, float | None, float | None]:
        segments_iter, info = self._model.transcribe(
            speech_audio,
            language=lang,
            beam_size=2,
            best_of=1,
            temperature=0.0,
            vad_filter=False,
            condition_on_previous_text=False,
            without_timestamps=True,
        )
        segments = list(segments_iter)
        detected_lang = getattr(info, "language", None)
        lang_prob = float(getattr(info, "language_probability", 0.0) or 0.0)
        if lang and not detected_lang:
            detected_lang = lang
            lang_prob = max(lang_prob, 1.0)
        if not segments:
            return "", detected_lang, lang_prob, None, None

        texts = [s.text.strip() for s in segments if getattr(s, "text", "").strip()]
        transcript = re.sub(r"\s+", " ", " ".join(texts)).strip()
        avg_logprob = float(np.mean([float(getattr(s, "avg_logprob", -1.0)) for s in segments]))
        avg_no_speech = float(np.mean([float(getattr(s, "no_speech_prob", 1.0)) for s in segments]))
        return transcript, detected_lang, lang_prob, avg_logprob, avg_no_speech

    def _is_whisper_silence(
        self,
        transcript: str,
        avg_logprob: float | None,
        avg_no_speech: float | None,
    ) -> bool:
        if not transcript or avg_no_speech is None or avg_logprob is None:
            return True
        if _WHISPER_HALLUCINATION_RE.match(transcript) and avg_no_speech >= 0.30:
            return True
        # Match Whisper standard: high no_speech_prob alone is not silence when token logprob is confident
        if avg_no_speech >= 0.88:
            return True
        if avg_no_speech >= self.max_no_speech_prob and avg_logprob < -1.0:
            return True
        return False

    def transcribe_pcm16_base64(
        self,
        audio_base64: str,
        sample_rate: int = TARGET_SAMPLE_RATE,
        language_hint: str | None = None,
    ) -> TranscriptionResult:
        samples, duration_s = decode_pcm16_base64(audio_base64, sample_rate)
        speech_audio: np.ndarray | None = None
        try:
            if duration_s < MIN_AUDIO_SECONDS:
                return TranscriptionResult(
                    status="short_segment",
                    text="",
                    language=None,
                    language_probability=0.0,
                    avg_logprob=None,
                    avg_no_speech_prob=None,
                    duration_seconds=duration_s,
                    rms_level=0.0,
                    inference_ms=0.0,
                    vad_speech_detected=False,
                    vad_segment_count=0,
                    vad_speech_seconds=0.0,
                    message="Speech segment was too short for reliable transcription.",
                )

            rms = float(np.sqrt(np.mean(samples * samples)))
            if rms < MIN_SIGNAL_RMS:
                return TranscriptionResult(
                    status="no_speech",
                    text="",
                    language=None,
                    language_probability=0.0,
                    avg_logprob=None,
                    avg_no_speech_prob=1.0,
                    duration_seconds=duration_s,
                    rms_level=rms,
                    inference_ms=0.0,
                    vad_speech_detected=False,
                    vad_segment_count=0,
                    vad_speech_seconds=0.0,
                    message="Silence or very low background audio — no speech transcribed.",
                )

            if not self._ready or self._model is None:
                raise RuntimeError(self._fallback_reason or "Local ASR model is not initialized.")

            t0 = time.perf_counter()
            asr_pass_mode = "hint"
            # Run Silero VAD under its own lightweight lock so silence/noise from one
            # participant never blocks Whisper inference for another active speaker.
            with self._vad_lock:
                speech_audio, vad_count, vad_speech_s = self._run_silero_vad(samples)
            if speech_audio is None or vad_count == 0:
                inference_ms = (time.perf_counter() - t0) * 1000.0
                return TranscriptionResult(
                    status="no_speech",
                    text="",
                    language=None,
                    language_probability=0.0,
                    avg_logprob=None,
                    avg_no_speech_prob=1.0,
                    duration_seconds=duration_s,
                    rms_level=rms,
                    inference_ms=inference_ms,
                    vad_speech_detected=False,
                    vad_segment_count=0,
                    vad_speech_seconds=0.0,
                    message="No human speech detected by Silero VAD (noise/loudness is never scored as toxicity).",
                )

            # Bounded wait handles multi-participant overlap cleanly without starving event loop
            acquired = self._lock.acquire(timeout=6.0)
            if not acquired:
                raise SpeechTranscriberBusyError("Speech analyzer is busy with a previous segment.")

            try:
                clean_lang = None
                if isinstance(language_hint, str):
                    lh = language_hint.strip().lower()
                    if lh in ("en", "te"):
                        clean_lang = lh

                asr_pass_mode = "hint" if clean_lang else "auto"
                transcript, detected_lang, lang_prob, avg_logprob, avg_no_speech = (
                    self._run_whisper_pass(speech_audio, clean_lang)
                )

                # In auto-detect mode on short speech, Whisper-tiny frequently yields low lang_prob
                # or misdetects brief English phrases as obscure languages. Retry explicitly as English
                # whenever Silero VAD confirmed speech and auto didn't find high-confidence foreign speech.
                should_try_en_fallback = False
                if clean_lang is None:
                    is_silent_auto = self._is_whisper_silence(transcript, avg_logprob, avg_no_speech)
                    is_uncertain_lang = lang_prob < self.min_lang_prob
                    is_low_prob_foreign = (
                        detected_lang not in self.SUPPORTED_HIGH_CONF_LANGS
                        and detected_lang not in self.LIMITED_LANGS
                        and lang_prob < 0.65
                    )
                    if is_silent_auto or is_uncertain_lang or is_low_prob_foreign:
                        should_try_en_fallback = True

                if should_try_en_fallback:
                    fb_text, fb_lang, fb_lprob, fb_logprob, fb_nosp = self._run_whisper_pass(
                        speech_audio, "en"
                    )
                    if not self._is_whisper_silence(fb_text, fb_logprob, fb_nosp):
                        transcript = fb_text
                        detected_lang = fb_lang or "en"
                        lang_prob = fb_lprob
                        avg_logprob = fb_logprob
                        avg_no_speech = fb_nosp
                        asr_pass_mode = "english_fallback"
            finally:
                self._lock.release()

            inference_ms = (time.perf_counter() - t0) * 1000.0

            if self._is_whisper_silence(transcript, avg_logprob, avg_no_speech):
                return TranscriptionResult(
                    status="no_speech",
                    text="",
                    language=detected_lang,
                    language_probability=lang_prob,
                    avg_logprob=avg_logprob,
                    avg_no_speech_prob=avg_no_speech if avg_no_speech is not None else 1.0,
                    duration_seconds=duration_s,
                    rms_level=rms,
                    inference_ms=inference_ms,
                    recognition_confidence=0.0,
                    is_complete_segment=False,
                    vad_speech_detected=True,
                    vad_segment_count=vad_count,
                    vad_speech_seconds=vad_speech_s,
                    asr_pass_mode=asr_pass_mode,
                    message="Audio appeared to be background noise or non-speech sound.",
                )

            assert avg_logprob is not None and avg_no_speech is not None
            effective_lang_prob = (
                max(lang_prob, 0.72)
                if (detected_lang == "en" and avg_logprob >= -1.25 and avg_no_speech < 0.70)
                else lang_prob
            )
            recognition_confidence = compute_recognition_confidence(
                avg_logprob, avg_no_speech, effective_lang_prob
            )
            word_count = len(re.findall(r"[A-Za-z\u0C00-\u0C7F']+", transcript))

            # Completeness evaluation:
            # - Trailing Whisper ellipsis ("...") on >= 3 words is normal pause punctuation, not truncation.
            # - Crisp 1-word utterances with strong ASR confidence are forwarded so server moderation
            #   applies its >= 0.90 extreme-confidence guard (protecting mild/safe 1-word slips).
            trailing_trunc = transcript.endswith("-") or (
                word_count <= 2 and transcript.endswith(("...", "…"))
            )
            if word_count <= 0 or trailing_trunc:
                is_complete = False
            elif word_count == 1:
                is_complete = recognition_confidence >= 0.48 and avg_logprob >= -1.10
            else:
                is_complete = True

            if (
                avg_logprob < -1.60
                or effective_lang_prob < self.min_lang_prob
                or recognition_confidence < 0.38
            ):
                return TranscriptionResult(
                    status="insufficient_confidence",
                    text="",
                    language=detected_lang,
                    language_probability=effective_lang_prob,
                    avg_logprob=avg_logprob,
                    avg_no_speech_prob=avg_no_speech,
                    duration_seconds=duration_s,
                    rms_level=rms,
                    inference_ms=inference_ms,
                    recognition_confidence=recognition_confidence,
                    is_complete_segment=is_complete,
                    vad_speech_detected=True,
                    vad_segment_count=vad_count,
                    vad_speech_seconds=vad_speech_s,
                    asr_pass_mode=asr_pass_mode,
                    message="Speech recognition confidence was too low to evaluate safely.",
                )

            if detected_lang and detected_lang not in self.SUPPORTED_HIGH_CONF_LANGS:
                if detected_lang not in self.LIMITED_LANGS:
                    return TranscriptionResult(
                        status="unsupported_language",
                        text="",
                        language=detected_lang,
                        language_probability=effective_lang_prob,
                        avg_logprob=avg_logprob,
                        avg_no_speech_prob=avg_no_speech,
                        duration_seconds=duration_s,
                        rms_level=rms,
                        inference_ms=inference_ms,
                        recognition_confidence=recognition_confidence,
                        is_complete_segment=is_complete,
                        vad_speech_detected=True,
                        vad_segment_count=vad_count,
                        vad_speech_seconds=vad_speech_s,
                        asr_pass_mode=asr_pass_mode,
                        message=(
                            f"Detected language '{detected_lang}' is not supported by the local "
                            "English toxicity classifier."
                        ),
                    )

            return TranscriptionResult(
                status="ok",
                text=transcript,
                language=detected_lang,
                language_probability=effective_lang_prob,
                avg_logprob=avg_logprob,
                avg_no_speech_prob=avg_no_speech,
                duration_seconds=duration_s,
                rms_level=rms,
                inference_ms=inference_ms,
                recognition_confidence=recognition_confidence,
                is_complete_segment=is_complete,
                vad_speech_detected=True,
                vad_segment_count=vad_count,
                vad_speech_seconds=vad_speech_s,
                asr_pass_mode=asr_pass_mode,
                message=(
                    "Telugu detected — transcription and downstream English toxicity scoring have limited accuracy."
                    if detected_lang in self.LIMITED_LANGS
                    else (
                        "Spoken segment appeared brief or incomplete — skipped from automatic violation counting."
                        if not is_complete
                        else None
                    )
                ),
            )
        finally:
            # Wipe in-memory audio buffers immediately after processing
            samples.fill(0.0)
            if speech_audio is not None:
                speech_audio.fill(0.0)

    def close(self) -> None:
        with self._lock:
            self._model = None
            self._ready = False
