/**
 * Ephemeral, strictly in-memory store for voluntary meeting interaction timestamps.
 *
 * Privacy safeguards:
 * - Zero raw video frames, facial landmarks, audio buffers, or chat message text.
 * - Bounded sliding window (10 min TTL, max 50 timestamps per category per user).
 * - Cleared immediately when a meeting ends via clearMeetingEngagement(meetingCode).
 * - Individual events are served only to the owning participant.
 * - Host aggregate endpoints require k >= 3 opted-in participants and return counts only.
 */

export type RecordedInteractionKind =
  | 'chat'
  | 'hand_raise'
  | 'hand_lower'
  | 'reaction'
  | 'poll_response';

export type TransientFaceStatus =
  | 'face_detected'
  | 'multiple_faces'
  | 'no_face'
  | 'poor_lighting'
  | 'unavailable'
  | null;

export type TransientHeadPoseStatus =
  | 'camera_aligned'
  | 'off_axis'
  | 'multiple_faces'
  | 'not_supported'
  | 'unavailable'
  | null;

export type TransientConfidenceType = 'model' | 'heuristic' | 'geometric_fit' | null;

export type SpeechSignalSource = 'silero_vad' | 'audio_rms' | null;

interface UserInteractionBuckets {
  chat: number[];
  handRaise: number[];
  handLower: number[];
  reaction: number[];
  pollResponse: number[];
  speech: number[];
  handCurrentlyRaised: boolean;
  handRaisedAtMs: number | null;
  optInForAggregate: boolean;
  lastUpdatedMs: number;
  // Strictly ephemeral, consent-gated status enums (zero raw frames/landmarks/angles/audio/transcripts)
  visualStatus: TransientFaceStatus;
  headPoseStatus: TransientHeadPoseStatus;
  visualConfidence: number | null;
  visualConfidenceType: TransientConfidenceType;
  lightingStatus: string | null;
  visualUpdatedMs: number | null;
  audioActivityMs: number | null;
  audioSpeaking: boolean;
  speechLastSource: SpeechSignalSource;
  speechAnalysisAvailable: boolean | null;
  speechAnalysisEnabled: boolean | null;
}

export interface DisconnectedParticipantRecord {
  userId: string;
  username: string;
  displayName: string;
  role: 'host' | 'participant';
  joinedAt: string;
  disconnectedAt: string;
  disconnectedAtMs: number;
}

const RETENTION_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_EVENTS_PER_BUCKET = 50;
export const MIN_AGGREGATE_COHORT = 3;

const storeByMeeting = new Map<string, Map<string, UserInteractionBuckets>>();
const disconnectedByMeeting = new Map<string, Map<string, DisconnectedParticipantRecord>>();

function normalizeCode(code: string): string {
  return code.trim().toLowerCase();
}

function pruneTimestamps(arr: number[], cutoff: number): number[] {
  const kept = arr.filter((ts) => ts >= cutoff);
  if (kept.length > MAX_EVENTS_PER_BUCKET) {
    return kept.slice(kept.length - MAX_EVENTS_PER_BUCKET);
  }
  return kept;
}

function wipeLiveSignals(buckets: UserInteractionBuckets): void {
  buckets.visualStatus = null;
  buckets.headPoseStatus = null;
  buckets.visualConfidence = null;
  buckets.visualConfidenceType = null;
  buckets.lightingStatus = null;
  buckets.visualUpdatedMs = null;
  buckets.audioActivityMs = null;
  buckets.audioSpeaking = false;
  buckets.speech = [];
  buckets.speechLastSource = null;
  buckets.speechAnalysisAvailable = null;
  buckets.speechAnalysisEnabled = null;
}

function getOrCreateUserBuckets(meetingCode: string, userId: string, nowMs: number): UserInteractionBuckets {
  const code = normalizeCode(meetingCode);
  let roomMap = storeByMeeting.get(code);
  if (!roomMap) {
    roomMap = new Map<string, UserInteractionBuckets>();
    storeByMeeting.set(code, roomMap);
  }
  let buckets = roomMap.get(userId);
  if (!buckets) {
    buckets = {
      chat: [],
      handRaise: [],
      handLower: [],
      reaction: [],
      pollResponse: [],
      speech: [],
      handCurrentlyRaised: false,
      handRaisedAtMs: null,
      optInForAggregate: true,
      lastUpdatedMs: nowMs,
      visualStatus: null,
      headPoseStatus: null,
      visualConfidence: null,
      visualConfidenceType: null,
      lightingStatus: null,
      visualUpdatedMs: null,
      audioActivityMs: null,
      audioSpeaking: false,
      speechLastSource: null,
      speechAnalysisAvailable: null,
      speechAnalysisEnabled: null,
    };
    roomMap.set(userId, buckets);
  }
  const cutoff = nowMs - RETENTION_TTL_MS;
  buckets.chat = pruneTimestamps(buckets.chat, cutoff);
  buckets.handRaise = pruneTimestamps(buckets.handRaise, cutoff);
  buckets.handLower = pruneTimestamps(buckets.handLower, cutoff);
  buckets.reaction = pruneTimestamps(buckets.reaction, cutoff);
  buckets.pollResponse = pruneTimestamps(buckets.pollResponse, cutoff);
  buckets.speech = pruneTimestamps(buckets.speech, cutoff);
  buckets.lastUpdatedMs = nowMs;
  return buckets;
}

export function syncParticipantConsent(
  meetingCode: string,
  userId: string,
  optIn: boolean,
  nowMs = Date.now(),
): void {
  if (!meetingCode || !userId) return;
  const buckets = getOrCreateUserBuckets(meetingCode, userId, nowMs);
  buckets.optInForAggregate = optIn;
  if (!optIn) {
    wipeLiveSignals(buckets);
  }
}

export function recordTransientClientSignal(
  meetingCode: string,
  userId: string,
  payload: {
    optIn: boolean;
    visual?: {
      faceStatus: TransientFaceStatus;
      headPoseStatus: TransientHeadPoseStatus;
      confidence: number | null;
      confidenceType: TransientConfidenceType;
      lightingStatus: string | null;
      timestampMs: number | null;
    } | null;
    audio?: {
      active: boolean;
      speaking: boolean;
      timestampMs: number | null;
    } | null;
  },
  nowMs = Date.now(),
): void {
  if (!meetingCode || !userId) return;
  const buckets = getOrCreateUserBuckets(meetingCode, userId, nowMs);
  buckets.optInForAggregate = payload.optIn;
  if (!payload.optIn) {
    wipeLiveSignals(buckets);
    return;
  }

  if (payload.visual === null) {
    buckets.visualStatus = null;
    buckets.headPoseStatus = null;
    buckets.visualConfidence = null;
    buckets.visualConfidenceType = null;
    buckets.lightingStatus = null;
    buckets.visualUpdatedMs = null;
  } else if (payload.visual) {
    buckets.visualStatus = payload.visual.faceStatus;
    buckets.headPoseStatus = payload.visual.headPoseStatus;
    buckets.visualConfidence =
      typeof payload.visual.confidence === 'number' && Number.isFinite(payload.visual.confidence)
        ? Math.max(0, Math.min(1, payload.visual.confidence))
        : null;
    buckets.visualConfidenceType = payload.visual.confidenceType;
    buckets.lightingStatus = payload.visual.lightingStatus;
    buckets.visualUpdatedMs =
      typeof payload.visual.timestampMs === 'number' && Number.isFinite(payload.visual.timestampMs)
        ? payload.visual.timestampMs
        : nowMs;
  }

  if (payload.audio === null) {
    buckets.audioActivityMs = null;
    buckets.audioSpeaking = false;
  } else if (payload.audio) {
    buckets.audioSpeaking = Boolean(payload.audio.speaking);
    if (payload.audio.active || payload.audio.speaking) {
      buckets.audioActivityMs =
        typeof payload.audio.timestampMs === 'number' && Number.isFinite(payload.audio.timestampMs)
          ? payload.audio.timestampMs
          : nowMs;
    }
  }
}

export function clearParticipantVisualSignal(meetingCode: string, userId: string): void {
  const buckets = storeByMeeting.get(normalizeCode(meetingCode))?.get(userId);
  if (!buckets) return;
  buckets.visualStatus = null;
  buckets.headPoseStatus = null;
  buckets.visualConfidence = null;
  buckets.visualConfidenceType = null;
  buckets.lightingStatus = null;
  buckets.visualUpdatedMs = null;
}

export function recordSpeechActivitySignal(
  meetingCode: string,
  userId: string,
  payload: {
    optIn: boolean;
    speechDetected?: boolean;
    analysisAvailable?: boolean | null;
    analysisEnabled?: boolean | null;
    source?: SpeechSignalSource;
  },
  nowMs = Date.now(),
): void {
  if (!meetingCode || !userId) return;
  const buckets = getOrCreateUserBuckets(meetingCode, userId, nowMs);
  buckets.optInForAggregate = payload.optIn;
  if (!payload.optIn) {
    wipeLiveSignals(buckets);
    return;
  }
  if (payload.analysisAvailable !== undefined) {
    buckets.speechAnalysisAvailable = payload.analysisAvailable;
  }
  if (payload.analysisEnabled !== undefined) {
    buckets.speechAnalysisEnabled = payload.analysisEnabled;
  }
  if (payload.speechDetected) {
    buckets.speech.push(nowMs);
    if (payload.source !== undefined) {
      buckets.speechLastSource = payload.source;
    } else if (!buckets.speechLastSource) {
      buckets.speechLastSource = 'silero_vad';
    }
  } else if (payload.source !== undefined && !buckets.speechLastSource) {
    buckets.speechLastSource = payload.source;
  }
}

export function clearParticipantAudioSignal(meetingCode: string, userId: string): void {
  const buckets = storeByMeeting.get(normalizeCode(meetingCode))?.get(userId);
  if (!buckets) return;
  buckets.audioActivityMs = null;
  buckets.audioSpeaking = false;
}

export function clearParticipantLiveSignals(meetingCode: string, userId: string): void {
  const buckets = storeByMeeting.get(normalizeCode(meetingCode))?.get(userId);
  if (!buckets) return;
  wipeLiveSignals(buckets);
}

export function recordInteractionEvent(
  meetingCode: string,
  userId: string,
  kind: RecordedInteractionKind,
  options?: { optInForAggregate?: boolean; timestampMs?: number },
): void {
  if (!meetingCode || !userId) return;
  const nowMs = options?.timestampMs ?? Date.now();
  const buckets = getOrCreateUserBuckets(meetingCode, userId, nowMs);

  if (typeof options?.optInForAggregate === 'boolean') {
    buckets.optInForAggregate = options.optInForAggregate;
    if (!options.optInForAggregate) {
      wipeLiveSignals(buckets);
    }
  }

  switch (kind) {
    case 'chat':
      buckets.chat.push(nowMs);
      break;
    case 'hand_raise':
      buckets.handRaise.push(nowMs);
      buckets.handCurrentlyRaised = true;
      buckets.handRaisedAtMs = nowMs;
      break;
    case 'hand_lower':
      buckets.handLower.push(nowMs);
      buckets.handCurrentlyRaised = false;
      buckets.handRaisedAtMs = null;
      break;
    case 'reaction':
      buckets.reaction.push(nowMs);
      break;
    case 'poll_response':
      buckets.pollResponse.push(nowMs);
      break;
  }
}

export function getParticipantInteractionSnapshot(
  meetingCode: string,
  userId: string,
  nowMs = Date.now(),
): {
  chatTimestampsMs: number[];
  reactionTimestampsMs: number[];
  pollResponseTimestampsMs: number[];
  handRaised: boolean;
  handRaisedAtMs: number | null;
  recentHandEventMs: number | null;
} {
  const code = normalizeCode(meetingCode);
  const buckets = storeByMeeting.get(code)?.get(userId);
  if (!buckets) {
    return {
      chatTimestampsMs: [],
      reactionTimestampsMs: [],
      pollResponseTimestampsMs: [],
      handRaised: false,
      handRaisedAtMs: null,
      recentHandEventMs: null,
    };
  }
  const cutoff = nowMs - RETENTION_TTL_MS;
  buckets.chat = pruneTimestamps(buckets.chat, cutoff);
  buckets.handRaise = pruneTimestamps(buckets.handRaise, cutoff);
  buckets.handLower = pruneTimestamps(buckets.handLower, cutoff);
  buckets.reaction = pruneTimestamps(buckets.reaction, cutoff);
  buckets.pollResponse = pruneTimestamps(buckets.pollResponse, cutoff);

  const lastRaise = buckets.handRaise.length ? buckets.handRaise[buckets.handRaise.length - 1] : 0;
  const lastLower = buckets.handLower.length ? buckets.handLower[buckets.handLower.length - 1] : 0;
  const recentHandEventMs = Math.max(lastRaise, lastLower) || null;

  return {
    chatTimestampsMs: [...buckets.chat],
    reactionTimestampsMs: [...buckets.reaction],
    pollResponseTimestampsMs: [...buckets.pollResponse],
    handRaised: buckets.handCurrentlyRaised,
    handRaisedAtMs: buckets.handRaisedAtMs,
    recentHandEventMs,
  };
}

export function getUserSignalStateSnapshot(
  meetingCode: string,
  userId: string,
  nowMs = Date.now(),
): {
  optInForAggregate: boolean;
  visual: {
    faceStatus: TransientFaceStatus;
    headPoseStatus: TransientHeadPoseStatus;
    confidence: number | null;
    confidenceType: TransientConfidenceType;
    lightingStatus: string | null;
    timestampMs: number | null;
  };
  audio: {
    lastActivityMs: number | null;
    currentlySpeaking: boolean;
  };
  speech: {
    speechTimestampsMs: number[];
    lastSource: SpeechSignalSource;
    analysisAvailable: boolean | null;
    analysisEnabled: boolean | null;
  };
  interactions: {
    chatTimestampsMs: number[];
    reactionTimestampsMs: number[];
    pollResponseTimestampsMs: number[];
    handRaised: boolean;
    handRaisedAtMs: number | null;
    recentHandEventMs: number | null;
  };
} {
  const code = normalizeCode(meetingCode);
  const buckets = storeByMeeting.get(code)?.get(userId);
  const interactions = getParticipantInteractionSnapshot(code, userId, nowMs);
  if (!buckets) {
    return {
      optInForAggregate: true,
      visual: {
        faceStatus: null,
        headPoseStatus: null,
        confidence: null,
        confidenceType: null,
        lightingStatus: null,
        timestampMs: null,
      },
      audio: { lastActivityMs: null, currentlySpeaking: false },
      speech: {
        speechTimestampsMs: [],
        lastSource: null,
        analysisAvailable: null,
        analysisEnabled: null,
      },
      interactions,
    };
  }
  if (!buckets.optInForAggregate) {
    return {
      optInForAggregate: false,
      visual: {
        faceStatus: null,
        headPoseStatus: null,
        confidence: null,
        confidenceType: null,
        lightingStatus: null,
        timestampMs: null,
      },
      audio: { lastActivityMs: null, currentlySpeaking: false },
      speech: {
        speechTimestampsMs: [],
        lastSource: null,
        analysisAvailable: false,
        analysisEnabled: false,
      },
      interactions: {
        chatTimestampsMs: [],
        reactionTimestampsMs: [],
        pollResponseTimestampsMs: [],
        handRaised: false,
        handRaisedAtMs: null,
        recentHandEventMs: null,
      },
    };
  }
  const cutoff = nowMs - RETENTION_TTL_MS;
  buckets.speech = pruneTimestamps(buckets.speech, cutoff);
  return {
    optInForAggregate: true,
    visual: {
      faceStatus: buckets.visualStatus,
      headPoseStatus: buckets.headPoseStatus,
      confidence: buckets.visualConfidence,
      confidenceType: buckets.visualConfidenceType,
      lightingStatus: buckets.lightingStatus,
      timestampMs: buckets.visualUpdatedMs,
    },
    audio: {
      lastActivityMs: buckets.audioActivityMs,
      currentlySpeaking: buckets.audioSpeaking,
    },
    speech: {
      speechTimestampsMs: [...buckets.speech],
      lastSource: buckets.speechLastSource,
      analysisAvailable: buckets.speechAnalysisAvailable,
      analysisEnabled: buckets.speechAnalysisEnabled,
    },
    interactions,
  };
}

export function getPrivacySafeAggregateSnapshot(
  meetingCode: string,
  windowMs = 180_000,
  nowMs = Date.now(),
): {
  aggregateAvailable: boolean;
  optedInParticipantsCount: number;
  minCohortRequired: number;
  recentChatParticipantsCount: number | null;
  recentSpeechParticipantsCount: number | null;
  activeHandsCount: number | null;
  recentReactionParticipantsCount: number | null;
  note: string;
} {
  const code = normalizeCode(meetingCode);
  const roomMap = storeByMeeting.get(code);
  const cutoff = nowMs - windowMs;
  const speechCutoff = nowMs - 45_000;
  const ttlCutoff = nowMs - RETENTION_TTL_MS;

  if (!roomMap) {
    return {
      aggregateAvailable: false,
      optedInParticipantsCount: 0,
      minCohortRequired: MIN_AGGREGATE_COHORT,
      recentChatParticipantsCount: null,
      recentSpeechParticipantsCount: null,
      activeHandsCount: null,
      recentReactionParticipantsCount: null,
      note: `Anonymous aggregate counts require at least ${MIN_AGGREGATE_COHORT} opted-in participants to protect individual privacy.`,
    };
  }

  const optedInBuckets: UserInteractionBuckets[] = [];
  for (const [uid, b] of Array.from(roomMap.entries())) {
    if (b.lastUpdatedMs < ttlCutoff && !b.handCurrentlyRaised) {
      roomMap.delete(uid);
      continue;
    }
    if (b.optInForAggregate) {
      optedInBuckets.push(b);
    }
  }

  if (optedInBuckets.length < MIN_AGGREGATE_COHORT) {
    return {
      aggregateAvailable: false,
      optedInParticipantsCount: optedInBuckets.length,
      minCohortRequired: MIN_AGGREGATE_COHORT,
      recentChatParticipantsCount: null,
      recentSpeechParticipantsCount: null,
      activeHandsCount: null,
      recentReactionParticipantsCount: null,
      note: `Anonymous aggregate counts require at least ${MIN_AGGREGATE_COHORT} opted-in participants (${optedInBuckets.length} currently active).`,
    };
  }

  let recentChat = 0;
  let recentSpeech = 0;
  let activeHands = 0;
  let recentReactions = 0;
  for (const b of optedInBuckets) {
    if (b.chat.some((ts) => ts >= cutoff)) recentChat += 1;
    if (b.speech.some((ts) => ts >= speechCutoff)) recentSpeech += 1;
    if (b.handCurrentlyRaised) activeHands += 1;
    if (b.reaction.some((ts) => ts >= cutoff)) recentReactions += 1;
  }

  return {
    aggregateAvailable: true,
    optedInParticipantsCount: optedInBuckets.length,
    minCohortRequired: MIN_AGGREGATE_COHORT,
    recentChatParticipantsCount: recentChat,
    recentSpeechParticipantsCount: recentSpeech,
    activeHandsCount: activeHands,
    recentReactionParticipantsCount: recentReactions,
    note: 'Anonymous room-level counts across opted-in participants only. Individual visual orientation, speech transcripts, and audio levels are never shared.',
  };
}

export function markParticipantDisconnected(
  meetingCode: string,
  participant: {
    userId: string;
    username: string;
    displayName: string;
    role: 'host' | 'participant';
    joinedAt: string;
  },
  nowMs = Date.now(),
): void {
  if (!meetingCode || !participant.userId) return;
  const code = normalizeCode(meetingCode);
  let roomMap = disconnectedByMeeting.get(code);
  if (!roomMap) {
    roomMap = new Map<string, DisconnectedParticipantRecord>();
    disconnectedByMeeting.set(code, roomMap);
  }
  // Never retain live visual/audio signals after disconnect.
  clearParticipantLiveSignals(code, participant.userId);
  roomMap.set(participant.userId, {
    userId: participant.userId,
    username: participant.username,
    displayName: participant.displayName,
    role: participant.role,
    joinedAt: participant.joinedAt,
    disconnectedAt: new Date(nowMs).toISOString(),
    disconnectedAtMs: nowMs,
  });
}

export function markParticipantConnected(meetingCode: string, userId: string): void {
  if (!meetingCode || !userId) return;
  const code = normalizeCode(meetingCode);
  const roomMap = disconnectedByMeeting.get(code);
  if (!roomMap) return;
  roomMap.delete(userId);
  if (roomMap.size === 0) {
    disconnectedByMeeting.delete(code);
  }
}

export function getDisconnectedParticipants(
  meetingCode: string,
  nowMs = Date.now(),
): DisconnectedParticipantRecord[] {
  const code = normalizeCode(meetingCode);
  const roomMap = disconnectedByMeeting.get(code);
  if (!roomMap) return [];
  const ttlCutoff = nowMs - RETENTION_TTL_MS;
  const results: DisconnectedParticipantRecord[] = [];
  for (const [uid, rec] of Array.from(roomMap.entries())) {
    if (rec.disconnectedAtMs < ttlCutoff) {
      roomMap.delete(uid);
      continue;
    }
    results.push({ ...rec });
  }
  if (roomMap.size === 0) {
    disconnectedByMeeting.delete(code);
  }
  return results;
}

export function clearMeetingEngagement(meetingCode: string): void {
  const code = normalizeCode(meetingCode);
  storeByMeeting.delete(code);
  disconnectedByMeeting.delete(code);
}

export function clearAllEngagementStoresForTest(): void {
  storeByMeeting.clear();
  disconnectedByMeeting.clear();
}
