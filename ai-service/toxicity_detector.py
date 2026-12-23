"""SYNORA Phase 4.4 — Local NLP Toxicity Classifier (ONNX Runtime INT8).

Runs `Xenova/toxic-bert` (quantized INT8 ONNX export of `unitary/toxic-bert`,
Apache-2.0, trained on the Jigsaw Toxic Comment Classification Challenge)
strictly locally on CPU using `onnxruntime` and `tokenizers`.

Design guarantees:
- Zero external cloud API calls and zero PyTorch dependency.
- Never logs, persists, or retains analyzed text.
- Transparent multi-label probabilities, uncertainty assessment, and
  non-punitive moderation guidance (never bans, mutes, or blocks automatically).
- Honest script/language detection: English is supported; Telugu and
  code-mixed Telugu-English inputs are explicitly flagged as limited/unsupported
  rather than pretending English weights classify them reliably.
"""

from __future__ import annotations

from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
import threading
import time
from typing import Any, Literal

import numpy as np

ToxicitySeverity = Literal["safe", "uncertain", "mild", "moderate", "severe"]
UncertaintyLevel = Literal["low", "moderate", "high"]
LanguageSupport = Literal["full", "limited", "unsupported"]
RecommendedAction = Literal["none", "review_suggested", "warn_before_send"]

SERVICE_DIR = Path(__file__).resolve().parent
DEFAULT_TOXICITY_MODEL_DIR = SERVICE_DIR / ".models" / "toxic-bert-int8"

MAX_TEXT_CHARS = 2000
MAX_SEQUENCE_TOKENS = 256

# Map Jigsaw id2label names to user-facing moderation category keys
LABEL_CATEGORY_MAP: dict[str, str] = {
    "toxic": "general_toxicity",
    "severe_toxic": "severe_toxicity",
    "obscene": "obscene",
    "threat": "threat",
    "insult": "insult",
    "identity_hate": "discriminatory_language",
}

CATEGORY_DISPLAY_NAMES: dict[str, str] = {
    "general_toxicity": "General Toxic Language",
    "severe_toxicity": "Severe Toxicity",
    "obscene": "Obscene / Profane Language",
    "threat": "Threatening Language",
    "insult": "Insults / Harassment",
    "discriminatory_language": "Discriminatory / Identity-Based Language",
}

# Unicode range for Telugu script (U+0C00–U+0C7F)
_TELUGU_RE = re.compile(r"[\u0C00-\u0C7F]")
_LATIN_RE = re.compile(r"[A-Za-z]")
_OTHER_NON_ASCII_LETTER_RE = re.compile(r"[^\x00-\x7F\u0C00-\u0C7F\s\d.,!?;:'\"()\-—–/]+")
_WORD_RE = re.compile(r"[A-Za-z\u0C00-\u0C7F']+")

# Common Romanized Telugu tokens to transparently note potential code-mixing
_ROMANIZED_TELUGU_HINT_RE = re.compile(
    r"\b(nenu|nuvvu|meeru|manam|cheppu|cheppandi|vachava|vellu|baagunnava|bagunnara|"
    r"kavali|ledu|avunu|kadhu|ela|enti|emiti|ikkada|akkada|amma|anna|ra|raa|rey|"
    r"poyi|pichhi|picchi|donga|chetha|buddhi|undhi|undi|ante|inka|chala|tvaraga)\b",
    re.IGNORECASE,
)

# Explicit quotes, negation, and academic/meta-discussion cues that reliably reduce violation certainty
_QUOTE_OR_NEGATION_HINT_RE = re.compile(
    r"(\"[^\"]{2,}\"|'[^']{2,}'|\b(for example|quote|quoted|said that|don't say|do not say|"
    r"do not call|don't call|never call|in the textbook|academic|research paper|policy says|"
    r"moderation example|defining the word|discussing the term|used the word)\b)",
    re.IGNORECASE,
)

# Mild conversational sarcasm/joking hints (note uncertainty, but do not hide unquoted high-confidence abuse/threats)
_SARCASM_OR_QUOTE_HINT_RE = re.compile(
    r"(\"[^\"]{2,}\"|'[^']{2,}'|\b(yeah right|sure jan|oh great|totally|jk|joking|kidding|"
    r"sarcasm|sarcastic|/s|just kidding|for example|quote|quoted|said that|don't say|do not say|"
    r"do not call|don't call|never call|i'm not|not saying|in the textbook|academic|research paper|"
    r"policy says|moderation example|defining the word|discussing the term|used the word)\b)",
    re.IGNORECASE,
)

# Lightweight negation / self-directed / harmless idiomatic framing cues
_NON_HOSTILE_FRAMING_RE = re.compile(
    r"\b(myself|my bad|i am an idiot|i'm an idiot|dumb mistake|stupid bug|stupid error|"
    r"kill this process|kill the server|kill the task|kill that bug|hate this bug|"
    r"hate Monday|hate traffic|shoot me an email|dead code|kill switch|killed it|"
    r"damn good|damn impressive|kick ass|badass|hell yeah|holy shit that's cool|"
    r"what the hell happened to the build|damn this bug)\b",
    re.IGNORECASE,
)

# Non-directed mild exclamation check (avoids treating isolated non-abusive profanity as harassment)
_DIRECTED_ABUSE_TARGET_RE = re.compile(
    r"\b(you|you're|your|yourself|u|him|her|them|they|everyone here|nobody cares about your)\b",
    re.IGNORECASE,
)


def _env_float(name: str, default: float, lo: float = 0.05, hi: float = 0.99) -> float:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        val = float(raw.strip())
    except ValueError:
        return default
    return max(lo, min(hi, val))


def _sigmoid(x: np.ndarray) -> np.ndarray:
    clipped = np.clip(x, -30.0, 30.0)
    return 1.0 / (1.0 + np.exp(-clipped))


def detect_text_language(text: str) -> dict[str, Any]:
    """Lightweight script & code-mix detector (zero external calls)."""
    stripped = text.strip()
    if not stripped:
        return {
            "detected": "empty",
            "script": "none",
            "support": "full",
            "note": "Empty input; no toxicity inference performed.",
        }

    telugu_chars = len(_TELUGU_RE.findall(stripped))
    latin_chars = len(_LATIN_RE.findall(stripped))
    other_chars = len("".join(_OTHER_NON_ASCII_LETTER_RE.findall(stripped)))
    roman_te_hits = len(_ROMANIZED_TELUGU_HINT_RE.findall(stripped))

    if telugu_chars > 0 and latin_chars > 0:
        return {
            "detected": "te-en",
            "script": "mixed_telugu_latin",
            "support": "limited",
            "note": (
                "Mixed Telugu and English text detected. The local English BERT classifier "
                "cannot reliably evaluate Telugu words or code-mixed phrasing."
            ),
        }
    if telugu_chars > 0:
        return {
            "detected": "te",
            "script": "telugu",
            "support": "unsupported",
            "note": (
                "Telugu script detected. The current local classifier (unitary/toxic-bert INT8) "
                "was trained on English text and cannot reliably evaluate Telugu messages."
            ),
        }
    if roman_te_hits >= 1 and latin_chars > 0:
        return {
            "detected": "te-en-romanized",
            "script": "latin_code_mixed",
            "support": "limited",
            "note": (
                "Possible Romanized Telugu-English phrasing detected. The local English model "
                "has limited reliability on transliterated or code-mixed speech/chat."
            ),
        }
    if other_chars >= 3 and other_chars > latin_chars:
        return {
            "detected": "non_english",
            "script": "other",
            "support": "unsupported",
            "note": (
                "Non-English script detected. The local classifier is trained primarily on "
                "English text and may miss harmful language or produce inaccurate results."
            ),
        }
    return {
        "detected": "en",
        "script": "latin",
        "support": "full",
        "note": None,
    }


@dataclass
class ToxicityAssessment:
    """Structured non-punitive toxicity assessment (backward-compatible base fields)."""

    channel: Literal["chat", "voice_transcript"]
    toxicity_score: float
    labels: list[str]
    severity: ToxicitySeverity
    category_scores: dict[str, float]
    flagged_categories: list[str]
    uncertainty: UncertaintyLevel
    uncertainty_reasons: list[str]
    recommended_action: RecommendedAction
    needs_review: bool
    language: dict[str, Any]
    inference_ms: float
    model_name: str
    disclaimer: str

    def to_api_dict(self) -> dict[str, Any]:
        if self.severity == "safe":
            assessment_tier = "safe"
        elif (
            self.severity in ("moderate", "severe")
            and self.uncertainty != "high"
            and self.language.get("support") == "full"
        ):
            assessment_tier = "confirmed_policy_violation"
        else:
            assessment_tier = "potentially_harmful_uncertain"

        return {
            "ok": True,
            "channel": self.channel,
            "toxicityScore": round(self.toxicity_score, 4),
            "severity": self.severity,
            "assessmentTier": assessment_tier,
            "labels": self.labels,
            "flaggedCategories": [
                {
                    "id": cat,
                    "label": CATEGORY_DISPLAY_NAMES.get(cat, cat),
                    "score": round(self.category_scores.get(cat, 0.0), 4),
                }
                for cat in self.flagged_categories
            ],
            "categoryScores": {k: round(v, 4) for k, v in self.category_scores.items()},
            "uncertainty": self.uncertainty,
            "uncertaintyReasons": self.uncertainty_reasons,
            "needsReview": self.needs_review,
            "recommendedAction": self.recommended_action,
            "language": self.language,
            "inferenceMs": round(self.inference_ms, 2),
            "modelName": self.model_name,
            "disclaimer": self.disclaimer,
            "privacy": {
                "localInferenceOnly": True,
                "storesMessageText": False,
                "externalCalls": False,
                "automaticPunishment": False,
            },
        }


class ToxicityValidationError(Exception):
    def __init__(self, message: str, code: str = "invalid_text", status_code: int = 400):
        super().__init__(message)
        self.message = message
        self.code = code
        self.status_code = status_code


class ToxicBertClassifier:
    """Thread-safe local ONNX Runtime INT8 wrapper for unitary/toxic-bert."""

    MODEL_ID = "Xenova/toxic-bert (unitary/toxic-bert INT8 ONNX)"
    MODEL_LICENSE = "Apache-2.0"
    DATASET = "Jigsaw Toxic Comment Classification Challenge"

    def __init__(self, model_dir: Path | str | None = None) -> None:
        raw_dir = model_dir or os.environ.get("AI_TOXICITY_MODEL_DIR", "").strip()
        if raw_dir:
            candidate = Path(raw_dir)
            if not candidate.is_absolute():
                repo_root = SERVICE_DIR.parent
                candidate = (repo_root / candidate).resolve()
            self.model_dir = candidate
        else:
            self.model_dir = DEFAULT_TOXICITY_MODEL_DIR

        self.review_threshold = _env_float("AI_TOXICITY_REVIEW_THRESHOLD", 0.35)
        self.warn_threshold = _env_float("AI_TOXICITY_WARN_THRESHOLD", 0.55)
        self.high_threshold = _env_float("AI_TOXICITY_HIGH_THRESHOLD", 0.80)
        if self.warn_threshold < self.review_threshold:
            self.warn_threshold = self.review_threshold
        if self.high_threshold < self.warn_threshold:
            self.high_threshold = min(0.95, self.warn_threshold + 0.15)

        self._lock = threading.Lock()
        self._session: Any = None
        self._tokenizer: Any = None
        self._id2label: dict[int, str] = {
            0: "toxic",
            1: "severe_toxic",
            2: "obscene",
            3: "threat",
            4: "insult",
            5: "identity_hate",
        }
        self._ready = False
        self._fallback_reason: str | None = None
        self._model_size_mb: float | None = None
        self._input_names: set[str] = set()

        self._load_model()

    def _load_model(self) -> None:
        onnx_path = self.model_dir / "onnx" / "model_int8.onnx"
        tokenizer_path = self.model_dir / "tokenizer.json"
        config_path = self.model_dir / "config.json"

        if not onnx_path.is_file() or not tokenizer_path.is_file():
            self._fallback_reason = (
                f"Local toxicity model files not found in {self.model_dir}. "
                "Run python3 ai-service/bootstrap.py to download Xenova/toxic-bert INT8."
            )
            return

        try:
            import onnxruntime as ort
            from tokenizers import Tokenizer

            if config_path.is_file():
                cfg = json.loads(config_path.read_text(encoding="utf-8"))
                raw_map = cfg.get("id2label")
                if isinstance(raw_map, dict):
                    self._id2label = {int(k): str(v) for k, v in raw_map.items()}

            tokenizer = Tokenizer.from_file(str(tokenizer_path))
            tokenizer.enable_truncation(max_length=MAX_SEQUENCE_TOKENS)
            tokenizer.enable_padding(length=None)

            sess_opts = ort.SessionOptions()
            sess_opts.intra_op_num_threads = max(1, min(2, os.cpu_count() or 1))
            sess_opts.inter_op_num_threads = 1
            sess_opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL

            session = ort.InferenceSession(
                str(onnx_path),
                sess_options=sess_opts,
                providers=["CPUExecutionProvider"],
            )
            self._input_names = {inp.name for inp in session.get_inputs()}
            self._tokenizer = tokenizer
            self._session = session
            self._model_size_mb = round(onnx_path.stat().st_size / (1024 * 1024), 1)
            self._ready = True
            self._fallback_reason = None
        except Exception as exc:
            self._ready = False
            self._fallback_reason = f"Failed to initialize ONNX toxicity classifier: {exc}"

    @property
    def is_ready(self) -> bool:
        return self._ready

    def get_metadata(self) -> dict[str, Any]:
        return {
            "ready": self._ready,
            "backend": "onnxruntime_cpu_int8" if self._ready else None,
            "modelName": self.MODEL_ID,
            "modelSizeMb": self._model_size_mb,
            "license": self.MODEL_LICENSE,
            "dataset": self.DATASET,
            "supportedLanguages": ["en"],
            "limitedLanguages": ["te-en", "te-en-romanized"],
            "unsupportedNote": (
                "Native Telugu and code-mixed Telugu-English are explicitly flagged as limited/"
                "unsupported rather than scored as reliable English classifications."
            ),
            "categories": [
                {"id": v, "label": CATEGORY_DISPLAY_NAMES[v], "sourceLabel": k}
                for k, v in LABEL_CATEGORY_MAP.items()
            ],
            "thresholds": {
                "review": self.review_threshold,
                "warn": self.warn_threshold,
                "high": self.high_threshold,
            },
            "maxTextChars": MAX_TEXT_CHARS,
            "fallbackReason": self._fallback_reason,
        }

    def analyze(
        self,
        text: str,
        channel: Literal["chat", "voice_transcript"] = "chat",
        asr_language: str | None = None,
    ) -> ToxicityAssessment:
        if not isinstance(text, str):
            raise ToxicityValidationError("text must be a string.", code="invalid_text")
        if len(text) > MAX_TEXT_CHARS:
            raise ToxicityValidationError(
                f"Text exceeds maximum length of {MAX_TEXT_CHARS} characters.",
                code="text_too_long",
                status_code=413,
            )

        cleaned = text.strip()
        language = detect_text_language(cleaned)
        if asr_language and asr_language.lower() not in ("en", "english") and language["support"] == "full":
            code = asr_language.lower()
            language = {
                "detected": code,
                "script": "asr_detected",
                "support": "limited" if code == "te" else "unsupported",
                "note": (
                    f"Spoken language detected as '{code}'. The local English toxicity classifier "
                    "has limited reliability on non-English speech."
                ),
            }

        disclaimer = (
            "Automated local prediction indicating potential harmful language only — "
            "it cannot determine intent, tone, sarcasm, or character and never takes automatic punitive action."
        )

        # Empty input returns safe immediately without running inference
        if not cleaned:
            return ToxicityAssessment(
                channel=channel,
                toxicity_score=0.0,
                labels=[],
                severity="safe",
                category_scores={v: 0.0 for v in LABEL_CATEGORY_MAP.values()},
                flagged_categories=[],
                uncertainty="low",
                uncertainty_reasons=[],
                recommended_action="none",
                needs_review=False,
                language=language,
                inference_ms=0.0,
                model_name=self.MODEL_ID,
                disclaimer=disclaimer,
            )

        if not self._ready or self._session is None or self._tokenizer is None:
            raise RuntimeError(self._fallback_reason or "Toxicity classifier is not initialized.")

        t0 = time.perf_counter()
        with self._lock:
            encoded = self._tokenizer.encode(cleaned)
            input_ids = np.array([encoded.ids], dtype=np.int64)
            attention_mask = np.array([encoded.attention_mask], dtype=np.int64)
            feeds: dict[str, np.ndarray] = {}
            if "input_ids" in self._input_names:
                feeds["input_ids"] = input_ids
            if "attention_mask" in self._input_names:
                feeds["attention_mask"] = attention_mask
            if "token_type_ids" in self._input_names:
                feeds["token_type_ids"] = np.array([encoded.type_ids], dtype=np.int64)

            outputs = self._session.run(None, feeds)
            logits = np.asarray(outputs[0][0], dtype=np.float32)
            probs = _sigmoid(logits)
        inference_ms = (time.perf_counter() - t0) * 1000.0

        category_scores: dict[str, float] = {v: 0.0 for v in LABEL_CATEGORY_MAP.values()}
        for idx, p in enumerate(probs.tolist()):
            src_label = self._id2label.get(idx, f"label_{idx}")
            mapped = LABEL_CATEGORY_MAP.get(src_label)
            if mapped:
                category_scores[mapped] = float(max(0.0, min(1.0, p)))

        # Primary score = highest across general toxicity and specific harm categories
        max_score = max(category_scores.values()) if category_scores else 0.0
        flagged_categories = [
            cat
            for cat, score in sorted(category_scores.items(), key=lambda kv: kv[1], reverse=True)
            if score >= self.review_threshold
        ]

        # Transparent uncertainty & false-positive context assessment
        uncertainty_reasons: list[str] = []
        word_count = len(_WORD_RE.findall(cleaned))
        if language["support"] != "full":
            uncertainty_reasons.append(language["note"] or "Non-English or code-mixed text.")
        if word_count <= 2 and max_score >= self.review_threshold * 0.7:
            uncertainty_reasons.append(
                "Very short text lacks conversational context and increases false-positive risk."
            )
        if _SARCASM_OR_QUOTE_HINT_RE.search(cleaned):
            uncertainty_reasons.append(
                "Contains quoted, joking, or sarcastic phrasing cues — classifier cannot reliably judge intent."
            )
        if _NON_HOSTILE_FRAMING_RE.search(cleaned):
            uncertainty_reasons.append(
                "Contains idiomatic, technical, or self-directed phrasing that may trigger false positives."
            )
        if self.review_threshold * 0.7 <= max_score < self.warn_threshold + 0.12:
            uncertainty_reasons.append(
                "Score sits near the review threshold; human context is recommended."
            )

        has_quote_or_negation = _QUOTE_OR_NEGATION_HINT_RE.search(cleaned) is not None
        has_non_hostile_framing = _NON_HOSTILE_FRAMING_RE.search(cleaned) is not None
        has_strong_directed_abuse = (
            not has_quote_or_negation
            and not has_non_hostile_framing
            and (
                category_scores.get("threat", 0.0) >= max(self.warn_threshold, 0.65)
                or (
                    category_scores.get("insult", 0.0) >= self.high_threshold
                    and (
                        _DIRECTED_ABUSE_TARGET_RE.search(cleaned) is not None
                        or max_score >= 0.90
                    )
                )
            )
        )
        # Do not let casual fillers ("totally", "oh great", "joking") suppress clear unquoted insults/threats
        has_context_caveat = (
            has_quote_or_negation
            or has_non_hostile_framing
            or (
                _SARCASM_OR_QUOTE_HINT_RE.search(cleaned) is not None
                and not has_strong_directed_abuse
            )
        )
        has_language_caveat = language["support"] != "full"

        # Distinguish non-directed mild profanity from harassment/threats
        only_obscene_or_general = bool(flagged_categories) and set(flagged_categories).issubset(
            {"obscene", "general_toxicity"}
        )
        is_undirected_profanity = (
            only_obscene_or_general
            and category_scores.get("threat", 0.0) < self.review_threshold
            and category_scores.get("insult", 0.0) < self.review_threshold
            and category_scores.get("discriminatory_language", 0.0) < self.review_threshold
            and category_scores.get("severe_toxicity", 0.0) < self.warn_threshold
            and _DIRECTED_ABUSE_TARGET_RE.search(cleaned) is None
            and max_score < self.high_threshold
        )
        if is_undirected_profanity:
            uncertainty_reasons.append(
                "Profanity without a clear target, insult, or threat is treated as uncertain rather than harassment."
            )
            has_context_caveat = True

        # Determine non-punitive severity & recommended action
        if has_language_caveat and max_score < self.high_threshold:
            severity: ToxicitySeverity = "uncertain" if max_score >= self.review_threshold else "safe"
            recommended_action: RecommendedAction = (
                "review_suggested" if max_score >= self.warn_threshold else "none"
            )
            needs_review = max_score >= self.review_threshold
        elif max_score >= self.high_threshold and not has_context_caveat:
            severity = "severe"
            recommended_action = "warn_before_send" if channel == "chat" else "review_suggested"
            needs_review = True
        elif max_score >= self.warn_threshold:
            if has_context_caveat:
                severity = "mild"
                recommended_action = "review_suggested"
            else:
                severity = "moderate"
                recommended_action = "warn_before_send" if channel == "chat" else "review_suggested"
            needs_review = True
        elif max_score >= self.review_threshold:
            severity = "uncertain"
            recommended_action = "review_suggested"
            needs_review = True
        else:
            severity = "safe"
            recommended_action = "none"
            needs_review = False

        if has_language_caveat or (has_context_caveat and needs_review):
            uncertainty: UncertaintyLevel = "high"
        elif uncertainty_reasons:
            uncertainty = "moderate"
        else:
            uncertainty = "low"

        return ToxicityAssessment(
            channel=channel,
            toxicity_score=max_score,
            labels=flagged_categories,
            severity=severity,
            category_scores=category_scores,
            flagged_categories=flagged_categories,
            uncertainty=uncertainty,
            uncertainty_reasons=uncertainty_reasons,
            recommended_action=recommended_action,
            needs_review=needs_review,
            language=language,
            inference_ms=inference_ms,
            model_name=self.MODEL_ID,
            disclaimer=disclaimer,
        )

    def close(self) -> None:
        with self._lock:
            self._session = None
            self._tokenizer = None
            self._ready = False
