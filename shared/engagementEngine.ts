/**
 * SYNORA Phase 4.3 — Transparent Rule-Based Engagement Indicator Engine.
 *
 * Pure, deterministic, non-punitive evaluation shared by the Node.js backend
 * and React frontend. Combines available voluntary meeting interaction signals
 * without recording speech content, recognizing emotions, or claiming to
 * measure or prove cognitive attention.
 */

export type SignalCategory =
  | 'visual_orientation'
  | 'audio_activity'
  | 'chat_interaction'
  | 'meeting_interaction'
  | 'poll_response';

export type SignalAvailability =
  | 'available'
  | 'camera_off'
  | 'mic_muted'
  | 'unavailable'
  | 'disabled_consent'
  | 'disabled_meeting'
  | 'not_implemented'
  | 'stale';

export type EngagementIndicatorStatus =
  | 'interaction_observed'
  | 'limited_interaction_data'
  | 'visual_indicators_unavailable'
  | 'insufficient_data';

export interface SignalValidityWindows {
  visualOrientationMs: number;
  audioActivityMs: number;
  speechActivityMs: number;
  chatInteractionMs: number;
  meetingInteractionMs: number;
  pollResponseMs: number;
}

export const DEFAULT_VALIDITY_WINDOWS_MS: SignalValidityWindows = {
  visualOrientationMs: 15_000,
  audioActivityMs: 30_000,
  speechActivityMs: 45_000,
  chatInteractionMs: 180_000,
  meetingInteractionMs: 180_000,
  pollResponseMs: 300_000,
};

export interface EvaluatedSignal {
  category: SignalCategory;
  label: string;
  source: string;
  availability: SignalAvailability;
  timestamp: string | null;
  validityWindowMs: number;
  isStale: boolean;
  isRecentActivity: boolean;
  summary: string;
  metadata?: Record<string, string | number | boolean | null>;
}

export interface RecentInteractionItem {
  id: string;
  category: SignalCategory;
  source: string;
  label: string;
  timestamp: string;
}

export interface EngagementEvaluationInput {
  nowMs?: number;
  meetingActive: boolean;
  meetingEndReason?: string | null;
  meetingAiEnabled: boolean;
  userConsentOptIn: boolean;
  windows?: Partial<SignalValidityWindows>;

  /** Visual signal (optional; strictly local-only, never sent to host). */
  visual?: {
    cameraEnabled: boolean;
    monitoringActive?: boolean;
    serviceAvailable?: boolean | null;
    timestampMs: number | null;
    faceCount?: number | null;
    alignment?: string | null;
    lightingStatus?: string | null;
  };

  /** Voluntary local audio RMS activity signal (no speech content recorded). */
  audio?: {
    micEnabled: boolean;
    permissionGranted?: boolean;
    lastActivityMs: number | null;
    currentlySpeaking?: boolean;
  };

  /** Chat message timestamps sent by this participant (no message text stored in engine). */
  chat?: {
    available: boolean;
    eventTimestampsMs: number[];
  };

  /** Voluntary meeting actions (hand raise / emoji reactions). */
  meetingActions?: {
    available: boolean;
    handRaised: boolean;
    handRaisedAtMs?: number | null;
    recentHandEventMs?: number | null;
    reactionTimestampsMs: number[];
  };

  /** Poll or Q&A response events (honestly marked not_implemented if absent). */
  polls?: {
    implemented: boolean;
    responseTimestampsMs?: number[];
  };
}

export interface EngagementEvaluationResult {
  phase: '4.3';
  modelType: 'rule_based';
  indicator: EngagementIndicatorStatus;
  indicatorLabel: string;
  indicatorDescription: string;
  evaluatedAt: string;
  signals: EvaluatedSignal[];
  availableCategories: SignalCategory[];
  unavailableCategories: SignalCategory[];
  recentInteractions: RecentInteractionItem[];
  conflicts: string[];
  limitations: string[];
  privacy: {
    participantPrivateByDefault: true;
    storesRawFrames: false;
    storesFacialLandmarks: false;
    recordsSpeechContent: false;
    emotionRecognition: false;
    covertMonitoring: false;
    meetingAiEnabled: boolean;
    userConsentOptIn: boolean;
  };
}

const ALWAYS_ON_LIMITATIONS: string[] = [
  'Measures observable, voluntary interaction signals only — not cognitive attention, focus, or comprehension.',
  'Meeting presence alone is never counted as active engagement or attention.',
  'Muted microphones, camera-off states, and chat silence are never treated as disengagement.',
  'Quiet participants are not penalized and constant activity is not scored or rewarded.',
  'No speech transcription, audio recording, emotion recognition, or covert tracking is performed.',
];

export const INDICATOR_DISPLAY_META: Record<
  EngagementIndicatorStatus,
  { label: string; description: string }
> = {
  interaction_observed: {
    label: 'Interaction Observed',
    description:
      'One or more recent voluntary interaction signals were observed within their validity window.',
  },
  limited_interaction_data: {
    label: 'Limited Interaction Data',
    description:
      'Some signal channels are available, with no recent voluntary interaction events logged. Quiet participation is completely valid.',
  },
  visual_indicators_unavailable: {
    label: 'Visual Indicators Unavailable',
    description:
      'Camera-based orientation is unavailable right now and no recent non-visual interaction events were logged. This is not treated as inattention.',
  },
  insufficient_data: {
    label: 'Insufficient Data',
    description:
      'There are no active, consented signal channels available to summarize right now.',
  },
};

function toIsoOrNull(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

function getLatestTimestamp(timestamps: number[] | undefined): number | null {
  if (!timestamps || timestamps.length === 0) return null;
  let latest = -Infinity;
  for (const ts of timestamps) {
    if (typeof ts === 'number' && Number.isFinite(ts) && ts > latest) {
      latest = ts;
    }
  }
  return latest > 0 ? latest : null;
}

function countInWindow(timestamps: number[] | undefined, nowMs: number, windowMs: number): number {
  if (!timestamps || timestamps.length === 0) return 0;
  const cutoff = nowMs - windowMs;
  let count = 0;
  for (const ts of timestamps) {
    if (typeof ts === 'number' && Number.isFinite(ts) && ts >= cutoff && ts <= nowMs + 5_000) {
      count += 1;
    }
  }
  return count;
}

export function evaluateEngagementIndicators(
  input: EngagementEvaluationInput,
): EngagementEvaluationResult {
  const nowMs =
    typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const windows: SignalValidityWindows = {
    ...DEFAULT_VALIDITY_WINDOWS_MS,
    ...(input.windows ?? {}),
  };

  const signals: EvaluatedSignal[] = [];
  const recentInteractions: RecentInteractionItem[] = [];
  const conflicts: string[] = [];
  const limitations: string[] = [...ALWAYS_ON_LIMITATIONS];

  // If the meeting has ended or is inactive, return an honest insufficient_data summary
  if (!input.meetingActive) {
    const endReason = input.meetingEndReason || 'Meeting is not currently active.';
    const unavailableSignals: EvaluatedSignal[] = [
      {
        category: 'visual_orientation',
        label: 'Face & Orientation',
        source: 'local_ai_vision',
        availability: 'unavailable',
        timestamp: null,
        validityWindowMs: windows.visualOrientationMs,
        isStale: false,
        isRecentActivity: false,
        summary: endReason,
      },
      {
        category: 'audio_activity',
        label: 'Audio Participation',
        source: 'webaudio_rms',
        availability: 'unavailable',
        timestamp: null,
        validityWindowMs: windows.audioActivityMs,
        isStale: false,
        isRecentActivity: false,
        summary: endReason,
      },
      {
        category: 'chat_interaction',
        label: 'Chat Interaction',
        source: 'socket_chat',
        availability: 'unavailable',
        timestamp: null,
        validityWindowMs: windows.chatInteractionMs,
        isStale: false,
        isRecentActivity: false,
        summary: endReason,
      },
      {
        category: 'meeting_interaction',
        label: 'Meeting Actions',
        source: 'socket_meeting_events',
        availability: 'unavailable',
        timestamp: null,
        validityWindowMs: windows.meetingInteractionMs,
        isStale: false,
        isRecentActivity: false,
        summary: endReason,
      },
      {
        category: 'poll_response',
        label: 'Polls & Q&A',
        source: 'poll_module',
        availability: input.polls?.implemented ? 'unavailable' : 'not_implemented',
        timestamp: null,
        validityWindowMs: windows.pollResponseMs,
        isStale: false,
        isRecentActivity: false,
        summary: input.polls?.implemented
          ? endReason
          : 'Polls and Q&A are not yet implemented in SYNORA.',
      },
    ];
    return {
      phase: '4.3',
      modelType: 'rule_based',
      indicator: 'insufficient_data',
      indicatorLabel: INDICATOR_DISPLAY_META.insufficient_data.label,
      indicatorDescription: endReason,
      evaluatedAt: new Date(nowMs).toISOString(),
      signals: unavailableSignals,
      availableCategories: [],
      unavailableCategories: unavailableSignals.map((s) => s.category),
      recentInteractions: [],
      conflicts: [],
      limitations,
      privacy: {
        participantPrivateByDefault: true,
        storesRawFrames: false,
        storesFacialLandmarks: false,
        recordsSpeechContent: false,
        emotionRecognition: false,
        covertMonitoring: false,
        meetingAiEnabled: input.meetingAiEnabled,
        userConsentOptIn: input.userConsentOptIn,
      },
    };
  }

  // 1. Visual Orientation (strictly gated by meeting setting + user consent + camera on)
  let visualStatusDetail: 'available_aligned' | 'available_off_axis' | 'no_face' | 'multiple_faces' | 'unavailable' =
    'unavailable';
  if (!input.meetingAiEnabled) {
    signals.push({
      category: 'visual_orientation',
      label: 'Face & Orientation',
      source: 'mediapipe_face_mesh',
      availability: 'disabled_meeting',
      timestamp: null,
      validityWindowMs: windows.visualOrientationMs,
      isStale: false,
      isRecentActivity: false,
      summary: 'Disabled by meeting host settings.',
    });
  } else if (!input.userConsentOptIn) {
    signals.push({
      category: 'visual_orientation',
      label: 'Face & Orientation',
      source: 'mediapipe_face_mesh',
      availability: 'disabled_consent',
      timestamp: null,
      validityWindowMs: windows.visualOrientationMs,
      isStale: false,
      isRecentActivity: false,
      summary: 'Disabled by your account privacy preference.',
    });
  } else if (!input.visual) {
    signals.push({
      category: 'visual_orientation',
      label: 'Face & Orientation',
      source: 'local_only_client',
      availability: 'unavailable',
      timestamp: null,
      validityWindowMs: windows.visualOrientationMs,
      isStale: false,
      isRecentActivity: false,
      summary: 'Visual analysis runs only in your local browser and is not stored on the server.',
    });
  } else if (!input.visual.cameraEnabled) {
    signals.push({
      category: 'visual_orientation',
      label: 'Face & Orientation',
      source: 'mediapipe_face_mesh',
      availability: 'camera_off',
      timestamp: null,
      validityWindowMs: windows.visualOrientationMs,
      isStale: false,
      isRecentActivity: false,
      summary: 'Camera is off — visual indicators are unavailable (not treated as inattentive).',
    });
  } else if (input.visual.serviceAvailable === false) {
    signals.push({
      category: 'visual_orientation',
      label: 'Face & Orientation',
      source: 'mediapipe_face_mesh',
      availability: 'unavailable',
      timestamp: null,
      validityWindowMs: windows.visualOrientationMs,
      isStale: false,
      isRecentActivity: false,
      summary: 'Local AI service is unavailable; other meeting signals continue normally.',
    });
  } else if (!input.visual.timestampMs) {
    signals.push({
      category: 'visual_orientation',
      label: 'Face & Orientation',
      source: 'mediapipe_face_mesh',
      availability: 'unavailable',
      timestamp: null,
      validityWindowMs: windows.visualOrientationMs,
      isStale: false,
      isRecentActivity: false,
      summary: input.visual.monitoringActive
        ? 'Waiting for first camera frame sample.'
        : 'Camera monitoring is paused (enable in the Face AI tab to include).',
    });
  } else {
    const isStale = nowMs - input.visual.timestampMs > windows.visualOrientationMs;
    if (isStale) {
      signals.push({
        category: 'visual_orientation',
        label: 'Face & Orientation',
        source: 'mediapipe_face_mesh',
        availability: 'stale',
        timestamp: toIsoOrNull(input.visual.timestampMs),
        validityWindowMs: windows.visualOrientationMs,
        isStale: true,
        isRecentActivity: false,
        summary: 'Last visual check expired beyond its validity window and is excluded.',
      });
    } else {
      const faceCount = input.visual.faceCount ?? 0;
      const align = input.visual.alignment ?? null;
      if (faceCount > 1 || align === 'multiple_faces') {
        visualStatusDetail = 'multiple_faces';
        conflicts.push(
          'Multiple faces were detected in the sampled frame; visual orientation is not attributed to one person.',
        );
      } else if (faceCount === 0) {
        visualStatusDetail = 'no_face';
      } else if (align === 'camera_aligned') {
        visualStatusDetail = 'available_aligned';
      } else {
        visualStatusDetail = 'available_off_axis';
      }
      const lightingNote =
        input.visual.lightingStatus && input.visual.lightingStatus !== 'ok'
          ? ` Lighting: ${input.visual.lightingStatus.replace('_', ' ')}.`
          : '';
      if (input.visual.lightingStatus && input.visual.lightingStatus !== 'ok') {
        limitations.push(
          'Current lighting conditions may reduce visual landmark reliability.',
        );
      }
      signals.push({
        category: 'visual_orientation',
        label: 'Face & Orientation',
        source: 'mediapipe_face_mesh',
        availability: 'available',
        timestamp: toIsoOrNull(input.visual.timestampMs),
        validityWindowMs: windows.visualOrientationMs,
        isStale: false,
        // Visual presence/alignment alone is never counted as voluntary interaction
        isRecentActivity: false,
        summary:
          faceCount > 1
            ? `Multiple faces (${faceCount}) in sampled local frame.${lightingNote}`
            : faceCount === 0
              ? `No face visible in sampled local frame.${lightingNote}`
              : `Physical orientation: ${(align ?? 'detected').replace(/_/g, ' ')} (local camera only).${lightingNote}`,
        metadata: {
          faceCount,
          alignment: align,
          lightingStatus: input.visual.lightingStatus ?? null,
        },
      });
    }
  }

  // 2. Voluntary Audio Participation (amplitude/RMS activity only — zero speech content)
  let audioRecent = false;
  if (!input.userConsentOptIn) {
    signals.push({
      category: 'audio_activity',
      label: 'Audio Participation',
      source: 'webaudio_rms',
      availability: 'disabled_consent',
      timestamp: null,
      validityWindowMs: windows.audioActivityMs,
      isStale: false,
      isRecentActivity: false,
      summary: 'Disabled by your account privacy preference.',
    });
  } else if (!input.audio) {
    signals.push({
      category: 'audio_activity',
      label: 'Audio Participation',
      source: 'webaudio_rms',
      availability: 'unavailable',
      timestamp: null,
      validityWindowMs: windows.audioActivityMs,
      isStale: false,
      isRecentActivity: false,
      summary: 'Audio level sampling runs only in your local browser (no audio is recorded).',
    });
  } else if (input.audio.permissionGranted === false) {
    signals.push({
      category: 'audio_activity',
      label: 'Audio Participation',
      source: 'webaudio_rms',
      availability: 'unavailable',
      timestamp: null,
      validityWindowMs: windows.audioActivityMs,
      isStale: false,
      isRecentActivity: false,
      summary: 'Microphone permission is unavailable.',
    });
  } else if (!input.audio.micEnabled) {
    signals.push({
      category: 'audio_activity',
      label: 'Audio Participation',
      source: 'webaudio_rms',
      availability: 'mic_muted',
      timestamp: null,
      validityWindowMs: windows.audioActivityMs,
      isStale: false,
      isRecentActivity: false,
      summary: 'Microphone is muted — not treated as disengagement.',
    });
  } else {
    const lastMs = input.audio.currentlySpeaking ? nowMs : input.audio.lastActivityMs;
    const isStale = lastMs !== null && nowMs - lastMs > windows.audioActivityMs;
    audioRecent = Boolean(lastMs !== null && !isStale);
    if (audioRecent && lastMs !== null) {
      recentInteractions.push({
        id: `audio-${lastMs}`,
        category: 'audio_activity',
        source: 'webaudio_rms',
        label: 'Local audio activity detected (no recording)',
        timestamp: new Date(lastMs).toISOString(),
      });
    }
    signals.push({
      category: 'audio_activity',
      label: 'Audio Participation',
      source: 'webaudio_rms',
      availability: isStale ? 'stale' : 'available',
      timestamp: toIsoOrNull(lastMs),
      validityWindowMs: windows.audioActivityMs,
      isStale,
      isRecentActivity: audioRecent,
      summary: audioRecent
        ? 'Recent microphone amplitude activity observed (no speech content recorded).'
        : isStale
          ? 'Previous microphone activity expired beyond its validity window.'
          : 'Microphone is on; no recent audio activity in the current window.',
    });
  }

  // 3. Chat Interaction (event counts & timestamps only — never evaluates message sentiment/text)
  let chatRecent = false;
  if (!input.chat || !input.chat.available) {
    signals.push({
      category: 'chat_interaction',
      label: 'Chat Interaction',
      source: 'socket_chat',
      availability: 'unavailable',
      timestamp: null,
      validityWindowMs: windows.chatInteractionMs,
      isStale: false,
      isRecentActivity: false,
      summary: 'Chat signal stream is unavailable right now.',
    });
  } else {
    const latestChat = getLatestTimestamp(input.chat.eventTimestampsMs);
    const countRecent = countInWindow(input.chat.eventTimestampsMs, nowMs, windows.chatInteractionMs);
    const isStale = latestChat !== null && countRecent === 0;
    chatRecent = countRecent > 0;
    if (chatRecent && latestChat !== null) {
      recentInteractions.push({
        id: `chat-${latestChat}`,
        category: 'chat_interaction',
        source: 'socket_chat',
        label:
          countRecent === 1
            ? 'Sent 1 chat message'
            : `Sent ${countRecent} chat messages in window`,
        timestamp: new Date(latestChat).toISOString(),
      });
    }
    signals.push({
      category: 'chat_interaction',
      label: 'Chat Interaction',
      source: 'socket_chat',
      availability: isStale ? 'stale' : 'available',
      timestamp: toIsoOrNull(latestChat),
      validityWindowMs: windows.chatInteractionMs,
      isStale,
      isRecentActivity: chatRecent,
      summary: chatRecent
        ? `${countRecent} chat message${countRecent === 1 ? '' : 's'} sent in the last ${Math.round(windows.chatInteractionMs / 60_000)} min.`
        : isStale
          ? 'Earlier chat activity is outside the validity window (chat silence is not disengagement).'
          : 'No recent chat messages — chat silence is not treated as disengagement.',
      metadata: { countInWindow: countRecent },
    });
  }

  // 4. Meeting Interaction Events (raise hand & reactions)
  let meetingActionRecent = false;
  if (!input.meetingActions || !input.meetingActions.available) {
    signals.push({
      category: 'meeting_interaction',
      label: 'Meeting Actions',
      source: 'socket_meeting_events',
      availability: 'unavailable',
      timestamp: null,
      validityWindowMs: windows.meetingInteractionMs,
      isStale: false,
      isRecentActivity: false,
      summary: 'Raise-hand and reaction events are unavailable right now.',
    });
  } else {
    const latestReaction = getLatestTimestamp(input.meetingActions.reactionTimestampsMs);
    const reactionCount = countInWindow(
      input.meetingActions.reactionTimestampsMs,
      nowMs,
      windows.meetingInteractionMs,
    );
    const handAt = input.meetingActions.handRaised
      ? input.meetingActions.handRaisedAtMs ?? nowMs
      : input.meetingActions.recentHandEventMs ?? null;
    const handRecent =
      Boolean(input.meetingActions.handRaised) ||
      Boolean(handAt !== null && nowMs - handAt <= windows.meetingInteractionMs);

    const latestAction = Math.max(latestReaction ?? 0, handAt ?? 0) || null;
    meetingActionRecent = handRecent || reactionCount > 0;
    const isStale = latestAction !== null && !meetingActionRecent;

    if (input.meetingActions.handRaised && handAt !== null) {
      recentInteractions.push({
        id: `hand-${handAt}`,
        category: 'meeting_interaction',
        source: 'socket_hand_raise',
        label: 'Hand currently raised',
        timestamp: new Date(handAt).toISOString(),
      });
    } else if (handRecent && handAt !== null) {
      recentInteractions.push({
        id: `hand-evt-${handAt}`,
        category: 'meeting_interaction',
        source: 'socket_hand_raise',
        label: 'Used raise-hand control',
        timestamp: new Date(handAt).toISOString(),
      });
    }
    if (reactionCount > 0 && latestReaction !== null) {
      recentInteractions.push({
        id: `reaction-${latestReaction}`,
        category: 'meeting_interaction',
        source: 'socket_reaction',
        label:
          reactionCount === 1
            ? 'Sent 1 emoji reaction'
            : `Sent ${reactionCount} emoji reactions in window`,
        timestamp: new Date(latestReaction).toISOString(),
      });
    }

    const parts: string[] = [];
    if (input.meetingActions.handRaised) parts.push('hand raised');
    if (reactionCount > 0) parts.push(`${reactionCount} reaction${reactionCount === 1 ? '' : 's'}`);

    signals.push({
      category: 'meeting_interaction',
      label: 'Meeting Actions',
      source: 'socket_meeting_events',
      availability: isStale ? 'stale' : 'available',
      timestamp: toIsoOrNull(latestAction),
      validityWindowMs: windows.meetingInteractionMs,
      isStale,
      isRecentActivity: meetingActionRecent,
      summary: meetingActionRecent
        ? `Recent voluntary action${parts.length ? `: ${parts.join(', ')}` : ''}.`
        : isStale
          ? 'Earlier hand-raise or reaction events are outside the validity window.'
          : 'No recent hand raises or reactions (not required for participation).',
      metadata: {
        handRaised: input.meetingActions.handRaised,
        reactionCountInWindow: reactionCount,
      },
    });
  }

  // 5. Polls & Q&A (honestly flagged as not implemented when absent)
  let pollRecent = false;
  if (!input.polls || !input.polls.implemented) {
    signals.push({
      category: 'poll_response',
      label: 'Polls & Q&A',
      source: 'poll_module',
      availability: 'not_implemented',
      timestamp: null,
      validityWindowMs: windows.pollResponseMs,
      isStale: false,
      isRecentActivity: false,
      summary: 'Polls and Q&A are not yet implemented in SYNORA.',
    });
    limitations.push('Polls and Q&A response tracking is not yet available in this version.');
  } else {
    const latestPoll = getLatestTimestamp(input.polls.responseTimestampsMs);
    const pollCount = countInWindow(
      input.polls.responseTimestampsMs,
      nowMs,
      windows.pollResponseMs,
    );
    pollRecent = pollCount > 0;
    const isStale = latestPoll !== null && !pollRecent;
    if (pollRecent && latestPoll !== null) {
      recentInteractions.push({
        id: `poll-${latestPoll}`,
        category: 'poll_response',
        source: 'poll_module',
        label: `Submitted ${pollCount} poll response${pollCount === 1 ? '' : 's'}`,
        timestamp: new Date(latestPoll).toISOString(),
      });
    }
    signals.push({
      category: 'poll_response',
      label: 'Polls & Q&A',
      source: 'poll_module',
      availability: isStale ? 'stale' : 'available',
      timestamp: toIsoOrNull(latestPoll),
      validityWindowMs: windows.pollResponseMs,
      isStale,
      isRecentActivity: pollRecent,
      summary: pollRecent
        ? `${pollCount} poll response${pollCount === 1 ? '' : 's'} submitted in window.`
        : isStale
          ? 'Previous poll response is outside the validity window.'
          : 'No poll responses recorded in the current window.',
      metadata: { countInWindow: pollCount },
    });
  }

  // Detect transparent cross-signal conflicts (never penalize; explain divergence)
  const anyVoluntaryNonVisualActivity = audioRecent || chatRecent || meetingActionRecent || pollRecent;
  if (
    anyVoluntaryNonVisualActivity &&
    (visualStatusDetail === 'available_off_axis' || visualStatusDetail === 'no_face')
  ) {
    conflicts.push(
      'Voluntary interaction occurred while head orientation was off-axis or face was absent — visual pose alone does not represent participation.',
    );
  }

  const availableCategories = signals
    .filter((s) => s.availability === 'available')
    .map((s) => s.category);
  const unavailableCategories = signals
    .filter((s) => s.availability !== 'available')
    .map((s) => s.category);

  const visualSignal = signals.find((s) => s.category === 'visual_orientation');
  const visualIsUnavailable = !visualSignal || visualSignal.availability !== 'available';

  // Transparent rule-based indicator decision (never outputs "inattentive" or %)
  let indicator: EngagementIndicatorStatus;
  if (anyVoluntaryNonVisualActivity) {
    indicator = 'interaction_observed';
  } else if (availableCategories.length === 0) {
    indicator =
      visualSignal?.availability === 'camera_off'
        ? 'visual_indicators_unavailable'
        : 'insufficient_data';
  } else if (
    visualIsUnavailable &&
    (visualSignal?.availability === 'camera_off' ||
      visualSignal?.availability === 'disabled_consent' ||
      visualSignal?.availability === 'disabled_meeting')
  ) {
    indicator = 'visual_indicators_unavailable';
  } else {
    indicator = 'limited_interaction_data';
  }

  // Sort most recent voluntary interaction events first
  recentInteractions.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));

  const meta = INDICATOR_DISPLAY_META[indicator];
  return {
    phase: '4.3',
    modelType: 'rule_based',
    indicator,
    indicatorLabel: meta.label,
    indicatorDescription: meta.description,
    evaluatedAt: new Date(nowMs).toISOString(),
    signals,
    availableCategories,
    unavailableCategories,
    recentInteractions: recentInteractions.slice(0, 12),
    conflicts,
    limitations,
    privacy: {
      participantPrivateByDefault: true,
      storesRawFrames: false,
      storesFacialLandmarks: false,
      recordsSpeechContent: false,
      emotionRecognition: false,
      covertMonitoring: false,
      meetingAiEnabled: input.meetingAiEnabled,
      userConsentOptIn: input.userConsentOptIn,
    },
  };
}

// --- Phase 5 — Host Participant Engagement Dashboard (Observable Signals Only) ---

export type HostParticipantClassificationStatus =
  | 'interaction_observed'
  | 'multiple_signals_available'
  | 'visual_signals_available'
  | 'limited_signals'
  | 'visual_signals_unavailable'
  | 'participant_opted_out'
  | 'insufficient_data'
  | 'disconnected';

export type HostConnectionStatus = 'connected' | 'disconnected';

export type HostConsentStatus = 'opted_in' | 'opted_out' | 'disabled_meeting';

export type HostFaceVisibilityStatus =
  | 'face_detected'
  | 'multiple_faces'
  | 'no_face'
  | 'poor_lighting'
  | 'camera_off'
  | 'opted_out'
  | 'disabled_meeting'
  | 'disconnected'
  | 'unavailable'
  | 'stale';

export type HostHeadPoseStatus =
  | 'camera_aligned'
  | 'off_axis'
  | 'multiple_faces'
  | 'not_supported'
  | 'camera_off'
  | 'opted_out'
  | 'disabled_meeting'
  | 'disconnected'
  | 'unavailable'
  | 'stale';

export type HostAudioParticipationStatus =
  | 'recent_activity'
  | 'mic_on_quiet'
  | 'mic_muted'
  | 'opted_out'
  | 'disconnected'
  | 'unavailable'
  | 'stale';

export type HostSpeechParticipationStatus =
  | 'recent_speech'
  | 'no_recent_speech'
  | 'mic_muted'
  | 'speech_unavailable'
  | 'analysis_disabled'
  | 'opted_out'
  | 'disconnected';

export type HostChatParticipationStatus =
  | 'recent_chat'
  | 'no_recent_chat'
  | 'chat_unavailable'
  | 'opted_out'
  | 'disconnected';

export type HostInteractionActionStatus =
  | 'hand_raised'
  | 'recent_reaction'
  | 'recent_interaction'
  | 'no_recent_interaction'
  | 'interaction_unavailable'
  | 'opted_out'
  | 'disconnected';

export type HostConfidenceType = 'model' | 'heuristic' | 'geometric_fit' | null;

export interface HostParticipantSignalInput {
  socketId: string;
  userId: string;
  username: string;
  displayName: string;
  role: 'host' | 'participant';
  joinedAt: string;
  connectionStatus?: HostConnectionStatus;
  disconnectedAt?: string | null;
  cameraEnabled: boolean;
  micEnabled: boolean;
  screenShareEnabled: boolean;
  meetingAiEnabled: boolean;
  userConsentOptIn: boolean;
  nowMs?: number;
  windows?: Partial<SignalValidityWindows>;
  visual?: {
    faceStatus: 'face_detected' | 'multiple_faces' | 'no_face' | 'poor_lighting' | 'unavailable' | null;
    headPoseStatus: 'camera_aligned' | 'off_axis' | 'multiple_faces' | 'not_supported' | 'unavailable' | null;
    confidence: number | null;
    confidenceType: HostConfidenceType;
    lightingStatus: string | null;
    timestampMs: number | null;
  };
  audio?: {
    lastActivityMs: number | null;
    currentlySpeaking: boolean;
  };
  speech?: {
    speechTimestampsMs: number[];
    lastSource?: 'silero_vad' | 'audio_rms' | null;
    analysisAvailable?: boolean | null;
    analysisEnabled?: boolean | null;
  };
  chat?: {
    available?: boolean;
    eventTimestampsMs: number[];
  };
  meetingActions?: {
    available?: boolean;
    handRaised: boolean;
    handRaisedAtMs: number | null;
    recentHandEventMs: number | null;
    reactionTimestampsMs: number[];
  };
  polls?: {
    implemented: boolean;
    responseTimestampsMs?: number[];
  };
}

export interface HostParticipantEngagementCard {
  socketId: string;
  userId: string;
  username: string;
  displayName: string;
  role: 'host' | 'participant';
  joinedAt: string;
  connectionStatus: HostConnectionStatus;
  disconnectedAt: string | null;
  consentStatus: HostConsentStatus;
  consentLabel: string;
  cameraEnabled: boolean;
  micEnabled: boolean;
  screenShareEnabled: boolean;
  faceVisibility: {
    status: HostFaceVisibilityStatus;
    label: string;
    confidence: number | null;
    confidenceType: HostConfidenceType;
    lightingStatus: string | null;
    timestamp: string | null;
    isStale: boolean;
  };
  headPose: {
    status: HostHeadPoseStatus;
    label: string;
    poseSupported: boolean;
    timestamp: string | null;
    isStale: boolean;
  };
  audioParticipation: {
    status: HostAudioParticipationStatus;
    label: string;
    timestamp: string | null;
    isStale: boolean;
  };
  speechParticipation: {
    status: HostSpeechParticipationStatus;
    label: string;
    source: 'silero_vad' | 'audio_rms' | 'none';
    micMuted: boolean;
    speechObserved: boolean;
    isRecent: boolean;
    lastSpeechAt: string | null;
    validityWindowMs: number;
    analysisAvailable: boolean | null;
    analysisEnabled: boolean;
  };
  chatInteraction: {
    status: HostChatParticipationStatus;
    label: string;
    available: boolean;
    countInWindow: number;
    lastAt: string | null;
    isRecent: boolean;
    validityWindowMs: number;
  };
  meetingActions: {
    status: HostInteractionActionStatus;
    label: string;
    available: boolean;
    handRaised: boolean;
    handRaisedAt: string | null;
    reactionCountInWindow: number;
    lastReactionAt: string | null;
    lastActionAt: string | null;
    isRecent: boolean;
  };
  signalAvailability: {
    visual: SignalAvailability;
    audio: SignalAvailability;
    speech: SignalAvailability;
    chat: SignalAvailability;
    meetingActions: SignalAvailability;
    polls: SignalAvailability;
  };
  availableSignalCount: number;
  totalTrackedChannels: number;
  lastSignalUpdateAt: string | null;
  recentInteractions: RecentInteractionItem[];
  classification: {
    status: HostParticipantClassificationStatus;
    label: string;
    description: string;
    explanation: string[];
    availableCategories: string[];
    observedSignals: string[];
    unavailableSignals: string[];
    limitations: string[];
  };
  /** Reused Phase 4.3 indicator key (null when participant opted out). */
  basePhase43Indicator: EngagementIndicatorStatus | null;
}

export type HostGraphCategoryKey = HostParticipantClassificationStatus;

export interface HostCategoryDistributionSegment {
  status: HostGraphCategoryKey;
  label: string;
  shortLabel: string;
  description: string;
  count: number | null;
  percentage: number | null;
  gated: boolean;
  isBehavioral: boolean;
  color: string;
}

export interface HostCategoryDistribution {
  available: boolean;
  cohortMet: boolean;
  minCohortRequired: number;
  totalParticipants: number;
  connectedParticipants: number;
  optedInParticipants: number;
  optedOutParticipants: number;
  disconnectedParticipants: number;
  gatedOptedInCount: number;
  categories: HostCategoryDistributionSegment[];
  note: string;
  privacy: {
    aggregateOnly: true;
    mutuallyExclusive: true;
    cognitiveAttentionClaimed: false;
    rawMediaOrTextExposed: false;
  };
}

export interface HostRoomOverview {
  totalParticipants: number;
  connectedParticipants: number;
  disconnectedParticipants: number;
  totalActiveParticipants: number;
  optedInParticipants: number;
  optedOutParticipants: number;
  visualSignalsAvailableCount: number;
  recentSpeechCount: number | null;
  recentChatCount: number | null;
  recentVoluntaryInteractionsCount: number | null;
  multipleSignalsObservedCount: number;
  limitedSignalAvailabilityCount: number;
  visualUnavailableCount: number;
  insufficientDataCount: number;
  overallSignalAvailabilityLabel: string;
  overallSignalAvailabilityNote: string;
  aggregatePrivacyGate: {
    cohortMet: boolean;
    minCohortRequired: number;
    optedInCount: number;
    note: string;
  };
  recentChatParticipantsCount: number | null;
  recentSpeechParticipantsCount: number | null;
  activeHandsCount: number | null;
  recentReactionParticipantsCount: number | null;
  categoryDistribution: HostCategoryDistribution;
}

export const HOST_CLASSIFICATION_META: Record<
  HostParticipantClassificationStatus,
  { label: string; description: string }
> = {
  multiple_signals_available: {
    label: 'Multiple Participation Signals Observed',
    description:
      'Multiple consented participation modalities (visual and/or voluntary interactions) were observed within the current window. Actual attention cannot be determined.',
  },
  interaction_observed: {
    label: 'Participation Observed',
    description:
      'One or more recent voluntary interaction signals (speech, chat, reaction, or raised hand) were observed within the current window. Cognitive attention cannot be determined.',
  },
  visual_signals_available: {
    label: 'Visual Signals Available',
    description:
      'Camera-based visual orientation signals are active with no recent voluntary speech, chat, or reaction events. Quiet participation is valid.',
  },
  limited_signals: {
    label: 'Limited Signals',
    description:
      'Only limited signal channels are currently active. This is not treated as disengagement or inattentiveness.',
  },
  visual_signals_unavailable: {
    label: 'Visual Signals Unavailable',
    description:
      'Camera-based visual signals are unavailable right now while other channels are active, with no recent voluntary interaction events logged. No negative attention judgment is made.',
  },
  participant_opted_out: {
    label: 'Participant Opted Out',
    description:
      'This participant opted out of engagement analytics. No individual visual, speech, chat, or interaction signals are displayed.',
  },
  insufficient_data: {
    label: 'Insufficient Data',
    description:
      'Insufficient observable signals are available. This is not treated as disengagement or inattentiveness.',
  },
  disconnected: {
    label: 'Disconnected',
    description:
      'This participant is currently disconnected from the meeting room. Disconnection is not treated as disengagement or inattentiveness.',
  },
};

function mapFaceStatusLabel(status: HostFaceVisibilityStatus): string {
  switch (status) {
    case 'face_detected':
      return 'Face visible';
    case 'multiple_faces':
      return 'Multiple faces in frame';
    case 'no_face':
      return 'No face visible';
    case 'poor_lighting':
      return 'Poor lighting';
    case 'camera_off':
      return 'Camera off';
    case 'opted_out':
      return 'Opted out';
    case 'disabled_meeting':
      return 'Disabled by host';
    case 'disconnected':
      return 'Disconnected';
    case 'stale':
      return 'Expired';
    case 'unavailable':
    default:
      return 'Unavailable';
  }
}

function mapHeadPoseLabel(status: HostHeadPoseStatus): string {
  switch (status) {
    case 'camera_aligned':
      return 'Camera aligned';
    case 'off_axis':
      return 'Off axis';
    case 'multiple_faces':
      return 'Multiple faces';
    case 'not_supported':
      return 'Not supported';
    case 'camera_off':
      return 'Camera off';
    case 'opted_out':
      return 'Opted out';
    case 'disabled_meeting':
      return 'Disabled by host';
    case 'disconnected':
      return 'Disconnected';
    case 'stale':
      return 'Expired';
    case 'unavailable':
    default:
      return 'Unavailable';
  }
}

function mapAudioStatusLabel(status: HostAudioParticipationStatus): string {
  switch (status) {
    case 'recent_activity':
      return 'Recent audio activity';
    case 'mic_on_quiet':
      return 'Mic on (no recent activity)';
    case 'mic_muted':
      return 'Muted (not disengagement)';
    case 'opted_out':
      return 'Opted out';
    case 'disconnected':
      return 'Disconnected';
    case 'stale':
      return 'Previous activity expired';
    case 'unavailable':
    default:
      return 'Unavailable';
  }
}

function mapSpeechStatusLabel(status: HostSpeechParticipationStatus): string {
  switch (status) {
    case 'recent_speech':
      return 'Recent Speech Activity';
    case 'no_recent_speech':
      return 'No Recent Speech Activity';
    case 'mic_muted':
      return 'Microphone Muted';
    case 'speech_unavailable':
      return 'Speech Signal Unavailable';
    case 'analysis_disabled':
    case 'opted_out':
      return 'Analysis Disabled';
    case 'disconnected':
    default:
      return 'Disconnected';
  }
}

function mapChatStatusLabel(status: HostChatParticipationStatus): string {
  switch (status) {
    case 'recent_chat':
      return 'Recent Chat Activity';
    case 'no_recent_chat':
      return 'No Recent Chat Activity';
    case 'chat_unavailable':
      return 'Chat Signal Unavailable';
    case 'opted_out':
      return 'Opted out';
    case 'disconnected':
    default:
      return 'Disconnected';
  }
}

function mapInteractionActionLabel(status: HostInteractionActionStatus): string {
  switch (status) {
    case 'hand_raised':
      return 'Hand Raised';
    case 'recent_reaction':
      return 'Recent Reaction';
    case 'recent_interaction':
      return 'Recent Voluntary Interaction';
    case 'no_recent_interaction':
      return 'No Recent Interaction';
    case 'interaction_unavailable':
      return 'Interaction Signal Unavailable';
    case 'opted_out':
      return 'Opted out';
    case 'disconnected':
    default:
      return 'Disconnected';
  }
}

export function buildHostParticipantEngagementCard(
  input: HostParticipantSignalInput,
): HostParticipantEngagementCard {
  const nowMs =
    typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const windows: SignalValidityWindows = {
    ...DEFAULT_VALIDITY_WINDOWS_MS,
    ...(input.windows ?? {}),
    speechActivityMs: input.windows?.speechActivityMs ?? DEFAULT_VALIDITY_WINDOWS_MS.speechActivityMs,
  };

  const connectionStatus: HostConnectionStatus = input.connectionStatus ?? 'connected';
  const disconnectedAt = connectionStatus === 'disconnected' ? (input.disconnectedAt ?? null) : null;

  // Immediate neutral boundary for disconnected participants: clear all live signals.
  if (connectionStatus === 'disconnected') {
    const meta = HOST_CLASSIFICATION_META.disconnected;
    const consentStatus: HostConsentStatus = !input.userConsentOptIn
      ? 'opted_out'
      : input.meetingAiEnabled
        ? 'opted_in'
        : 'disabled_meeting';
    const consentLabel = !input.userConsentOptIn
      ? 'Opted out'
      : input.meetingAiEnabled
        ? 'Opted in'
        : 'Disabled by host';
    return {
      socketId: input.socketId,
      userId: input.userId,
      username: input.username,
      displayName: input.displayName,
      role: input.role,
      joinedAt: input.joinedAt,
      connectionStatus: 'disconnected',
      disconnectedAt,
      consentStatus,
      consentLabel,
      cameraEnabled: false,
      micEnabled: false,
      screenShareEnabled: false,
      faceVisibility: {
        status: 'disconnected',
        label: 'Disconnected',
        confidence: null,
        confidenceType: null,
        lightingStatus: null,
        timestamp: null,
        isStale: false,
      },
      headPose: {
        status: 'disconnected',
        label: 'Disconnected',
        poseSupported: false,
        timestamp: null,
        isStale: false,
      },
      audioParticipation: {
        status: 'disconnected',
        label: 'Disconnected',
        timestamp: null,
        isStale: false,
      },
      speechParticipation: {
        status: 'disconnected',
        label: 'Disconnected',
        source: 'none',
        micMuted: true,
        speechObserved: false,
        isRecent: false,
        lastSpeechAt: null,
        validityWindowMs: windows.speechActivityMs,
        analysisAvailable: false,
        analysisEnabled: false,
      },
      chatInteraction: {
        status: 'disconnected',
        label: 'Disconnected',
        available: false,
        countInWindow: 0,
        lastAt: null,
        isRecent: false,
        validityWindowMs: windows.chatInteractionMs,
      },
      meetingActions: {
        status: 'disconnected',
        label: 'Disconnected',
        available: false,
        handRaised: false,
        handRaisedAt: null,
        reactionCountInWindow: 0,
        lastReactionAt: null,
        lastActionAt: null,
        isRecent: false,
      },
      signalAvailability: {
        visual: 'unavailable',
        audio: 'unavailable',
        speech: 'unavailable',
        chat: 'unavailable',
        meetingActions: 'unavailable',
        polls: 'not_implemented',
      },
      availableSignalCount: 0,
      totalTrackedChannels: 4,
      lastSignalUpdateAt: disconnectedAt,
      recentInteractions: [],
      classification: {
        status: 'disconnected',
        label: meta.label,
        description: meta.description,
        explanation: [
          'Participant disconnected from the active room. Transient live signals were cleared immediately.',
          'Disconnection is not treated as disengagement or inattentiveness.',
        ],
        availableCategories: [],
        observedSignals: [],
        unavailableSignals: ['visual', 'speech', 'chat', 'meetingActions'],
        limitations: ['Participant is offline; live signal capture is inactive.'],
      },
      basePhase43Indicator: null,
    };
  }

  // Immediate privacy boundary: if participant opted out, withhold ALL individual signals.
  if (!input.userConsentOptIn) {
    const meta = HOST_CLASSIFICATION_META.participant_opted_out;
    return {
      socketId: input.socketId,
      userId: input.userId,
      username: input.username,
      displayName: input.displayName,
      role: input.role,
      joinedAt: input.joinedAt,
      connectionStatus: 'connected',
      disconnectedAt: null,
      consentStatus: 'opted_out',
      consentLabel: 'Opted out',
      cameraEnabled: input.cameraEnabled,
      micEnabled: input.micEnabled,
      screenShareEnabled: input.screenShareEnabled,
      faceVisibility: {
        status: 'opted_out',
        label: 'Opted out',
        confidence: null,
        confidenceType: null,
        lightingStatus: null,
        timestamp: null,
        isStale: false,
      },
      headPose: {
        status: 'opted_out',
        label: 'Opted out',
        poseSupported: false,
        timestamp: null,
        isStale: false,
      },
      audioParticipation: {
        status: 'opted_out',
        label: 'Opted out',
        timestamp: null,
        isStale: false,
      },
      speechParticipation: {
        status: 'opted_out',
        label: 'Analysis Disabled',
        source: 'none',
        micMuted: !input.micEnabled,
        speechObserved: false,
        isRecent: false,
        lastSpeechAt: null,
        validityWindowMs: windows.speechActivityMs,
        analysisAvailable: false,
        analysisEnabled: false,
      },
      chatInteraction: {
        status: 'opted_out',
        label: 'Opted out',
        available: false,
        countInWindow: 0,
        lastAt: null,
        isRecent: false,
        validityWindowMs: windows.chatInteractionMs,
      },
      meetingActions: {
        status: 'opted_out',
        label: 'Opted out',
        available: false,
        handRaised: false,
        handRaisedAt: null,
        reactionCountInWindow: 0,
        lastReactionAt: null,
        lastActionAt: null,
        isRecent: false,
      },
      signalAvailability: {
        visual: 'disabled_consent',
        audio: 'disabled_consent',
        speech: 'disabled_consent',
        chat: 'disabled_consent',
        meetingActions: 'disabled_consent',
        polls: 'not_implemented',
      },
      availableSignalCount: 0,
      totalTrackedChannels: 4,
      lastSignalUpdateAt: null,
      recentInteractions: [],
      classification: {
        status: 'participant_opted_out',
        label: meta.label,
        description: meta.description,
        explanation: ['Participant account privacy setting opted out of engagement analytics.'],
        availableCategories: [],
        observedSignals: [],
        unavailableSignals: ['visual (opted out)', 'speech (opted out)', 'chat (opted out)', 'meetingActions (opted out)'],
        limitations: ['Participant opted out; individual signals are never analyzed or displayed.'],
      },
      basePhase43Indicator: null,
    };
  }

  // Reuse existing Phase 4.3 rule-based engine — zero duplicate evaluation logic!
  const visualTimestampMs = input.cameraEnabled ? (input.visual?.timestampMs ?? null) : null;
  const derivedFaceCount =
    input.visual?.faceStatus === 'multiple_faces'
      ? 2
      : input.visual?.faceStatus === 'no_face' || input.visual?.faceStatus === 'poor_lighting'
        ? 0
        : input.visual?.faceStatus === 'face_detected'
          ? 1
          : null;
  const derivedAlignment =
    input.visual?.headPoseStatus === 'camera_aligned' ||
    input.visual?.headPoseStatus === 'off_axis' ||
    input.visual?.headPoseStatus === 'multiple_faces'
      ? input.visual.headPoseStatus
      : null;

  const baseEval = evaluateEngagementIndicators({
    nowMs,
    meetingActive: true,
    meetingAiEnabled: input.meetingAiEnabled,
    userConsentOptIn: true,
    windows,
    visual: {
      cameraEnabled: input.cameraEnabled,
      monitoringActive: Boolean(visualTimestampMs),
      serviceAvailable:
        input.visual?.faceStatus === 'unavailable' ? false : visualTimestampMs ? true : null,
      timestampMs: visualTimestampMs,
      faceCount: derivedFaceCount,
      alignment: derivedAlignment,
      lightingStatus: input.visual?.lightingStatus ?? null,
    },
    audio: {
      micEnabled: input.micEnabled,
      permissionGranted: true,
      lastActivityMs: input.micEnabled ? (input.audio?.lastActivityMs ?? null) : null,
      currentlySpeaking: input.micEnabled && Boolean(input.audio?.currentlySpeaking),
    },
    chat: {
      available: input.chat?.available !== false,
      eventTimestampsMs: input.chat?.eventTimestampsMs ?? [],
    },
    meetingActions: {
      available: input.meetingActions?.available !== false,
      handRaised: Boolean(input.meetingActions?.handRaised),
      handRaisedAtMs: input.meetingActions?.handRaisedAtMs ?? null,
      recentHandEventMs: input.meetingActions?.recentHandEventMs ?? null,
      reactionTimestampsMs: input.meetingActions?.reactionTimestampsMs ?? [],
    },
    polls: input.polls ?? { implemented: false },
  });

  const findSignal = (cat: SignalCategory) => baseEval.signals.find((s) => s.category === cat);
  const visualSig = findSignal('visual_orientation');
  const audioSig = findSignal('audio_activity');
  const chatSig = findSignal('chat_interaction');
  const actionSig = findSignal('meeting_interaction');
  const pollSig = findSignal('poll_response');

  // Face visibility projection
  let faceStatus: HostFaceVisibilityStatus = 'unavailable';
  let faceConfidence: number | null = null;
  let faceConfidenceType: HostConfidenceType = null;
  let faceLighting: string | null = null;
  let faceIsStale = false;
  let faceTimestamp: string | null = visualSig?.timestamp ?? null;

  if (!input.meetingAiEnabled) {
    faceStatus = 'disabled_meeting';
    faceTimestamp = null;
  } else if (!input.cameraEnabled) {
    faceStatus = 'camera_off';
    faceTimestamp = null;
  } else if (visualSig?.availability === 'stale') {
    faceStatus = 'stale';
    faceIsStale = true;
  } else if (visualSig?.availability === 'available' && input.visual?.faceStatus) {
    faceStatus = input.visual.faceStatus;
    faceConfidence =
      typeof input.visual.confidence === 'number' && Number.isFinite(input.visual.confidence)
        ? Math.max(0, Math.min(1, input.visual.confidence))
        : null;
    faceConfidenceType = input.visual.confidenceType ?? null;
    faceLighting = input.visual.lightingStatus ?? null;
  } else {
    faceStatus = 'unavailable';
  }

  // Head pose projection (status label only — never raw angles or landmarks)
  let poseStatus: HostHeadPoseStatus = 'unavailable';
  let poseSupported = false;
  let poseIsStale = false;
  let poseTimestamp: string | null = visualSig?.timestamp ?? null;

  if (!input.meetingAiEnabled) {
    poseStatus = 'disabled_meeting';
    poseTimestamp = null;
  } else if (!input.cameraEnabled) {
    poseStatus = 'camera_off';
    poseTimestamp = null;
  } else if (visualSig?.availability === 'stale') {
    poseStatus = 'stale';
    poseIsStale = true;
  } else if (visualSig?.availability === 'available' && input.visual?.headPoseStatus) {
    poseStatus = input.visual.headPoseStatus;
    poseSupported =
      input.visual.headPoseStatus === 'camera_aligned' ||
      input.visual.headPoseStatus === 'off_axis' ||
      input.visual.headPoseStatus === 'multiple_faces';
  } else {
    poseStatus = 'unavailable';
  }

  // Audio RMS participation projection (zero speech content; mute is neutral)
  let audioStatus: HostAudioParticipationStatus = 'unavailable';
  let audioIsStale = false;
  if (!input.micEnabled) {
    audioStatus = 'mic_muted';
  } else if (audioSig?.availability === 'stale') {
    audioStatus = 'stale';
    audioIsStale = true;
  } else if (audioSig?.isRecentActivity) {
    audioStatus = 'recent_activity';
  } else if (audioSig?.availability === 'available') {
    audioStatus = 'mic_on_quiet';
  }

  // Phase 7.1 Speech Participation Signal (Silero VAD / verified speech pipeline only)
  // Unmuted mic alone NEVER counts as speech activity.
  const speechTimestampsMs = input.speech?.speechTimestampsMs ?? [];
  const latestSpeechMs = getLatestTimestamp(speechTimestampsMs);
  const recentSpeechCountInWindow = countInWindow(
    speechTimestampsMs,
    nowMs,
    windows.speechActivityMs,
  );
  const hasRecentSpeech = recentSpeechCountInWindow > 0;
  const speechAnalysisEnabled = input.speech?.analysisEnabled !== false;
  const speechAnalysisAvailable = input.speech?.analysisAvailable ?? null;

  let speechStatus: HostSpeechParticipationStatus;
  let speechAvailability: SignalAvailability;
  if (!speechAnalysisEnabled) {
    speechStatus = 'analysis_disabled';
    speechAvailability = 'disabled_consent';
  } else if (hasRecentSpeech) {
    speechStatus = 'recent_speech';
    speechAvailability = 'available';
  } else if (speechAnalysisAvailable === false) {
    speechStatus = 'speech_unavailable';
    speechAvailability = 'unavailable';
  } else if (!input.micEnabled) {
    speechStatus = 'mic_muted';
    speechAvailability = 'mic_muted';
  } else {
    speechStatus = 'no_recent_speech';
    speechAvailability = 'available';
  }

  const chatCountInWindow =
    typeof chatSig?.metadata?.countInWindow === 'number' ? chatSig.metadata.countInWindow : 0;
  const chatAvailable = input.chat?.available !== false;
  let chatStatus: HostChatParticipationStatus;
  if (!chatAvailable || chatSig?.availability === 'unavailable') {
    chatStatus = 'chat_unavailable';
  } else if (chatSig?.isRecentActivity) {
    chatStatus = 'recent_chat';
  } else {
    chatStatus = 'no_recent_chat';
  }

  const reactionCountInWindow =
    typeof actionSig?.metadata?.reactionCountInWindow === 'number'
      ? actionSig.metadata.reactionCountInWindow
      : 0;
  const latestReactionMs = getLatestTimestamp(input.meetingActions?.reactionTimestampsMs);
  const actionsAvailable = input.meetingActions?.available !== false;
  let actionStatus: HostInteractionActionStatus;
  if (!actionsAvailable || actionSig?.availability === 'unavailable') {
    actionStatus = 'interaction_unavailable';
  } else if (input.meetingActions?.handRaised) {
    actionStatus = 'hand_raised';
  } else if (reactionCountInWindow > 0) {
    actionStatus = 'recent_reaction';
  } else if (actionSig?.isRecentActivity) {
    actionStatus = 'recent_interaction';
  } else {
    actionStatus = 'no_recent_interaction';
  }

  // Last signal update across real live channels
  const candidateTimes = [
    visualSig?.timestamp,
    latestSpeechMs ? new Date(latestSpeechMs).toISOString() : null,
    audioSig?.timestamp,
    chatSig?.timestamp,
    actionSig?.timestamp,
  ]
    .filter((v): v is string => typeof v === 'string')
    .map((iso) => Date.parse(iso))
    .filter((ms) => Number.isFinite(ms));
  const lastSignalUpdateAt =
    candidateTimes.length > 0 ? new Date(Math.max(...candidateTimes)).toISOString() : null;

  // Transparent multimodal rule-based classification (Phase 7.1)
  const explanation: string[] = [];
  const availableCategories: string[] = [];
  const observedSignals: string[] = [];
  const unavailableSignals: string[] = [];
  const limitations: string[] = [
    'Observable signals never prove cognitive focus or comprehension.',
  ];

  const visualFaceVisible =
    visualSig?.availability === 'available' &&
    (faceStatus === 'face_detected' || faceStatus === 'multiple_faces');

  if (visualSig?.availability === 'available') {
    availableCategories.push('Visual');
    if (visualFaceVisible) {
      observedSignals.push(mapFaceStatusLabel(faceStatus));
    }
    if (poseSupported) {
      observedSignals.push(`Head pose: ${mapHeadPoseLabel(poseStatus)}`);
    } else if (poseStatus === 'not_supported') {
      limitations.push('Coarse head-pose orientation is unavailable on this browser.');
    }
  } else {
    unavailableSignals.push(`Visual (${mapFaceStatusLabel(faceStatus).toLowerCase()})`);
  }

  if (speechStatus === 'recent_speech') {
    availableCategories.push('Speech');
    observedSignals.push('Recent speech activity (Silero VAD)');
  } else if (speechStatus === 'no_recent_speech') {
    availableCategories.push('Speech');
  } else {
    unavailableSignals.push(`Speech (${mapSpeechStatusLabel(speechStatus).toLowerCase()})`);
  }

  if (chatAvailable) {
    availableCategories.push('Chat');
    if (chatSig?.isRecentActivity) {
      observedSignals.push(
        `${chatCountInWindow} recent chat message${chatCountInWindow === 1 ? '' : 's'}`,
      );
    }
  } else {
    unavailableSignals.push('Chat');
  }

  if (actionsAvailable) {
    availableCategories.push('Meeting Actions');
    if (input.meetingActions?.handRaised) {
      observedSignals.push('Hand currently raised');
    } else if (actionSig?.isRecentActivity && reactionCountInWindow === 0) {
      observedSignals.push('Recent raise-hand activity');
    }
    if (reactionCountInWindow > 0) {
      observedSignals.push(
        `${reactionCountInWindow} recent reaction${reactionCountInWindow === 1 ? '' : 's'}`,
      );
    }
  } else {
    unavailableSignals.push('Meeting Actions');
  }

  const speechObserved = speechStatus === 'recent_speech';
  const audioRmsObserved = Boolean(audioSig?.isRecentActivity);
  const chatObserved = Boolean(chatSig?.isRecentActivity);
  const actionObserved = Boolean(actionSig?.isRecentActivity);
  const speechOrAudioActive = speechObserved || audioRmsObserved;
  const voluntaryModalitiesCount =
    (speechOrAudioActive ? 1 : 0) + (chatObserved ? 1 : 0) + (actionObserved ? 1 : 0);

  const availableLiveCount = [
    visualSig?.availability === 'available',
    speechStatus === 'recent_speech' || speechStatus === 'no_recent_speech' || audioSig?.availability === 'available',
    chatSig?.availability === 'available',
    actionSig?.availability === 'available',
  ].filter(Boolean).length;

  let status: HostParticipantClassificationStatus;
  if (
    voluntaryModalitiesCount >= 2 ||
    (visualFaceVisible && voluntaryModalitiesCount >= 1)
  ) {
    status = 'multiple_signals_available';
    if (visualFaceVisible) {
      explanation.push(`Visual signal active (${mapFaceStatusLabel(faceStatus).toLowerCase()}).`);
    }
    if (speechObserved) {
      explanation.push('Recent speech activity was observed via VAD without storing spoken words.');
    } else if (audioRmsObserved) {
      explanation.push('Recent local audio amplitude activity was observed (no speech recorded).');
    }
    if (chatObserved) {
      explanation.push(
        `Recent voluntary chat activity was observed (${chatCountInWindow} message${chatCountInWindow === 1 ? '' : 's'}).`,
      );
    }
    if (actionObserved) {
      explanation.push(
        input.meetingActions?.handRaised
          ? 'Hand raise is active.'
          : reactionCountInWindow > 0
            ? `Recent reaction activity observed (${reactionCountInWindow}).`
            : 'Recent raise-hand activity observed.',
      );
    }
    explanation.push('Actual cognitive attention cannot be determined.');
  } else if (voluntaryModalitiesCount === 1) {
    status = 'interaction_observed';
    if (chatObserved) {
      explanation.push(
        `Recent voluntary chat activity was observed (${chatCountInWindow} message${chatCountInWindow === 1 ? '' : 's'} within window).`,
      );
    }
    if (speechObserved) {
      explanation.push('Recent speech activity was observed via VAD (zero transcript exposed).');
    } else if (audioRmsObserved) {
      explanation.push('Recent local audio activity was observed (no speech recorded).');
    }
    if (actionObserved) {
      if (input.meetingActions?.handRaised) {
        explanation.push('Hand is currently raised.');
      } else if (reactionCountInWindow > 0) {
        explanation.push(
          `${reactionCountInWindow} recent reaction${reactionCountInWindow === 1 ? '' : 's'} observed within window.`,
        );
      } else {
        explanation.push('Recent raise-hand interaction observed.');
      }
    }
    if (!visualFaceVisible) {
      explanation.push('Visual signals are unavailable.');
    }
    explanation.push('Visual orientation alone never overrides voluntary interaction. Actual attention cannot be determined.');
  } else if (visualFaceVisible) {
    status = 'visual_signals_available';
    explanation.push(`Visual signal active (${mapFaceStatusLabel(faceStatus).toLowerCase()}).`);
    if (speechStatus === 'no_recent_speech') {
      explanation.push('Microphone is unmuted with no recent speech detected — unmuted mic does not count as speech.');
    } else if (!input.micEnabled) {
      explanation.push('Microphone is muted — not treated as disengagement.');
    }
    explanation.push('No recent voluntary chat, reaction, or speech events logged. Quiet participation is valid.');
  } else if (
    !input.cameraEnabled ||
    faceStatus === 'camera_off' ||
    faceStatus === 'disabled_meeting' ||
    faceStatus === 'unavailable'
  ) {
    const hasLiveNonVisualChannel =
      input.micEnabled && (speechStatus === 'no_recent_speech' || audioSig?.availability === 'available');
    if (hasLiveNonVisualChannel) {
      status = 'visual_signals_unavailable';
      explanation.push(
        faceStatus === 'disabled_meeting'
          ? 'Visual analytics disabled in host meeting settings.'
          : faceStatus === 'unavailable'
            ? 'Camera visual signal is currently unavailable.'
            : 'Camera is off — visual signals are unavailable (not treated as disengagement).',
      );
      explanation.push('Microphone is unmuted with no recent speech activity. Silence is valid.');
    } else {
      status = 'insufficient_data';
      explanation.push('Insufficient observable signals are available.');
      if (!input.cameraEnabled) {
        explanation.push('Camera is off — visual signals are unavailable.');
      } else if (faceStatus === 'unavailable') {
        explanation.push('Face detection service signal is currently unavailable.');
      }
      if (!input.micEnabled) {
        explanation.push('Microphone is muted — not treated as disengagement.');
      }
      if (speechStatus === 'speech_unavailable') {
        explanation.push('Speech analysis signal is currently unavailable.');
      } else if (speechStatus === 'analysis_disabled') {
        explanation.push('Speech analysis is disabled by participant or meeting settings.');
      }
      explanation.push('This is not treated as disengagement or inattentiveness.');
    }
  } else if (visualSig?.availability === 'available' || availableLiveCount >= 1) {
    status = 'limited_signals';
    if (faceStatus === 'no_face') {
      explanation.push('Camera is on, but no face is currently framed — may indicate note-taking or lighting limits.');
    } else if (faceStatus === 'poor_lighting') {
      explanation.push('Lighting conditions are limiting visual face visibility.');
    } else if (faceStatus === 'stale') {
      explanation.push('Last visual check expired beyond validity window.');
    } else {
      explanation.push('Only limited signal channels are currently reporting.');
    }
    if (!input.micEnabled) {
      explanation.push('Microphone is muted — not treated as inattentiveness.');
    }
  } else {
    status = 'insufficient_data';
    explanation.push('Insufficient observable signals are available. This is not treated as disengagement or inattentiveness.');
  }

  const meta = HOST_CLASSIFICATION_META[status];
  return {
    socketId: input.socketId,
    userId: input.userId,
    username: input.username,
    displayName: input.displayName,
    role: input.role,
    joinedAt: input.joinedAt,
    connectionStatus: 'connected',
    disconnectedAt: null,
    consentStatus: input.meetingAiEnabled ? 'opted_in' : 'disabled_meeting',
    consentLabel: input.meetingAiEnabled ? 'Opted in' : 'Disabled by host',
    cameraEnabled: input.cameraEnabled,
    micEnabled: input.micEnabled,
    screenShareEnabled: input.screenShareEnabled,
    faceVisibility: {
      status: faceStatus,
      label: mapFaceStatusLabel(faceStatus),
      confidence: faceConfidence,
      confidenceType: faceConfidenceType,
      lightingStatus: faceLighting,
      timestamp: faceTimestamp,
      isStale: faceIsStale,
    },
    headPose: {
      status: poseStatus,
      label: mapHeadPoseLabel(poseStatus),
      poseSupported,
      timestamp: poseTimestamp,
      isStale: poseIsStale,
    },
    audioParticipation: {
      status: audioStatus,
      label: mapAudioStatusLabel(audioStatus),
      timestamp: audioSig?.timestamp ?? null,
      isStale: audioIsStale,
    },
    speechParticipation: {
      status: speechStatus,
      label: mapSpeechStatusLabel(speechStatus),
      source: hasRecentSpeech ? (input.speech?.lastSource ?? 'silero_vad') : 'none',
      micMuted: !input.micEnabled,
      speechObserved: hasRecentSpeech,
      isRecent: hasRecentSpeech,
      lastSpeechAt: toIsoOrNull(latestSpeechMs),
      validityWindowMs: windows.speechActivityMs,
      analysisAvailable: speechAnalysisAvailable,
      analysisEnabled: speechAnalysisEnabled,
    },
    chatInteraction: {
      status: chatStatus,
      label: mapChatStatusLabel(chatStatus),
      available: chatAvailable && (chatSig?.availability === 'available' || chatSig?.availability === 'stale'),
      countInWindow: chatCountInWindow,
      lastAt: chatSig?.timestamp ?? null,
      isRecent: Boolean(chatSig?.isRecentActivity),
      validityWindowMs: windows.chatInteractionMs,
    },
    meetingActions: {
      status: actionStatus,
      label: mapInteractionActionLabel(actionStatus),
      available: actionsAvailable && (actionSig?.availability === 'available' || actionSig?.availability === 'stale'),
      handRaised: Boolean(input.meetingActions?.handRaised),
      handRaisedAt: toIsoOrNull(input.meetingActions?.handRaisedAtMs),
      reactionCountInWindow: reactionCountInWindow,
      lastReactionAt: toIsoOrNull(latestReactionMs),
      lastActionAt: actionSig?.timestamp ?? null,
      isRecent: Boolean(actionSig?.isRecentActivity),
    },
    signalAvailability: {
      visual: visualSig?.availability ?? 'unavailable',
      audio: audioSig?.availability ?? 'unavailable',
      speech: speechAvailability,
      chat: chatSig?.availability ?? 'unavailable',
      meetingActions: actionSig?.availability ?? 'unavailable',
      polls: pollSig?.availability ?? 'not_implemented',
    },
    availableSignalCount: availableLiveCount,
    totalTrackedChannels: 4,
    lastSignalUpdateAt,
    recentInteractions: baseEval.recentInteractions,
    classification: {
      status,
      label: meta.label,
      description: meta.description,
      explanation,
      availableCategories,
      observedSignals,
      unavailableSignals,
      limitations,
    },
    basePhase43Indicator: baseEval.indicator,
  };
}

interface HostGraphCategorySpec {
  status: HostGraphCategoryKey;
  shortLabel: string;
  isBehavioral: boolean;
  color: string;
}

export const HOST_GRAPH_CATEGORY_SPECS: HostGraphCategorySpec[] = [
  {
    status: 'multiple_signals_available',
    shortLabel: 'Multiple Signals',
    isBehavioral: true,
    color: '#064E3B',
  },
  {
    status: 'interaction_observed',
    shortLabel: 'Participation',
    isBehavioral: true,
    color: '#059669',
  },
  {
    status: 'visual_signals_available',
    shortLabel: 'Visual Available',
    isBehavioral: true,
    color: '#0D9488',
  },
  {
    status: 'limited_signals',
    shortLabel: 'Limited Signals',
    isBehavioral: true,
    color: '#64748B',
  },
  {
    status: 'insufficient_data',
    shortLabel: 'Insufficient Data',
    isBehavioral: true,
    color: '#94A3B8',
  },
  {
    status: 'visual_signals_unavailable',
    shortLabel: 'Visual Unavailable',
    isBehavioral: true,
    color: '#D97706',
  },
  {
    status: 'participant_opted_out',
    shortLabel: 'Opted Out',
    isBehavioral: false,
    color: '#CBD5E1',
  },
  {
    status: 'disconnected',
    shortLabel: 'Disconnected',
    isBehavioral: false,
    color: '#6B7280',
  },
];

function computeMutuallyExclusivePercentages(counts: number[], denominator: number): number[] {
  if (denominator <= 0) {
    return counts.map(() => 0);
  }
  const exactTenths = counts.map((count) => (Math.max(0, count) / denominator) * 1000);
  const floored = exactTenths.map((v) => Math.floor(v));
  const totalAssigned = floored.reduce((acc, v) => acc + v, 0);
  const expectedTotalTenths = Math.round(
    (counts.reduce((acc, v) => acc + Math.max(0, v), 0) / denominator) * 1000,
  );
  let remainder = expectedTotalTenths - totalAssigned;

  if (remainder > 0) {
    const order = exactTenths
      .map((val, idx) => ({ idx, frac: val - floored[idx], count: counts[idx] }))
      .filter((item) => item.count > 0)
      .sort((a, b) => b.frac - a.frac || a.idx - b.idx);
    for (let i = 0; i < order.length && remainder > 0; i += 1) {
      floored[order[i].idx] += 1;
      remainder -= 1;
    }
  }

  return floored.map((tenths) => tenths / 10);
}

export function buildHostCategoryDistribution(
  cards: HostParticipantEngagementCard[],
  cohortMet: boolean,
  minCohortRequired: number,
): HostCategoryDistribution {
  const countsMap = new Map<HostGraphCategoryKey, number>();
  for (const spec of HOST_GRAPH_CATEGORY_SPECS) {
    countsMap.set(spec.status, 0);
  }
  for (const card of cards) {
    const current = countsMap.get(card.classification.status) ?? 0;
    countsMap.set(card.classification.status, current + 1);
  }

  const totalParticipants = cards.length;
  const connectedCards = cards.filter((c) => c.connectionStatus !== 'disconnected');
  const connectedParticipants = connectedCards.length;
  const disconnectedParticipants = totalParticipants - connectedParticipants;
  const optedOutParticipants = connectedCards.filter((c) => c.consentStatus === 'opted_out').length;
  const optedInParticipants = connectedParticipants - optedOutParticipants;
  const visualAvailableCount = countsMap.get('visual_signals_available') ?? 0;

  // Always include the 7 primary participation categories; include visual_signals_available whenever
  // opted-in participants currently classify there under cohort-unlocked view so totals never drop anyone.
  const activeSpecs = HOST_GRAPH_CATEGORY_SPECS.filter(
    (spec) => spec.status !== 'visual_signals_available' || (cohortMet && visualAvailableCount > 0),
  );

  if (totalParticipants === 0) {
    return {
      available: false,
      cohortMet: false,
      minCohortRequired,
      totalParticipants: 0,
      connectedParticipants: 0,
      optedInParticipants: 0,
      optedOutParticipants: 0,
      disconnectedParticipants: 0,
      gatedOptedInCount: 0,
      categories: activeSpecs.map((spec) => ({
        status: spec.status,
        label: HOST_CLASSIFICATION_META[spec.status].label,
        shortLabel: spec.shortLabel,
        description: HOST_CLASSIFICATION_META[spec.status].description,
        count: 0,
        percentage: 0,
        gated: false,
        isBehavioral: spec.isBehavioral,
        color: spec.color,
      })),
      note: 'No participants in this meeting yet. Live category distribution will appear once participants join.',
      privacy: {
        aggregateOnly: true,
        mutuallyExclusive: true,
        cognitiveAttentionClaimed: false,
        rawMediaOrTextExposed: false,
      },
    };
  }

  if (!cohortMet) {
    const nonBehavioralStatuses: HostGraphCategoryKey[] = ['participant_opted_out', 'disconnected'];
    const nonBehavioralCounts = nonBehavioralStatuses.map((s) => countsMap.get(s) ?? 0);
    const nonBehavioralPercentages = computeMutuallyExclusivePercentages(
      nonBehavioralCounts,
      totalParticipants,
    );

    const categories: HostCategoryDistributionSegment[] = activeSpecs.map((spec) => {
      if (spec.isBehavioral) {
        return {
          status: spec.status,
          label: HOST_CLASSIFICATION_META[spec.status].label,
          shortLabel: spec.shortLabel,
          description: HOST_CLASSIFICATION_META[spec.status].description,
          count: null,
          percentage: null,
          gated: true,
          isBehavioral: true,
          color: spec.color,
        };
      }
      const nbIdx = nonBehavioralStatuses.indexOf(spec.status);
      return {
        status: spec.status,
        label: HOST_CLASSIFICATION_META[spec.status].label,
        shortLabel: spec.shortLabel,
        description: HOST_CLASSIFICATION_META[spec.status].description,
        count: nbIdx >= 0 ? nonBehavioralCounts[nbIdx] : 0,
        percentage: nbIdx >= 0 ? nonBehavioralPercentages[nbIdx] : 0,
        gated: false,
        isBehavioral: false,
        color: spec.color,
      };
    });

    return {
      available: true,
      cohortMet: false,
      minCohortRequired,
      totalParticipants,
      connectedParticipants,
      optedInParticipants,
      optedOutParticipants,
      disconnectedParticipants,
      gatedOptedInCount: optedInParticipants,
      categories,
      note: `Aggregate behavioral distribution requires at least ${minCohortRequired} connected opted-in participants (currently ${optedInParticipants}/${minCohortRequired}).`,
      privacy: {
        aggregateOnly: true,
        mutuallyExclusive: true,
        cognitiveAttentionClaimed: false,
        rawMediaOrTextExposed: false,
      },
    };
  }

  const orderedCounts = activeSpecs.map((spec) => countsMap.get(spec.status) ?? 0);
  const orderedPercentages = computeMutuallyExclusivePercentages(orderedCounts, totalParticipants);

  return {
    available: true,
    cohortMet: true,
    minCohortRequired,
    totalParticipants,
    connectedParticipants,
    optedInParticipants,
    optedOutParticipants,
    disconnectedParticipants,
    gatedOptedInCount: 0,
    categories: activeSpecs.map((spec, idx) => ({
      status: spec.status,
      label: HOST_CLASSIFICATION_META[spec.status].label,
      shortLabel: spec.shortLabel,
      description: HOST_CLASSIFICATION_META[spec.status].description,
      count: orderedCounts[idx],
      percentage: orderedPercentages[idx],
      gated: false,
      isBehavioral: spec.isBehavioral,
      color: spec.color,
    })),
    note: `Showing mutually exclusive observable participation categories across ${totalParticipants} participant${totalParticipants === 1 ? '' : 's'}.`,
    privacy: {
      aggregateOnly: true,
      mutuallyExclusive: true,
      cognitiveAttentionClaimed: false,
      rawMediaOrTextExposed: false,
    },
  };
}

export function buildHostRoomOverview(
  cards: HostParticipantEngagementCard[],
  aggregate: {
    aggregateAvailable: boolean;
    optedInParticipantsCount: number;
    minCohortRequired: number;
    recentChatParticipantsCount: number | null;
    recentSpeechParticipantsCount?: number | null;
    activeHandsCount: number | null;
    recentReactionParticipantsCount: number | null;
    note: string;
  },
  meetingAiEnabled: boolean,
): HostRoomOverview {
  const total = cards.length;
  const connectedCards = cards.filter((c) => c.connectionStatus !== 'disconnected');
  const connectedCount = connectedCards.length;
  const disconnectedCount = total - connectedCount;
  const optedOut = connectedCards.filter((c) => c.consentStatus === 'opted_out').length;
  const optedIn = connectedCount - optedOut;
  const visualAvailable = connectedCards.filter(
    (c) => c.consentStatus === 'opted_in' && c.signalAvailability.visual === 'available',
  ).length;
  const multipleSignalsCount = connectedCards.filter(
    (c) => c.classification.status === 'multiple_signals_available',
  ).length;
  const limitedSignals = connectedCards.filter(
    (c) =>
      c.classification.status === 'limited_signals' ||
      c.classification.status === 'visual_signals_unavailable',
  ).length;
  const visualUnavailable = connectedCards.filter(
    (c) => c.consentStatus !== 'opted_out' && c.signalAvailability.visual !== 'available',
  ).length;
  const insufficientData = connectedCards.filter(
    (c) => c.classification.status === 'insufficient_data',
  ).length;

  // Respect existing k >= minCohortRequired privacy gate for voluntary interaction aggregate counts
  const cohortMet = aggregate.aggregateAvailable && optedIn >= aggregate.minCohortRequired;
  const recentSpeechCount = cohortMet
    ? connectedCards.filter((c) => c.speechParticipation.isRecent).length
    : null;
  const recentChatCount = cohortMet
    ? connectedCards.filter((c) => c.chatInteraction.isRecent).length
    : null;
  const recentVoluntary = cohortMet
    ? connectedCards.filter(
        (c) =>
          c.classification.status === 'interaction_observed' ||
          c.speechParticipation.isRecent ||
          c.chatInteraction.isRecent ||
          c.meetingActions.isRecent,
      ).length
    : null;

  let overallLabel: string;
  let overallNote: string;
  if (total === 0) {
    overallLabel = 'No active participants';
    overallNote = 'Participant signals will appear once someone joins the meeting room.';
  } else if (connectedCount === 0 && disconnectedCount > 0) {
    overallLabel = 'No connected participants';
    overallNote =
      'Previously joined participants are currently disconnected. Live signals were cleared on disconnect.';
  } else if (!meetingAiEnabled) {
    overallLabel = 'Visual analytics disabled';
    overallNote =
      'Visual orientation checks are turned off in host meeting settings. Voluntary speech, chat, and room interactions remain observable for opted-in participants.';
  } else if (optedIn === 0) {
    overallLabel = 'All participants opted out';
    overallNote = 'No individual engagement signals are collected or displayed.';
  } else if (visualAvailable === optedIn && optedIn > 0) {
    overallLabel = 'Broad availability';
    overallNote = 'Visual, speech, chat, and interaction signal channels are reporting across opted-in participants.';
  } else if (visualAvailable > 0 || optedIn - insufficientData > 0) {
    overallLabel = 'Partial availability';
    overallNote =
      'Some opted-in participants have cameras off, muted mics, or paused local checks. Missing signals are neutral.';
  } else {
    overallLabel = 'Limited availability';
    overallNote = 'Limited live signals are currently reporting. Quiet participation is valid.';
  }

  const categoryDistribution = buildHostCategoryDistribution(
    cards,
    cohortMet,
    aggregate.minCohortRequired,
  );

  return {
    totalParticipants: total,
    connectedParticipants: connectedCount,
    disconnectedParticipants: disconnectedCount,
    totalActiveParticipants: connectedCount,
    optedInParticipants: optedIn,
    optedOutParticipants: optedOut,
    visualSignalsAvailableCount: visualAvailable,
    recentSpeechCount,
    recentChatCount,
    recentVoluntaryInteractionsCount: recentVoluntary,
    multipleSignalsObservedCount: multipleSignalsCount,
    limitedSignalAvailabilityCount: limitedSignals,
    visualUnavailableCount: visualUnavailable,
    insufficientDataCount: insufficientData,
    overallSignalAvailabilityLabel: overallLabel,
    overallSignalAvailabilityNote: overallNote,
    aggregatePrivacyGate: {
      cohortMet,
      minCohortRequired: aggregate.minCohortRequired,
      optedInCount: aggregate.optedInParticipantsCount,
      note: aggregate.note,
    },
    recentChatParticipantsCount: cohortMet ? aggregate.recentChatParticipantsCount : null,
    recentSpeechParticipantsCount: cohortMet
      ? (aggregate.recentSpeechParticipantsCount ?? recentSpeechCount)
      : null,
    activeHandsCount: cohortMet ? aggregate.activeHandsCount : null,
    recentReactionParticipantsCount: cohortMet ? aggregate.recentReactionParticipantsCount : null,
    categoryDistribution,
  };
}

