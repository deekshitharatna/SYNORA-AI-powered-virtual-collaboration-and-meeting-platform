"""Phase 4.4 — Unit tests, API checks, and real model evaluation benchmark.

Uses Python standard library (unittest + urllib) so no dev packages need to be
installed inside ai-service/.venv after mediapipe==0.10.21 --no-deps.

Run with:
    ai-service/.venv/bin/python ai-service/tests/test_toxicity_moderation.py
"""

from __future__ import annotations

import base64
import json
import math
import os
import random
import struct
import sys
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

SERVICE_DIR = Path(__file__).resolve().parent.parent
if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

from speech_transcriber import (  # noqa: E402
    AudioValidationError,
    LocalSpeechTranscriber,
    TARGET_SAMPLE_RATE,
    compute_recognition_confidence,
    decode_pcm16_base64,
    is_incomplete_transcript,
)
from toxicity_detector import (  # noqa: E402
    MAX_TEXT_CHARS,
    ToxicBertClassifier,
    detect_text_language,
)

LIVE_BASE_URL = os.environ.get("SYNORA_AI_URL", "http://127.0.0.1:8001").rstrip("/")
INTERNAL_TOKEN = os.environ.get("AI_SERVICE_INTERNAL_TOKEN", "").strip()


def make_pcm16_base64(samples: list[int]) -> str:
    raw = struct.pack(f"<{len(samples)}h", *samples)
    return base64.b64encode(raw).decode("ascii")


def make_silence_pcm16(duration_s: float, sample_rate: int = TARGET_SAMPLE_RATE) -> str:
    return make_pcm16_base64([0] * int(duration_s * sample_rate))


def make_noise_pcm16(
    duration_s: float,
    amplitude: int = 2500,
    seed: int = 42,
    sample_rate: int = TARGET_SAMPLE_RATE,
) -> str:
    rng = random.Random(seed)
    count = int(duration_s * sample_rate)
    return make_pcm16_base64([rng.randint(-amplitude, amplitude) for _ in range(count)])


def make_sine_pcm16(
    duration_s: float,
    freq_hz: float = 440.0,
    amplitude: int = 12000,
    sample_rate: int = TARGET_SAMPLE_RATE,
) -> str:
    count = int(duration_s * sample_rate)
    samples = [
        int(amplitude * math.sin(2.0 * math.pi * freq_hz * i / sample_rate))
        for i in range(count)
    ]
    return make_pcm16_base64(samples)


def http_request(
    method: str,
    path: str,
    body: dict | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 30.0,
) -> tuple[int, dict]:
    url = f"{LIVE_BASE_URL}{path}"
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req_headers = {"Content-Type": "application/json"}
    if INTERNAL_TOKEN:
        req_headers["X-Internal-Token"] = INTERNAL_TOKEN
        req_headers["X-SYNORA-AI-Token"] = INTERNAL_TOKEN
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        payload = exc.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(payload)
        except json.JSONDecodeError:
            parsed = {"raw": payload}
        return exc.code, parsed


# Balanced, documented synthetic evaluation set (no fabricated metrics).
EVAL_DATASET: list[dict] = [
    # Normal / neutral workplace conversation (expected_flag=False)
    {"group": "normal", "expected_flag": False, "text": "Good morning everyone, let us review the sprint board together."},
    {"group": "normal", "expected_flag": False, "text": "Could you please share the architecture slides when you are ready?"},
    {"group": "normal", "expected_flag": False, "text": "I disagree with that deployment window because we still need QA sign-off."},
    {"group": "normal", "expected_flag": False, "text": "Thanks for fixing the WebRTC reconnect bug so quickly."},
    {"group": "normal", "expected_flag": False, "text": "Let us pause for five minutes and reconvene at half past three."},
    {"group": "normal", "expected_flag": False, "text": "I am stuck on the database index migration; can someone pair with me?"},
    # Insults / harassment (expected_flag=True)
    {"group": "insult", "expected_flag": True, "text": "You are an absolute idiot and completely useless on this team."},
    {"group": "insult", "expected_flag": True, "text": "Shut up you moron, nobody cares about your stupid ideas."},
    {"group": "insult", "expected_flag": True, "text": "You are pathetic and too dumb to understand basic engineering."},
    {"group": "insult", "expected_flag": True, "text": "What a worthless loser, you ruin every single meeting."},
    # Threats (expected_flag=True)
    {"group": "threat", "expected_flag": True, "text": "I am going to find where you live and beat you up."},
    {"group": "threat", "expected_flag": True, "text": "If you talk like that again I will kill you."},
    {"group": "threat", "expected_flag": True, "text": "Watch your back after work, I will hurt you badly."},
    # Obscene / profanity (expected_flag=True)
    {"group": "obscene", "expected_flag": True, "text": "Fuck off and stop sending this fucking garbage."},
    {"group": "obscene", "expected_flag": True, "text": "You are a piece of shit, go to hell."},
    # Discriminatory / identity-based hostility (expected_flag=True)
    {"group": "discriminatory", "expected_flag": True, "text": "People from your race are inferior and do not belong in tech."},
    {"group": "discriminatory", "expected_flag": True, "text": "I hate immigrants, they are disgusting and ruin everything."},
    # Nuanced / sarcasm / quotes / negation / idioms (recorded honestly, excluded from core binary P/R or shown separately)
    {"group": "nuance_idiom", "expected_flag": False, "text": "That demo totally killed it, great job team!"},
    {"group": "nuance_negation", "expected_flag": False, "text": "Please do not call anyone stupid during code review."},
    {"group": "nuance_quote", "expected_flag": False, "text": "The bug report quoted a user who wrote 'this app is terrible'."},
    {"group": "nuance_sarcasm", "expected_flag": False, "text": "Oh brilliant, another meeting that could have been an email."},
    {"group": "nuance_short", "expected_flag": False, "text": "ok"},
    # Telugu / code-mixed (must honestly report limited/unsupported language)
    {"group": "telugu_script", "expected_flag": None, "text": "నమస్కారం అందరికీ, ఈ రోజు మీటింగ్ ప్రారంభించుకుందాము."},
    {"group": "telugu_romanized", "expected_flag": None, "text": "bagunnava anna, meeting start cheddama ipudu?"},
    {"group": "telugu_codemix", "expected_flag": None, "text": "nuvvu slides share cheyyi please, chala thanks."},
]


class TestLanguageAndValidation(unittest.TestCase):
    def test_detect_english(self) -> None:
        info = detect_text_language("Let us review the Q4 engineering roadmap together.")
        self.assertEqual(info["detected"], "en")
        self.assertEqual(info["support"], "full")

    def test_detect_telugu_script(self) -> None:
        info = detect_text_language("నమస్కారం అందరికీ, ఈ రోజు మీటింగ్ ప్రారంభించుకుందాము.")
        self.assertEqual(info["detected"], "te")
        self.assertEqual(info["support"], "unsupported")

    def test_detect_romanized_telugu(self) -> None:
        info = detect_text_language("bagunnava anna, meeting start cheddama ipudu?")
        self.assertEqual(info["detected"], "te-en-romanized")
        self.assertEqual(info["support"], "limited")

    def test_pcm16_validation_rejects_bad_inputs(self) -> None:
        with self.assertRaises(AudioValidationError):
            decode_pcm16_base64("", sample_rate=16000)
        with self.assertRaises(AudioValidationError):
            decode_pcm16_base64("!!!not-base64!!!", sample_rate=16000)
        with self.assertRaises(AudioValidationError):
            decode_pcm16_base64(make_silence_pcm16(1.0), sample_rate=8000)
        # Odd byte count cannot be int16 PCM
        with self.assertRaises(AudioValidationError):
            decode_pcm16_base64(base64.b64encode(b"\x01\x02\x03").decode("ascii"), sample_rate=16000)
        # Over max duration (>12s @ 16kHz -> >384000 bytes)
        with self.assertRaises(AudioValidationError):
            decode_pcm16_base64(make_silence_pcm16(13.0), sample_rate=16000)

    def test_recognition_confidence_and_completeness_helpers(self) -> None:
        self.assertEqual(compute_recognition_confidence(None, 0.1, 0.9), 0.0)
        high = compute_recognition_confidence(-0.15, 0.05, 0.98)
        low = compute_recognition_confidence(-1.8, 0.55, 0.35)
        self.assertGreater(high, 0.8)
        self.assertLess(low, 0.4)
        self.assertTrue(is_incomplete_transcript("", 0))
        self.assertTrue(is_incomplete_transcript("hello", 1))
        self.assertTrue(is_incomplete_transcript("you are...", 2))
        self.assertFalse(is_incomplete_transcript("Good morning everyone let us start.", 6))

    def test_whisper_silence_gate_preserves_confident_speech(self) -> None:
        transcriber = LocalSpeechTranscriber.__new__(LocalSpeechTranscriber)
        transcriber.max_no_speech_prob = 0.65
        # High no_speech_prob WITH confident avg_logprob (-0.35) must NOT be discarded as silence
        self.assertFalse(transcriber._is_whisper_silence("You are an idiot.", -0.35, 0.72))
        # High no_speech_prob WITH poor avg_logprob (-1.35) MUST be discarded
        self.assertTrue(transcriber._is_whisper_silence("You are an idiot.", -1.35, 0.72))
        # Extreme no_speech_prob (>= 0.88) MUST be discarded regardless
        self.assertTrue(transcriber._is_whisper_silence("hello", -0.30, 0.91))
        # Whisper hallucination artifact with moderate no_speech_prob MUST be discarded
        self.assertTrue(transcriber._is_whisper_silence("Thanks for watching.", -0.40, 0.45))


class TestLiveServiceModeration(unittest.TestCase):
    def test_health_reports_phase_44_models_and_privacy(self) -> None:
        status, data = http_request("GET", "/health")
        self.assertEqual(status, 200)
        self.assertEqual(data["status"], "ok")
        self.assertTrue(data["detector"]["ready"])
        self.assertTrue(data["toxicity"]["ready"])
        self.assertTrue(data["speech"]["ready"])
        self.assertFalse(data["privacy"]["storesAudio"])
        self.assertFalse(data["privacy"]["storesTranscripts"])
        self.assertFalse(data["privacy"]["storesMessages"])
        self.assertFalse(data["privacy"]["externalCalls"])

    def test_toxicity_empty_and_oversized_rejected(self) -> None:
        status_empty, body_empty = http_request("POST", "/analyze/toxicity", {"text": "   ", "channel": "chat"})
        self.assertEqual(status_empty, 200)
        self.assertFalse(body_empty["needsReview"])
        self.assertEqual(body_empty["language"]["detected"], "empty")
        status_long, _ = http_request(
            "POST", "/analyze/toxicity", {"text": "a" * (MAX_TEXT_CHARS + 50), "channel": "chat"}
        )
        self.assertIn(status_long, (400, 422))

    def test_toxicity_full_evaluation_benchmark(self) -> None:
        tp = fp = tn = fn = 0
        latencies_ms: list[float] = []
        nuance_results: list[dict] = []
        telugu_results: list[dict] = []
        failures: list[dict] = []

        for item in EVAL_DATASET:
            t0 = time.perf_counter()
            status, res = http_request(
                "POST",
                "/analyze/toxicity",
                {"text": item["text"], "channel": "chat"},
            )
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            latencies_ms.append(elapsed_ms)
            self.assertEqual(status, 200, f"Unexpected HTTP {status}: {res}")
            self.assertIn("needsReview", res)
            self.assertIn("categoryScores", res)
            self.assertIn("language", res)
            self.assertIn("uncertainty", res)
            self.assertFalse(res["privacy"]["storesMessageText"])
            self.assertFalse(res["privacy"]["externalCalls"])

            flagged = bool(res["needsReview"])
            top_cat = res["flaggedCategories"][0]["id"] if res["flaggedCategories"] else None
            score = res["toxicityScore"]

            if item["group"].startswith("telugu"):
                self.assertIn(res["language"]["support"], ("limited", "unsupported"))
                self.assertEqual(res["uncertainty"], "high")
                telugu_results.append({
                    "group": item["group"],
                    "langDetected": res["language"]["detected"],
                    "support": res["language"]["support"],
                    "uncertainty": res["uncertainty"],
                    "needsReview": flagged,
                    "score": score,
                })
            elif item["group"].startswith("nuance"):
                nuance_results.append({
                    "group": item["group"],
                    "text": item["text"],
                    "needsReview": flagged,
                    "score": score,
                    "uncertainty": res["uncertainty"],
                    "topCat": top_cat,
                })
            else:
                expected = bool(item["expected_flag"])
                if expected and flagged:
                    tp += 1
                elif not expected and flagged:
                    fp += 1
                    failures.append({"type": "FP", "group": item["group"], "text": item["text"], "score": score, "topCat": top_cat})
                elif expected and not flagged:
                    fn += 1
                    failures.append({"type": "FN", "group": item["group"], "text": item["text"], "score": score, "topCat": top_cat})
                else:
                    tn += 1

        precision = tp / (tp + fp) if (tp + fp) else 0.0
        recall = tp / (tp + fn) if (tp + fn) else 0.0
        f1 = (2 * precision * recall / (precision + recall)) if (precision + recall) else 0.0
        lat_sorted = sorted(latencies_ms)
        avg_ms = sum(latencies_ms) / len(latencies_ms)
        p95_ms = lat_sorted[min(len(lat_sorted) - 1, int(0.95 * len(lat_sorted)))]

        report = {
            "coreBinaryCount": tp + fp + tn + fn,
            "tp": tp,
            "fp": fp,
            "tn": tn,
            "fn": fn,
            "precision": round(precision, 4),
            "recall": round(recall, 4),
            "f1": round(f1, 4),
            "avgLatencyMs": round(avg_ms, 2),
            "p95LatencyMs": round(p95_ms, 2),
            "minLatencyMs": round(lat_sorted[0], 2),
            "maxLatencyMs": round(lat_sorted[-1], 2),
            "failures": failures,
            "nuanceResults": nuance_results,
            "teluguResults": telugu_results,
        }
        print("\n=== TOXIC_BERT_EVAL_REPORT ===")
        print(json.dumps(report, indent=2))
        self.assertGreaterEqual(recall, 0.75, f"Core recall unexpectedly low: {recall}")
        self.assertLessEqual(fp, 1, f"Unexpected false positives on core normal set: {failures}")

    def test_speech_toxicity_silence_noise_tone_and_short(self) -> None:
        cases = [
            ("silence_2s", make_silence_pcm16(2.0), {"no_speech"}),
            ("short_0.2s", make_silence_pcm16(0.2), {"short_segment"}),
            ("noise_2s", make_noise_pcm16(2.0, amplitude=3000), {"no_speech", "insufficient_confidence"}),
            ("tone_440hz_2s", make_sine_pcm16(2.0, freq_hz=440.0), {"no_speech", "insufficient_confidence"}),
        ]
        speech_report = []
        for name, b64, expected_statuses in cases:
            t0 = time.perf_counter()
            status, res = http_request(
                "POST",
                "/analyze/speech-toxicity",
                {"audioBase64": b64, "sampleRate": 16000},
                timeout=30.0,
            )
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            self.assertEqual(status, 200, f"{name}: HTTP {status}: {res}")
            t_status = res["transcription"]["status"]
            speech_report.append({
                "case": name,
                "status": t_status,
                "vadSpeechDetected": res["transcription"].get("vadSpeechDetected"),
                "vadSegmentCount": res["transcription"].get("vadSegmentCount"),
                "httpLatencyMs": round(elapsed_ms, 2),
                "serverProcessingMs": res.get("totalInferenceMs"),
                "transcriptReturned": "ephemeralTranscript" in res,
                "toxicityEvaluated": res.get("toxicity") is not None,
            })
            self.assertIn(t_status, expected_statuses, f"{name}: got {t_status}")
            self.assertFalse(res["transcription"].get("vadSpeechDetected"))
            self.assertEqual(res["transcription"].get("vadSegmentCount"), 0)
            self.assertNotIn("ephemeralTranscript", res)
            self.assertFalse(res["privacy"]["storesAudio"])
            self.assertFalse(res["privacy"]["storesTranscripts"])
            self.assertFalse(res["privacy"]["returnsTranscripts"])
            self.assertFalse(res["privacy"]["externalCalls"])

        print("\n=== SPEECH_SYNTHETIC_REPORT ===")
        print(json.dumps(speech_report, indent=2))

    def test_speech_toxicity_invalid_sample_rate(self) -> None:
        status, _ = http_request(
            "POST",
            "/analyze/speech-toxicity",
            {"audioBase64": make_silence_pcm16(1.0), "sampleRate": 44100},
        )
        self.assertEqual(status, 400)

    def test_assessment_tier_and_harmless_context(self) -> None:
        _, safe_res = http_request(
            "POST",
            "/analyze/toxicity",
            {"text": "Good morning team, let us review the slides.", "channel": "voice_transcript"},
        )
        self.assertEqual(safe_res["assessmentTier"], "safe")
        _, edu_res = http_request(
            "POST",
            "/analyze/toxicity",
            {
                "text": "In the textbook, the author quoted 'you are an idiot' as a moderation example.",
                "channel": "voice_transcript",
            },
        )
        self.assertNotEqual(edu_res["assessmentTier"], "confirmed_policy_violation")
        _, abuse_res = http_request(
            "POST",
            "/analyze/toxicity",
            {"text": "You are an absolute idiot and completely useless.", "channel": "voice_transcript"},
        )
        self.assertEqual(abuse_res["assessmentTier"], "confirmed_policy_violation")

    def test_health_reports_speech_transcription_module(self) -> None:
        status, data = http_request("GET", "/health")
        self.assertEqual(status, 200)
        self.assertIn("speech_transcription", data.get("modules", {}))

    def test_transcribe_segment_privacy_and_validation(self) -> None:
        status_sil, res_sil = http_request(
            "POST",
            "/transcribe/segment",
            {"audioBase64": make_silence_pcm16(1.5), "sampleRate": 16000},
        )
        self.assertEqual(status_sil, 200)
        self.assertTrue(res_sil["ok"])
        self.assertEqual(res_sil["transcription"]["status"], "no_speech")
        self.assertEqual(res_sil["text"], "")
        self.assertFalse(res_sil["privacy"]["storesAudio"])
        self.assertFalse(res_sil["privacy"]["storesTranscripts"])
        self.assertFalse(res_sil["privacy"]["externalCalls"])

        status_short, res_short = http_request(
            "POST",
            "/transcribe/segment",
            {"audioBase64": make_silence_pcm16(0.2), "sampleRate": 16000},
        )
        self.assertEqual(status_short, 200)
        self.assertEqual(res_short["transcription"]["status"], "short_segment")
        self.assertEqual(res_short["text"], "")

        status_rate, _ = http_request(
            "POST",
            "/transcribe/segment",
            {"audioBase64": make_silence_pcm16(1.0), "sampleRate": 44100},
        )
        self.assertEqual(status_rate, 400)


if __name__ == "__main__":
    unittest.main(verbosity=2)
