import { randomUUID } from 'node:crypto';
import {
  DEFAULT_MODERATION_POLICY,
  evaluateToxicityDecision,
  getModerationSourceLabel,
  resolveEscalationAction,
  type ModerationAction,
  type ModerationClassificationDecision,
  type ModerationPolicyConfig,
  type ModerationSource,
  type ModerationWarningLevel,
  type ToxicityPredictionInput,
} from '../../shared/moderationEngine.ts';

/**
 * Privacy-safe moderation event record.
 * NEVER stores raw chat message text, raw audio, or permanent speech transcripts.
 */
export interface ModerationEventRecord {
  eventId: string;
  meetingCode: string;
  userId: string;
  username: string;
  displayName: string;
  source: ModerationSource;
  sourceId: string;
  categories: string[];
  categoryLabels: string[];
  severity: 'mild' | 'moderate' | 'severe';
  confidence: number;
  uncertainty: 'low' | 'moderate' | 'high';
  timestampMs: number;
  timestampIso: string;
  warningLevelAfter: ModerationWarningLevel;
  action: ModerationAction;
  isSevereEscalation: boolean;
  reason: string;
  hostReviewed: boolean;
  hostDismissed: boolean;
  appealRequested: boolean;
  appealNote: string | null;
  appealRequestedAt: string | null;
}

export interface ParticipantModerationRecord {
  userId: string;
  username: string;
  displayName: string;
  role: 'host' | 'participant';
  events: ModerationEventRecord[];
  finalWarningIssued: boolean;
  removed: boolean;
  removedAt: string | null;
  removedByAutoModeration: boolean;
  removalReason: string | null;
  removalSource?: ModerationSource | null;
  rejoinAllowedByHost: boolean;
  reentryRequested: boolean;
  reentryRejected?: boolean;
  reentryRequestedAt: string | null;
  reentryNote: string | null;
  lastViolationAt: string | null;
}

export interface ParticipantRemovalStatus {
  meetingCode: string;
  meetingTitle: string;
  meetingStatus: 'scheduled' | 'active' | 'ended';
  removed: boolean;
  removedByAutoModeration: boolean;
  removalReason: string;
  removalSource?: ModerationSource | null;
  activeViolationCount: number;
  violationThreshold: number;
  rollingWindowMinutes: number;
  removedAt: string | null;
  rejoinStatus: 'restricted' | 'reentry_requested' | 'approved' | 'rejected' | 'meeting_ended';
  reentryRequested: boolean;
  reentryRequestedAt: string | null;
  reentryNote: string | null;
}

interface MeetingModerationBucket {
  meetingCode: string;
  participants: Map<string, ParticipantModerationRecord>;
  /** Tracks processed chat/speech source IDs to eliminate duplicate counting. */
  seenSourceIds: Set<string>;
  seenSourceOrder: string[];
  allEvents: ModerationEventRecord[];
  /** Serialized update queue key prevents concurrent double-removal races. */
  removedUsernames: Set<string>;
}

export interface ParticipantModerationSnapshot {
  meetingCode: string;
  userId: string;
  username: string;
  activeViolationCount: number;
  violationThreshold: number;
  rollingWindowMinutes: number;
  warningLevel: ModerationWarningLevel;
  finalWarningIssued: boolean;
  removed: boolean;
  removedAt: string | null;
  lastViolationAt: string | null;
  highestSeverity: 'none' | 'mild' | 'moderate' | 'severe';
  recentEvents: Array<Omit<ModerationEventRecord, 'sourceId'>>;
}

export interface HostModerationSummary {
  meetingCode: string;
  policy: ModerationPolicyConfig;
  totalActiveViolations: number;
  totalWarnedParticipants: number;
  totalRemovedParticipants: number;
  pendingAppealsCount: number;
  pendingSevereReviewsCount: number;
  participants: Array<
    ParticipantModerationSnapshot & {
      displayName: string;
      role: 'host' | 'participant';
      rejoinAllowedByHost: boolean;
      reentryRequested: boolean;
      reentryRequestedAt: string | null;
      reentryNote: string | null;
    }
  >;
  recentEvents: Array<Omit<ModerationEventRecord, 'sourceId'>>;
}

export interface RecordViolationOutcome {
  duplicate: boolean;
  decision: ModerationClassificationDecision;
  event: ModerationEventRecord | null;
  action: ModerationAction;
  warningLevel: ModerationWarningLevel;
  isFinalWarning: boolean;
  shouldRemove: boolean;
  alreadyRemoved: boolean;
  activeViolationCount: number;
  snapshot: ParticipantModerationSnapshot;
}

const MAX_SEEN_SOURCE_IDS = 2000;
const MAX_MEETING_EVENTS = 250;

const meetingBuckets = new Map<string, MeetingModerationBucket>();

function normalizeKey(value: string): string {
  return value.trim().toLowerCase();
}

function getOrCreateBucket(meetingCode: string): MeetingModerationBucket {
  const code = normalizeKey(meetingCode);
  let bucket = meetingBuckets.get(code);
  if (!bucket) {
    bucket = {
      meetingCode: code,
      participants: new Map(),
      seenSourceIds: new Set(),
      seenSourceOrder: [],
      allEvents: [],
      removedUsernames: new Set(),
    };
    meetingBuckets.set(code, bucket);
  }
  return bucket;
}

function pruneExpiredEvents(
  record: ParticipantModerationRecord,
  windowMinutes: number,
  nowMs: number,
): ModerationEventRecord[] {
  const cutoff = nowMs - Math.max(1, windowMinutes) * 60_000;
  // Keep dismissed/historical events only if within the rolling window for UI review
  record.events = record.events.filter((ev) => ev.timestampMs >= cutoff);
  const active = record.events.filter((ev) => !ev.hostDismissed);
  if (active.length === 0) {
    record.finalWarningIssued = false;
    record.lastViolationAt = null;
  } else {
    record.lastViolationAt = active[active.length - 1].timestampIso;
  }
  return active;
}

function rememberSourceId(bucket: MeetingModerationBucket, dedupeKey: string): void {
  bucket.seenSourceIds.add(dedupeKey);
  bucket.seenSourceOrder.push(dedupeKey);
  while (bucket.seenSourceOrder.length > MAX_SEEN_SOURCE_IDS) {
    const oldest = bucket.seenSourceOrder.shift();
    if (oldest) bucket.seenSourceIds.delete(oldest);
  }
}

function toPublicEvent(ev: ModerationEventRecord): Omit<ModerationEventRecord, 'sourceId'> {
  const { sourceId: _omitted, ...rest } = ev;
  return rest;
}

function buildParticipantSnapshot(
  meetingCode: string,
  record: ParticipantModerationRecord,
  policy: ModerationPolicyConfig,
  nowMs: number,
): ParticipantModerationSnapshot {
  const active = pruneExpiredEvents(record, policy.rollingWindowMinutes, nowMs);
  let warningLevel: ModerationWarningLevel = 0;
  let highestSeverity: 'none' | 'mild' | 'moderate' | 'severe' = 'none';

  for (const ev of active) {
    if (ev.severity === 'severe') highestSeverity = 'severe';
    else if (ev.severity === 'moderate' && highestSeverity !== 'severe') {
      highestSeverity = 'moderate';
    } else if (ev.severity === 'mild' && highestSeverity === 'none') {
      highestSeverity = 'mild';
    }
  }

  if (record.removed) {
    warningLevel = 3;
  } else if (active.length >= Math.max(2, policy.violationThreshold - 1) || record.finalWarningIssued) {
    warningLevel = 2;
  } else if (active.length >= 1) {
    warningLevel = 1;
  }

  return {
    meetingCode,
    userId: record.userId,
    username: record.username,
    activeViolationCount: active.length,
    violationThreshold: policy.violationThreshold,
    rollingWindowMinutes: policy.rollingWindowMinutes,
    warningLevel,
    finalWarningIssued: record.finalWarningIssued || warningLevel >= 2,
    removed: record.removed,
    removedAt: record.removedAt,
    lastViolationAt: record.lastViolationAt,
    highestSeverity,
    recentEvents: record.events.slice(-20).map(toPublicEvent),
  };
}

export function evaluateAndRecordModerationEvent(params: {
  meetingCode: string;
  userId: string;
  username: string;
  displayName: string;
  role: 'host' | 'participant';
  source: ModerationSource;
  sourceId: string;
  prediction: ToxicityPredictionInput;
  policy?: ModerationPolicyConfig;
  nowMs?: number;
}): RecordViolationOutcome {
  const code = normalizeKey(params.meetingCode);
  const policy = params.policy ?? DEFAULT_MODERATION_POLICY;
  const nowMs = params.nowMs ?? Date.now();
  const bucket = getOrCreateBucket(code);
  const dedupeKey = `${params.source}:${params.sourceId.trim()}`;

  let record = bucket.participants.get(params.userId);
  if (!record) {
    record = {
      userId: params.userId,
      username: normalizeKey(params.username),
      displayName: params.displayName,
      role: params.role,
      events: [],
      finalWarningIssued: false,
      removed: false,
      removedAt: null,
      removedByAutoModeration: false,
      removalReason: null,
      removalSource: null,
      rejoinAllowedByHost: false,
      reentryRequested: false,
      reentryRequestedAt: null,
      reentryNote: null,
      lastViolationAt: null,
    };
    bucket.participants.set(params.userId, record);
  } else {
    record.displayName = params.displayName;
    record.role = params.role;
  }

  const decisionInput: ToxicityPredictionInput = {
    ...params.prediction,
    source: params.source,
  };

  // Deduplication check prevents double-counting retries or duplicate Socket.IO deliveries
  if (params.sourceId && bucket.seenSourceIds.has(dedupeKey)) {
    const snap = buildParticipantSnapshot(code, record, policy, nowMs);
    return {
      duplicate: true,
      decision: evaluateToxicityDecision(decisionInput, policy),
      event: null,
      action: 'none',
      warningLevel: snap.warningLevel,
      isFinalWarning: snap.finalWarningIssued,
      shouldRemove: false,
      alreadyRemoved: record.removed,
      activeViolationCount: snap.activeViolationCount,
      snapshot: snap,
    };
  }

  if (params.sourceId) {
    rememberSourceId(bucket, dedupeKey);
  }

  const decision = evaluateToxicityDecision(decisionInput, policy);
  const activeBefore = pruneExpiredEvents(record, policy.rollingWindowMinutes, nowMs);

  if (!decision.countsAsViolation) {
    const snap = buildParticipantSnapshot(code, record, policy, nowMs);
    return {
      duplicate: false,
      decision,
      event: null,
      action: 'none',
      warningLevel: snap.warningLevel,
      isFinalWarning: snap.finalWarningIssued,
      shouldRemove: false,
      alreadyRemoved: record.removed,
      activeViolationCount: activeBefore.length,
      snapshot: snap,
    };
  }

  // Do not re-trigger removal if already removed
  if (record.removed || bucket.removedUsernames.has(record.username)) {
    const snap = buildParticipantSnapshot(code, record, policy, nowMs);
    return {
      duplicate: false,
      decision,
      event: null,
      action: 'none',
      warningLevel: 3,
      isFinalWarning: true,
      shouldRemove: false,
      alreadyRemoved: true,
      activeViolationCount: activeBefore.length,
      snapshot: snap,
    };
  }

  const nextActiveCount = activeBefore.length + 1;
  const escalation = resolveEscalationAction(
    nextActiveCount,
    decision.isSevereThreat,
    policy,
    params.role === 'host',
  );

  const nowIso = new Date(nowMs).toISOString();
  const event: ModerationEventRecord = {
    eventId: randomUUID(),
    meetingCode: code,
    userId: params.userId,
    username: record.username,
    displayName: params.displayName,
    source: params.source,
    sourceId: params.sourceId,
    categories: decision.categories,
    categoryLabels: decision.categoryLabels,
    severity: decision.severity === 'none' ? 'mild' : decision.severity,
    confidence: Number(decision.confidence.toFixed(4)),
    uncertainty: decision.uncertainty,
    timestampMs: nowMs,
    timestampIso: nowIso,
    warningLevelAfter: escalation.warningLevel,
    action: escalation.action,
    isSevereEscalation: decision.isSevereThreat,
    reason: decision.decisionReason,
    hostReviewed: false,
    hostDismissed: false,
    appealRequested: false,
    appealNote: null,
    appealRequestedAt: null,
  };

  record.events.push(event);
  record.lastViolationAt = nowIso;
  if (escalation.isFinalWarning) {
    record.finalWarningIssued = true;
  }
  if (escalation.shouldRemove) {
    record.removed = true;
    record.removedAt = nowIso;
    record.removedByAutoModeration = true;
    record.removalSource = params.source;
    record.rejoinAllowedByHost = false;
    record.reentryRequested = false;
    record.reentryRequestedAt = null;
    record.reentryNote = null;
    bucket.removedUsernames.add(record.username);
  }

  bucket.allEvents.push(event);
  if (bucket.allEvents.length > MAX_MEETING_EVENTS) {
    bucket.allEvents.splice(0, bucket.allEvents.length - MAX_MEETING_EVENTS);
  }

  const snapshot = buildParticipantSnapshot(code, record, policy, nowMs);
  return {
    duplicate: false,
    decision,
    event,
    action: escalation.action,
    warningLevel: escalation.warningLevel,
    isFinalWarning: escalation.isFinalWarning,
    shouldRemove: escalation.shouldRemove,
    alreadyRemoved: false,
    activeViolationCount: snapshot.activeViolationCount,
    snapshot,
  };
}

export function getParticipantModerationSnapshot(
  meetingCode: string,
  userId: string,
  username: string,
  policy: ModerationPolicyConfig = DEFAULT_MODERATION_POLICY,
  nowMs: number = Date.now(),
): ParticipantModerationSnapshot {
  const code = normalizeKey(meetingCode);
  const bucket = meetingBuckets.get(code);
  const record = bucket?.participants.get(userId);
  if (!record) {
    return {
      meetingCode: code,
      userId,
      username: normalizeKey(username),
      activeViolationCount: 0,
      violationThreshold: policy.violationThreshold,
      rollingWindowMinutes: policy.rollingWindowMinutes,
      warningLevel: 0,
      finalWarningIssued: false,
      removed: false,
      removedAt: null,
      lastViolationAt: null,
      highestSeverity: 'none',
      recentEvents: [],
    };
  }
  return buildParticipantSnapshot(code, record, policy, nowMs);
}

export function getHostModerationSummary(
  meetingCode: string,
  policy: ModerationPolicyConfig = DEFAULT_MODERATION_POLICY,
  nowMs: number = Date.now(),
): HostModerationSummary {
  const code = normalizeKey(meetingCode);
  const bucket = meetingBuckets.get(code);
  if (!bucket) {
    return {
      meetingCode: code,
      policy,
      totalActiveViolations: 0,
      totalWarnedParticipants: 0,
      totalRemovedParticipants: 0,
      pendingAppealsCount: 0,
      pendingSevereReviewsCount: 0,
      participants: [],
      recentEvents: [],
    };
  }

  const cutoff = nowMs - Math.max(1, policy.rollingWindowMinutes) * 60_000;
  bucket.allEvents = bucket.allEvents.filter((ev) => ev.timestampMs >= cutoff);

  let totalActiveViolations = 0;
  let totalWarnedParticipants = 0;
  let totalRemovedParticipants = 0;
  let pendingAppealsCount = 0;
  let pendingSevereReviewsCount = 0;

  const participants = Array.from(bucket.participants.values()).map((rec) => {
    const snap = buildParticipantSnapshot(code, rec, policy, nowMs);
    totalActiveViolations += snap.activeViolationCount;
    if (snap.warningLevel >= 1 && !snap.removed) totalWarnedParticipants += 1;
    if (snap.removed) totalRemovedParticipants += 1;
    for (const ev of rec.events) {
      if (ev.appealRequested && !ev.hostReviewed) pendingAppealsCount += 1;
      if (ev.isSevereEscalation && !ev.hostReviewed) pendingSevereReviewsCount += 1;
    }
    return {
      ...snap,
      displayName: rec.displayName,
      role: rec.role,
      rejoinAllowedByHost: rec.rejoinAllowedByHost,
      reentryRequested: rec.reentryRequested,
      reentryRequestedAt: rec.reentryRequestedAt,
      reentryNote: rec.reentryNote,
    };
  });

  return {
    meetingCode: code,
    policy,
    totalActiveViolations,
    totalWarnedParticipants,
    totalRemovedParticipants,
    pendingAppealsCount,
    pendingSevereReviewsCount,
    participants: participants.sort(
      (a, b) => b.activeViolationCount - a.activeViolationCount || Number(b.removed) - Number(a.removed),
    ),
    recentEvents: bucket.allEvents.slice(-50).reverse().map(toPublicEvent),
  };
}

export function dismissParticipantViolations(
  meetingCode: string,
  targetUsername: string,
  eventId?: string,
  policy: ModerationPolicyConfig = DEFAULT_MODERATION_POLICY,
  nowMs: number = Date.now(),
): { ok: boolean; snapshot?: ParticipantModerationSnapshot; updatedCount: number } {
  const code = normalizeKey(meetingCode);
  const normUser = normalizeKey(targetUsername);
  const bucket = meetingBuckets.get(code);
  if (!bucket) return { ok: false, updatedCount: 0 };

  const record = Array.from(bucket.participants.values()).find((p) => p.username === normUser);
  if (!record) return { ok: false, updatedCount: 0 };

  let updatedCount = 0;
  for (const ev of record.events) {
    if (eventId && ev.eventId !== eventId) continue;
    if (!ev.hostDismissed) {
      ev.hostDismissed = true;
      ev.hostReviewed = true;
      updatedCount += 1;
    } else if (!ev.hostReviewed) {
      ev.hostReviewed = true;
    }
  }

  const snap = buildParticipantSnapshot(code, record, policy, nowMs);
  return { ok: true, snapshot: snap, updatedCount };
}

export function markParticipantRejoinAllowed(
  meetingCode: string,
  targetUsername: string,
): boolean {
  const code = normalizeKey(meetingCode);
  const normUser = normalizeKey(targetUsername);
  const bucket = meetingBuckets.get(code);
  if (!bucket) return false;
  bucket.removedUsernames.delete(normUser);
  const record = Array.from(bucket.participants.values()).find((p) => p.username === normUser);
  if (!record) return false;
  record.removed = false;
  record.removedAt = null;
  record.removedByAutoModeration = false;
  record.removalReason = null;
  record.removalSource = null;
  record.rejoinAllowedByHost = true;
  record.reentryRequested = false;
  record.reentryRejected = false;
  record.reentryRequestedAt = null;
  record.reentryNote = null;
  // Reset active violations on explicit host pardon so they aren't insta-kicked on next flag
  for (const ev of record.events) {
    ev.hostDismissed = true;
    ev.hostReviewed = true;
  }
  record.finalWarningIssued = false;
  return true;
}

export function markParticipantReentryRejected(
  meetingCode: string,
  targetUsername: string,
): boolean {
  const code = normalizeKey(meetingCode);
  const normUser = normalizeKey(targetUsername);
  const bucket = meetingBuckets.get(code);
  if (!bucket) return false;
  const record = Array.from(bucket.participants.values()).find((p) => p.username === normUser);
  if (!record) return false;
  record.reentryRequested = false;
  record.reentryRejected = true;
  return true;
}

export function setParticipantRemovalReason(
  meetingCode: string,
  targetUsername: string,
  reason: string,
  byAutoModeration: boolean,
  source?: ModerationSource | null,
): void {
  const code = normalizeKey(meetingCode);
  const normUser = normalizeKey(targetUsername);
  const bucket = meetingBuckets.get(code);
  if (!bucket) return;
  const record = Array.from(bucket.participants.values()).find((p) => p.username === normUser);
  if (!record) return;
  record.removalReason = reason;
  record.removedByAutoModeration = byAutoModeration;
  if (source !== undefined) {
    record.removalSource = source;
  }
}

export function submitReentryRequest(params: {
  meetingCode: string;
  userId: string;
  username: string;
  displayName: string;
  note: string;
}): { ok: boolean; alreadyPending: boolean; requestedAt: string; note: string | null } {
  const code = normalizeKey(params.meetingCode);
  const normUser = normalizeKey(params.username);
  const bucket = getOrCreateBucket(code);
  let record = bucket.participants.get(params.userId);
  if (!record) {
    record = Array.from(bucket.participants.values()).find((p) => p.username === normUser);
  }
  if (!record) {
    record = {
      userId: params.userId,
      username: normUser,
      displayName: params.displayName,
      role: 'participant',
      events: [],
      finalWarningIssued: false,
      removed: true,
      removedAt: null,
      removedByAutoModeration: false,
      removalReason: 'Your access to this meeting was revoked by the host.',
      rejoinAllowedByHost: false,
      reentryRequested: false,
      reentryRequestedAt: null,
      reentryNote: null,
      lastViolationAt: null,
    };
    bucket.participants.set(params.userId, record);
  }

  const alreadyPending = record.reentryRequested;
  const nowIso = new Date().toISOString();
  const cleanNote = params.note.trim().slice(0, 240);
  record.reentryRequested = true;
  record.reentryRejected = false;
  if (!alreadyPending || !record.reentryRequestedAt) {
    record.reentryRequestedAt = nowIso;
  }
  record.reentryNote = cleanNote || record.reentryNote || null;

  return {
    ok: true,
    alreadyPending,
    requestedAt: record.reentryRequestedAt,
    note: record.reentryNote,
  };
}

export function getParticipantRemovalStatus(params: {
  meetingCode: string;
  meetingTitle: string;
  meetingStatus: 'scheduled' | 'active' | 'ended';
  userId: string;
  username: string;
  isRevokedInDb: boolean;
  policy?: ModerationPolicyConfig;
  nowMs?: number;
  persistedRequest?: {
    status: 'pending' | 'approved' | 'rejected';
    requestedAt: string;
    message: string | null;
    removalReason: string;
    removalSource?: ModerationSource | null;
    violationCount: number;
    violationThreshold: number;
    rollingWindowMinutes: number;
  } | null;
}): ParticipantRemovalStatus {
  const code = normalizeKey(params.meetingCode);
  const normUser = normalizeKey(params.username);
  const policy = params.policy ?? DEFAULT_MODERATION_POLICY;
  const nowMs = params.nowMs ?? Date.now();
  const bucket = meetingBuckets.get(code);
  let record = bucket?.participants.get(params.userId);
  if (!record && bucket) {
    record = Array.from(bucket.participants.values()).find((p) => p.username === normUser);
  }

  const snap = record
    ? buildParticipantSnapshot(code, record, policy, nowMs)
    : {
        activeViolationCount: 0,
        violationThreshold: policy.violationThreshold,
        rollingWindowMinutes: policy.rollingWindowMinutes,
        removed: false,
        removedAt: null,
      };

  const persisted = params.persistedRequest ?? null;
  const isRemoved = Boolean(params.isRevokedInDb || record?.removed);
  const removedByAuto = Boolean(
    record?.removedByAutoModeration ||
      (persisted && persisted.violationCount > 0),
  );
  const pendingFromRecordOrDb = Boolean(record?.reentryRequested || persisted?.status === 'pending');
  const rejectedFromRecordOrDb = Boolean(
    isRemoved && !pendingFromRecordOrDb && (record?.reentryRejected || persisted?.status === 'rejected'),
  );

  const rejoinStatus: ParticipantRemovalStatus['rejoinStatus'] =
    params.meetingStatus === 'ended'
      ? 'meeting_ended'
      : !isRemoved
        ? 'approved'
        : pendingFromRecordOrDb
          ? 'reentry_requested'
          : rejectedFromRecordOrDb
            ? 'rejected'
            : 'restricted';

  const effectiveViolationCount = Math.max(
    snap.activeViolationCount,
    persisted?.violationCount ?? 0,
  );
  const latestActiveEventSource = (() => {
    if (!record?.events) return null;
    for (let i = record.events.length - 1; i >= 0; i -= 1) {
      if (!record.events[i].hostDismissed) return record.events[i].source;
    }
    return null;
  })();
  const removalSource: ModerationSource | null = isRemoved
    ? (record?.removalSource ?? persisted?.removalSource ?? latestActiveEventSource ?? null)
    : null;
  const sourceLabel = removalSource ? getModerationSourceLabel(removalSource) : null;
  const fallbackReason = removedByAuto
    ? `Removed automatically after ${effectiveViolationCount || policy.violationThreshold} confirmed policy violations within ${policy.rollingWindowMinutes} minutes${sourceLabel ? ` (latest: ${sourceLabel})` : ''}.`
    : 'Your invitation for this meeting was revoked by the host.';

  return {
    meetingCode: code,
    meetingTitle: params.meetingTitle,
    meetingStatus: params.meetingStatus,
    removed: isRemoved,
    removedByAutoModeration: removedByAuto,
    removalReason: record?.removalReason || persisted?.removalReason || fallbackReason,
    removalSource,
    activeViolationCount: effectiveViolationCount,
    violationThreshold: policy.violationThreshold,
    rollingWindowMinutes: policy.rollingWindowMinutes,
    removedAt: record?.removedAt ?? persisted?.requestedAt ?? null,
    rejoinStatus,
    reentryRequested: pendingFromRecordOrDb,
    reentryRequestedAt: record?.reentryRequestedAt ?? persisted?.requestedAt ?? null,
    reentryNote: record?.reentryNote ?? persisted?.message ?? null,
  };
}

export function submitModerationAppeal(
  meetingCode: string,
  userId: string,
  note: string,
  eventId?: string,
): { ok: boolean; event?: Omit<ModerationEventRecord, 'sourceId'> } {
  const code = normalizeKey(meetingCode);
  const bucket = meetingBuckets.get(code);
  const record = bucket?.participants.get(userId);
  if (!record || record.events.length === 0) return { ok: false };

  const target = eventId
    ? record.events.find((e) => e.eventId === eventId)
    : [...record.events].reverse().find((e) => !e.hostDismissed);
  if (!target) return { ok: false };

  target.appealRequested = true;
  target.appealNote = note.trim().slice(0, 240) || 'Requested host review of automated flag.';
  target.appealRequestedAt = new Date().toISOString();
  return { ok: true, event: toPublicEvent(target) };
}

export function rollbackParticipantRemoval(
  meetingCode: string,
  targetUsername: string,
): void {
  const code = normalizeKey(meetingCode);
  const normUser = normalizeKey(targetUsername);
  const bucket = meetingBuckets.get(code);
  if (!bucket) return;
  bucket.removedUsernames.delete(normUser);
  const record = Array.from(bucket.participants.values()).find((p) => p.username === normUser);
  if (!record) return;
  record.removed = false;
  record.removedAt = null;
  record.removedByAutoModeration = false;
  record.removalReason = null;
  record.removalSource = null;
}

export function clearMeetingModeration(meetingCode: string): void {
  const code = normalizeKey(meetingCode);
  meetingBuckets.delete(code);
}
