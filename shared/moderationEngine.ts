export type SevereThreatPolicy = 'host_review' | 'final_warning' | 'immediate_remove';

export type ModerationSource = 'chat' | 'speech';

export function getModerationSourceLabel(source: ModerationSource | string): string {
  return source === 'speech' || source === 'spoken_language' ? 'Spoken Language' : 'Chat';
}

export type ModerationAction =
  | 'none'
  | 'warning'
  | 'final_warning'
  | 'auto_removed'
  | 'threshold_reached_review'
  | 'host_exempt_review'
  | 'severe_host_review';

export type ModerationWarningLevel = 0 | 1 | 2 | 3;

export interface ModerationPolicyConfig {
  autoModerationEnabled: boolean;
  autoRemovalEnabled: boolean;
  violationThreshold: number;
  rollingWindowMinutes: number;
  minConfidenceForViolation: number;
  severeThreatScoreThreshold: number;
  severeThreatPolicy: SevereThreatPolicy;
}

export const DEFAULT_MODERATION_POLICY: ModerationPolicyConfig = {
  autoModerationEnabled: true,
  autoRemovalEnabled: true,
  violationThreshold: 3,
  rollingWindowMinutes: 10,
  minConfidenceForViolation: 0.65,
  severeThreatScoreThreshold: 0.8,
  severeThreatPolicy: 'host_review',
};

export interface ToxicityPredictionInput {
  toxicityScore: number;
  severity?: string;
  flaggedCategories?: Array<{ id: string; label?: string; score?: number }>;
  categoryScores?: Record<string, number>;
  uncertainty?: 'low' | 'moderate' | 'high';
  language?: {
    detected?: string;
    script?: string;
    support?: 'full' | 'limited' | 'unsupported';
  };
  needsReview?: boolean;
  /** Original character count only (text itself is never stored). */
  textLength?: number;
  /** Original word count only (text itself is never stored). */
  wordCount?: number;
  /** Origin channel so speech-specific ASR confidence gates can apply. */
  source?: ModerationSource;
  /** Normalized [0, 1] ASR recognition confidence for spoken segments. */
  asrConfidence?: number;
  /** Whether the recognized speech segment appeared complete and untruncated. */
  isCompleteSegment?: boolean;
}

export interface ModerationClassificationDecision {
  countsAsViolation: boolean;
  isSevereThreat: boolean;
  severity: 'none' | 'mild' | 'moderate' | 'severe';
  categories: string[];
  categoryLabels: string[];
  confidence: number;
  uncertainty: 'low' | 'moderate' | 'high';
  decisionReason: string;
  skipReason:
    | null
    | 'policy_disabled'
    | 'unsupported_language'
    | 'low_asr_confidence'
    | 'incomplete_speech_segment'
    | 'high_uncertainty'
    | 'moderate_uncertainty_below_override'
    | 'below_confidence_threshold'
    | 'too_short_context'
    | 'non_toxic';
}

const CATEGORY_LABEL_MAP: Record<string, string> = {
  general_toxicity: 'General Toxic Language',
  severe_toxicity: 'Severe Toxicity',
  obscene: 'Obscene / Profane Language',
  threat: 'Threatening Language',
  insult: 'Insults / Harassment',
  discriminatory_language: 'Discriminatory / Identity-Based Language',
};

export function normalizeModerationPolicy(
  partial?: Partial<{
    autoModerationEnabled: boolean;
    autoRemovalEnabled: boolean;
    moderationViolationThreshold: number;
    violationThreshold: number;
    moderationWindowMinutes: number;
    rollingWindowMinutes: number;
    moderationMinConfidence: number;
    minConfidenceForViolation: number;
    severeThreatScoreThreshold: number;
    severeThreatPolicy: SevereThreatPolicy;
  }> | null,
): ModerationPolicyConfig {
  const rawThreshold = partial?.violationThreshold ?? partial?.moderationViolationThreshold;
  const rawWindow = partial?.rollingWindowMinutes ?? partial?.moderationWindowMinutes;
  const rawMinConf = partial?.minConfidenceForViolation ?? partial?.moderationMinConfidence;
  const rawSevereConf = partial?.severeThreatScoreThreshold;
  const rawSeverePolicy = partial?.severeThreatPolicy;

  const violationThreshold =
    typeof rawThreshold === 'number' && Number.isFinite(rawThreshold)
      ? Math.max(2, Math.min(10, Math.round(rawThreshold)))
      : DEFAULT_MODERATION_POLICY.violationThreshold;

  const rollingWindowMinutes =
    typeof rawWindow === 'number' && Number.isFinite(rawWindow)
      ? Math.max(1, Math.min(60, Math.round(rawWindow)))
      : DEFAULT_MODERATION_POLICY.rollingWindowMinutes;

  const minConfidenceForViolation =
    typeof rawMinConf === 'number' && Number.isFinite(rawMinConf)
      ? Math.max(0.4, Math.min(0.95, Number(rawMinConf.toFixed(2))))
      : DEFAULT_MODERATION_POLICY.minConfidenceForViolation;

  const severeThreatScoreThreshold =
    typeof rawSevereConf === 'number' && Number.isFinite(rawSevereConf)
      ? Math.max(0.65, Math.min(0.98, Number(rawSevereConf.toFixed(2))))
      : DEFAULT_MODERATION_POLICY.severeThreatScoreThreshold;

  const severeThreatPolicy: SevereThreatPolicy =
    rawSeverePolicy === 'host_review' ||
    rawSeverePolicy === 'final_warning' ||
    rawSeverePolicy === 'immediate_remove'
      ? rawSeverePolicy
      : DEFAULT_MODERATION_POLICY.severeThreatPolicy;

  return {
    autoModerationEnabled:
      typeof partial?.autoModerationEnabled === 'boolean'
        ? partial.autoModerationEnabled
        : DEFAULT_MODERATION_POLICY.autoModerationEnabled,
    autoRemovalEnabled:
      typeof partial?.autoRemovalEnabled === 'boolean'
        ? partial.autoRemovalEnabled
        : DEFAULT_MODERATION_POLICY.autoRemovalEnabled,
    violationThreshold,
    rollingWindowMinutes,
    minConfidenceForViolation,
    severeThreatScoreThreshold,
    severeThreatPolicy,
  };
}

/**
 * Pure, deterministic policy evaluator deciding whether a server-computed toxicity
 * prediction qualifies as a confirmed policy violation.
 *
 * Safeguards:
 * - Never counts non-English/unsupported/code-mixed inputs as automatic violations.
 * - Never counts high-uncertainty predictions as automatic violations.
 * - Protects sarcasm, idioms, negation, and quotes (moderate uncertainty requires >= 0.85).
 * - Protects short benign inputs (< 10 chars or < 2 words) unless score >= 0.90.
 * - Never uses loudness, shouting, silence, or accent — only server NLP category scores.
 */
export function evaluateToxicityDecision(
  prediction: ToxicityPredictionInput,
  policy: ModerationPolicyConfig = DEFAULT_MODERATION_POLICY,
): ModerationClassificationDecision {
  const confidence = Number.isFinite(prediction.toxicityScore)
    ? Math.max(0, Math.min(1, prediction.toxicityScore))
    : 0;
  const uncertainty: 'low' | 'moderate' | 'high' = prediction.uncertainty ?? 'low';
  const langSupport = prediction.language?.support ?? 'full';

  const flaggedIds = Array.isArray(prediction.flaggedCategories)
    ? prediction.flaggedCategories
        .map((c) => c?.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];

  // Fallback extraction from categoryScores if flaggedCategories wasn't populated
  const scores = prediction.categoryScores ?? {};
  const effectiveIds =
    flaggedIds.length > 0
      ? Array.from(new Set(flaggedIds))
      : Object.entries(scores)
          .filter(([, score]) => typeof score === 'number' && score >= policy.minConfidenceForViolation)
          .map(([id]) => id);

  const labels = effectiveIds.map((id) => CATEGORY_LABEL_MAP[id] ?? id);

  const threatScore = typeof scores.threat === 'number' ? scores.threat : 0;
  const severeToxScore = typeof scores.severe_toxicity === 'number' ? scores.severe_toxicity : 0;
  const isSevereThreat =
    (threatScore >= policy.severeThreatScoreThreshold ||
      severeToxScore >= policy.severeThreatScoreThreshold) &&
    langSupport === 'full' &&
    uncertainty !== 'high';

  const baseSeverity: 'none' | 'mild' | 'moderate' | 'severe' = isSevereThreat
    ? 'severe'
    : confidence >= 0.8
      ? 'moderate'
      : confidence >= policy.minConfidenceForViolation
        ? 'mild'
        : 'none';

  if (!policy.autoModerationEnabled) {
    return {
      countsAsViolation: false,
      isSevereThreat: false,
      severity: 'none',
      categories: effectiveIds,
      categoryLabels: labels,
      confidence,
      uncertainty,
      decisionReason: 'Automatic moderation is disabled for this meeting.',
      skipReason: 'policy_disabled',
    };
  }

  if (langSupport !== 'full') {
    return {
      countsAsViolation: false,
      isSevereThreat: false,
      severity: 'none',
      categories: effectiveIds,
      categoryLabels: labels,
      confidence,
      uncertainty,
      decisionReason:
        'Language is flagged as limited or unsupported; skipped from automatic violation counting.',
      skipReason: 'unsupported_language',
    };
  }

  // Spoken-language ASR quality gates: never penalize uncertain or truncated transcriptions
  if (prediction.source === 'speech') {
    if (
      typeof prediction.asrConfidence === 'number' &&
      Number.isFinite(prediction.asrConfidence) &&
      prediction.asrConfidence < 0.38
    ) {
      return {
        countsAsViolation: false,
        isSevereThreat: false,
        severity: 'none',
        categories: effectiveIds,
        categoryLabels: labels,
        confidence,
        uncertainty: 'high',
        decisionReason:
          'Speech recognition confidence was too low to confirm a policy violation.',
        skipReason: 'low_asr_confidence',
      };
    }
    if (prediction.isCompleteSegment === false) {
      return {
        countsAsViolation: false,
        isSevereThreat: false,
        severity: 'none',
        categories: effectiveIds,
        categoryLabels: labels,
        confidence,
        uncertainty: uncertainty === 'low' ? 'moderate' : uncertainty,
        decisionReason:
          'Spoken segment appeared incomplete or truncated; skipped from automatic violation counting.',
        skipReason: 'incomplete_speech_segment',
      };
    }
  }

  if (uncertainty === 'high') {
    return {
      countsAsViolation: false,
      isSevereThreat: false,
      severity: 'none',
      categories: effectiveIds,
      categoryLabels: labels,
      confidence,
      uncertainty,
      decisionReason:
        'Prediction uncertainty is high; skipped from automatic violation counting.',
      skipReason: 'high_uncertainty',
    };
  }

  if (confidence < policy.minConfidenceForViolation && !isSevereThreat) {
    return {
      countsAsViolation: false,
      isSevereThreat: false,
      severity: 'none',
      categories: effectiveIds,
      categoryLabels: labels,
      confidence,
      uncertainty,
      decisionReason:
        confidence < 0.35
          ? 'Message evaluated as non-toxic.'
          : 'Prediction confidence is below the violation threshold; skipped.',
      skipReason: confidence < 0.35 ? 'non_toxic' : 'below_confidence_threshold',
    };
  }

  // Sarcasm, quotation, negation, or idiom safeguard
  if (uncertainty === 'moderate' && confidence < 0.85 && !isSevereThreat) {
    return {
      countsAsViolation: false,
      isSevereThreat: false,
      severity: 'none',
      categories: effectiveIds,
      categoryLabels: labels,
      confidence,
      uncertainty,
      decisionReason:
        'Moderate contextual uncertainty (possible quote, negation, or idiom); skipped from automatic counting.',
      skipReason: 'moderate_uncertainty_below_override',
    };
  }

  // Very short message safeguard (avoids penalizing stray 1-word typos or ambiguous exclamations)
  const textLength = prediction.textLength;
  const wordCount = prediction.wordCount;
  const isVeryShort =
    (typeof textLength === 'number' && textLength < 6) ||
    (typeof wordCount === 'number' && wordCount < 2);
  if (isVeryShort && confidence < 0.9 && !isSevereThreat) {
    return {
      countsAsViolation: false,
      isSevereThreat: false,
      severity: 'none',
      categories: effectiveIds,
      categoryLabels: labels,
      confidence,
      uncertainty,
      decisionReason:
        'Very short message without extreme confidence; skipped to reduce false positives.',
      skipReason: 'too_short_context',
    };
  }

  if (isSevereThreat) {
    return {
      countsAsViolation: true,
      isSevereThreat: true,
      severity: 'severe',
      categories: effectiveIds.length > 0 ? effectiveIds : ['threat'],
      categoryLabels:
        labels.length > 0 ? labels : [CATEGORY_LABEL_MAP.threat],
      confidence,
      uncertainty,
      decisionReason:
        policy.severeThreatPolicy === 'immediate_remove'
          ? 'Severe threat/toxicity threshold exceeded — immediate escalation policy triggered.'
          : policy.severeThreatPolicy === 'final_warning'
            ? 'Severe threat/toxicity threshold exceeded — escalated to final warning.'
            : 'Severe threat/toxicity threshold exceeded — flagged for immediate host review.',
      skipReason: null,
    };
  }

  return {
    countsAsViolation: true,
    isSevereThreat: false,
    severity: baseSeverity,
    categories: effectiveIds.length > 0 ? effectiveIds : ['general_toxicity'],
    categoryLabels:
      labels.length > 0 ? labels : [CATEGORY_LABEL_MAP.general_toxicity],
    confidence,
    uncertainty,
    decisionReason: `Confirmed ${baseSeverity} policy violation above ${Math.round(policy.minConfidenceForViolation * 100)}% confidence threshold.`,
    skipReason: null,
  };
}

/** Compute next escalation action given active (non-dismissed, in-window) violation count. */
export function resolveEscalationAction(
  activeCount: number,
  isSevereThreat: boolean,
  policy: ModerationPolicyConfig,
  isHost: boolean,
): { action: ModerationAction; warningLevel: ModerationWarningLevel; isFinalWarning: boolean; shouldRemove: boolean } {
  if (isSevereThreat) {
    if (policy.severeThreatPolicy === 'immediate_remove' && policy.autoRemovalEnabled) {
      if (!isHost) {
        return {
          action: 'auto_removed',
          warningLevel: 3,
          isFinalWarning: true,
          shouldRemove: true,
        };
      }
      return {
        action: 'host_exempt_review',
        warningLevel: 2,
        isFinalWarning: true,
        shouldRemove: false,
      };
    }
    if (policy.severeThreatPolicy === 'final_warning') {
      return {
        action: 'final_warning',
        warningLevel: 2,
        isFinalWarning: true,
        shouldRemove: false,
      };
    }
    return {
      action: 'severe_host_review',
      warningLevel: activeCount >= 2 ? 2 : 1,
      isFinalWarning: activeCount >= Math.max(1, policy.violationThreshold - 1),
      shouldRemove: false,
    };
  }

  if (activeCount >= policy.violationThreshold) {
    if (policy.autoRemovalEnabled) {
      if (!isHost) {
        return {
          action: 'auto_removed',
          warningLevel: 3,
          isFinalWarning: true,
          shouldRemove: true,
        };
      }
      return {
        action: 'host_exempt_review',
        warningLevel: 2,
        isFinalWarning: true,
        shouldRemove: false,
      };
    }
    return {
      action: 'threshold_reached_review',
      warningLevel: 2,
      isFinalWarning: true,
      shouldRemove: false,
    };
  }

  if (activeCount >= Math.max(2, policy.violationThreshold - 1)) {
    return {
      action: 'final_warning',
      warningLevel: 2,
      isFinalWarning: true,
      shouldRemove: false,
    };
  }

  if (activeCount >= 1) {
    return {
      action: 'warning',
      warningLevel: 1,
      isFinalWarning: false,
      shouldRemove: false,
    };
  }

  return {
    action: 'none',
    warningLevel: 0,
    isFinalWarning: false,
    shouldRemove: false,
  };
}
