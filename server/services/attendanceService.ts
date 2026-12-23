import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import {
  buildAttendanceCsv,
  createEmptyParticipationCounts,
  formatParticipationEventLabel,
  mergeAttendanceIntervals,
  PHASE8_SEPARATION_NOTICE,
  type AttendanceEndReason,
  type AttendanceIntervalInput,
  type AttendanceOverviewItem,
  type AttendanceReportResponse,
  type AttendanceStatus,
  type AttendanceTimelineEvent,
  type ParticipantAttendanceRecord,
  type ParticipantParticipationCounts,
  type ParticipantSignalAvailabilityRecord,
  type ParticipationEventKind,
} from '../../shared/attendanceTypes.ts';
import type { IMeeting } from '../models/Meeting.ts';
import {
  MeetingAnalyticsModel,
  type IAnalyticsTimelineEvent,
  type IMeetingAnalytics,
  type IMeetingSignalSnapshot,
  type IParticipantAnalyticsBucket,
} from '../models/MeetingAnalytics.ts';
import {
  MeetingAttendanceModel,
  type IAttendanceInterval,
  type IMeetingAttendance,
} from '../models/MeetingAttendance.ts';

const TIMELINE_MAX_EVENTS = 300;

// Serialize per-user attendance mutations & per-meeting analytics mutations in-process
// so concurrent socket reconnect/disconnect events never corrupt intervals or counters.
const attendanceLocks = new Map<string, Promise<void>>();
const analyticsLocks = new Map<string, Promise<void>>();

async function withSerialLock<T>(
  lockMap: Map<string, Promise<void>>,
  key: string,
  task: () => Promise<T>,
): Promise<T> {
  const prev = lockMap.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.catch(() => undefined).then(() => next);
  lockMap.set(key, chained);

  await prev.catch(() => undefined);
  try {
    return await task();
  } finally {
    release();
    if (lockMap.get(key) === chained) {
      lockMap.delete(key);
    }
  }
}

function normalizeCode(code: string): string {
  return String(code || '').trim().toLowerCase();
}

function isDbReady(): boolean {
  return mongoose.connection.readyState === 1;
}

function toIntervalInputs(intervals: IAttendanceInterval[]): AttendanceIntervalInput[] {
  return intervals.map((iv) => ({
    joinedAtMs: new Date(iv.joinedAt).getTime(),
    leftAtMs: iv.leftAt ? new Date(iv.leftAt).getTime() : null,
    endReason: iv.endReason ?? null,
  }));
}

function computeClosedAttendedMs(intervals: IAttendanceInterval[]): number {
  const closedOnly = intervals
    .filter((iv) => Boolean(iv.leftAt))
    .map((iv) => ({
      joinedAtMs: new Date(iv.joinedAt).getTime(),
      leftAtMs: new Date(iv.leftAt!).getTime(),
      endReason: iv.endReason ?? null,
    }));
  if (closedOnly.length === 0) return 0;
  return mergeAttendanceIntervals(closedOnly, Date.now()).totalAttendedMs;
}

function computeEffectiveAttendedMs(
  intervals: IAttendanceInterval[],
  openEndMs: number,
  storedFallbackMs: number,
): number {
  if (!intervals || intervals.length === 0) {
    return Math.max(0, storedFallbackMs || 0);
  }
  const { totalAttendedMs } = mergeAttendanceIntervals(toIntervalInputs(intervals), openEndMs);
  return totalAttendedMs;
}

export interface LiveSignalSnapshotInput {
  meetingAiEnabled: boolean;
  visualAvailableParticipants: number;
  visualUnavailableParticipants: number;
  speechAvailableParticipants: number;
  optedOutParticipants: number;
  insufficientDataParticipants: number;
  perParticipant: Map<string, ParticipantSignalAvailabilityRecord>;
}

async function appendAnalyticsEventInternal(params: {
  meetingId: mongoose.Types.ObjectId;
  meetingCode: string;
  userId: string;
  username: string;
  displayName: string;
  role: 'host' | 'participant';
  kind: ParticipationEventKind;
  timestamp: Date;
  consentOptIn?: boolean;
}): Promise<void> {
  if (!isDbReady()) return;
  const code = normalizeCode(params.meetingCode);

  await withSerialLock(analyticsLocks, code, async () => {
    let doc = await MeetingAnalyticsModel.findOne({ meetingCode: code });
    if (!doc) {
      doc = new MeetingAnalyticsModel({
        meetingId: params.meetingId,
        meetingCode: code,
        totals: {
          chatMessages: 0,
          reactions: 0,
          handRaises: 0,
          speechObservations: 0,
          cameraToggles: 0,
          micToggles: 0,
        },
        participantStats: [],
        timeline: [],
      });
    }

    let bucket = doc.participantStats.find((b) => b.userId === params.userId);
    if (!bucket) {
      bucket = {
        userId: params.userId,
        username: params.username.trim().toLowerCase(),
        displayName: params.displayName.trim() || params.username,
        role: params.role,
        chatMessages: 0,
        reactions: 0,
        handRaises: 0,
        speechObservations: 0,
        cameraToggles: 0,
        micToggles: 0,
        visualSignalAvailable: false,
        speechSignalAvailable: false,
        optedOut: params.consentOptIn === false,
        insufficientData: true,
        visualStatusSummary: params.consentOptIn === false ? 'Opted out' : 'Insufficient data',
        speechStatusSummary: params.consentOptIn === false ? 'Opted out' : 'Insufficient data',
      };
      doc.participantStats.push(bucket);
      bucket = doc.participantStats[doc.participantStats.length - 1];
    } else {
      bucket.username = params.username.trim().toLowerCase();
      bucket.displayName = params.displayName.trim() || bucket.displayName;
      bucket.role = params.role;
      if (params.consentOptIn === false) {
        bucket.optedOut = true;
      }
    }

    switch (params.kind) {
      case 'chat_sent':
        doc.totals.chatMessages += 1;
        bucket.chatMessages += 1;
        break;
      case 'reaction_submitted':
        doc.totals.reactions += 1;
        bucket.reactions += 1;
        break;
      case 'hand_raised':
        doc.totals.handRaises += 1;
        bucket.handRaises += 1;
        break;
      case 'speech_observed':
        if (params.consentOptIn === false) {
          return;
        }
        doc.totals.speechObservations += 1;
        bucket.speechObservations += 1;
        bucket.speechSignalAvailable = true;
        bucket.insufficientData = false;
        bucket.speechStatusSummary = 'Speech activity observed (VAD metadata)';
        break;
      case 'camera_enabled':
      case 'camera_disabled':
        doc.totals.cameraToggles += 1;
        bucket.cameraToggles += 1;
        break;
      case 'mic_muted':
      case 'mic_unmuted':
        doc.totals.micToggles += 1;
        bucket.micToggles += 1;
        break;
      default:
        break;
    }

    const timelineEntry: IAnalyticsTimelineEvent = {
      eventId: randomUUID(),
      timestamp: params.timestamp,
      userId: params.userId,
      username: params.username.trim().toLowerCase(),
      displayName: params.displayName.trim() || params.username,
      role: params.role,
      kind: params.kind,
    };
    doc.timeline.push(timelineEntry);
    if (doc.timeline.length > TIMELINE_MAX_EVENTS) {
      doc.timeline.splice(0, doc.timeline.length - TIMELINE_MAX_EVENTS);
    }

    await doc.save();
  });
}

export async function recordParticipantJoin(params: {
  meetingId: mongoose.Types.ObjectId | string;
  meetingCode: string;
  userId: string;
  username: string;
  displayName: string;
  role: 'host' | 'participant';
  socketId: string;
  consentOptIn?: boolean;
  now?: Date;
}): Promise<{ changed: boolean; isRejoin: boolean; attendanceStatus: AttendanceStatus } | null> {
  if (!isDbReady()) return null;
  if (!mongoose.isValidObjectId(params.userId) || !mongoose.isValidObjectId(params.meetingId)) {
    return null;
  }

  const code = normalizeCode(params.meetingCode);
  const now = params.now ?? new Date();
  const meetingObjectId =
    typeof params.meetingId === 'string'
      ? new mongoose.Types.ObjectId(params.meetingId)
      : params.meetingId;
  const userObjectId = new mongoose.Types.ObjectId(params.userId);
  const cleanUsername = params.username.trim().toLowerCase();
  const cleanDisplayName = params.displayName.trim() || cleanUsername;

  return withSerialLock(attendanceLocks, `${code}:${params.userId}`, async () => {
    let doc = await MeetingAttendanceModel.findOne({
      meetingId: meetingObjectId,
      userId: userObjectId,
    });

    if (!doc) {
      doc = new MeetingAttendanceModel({
        meetingId: meetingObjectId,
        meetingCode: code,
        userId: userObjectId,
        username: cleanUsername,
        displayName: cleanDisplayName,
        role: params.role,
        firstJoinedAt: now,
        lastLeftAt: null,
        totalAttendedMs: 0,
        joinCount: 1,
        disconnectCount: 0,
        reconnectCount: 0,
        isCurrentlyPresent: true,
        attendanceStatus: 'Currently Present',
        meetingCompletionStatus: 'ongoing',
        intervals: [
          {
            joinedAt: now,
            leftAt: null,
            endReason: null,
            socketId: params.socketId,
          },
        ],
      });
      await doc.save();

      await appendAnalyticsEventInternal({
        meetingId: meetingObjectId,
        meetingCode: code,
        userId: params.userId,
        username: cleanUsername,
        displayName: cleanDisplayName,
        role: params.role,
        kind: 'joined',
        timestamp: now,
        consentOptIn: params.consentOptIn,
      }).catch(() => {});

      return {
        changed: true,
        isRejoin: false,
        attendanceStatus: doc.attendanceStatus,
      };
    }

    // Idempotent check: duplicate meeting:join from same socket
    const alreadyOpenSameSocket = doc.intervals.some(
      (iv) => !iv.leftAt && iv.socketId === params.socketId,
    );
    if (alreadyOpenSameSocket) {
      return {
        changed: false,
        isRejoin: doc.reconnectCount > 0,
        attendanceStatus: doc.attendanceStatus,
      };
    }

    doc.username = cleanUsername;
    doc.displayName = cleanDisplayName;
    doc.role = params.role;

    let hadOpenOtherSocket = false;
    for (const iv of doc.intervals) {
      if (!iv.leftAt) {
        iv.leftAt = now;
        iv.endReason = 'replaced';
        hadOpenOtherSocket = true;
      }
    }

    // Check if the most recent closed interval was a seamless 'replaced' session transfer
    const lastInterval = doc.intervals[doc.intervals.length - 1];
    const seamlessTransfer =
      hadOpenOtherSocket ||
      (lastInterval?.endReason === 'replaced' &&
        lastInterval.leftAt &&
        now.getTime() - new Date(lastInterval.leftAt).getTime() <= 15_000);

    let isRejoin = false;
    if (!seamlessTransfer) {
      isRejoin = doc.joinCount >= 1;
      doc.joinCount += 1;
      if (isRejoin) {
        doc.reconnectCount += 1;
        doc.attendanceStatus = 'Rejoined';
      } else {
        doc.attendanceStatus = 'Currently Present';
      }
    } else {
      doc.attendanceStatus = doc.reconnectCount > 0 ? 'Rejoined' : 'Currently Present';
    }

    if (!doc.firstJoinedAt) {
      doc.firstJoinedAt = now;
    }
    doc.isCurrentlyPresent = true;
    doc.meetingCompletionStatus = 'ongoing';
    doc.intervals.push({
      joinedAt: now,
      leftAt: null,
      endReason: null,
      socketId: params.socketId,
    });
    doc.totalAttendedMs = computeClosedAttendedMs(doc.intervals);

    await doc.save();

    if (!seamlessTransfer) {
      await appendAnalyticsEventInternal({
        meetingId: meetingObjectId,
        meetingCode: code,
        userId: params.userId,
        username: cleanUsername,
        displayName: cleanDisplayName,
        role: params.role,
        kind: isRejoin ? 'reconnected' : 'joined',
        timestamp: now,
        consentOptIn: params.consentOptIn,
      }).catch(() => {});
    }

    return {
      changed: true,
      isRejoin,
      attendanceStatus: doc.attendanceStatus,
    };
  });
}

export async function recordParticipantDeparture(params: {
  meetingCode: string;
  userId: string;
  socketId?: string | null;
  reason: Exclude<AttendanceEndReason, 'meeting_ended'>;
  now?: Date;
}): Promise<{ changed: boolean; attendanceStatus: AttendanceStatus } | null> {
  if (!isDbReady()) return null;
  if (!mongoose.isValidObjectId(params.userId)) return null;

  const code = normalizeCode(params.meetingCode);
  const now = params.now ?? new Date();
  const userObjectId = new mongoose.Types.ObjectId(params.userId);

  return withSerialLock(attendanceLocks, `${code}:${params.userId}`, async () => {
    const doc = await MeetingAttendanceModel.findOne({
      meetingCode: code,
      userId: userObjectId,
    });
    if (!doc) return null;

    let closedCount = 0;
    for (const iv of doc.intervals) {
      if (iv.leftAt) continue;
      if (!params.socketId || iv.socketId === params.socketId) {
        iv.leftAt = now;
        iv.endReason = params.reason;
        closedCount += 1;
      }
    }

    if (closedCount === 0) {
      return {
        changed: false,
        attendanceStatus: doc.attendanceStatus,
      };
    }

    const stillHasOpen = doc.intervals.some((iv) => !iv.leftAt);
    doc.totalAttendedMs = computeClosedAttendedMs(doc.intervals);

    if (!stillHasOpen) {
      if (params.reason === 'replaced') {
        // Session transfer closes the old socket interval cleanly without marking Left or Disconnected
        doc.isCurrentlyPresent = true;
      } else if (params.reason === 'disconnected') {
        doc.isCurrentlyPresent = false;
        doc.lastLeftAt = now;
        doc.disconnectCount += 1;
        doc.attendanceStatus = 'Temporarily Disconnected';
      } else {
        doc.isCurrentlyPresent = false;
        doc.lastLeftAt = now;
        doc.attendanceStatus = 'Left';
        doc.meetingCompletionStatus = 'left_early';
      }
    }

    await doc.save();

    if (!stillHasOpen && params.reason !== 'replaced') {
      await appendAnalyticsEventInternal({
        meetingId: doc.meetingId,
        meetingCode: code,
        userId: params.userId,
        username: doc.username,
        displayName: doc.displayName,
        role: doc.role,
        kind: params.reason === 'disconnected' ? 'disconnected' : 'left',
        timestamp: now,
      }).catch(() => {});
    }

    return {
      changed: true,
      attendanceStatus: doc.attendanceStatus,
    };
  });
}

export async function recordParticipationAnalyticsEvent(params: {
  meetingCode: string;
  meetingId?: mongoose.Types.ObjectId | string;
  userId: string;
  username: string;
  displayName: string;
  role: 'host' | 'participant';
  kind: ParticipationEventKind;
  consentOptIn?: boolean;
  now?: Date;
}): Promise<void> {
  if (!isDbReady()) return;
  const code = normalizeCode(params.meetingCode);
  let meetingObjectId: mongoose.Types.ObjectId | null = null;
  if (params.meetingId && mongoose.isValidObjectId(params.meetingId)) {
    meetingObjectId =
      typeof params.meetingId === 'string'
        ? new mongoose.Types.ObjectId(params.meetingId)
        : params.meetingId;
  } else {
    const existingAnalytics = await MeetingAnalyticsModel.findOne({ meetingCode: code })
      .select('meetingId')
      .lean<{ meetingId: mongoose.Types.ObjectId } | null>();
    if (existingAnalytics?.meetingId) {
      meetingObjectId = existingAnalytics.meetingId;
    } else {
      const existingAttendance = await MeetingAttendanceModel.findOne({ meetingCode: code })
        .select('meetingId')
        .lean<{ meetingId: mongoose.Types.ObjectId } | null>();
      meetingObjectId = existingAttendance?.meetingId ?? null;
    }
  }

  if (!meetingObjectId) return;

  await appendAnalyticsEventInternal({
    meetingId: meetingObjectId,
    meetingCode: code,
    userId: params.userId,
    username: params.username,
    displayName: params.displayName,
    role: params.role,
    kind: params.kind,
    timestamp: params.now ?? new Date(),
    consentOptIn: params.consentOptIn,
  }).catch(() => {});
}

export async function reconcileAttendanceOnMeetingEnd(params: {
  meeting: {
    _id: mongoose.Types.ObjectId;
    meetingCode: string;
    endedAt?: Date;
    settings?: Partial<IMeeting['settings']>;
  };
  endedAt?: Date;
  signalSnapshot?: LiveSignalSnapshotInput | null;
}): Promise<void> {
  if (!isDbReady()) return;
  const code = normalizeCode(params.meeting.meetingCode);
  const endedAt = params.endedAt ?? params.meeting.endedAt ?? new Date();
  const endedMs = endedAt.getTime();
  const meetingObjectId = params.meeting._id as mongoose.Types.ObjectId;

  const docs = await MeetingAttendanceModel.find({ meetingId: meetingObjectId });
  for (const doc of docs) {
    await withSerialLock(attendanceLocks, `${code}:${String(doc.userId)}`, async () => {
      const fresh = await MeetingAttendanceModel.findById(doc._id);
      if (!fresh) return;

      let closedOpen = false;
      for (const iv of fresh.intervals) {
        if (!iv.leftAt) {
          const joinMs = new Date(iv.joinedAt).getTime();
          iv.leftAt = joinMs > endedMs ? new Date(joinMs) : endedAt;
          iv.endReason = 'meeting_ended';
          closedOpen = true;
        }
      }

      fresh.totalAttendedMs = computeEffectiveAttendedMs(
        fresh.intervals,
        endedMs,
        fresh.totalAttendedMs,
      );
      fresh.isCurrentlyPresent = false;

      if (
        closedOpen ||
        fresh.attendanceStatus === 'Currently Present' ||
        fresh.attendanceStatus === 'Rejoined' ||
        fresh.attendanceStatus === 'Joined'
      ) {
        fresh.lastLeftAt = endedAt;
        fresh.attendanceStatus = 'Meeting Ended';
        fresh.meetingCompletionStatus = 'present_until_end';
      } else if (fresh.attendanceStatus === 'Temporarily Disconnected') {
        fresh.attendanceStatus = 'Meeting Ended';
        fresh.meetingCompletionStatus = 'disconnected_at_end';
      } else if (fresh.attendanceStatus === 'Left') {
        fresh.meetingCompletionStatus = 'left_early';
      }

      await fresh.save();
    });
  }

  if (params.signalSnapshot) {
    const snap = params.signalSnapshot;
    await withSerialLock(analyticsLocks, code, async () => {
      let analytics = await MeetingAnalyticsModel.findOne({ meetingId: meetingObjectId });
      if (!analytics) {
        analytics = new MeetingAnalyticsModel({
          meetingId: meetingObjectId,
          meetingCode: code,
          totals: {
            chatMessages: 0,
            reactions: 0,
            handRaises: 0,
            speechObservations: 0,
            cameraToggles: 0,
            micToggles: 0,
          },
          participantStats: [],
          timeline: [],
        });
      }

      analytics.signalSnapshot = {
        capturedAt: endedAt,
        meetingAiEnabled: snap.meetingAiEnabled,
        visualAvailableParticipants: snap.visualAvailableParticipants,
        visualUnavailableParticipants: snap.visualUnavailableParticipants,
        speechAvailableParticipants: snap.speechAvailableParticipants,
        optedOutParticipants: snap.optedOutParticipants,
        insufficientDataParticipants: snap.insufficientDataParticipants,
      };

      for (const [uid, meta] of snap.perParticipant.entries()) {
        const existingBucket = analytics.participantStats.find((b) => b.userId === uid);
        if (existingBucket) {
          existingBucket.visualSignalAvailable = meta.visualSignalAvailable;
          existingBucket.speechSignalAvailable =
            existingBucket.speechSignalAvailable || meta.speechSignalAvailable;
          existingBucket.optedOut = meta.optedOut;
          existingBucket.insufficientData = meta.insufficientData;
          existingBucket.visualStatusSummary = meta.visualStatusSummary;
          existingBucket.speechStatusSummary = meta.speechStatusSummary;
        }
      }

      await analytics.save();
    }).catch(() => {});
  }
}

export async function buildAttendanceReport(params: {
  meeting: IMeeting;
  viewerUserId: string;
  viewerUsername: string;
  viewerRole: 'host' | 'participant';
  liveSnapshot?: LiveSignalSnapshotInput | null;
  nowMs?: number;
}): Promise<AttendanceReportResponse> {
  const { meeting, viewerUserId, viewerRole, liveSnapshot } = params;
  const nowMs = params.nowMs ?? Date.now();
  const code = normalizeCode(meeting.meetingCode);
  const scope: 'host_full' | 'self_only' = viewerRole === 'host' ? 'host_full' : 'self_only';

  const meetingStartMs = meeting.startedAt
    ? new Date(meeting.startedAt).getTime()
    : new Date(meeting.createdAt).getTime();
  const effectiveEndMs =
    meeting.status === 'ended' && meeting.endedAt
      ? new Date(meeting.endedAt).getTime()
      : meeting.status === 'active'
        ? nowMs
        : meetingStartMs;

  const [attendanceDocs, analyticsDoc] = await Promise.all([
    isDbReady()
      ? MeetingAttendanceModel.find({ meetingId: meeting._id })
          .sort({ role: 1, firstJoinedAt: 1, displayName: 1 })
          .lean<IMeetingAttendance[]>()
      : Promise.resolve([]),
    isDbReady()
      ? MeetingAnalyticsModel.findOne({ meetingId: meeting._id }).lean<IMeetingAnalytics | null>()
      : Promise.resolve(null),
  ]);

  const statsByUserId = new Map<string, IParticipantAnalyticsBucket>();
  for (const b of analyticsDoc?.participantStats ?? []) {
    statsByUserId.set(b.userId, b);
  }

  const allRecords: ParticipantAttendanceRecord[] = attendanceDocs.map((doc) => {
    const uid = String(doc.userId);
    const bucket = statsByUserId.get(uid);
    const liveMeta = liveSnapshot?.perParticipant.get(uid);

    const serializedIntervals = (doc.intervals ?? []).map((iv) => {
      const startMs = new Date(iv.joinedAt).getTime();
      const endMs = iv.leftAt ? new Date(iv.leftAt).getTime() : effectiveEndMs;
      return {
        joinedAt: new Date(iv.joinedAt).toISOString(),
        leftAt: iv.leftAt ? new Date(iv.leftAt).toISOString() : null,
        durationMs: Math.max(0, endMs - startMs),
        endReason: iv.endReason ?? null,
      };
    });

    const totalAttendedMs = computeEffectiveAttendedMs(
      doc.intervals ?? [],
      effectiveEndMs,
      doc.totalAttendedMs,
    );

    const participation: ParticipantParticipationCounts = bucket
      ? {
          chatMessages: bucket.chatMessages,
          reactions: bucket.reactions,
          handRaises: bucket.handRaises,
          speechObservations: bucket.speechObservations,
          cameraToggles: bucket.cameraToggles,
          micToggles: bucket.micToggles,
        }
      : createEmptyParticipationCounts();

    const signalAvailability: ParticipantSignalAvailabilityRecord = liveMeta ?? {
      visualSignalAvailable: bucket?.visualSignalAvailable ?? false,
      speechSignalAvailable:
        (bucket?.speechSignalAvailable ?? false) || participation.speechObservations > 0,
      optedOut: bucket?.optedOut ?? false,
      insufficientData:
        bucket?.insufficientData ??
        (!bucket?.visualSignalAvailable && participation.speechObservations === 0),
      visualStatusSummary: bucket?.visualStatusSummary ?? 'Insufficient data',
      speechStatusSummary:
        participation.speechObservations > 0
          ? 'Speech activity observed (VAD metadata)'
          : bucket?.speechStatusSummary ?? 'Insufficient data',
    };

    return {
      userId: uid,
      username: doc.username,
      displayName: doc.displayName,
      role: doc.role,
      firstJoinedAt: doc.firstJoinedAt ? new Date(doc.firstJoinedAt).toISOString() : null,
      lastLeftAt: doc.lastLeftAt ? new Date(doc.lastLeftAt).toISOString() : null,
      totalAttendedMs,
      joinCount: doc.joinCount,
      disconnectCount: doc.disconnectCount,
      reconnectCount: doc.reconnectCount,
      isCurrentlyPresent: meeting.status === 'ended' ? false : doc.isCurrentlyPresent,
      attendanceStatus:
        meeting.status === 'ended' &&
        (doc.isCurrentlyPresent ||
          doc.attendanceStatus === 'Currently Present' ||
          doc.attendanceStatus === 'Rejoined' ||
          doc.attendanceStatus === 'Joined' ||
          doc.attendanceStatus === 'Temporarily Disconnected')
          ? 'Meeting Ended'
          : doc.attendanceStatus,
      meetingCompletionStatus: doc.meetingCompletionStatus,
      intervals: serializedIntervals,
      participation,
      signalAvailability,
    };
  });

  // Sort: host first, then earliest firstJoinedAt, then displayName
  allRecords.sort((a, b) => {
    if (a.role !== b.role) return a.role === 'host' ? -1 : 1;
    const at = a.firstJoinedAt ? Date.parse(a.firstJoinedAt) : Number.MAX_SAFE_INTEGER;
    const bt = b.firstJoinedAt ? Date.parse(b.firstJoinedAt) : Number.MAX_SAFE_INTEGER;
    if (at !== bt) return at - bt;
    return a.displayName.localeCompare(b.displayName);
  });

  const visibleRecords =
    scope === 'host_full'
      ? allRecords
      : allRecords.filter((rec) => rec.userId === viewerUserId);

  // Derive earliest join fallback if meeting.startedAt was null
  const earliestJoinMs = allRecords.reduce<number | null>((min, rec) => {
    if (!rec.firstJoinedAt) return min;
    const ts = Date.parse(rec.firstJoinedAt);
    if (!Number.isFinite(ts)) return min;
    return min === null ? ts : Math.min(min, ts);
  }, null);

  const durationStartMs = meeting.startedAt
    ? new Date(meeting.startedAt).getTime()
    : earliestJoinMs ?? new Date(meeting.createdAt).getTime();
  const meetingDurationMs =
    meeting.status === 'scheduled' && !meeting.startedAt && allRecords.length === 0
      ? 0
      : Math.max(0, effectiveEndMs - durationStartMs);

  const currentlyPresentCount = visibleRecords.filter((r) => r.isCurrentlyPresent).length;
  const leftCount = visibleRecords.filter((r) => r.attendanceStatus === 'Left').length;
  const temporarilyDisconnectedCount = visibleRecords.filter(
    (r) => r.attendanceStatus === 'Temporarily Disconnected',
  ).length;
  const rejoinedParticipantCount = visibleRecords.filter((r) => r.reconnectCount > 0).length;
  const totalRejoinEvents = visibleRecords.reduce((sum, r) => sum + r.reconnectCount, 0);
  const averageAttendanceMs =
    visibleRecords.length > 0
      ? Math.round(
          visibleRecords.reduce((sum, r) => sum + r.totalAttendedMs, 0) / visibleRecords.length,
        )
      : 0;

  const invitedCount =
    scope === 'host_full' ? (meeting.invitedParticipants?.length ?? 0) : 1;

  const timelineRaw: AttendanceTimelineEvent[] = (analyticsDoc?.timeline ?? [])
    .filter((ev) => scope === 'host_full' || ev.userId === viewerUserId)
    .map((ev) => ({
      eventId: ev.eventId,
      timestamp: new Date(ev.timestamp).toISOString(),
      userId: ev.userId,
      username: ev.username,
      displayName: ev.displayName,
      role: ev.role,
      kind: ev.kind,
      label: formatParticipationEventLabel(ev.kind),
    }));

  const participationTotals = visibleRecords.reduce(
    (acc, r) => {
      acc.totalChatMessages += r.participation.chatMessages;
      acc.totalReactions += r.participation.reactions;
      acc.totalHandRaises += r.participation.handRaises;
      acc.totalSpeechObservations += r.participation.speechObservations;
      acc.totalCameraToggles += r.participation.cameraToggles;
      acc.totalMicToggles += r.participation.micToggles;
      if (r.participation.chatMessages > 0) acc.activeChatParticipants += 1;
      if (r.participation.reactions > 0) acc.activeReactionParticipants += 1;
      if (r.participation.handRaises > 0) acc.activeHandRaiseParticipants += 1;
      if (r.participation.speechObservations > 0) acc.activeSpeechParticipants += 1;
      return acc;
    },
    {
      totalChatMessages: 0,
      totalReactions: 0,
      totalHandRaises: 0,
      totalSpeechObservations: 0,
      totalCameraToggles: 0,
      totalMicToggles: 0,
      activeChatParticipants: 0,
      activeReactionParticipants: 0,
      activeHandRaiseParticipants: 0,
      activeSpeechParticipants: 0,
    },
  );

  const meetingAiEnabled = meeting.settings?.enableAttentionAnalytics !== false;
  const speechAnalysisPossible =
    meeting.settings?.enableSpokenToxicity !== false ||
    Boolean(meeting.settings?.enableMeetingTranscription);

  const persistedSnap: IMeetingSignalSnapshot | null = analyticsDoc?.signalSnapshot ?? null;

  const visualAvailableParticipants =
    scope === 'self_only'
      ? visibleRecords.filter((r) => r.signalAvailability.visualSignalAvailable).length
      : liveSnapshot
        ? liveSnapshot.visualAvailableParticipants
        : persistedSnap
          ? persistedSnap.visualAvailableParticipants
          : visibleRecords.filter((r) => r.signalAvailability.visualSignalAvailable).length;

  const visualUnavailableParticipants =
    scope === 'self_only'
      ? visibleRecords.filter((r) => !r.signalAvailability.visualSignalAvailable).length
      : liveSnapshot
        ? liveSnapshot.visualUnavailableParticipants
        : persistedSnap
          ? persistedSnap.visualUnavailableParticipants
          : visibleRecords.filter((r) => !r.signalAvailability.visualSignalAvailable).length;

  const speechAvailableParticipants =
    scope === 'self_only'
      ? visibleRecords.filter((r) => r.signalAvailability.speechSignalAvailable).length
      : liveSnapshot
        ? Math.max(
            liveSnapshot.speechAvailableParticipants,
            participationTotals.activeSpeechParticipants,
          )
        : persistedSnap
          ? Math.max(
              persistedSnap.speechAvailableParticipants,
              participationTotals.activeSpeechParticipants,
            )
          : participationTotals.activeSpeechParticipants;

  const optedOutParticipants =
    scope === 'self_only'
      ? visibleRecords.filter((r) => r.signalAvailability.optedOut).length
      : liveSnapshot
        ? liveSnapshot.optedOutParticipants
        : persistedSnap
          ? persistedSnap.optedOutParticipants
          : visibleRecords.filter((r) => r.signalAvailability.optedOut).length;

  const insufficientDataParticipants =
    scope === 'self_only'
      ? visibleRecords.filter((r) => r.signalAvailability.insufficientData).length
      : liveSnapshot
        ? liveSnapshot.insufficientDataParticipants
        : persistedSnap
          ? persistedSnap.insufficientDataParticipants
          : visibleRecords.filter((r) => r.signalAvailability.insufficientData).length;

  return {
    ok: true,
    scope,
    viewerRole,
    meeting: {
      meetingCode: code,
      title: meeting.title,
      hostUsername: meeting.hostUsername,
      status: meeting.status,
      startedAt: meeting.startedAt ? new Date(meeting.startedAt).toISOString() : null,
      endedAt: meeting.endedAt ? new Date(meeting.endedAt).toISOString() : null,
      createdAt: new Date(meeting.createdAt).toISOString(),
      isLocked: Boolean(meeting.isLocked),
    },
    notice: PHASE8_SEPARATION_NOTICE,
    attendanceSummary: {
      invitedCount,
      uniqueJoinedCount: visibleRecords.length,
      currentlyPresentCount,
      leftCount,
      temporarilyDisconnectedCount,
      rejoinedParticipantCount,
      totalRejoinEvents,
      averageAttendanceMs,
      meetingDurationMs,
    },
    voluntaryParticipation: participationTotals,
    visualAvailability: {
      meetingAiEnabled,
      snapshotCapturedAt: liveSnapshot
        ? new Date(nowMs).toISOString()
        : persistedSnap?.capturedAt
          ? new Date(persistedSnap.capturedAt).toISOString()
          : null,
      visualAvailableParticipants,
      visualUnavailableParticipants,
      speechAvailableParticipants,
      optedOutParticipants,
      insufficientDataParticipants,
      note: meetingAiEnabled
        ? 'Visual signal availability reflects only whether camera/face checks were active and opted-in—not attentiveness.'
        : 'Visual signal analysis was disabled by meeting settings; zero visual frames or face checks were processed.',
    },
    audioAvailability: {
      speechAnalysisPossible,
      speechAvailableParticipants,
      speechObservedParticipants: participationTotals.activeSpeechParticipants,
      optedOutParticipants,
      insufficientDataParticipants,
      note: speechAnalysisPossible
        ? 'Audio availability records Silero VAD speech presence metadata only without storing raw audio or transcripts.'
        : 'Spoken analysis was disabled in meeting settings; only microphone toggle metadata is tracked.',
    },
    participants: visibleRecords,
    timeline: timelineRaw,
    privacy: {
      storesRawVideo: false,
      storesRawAudio: false,
      storesChatContent: false,
      storesTranscriptContent: false,
      cognitiveAttentionClaimed: false,
    },
  };
}

export async function buildAttendanceOverviewList(params: {
  meetings: IMeeting[];
  viewerUserId: string;
  viewerUsername: string;
  nowMs?: number;
}): Promise<AttendanceOverviewItem[]> {
  const { meetings, viewerUserId, viewerUsername } = params;
  const nowMs = params.nowMs ?? Date.now();
  if (meetings.length === 0) return [];

  const meetingIds = meetings.map((m) => m._id);
  const allAttendance = isDbReady()
    ? await MeetingAttendanceModel.find({ meetingId: { $in: meetingIds } })
        .select('meetingId userId totalAttendedMs isCurrentlyPresent attendanceStatus intervals')
        .lean<IMeetingAttendance[]>()
    : [];

  const byMeeting = new Map<string, IMeetingAttendance[]>();
  for (const row of allAttendance) {
    const key = String(row.meetingId);
    const list = byMeeting.get(key) ?? [];
    list.push(row);
    byMeeting.set(key, list);
  }

  return meetings.map((m) => {
    const key = String(m._id);
    const rows = byMeeting.get(key) ?? [];
    const viewerRole: 'host' | 'participant' =
      m.hostUsername === viewerUsername ? 'host' : 'participant';

    const meetingStartMs = m.startedAt
      ? new Date(m.startedAt).getTime()
      : new Date(m.createdAt).getTime();
    const effectiveEndMs =
      m.status === 'ended' && m.endedAt
        ? new Date(m.endedAt).getTime()
        : m.status === 'active'
          ? nowMs
          : meetingStartMs;
    const meetingDurationMs =
      m.status === 'scheduled' && !m.startedAt && rows.length === 0
        ? 0
        : Math.max(0, effectiveEndMs - meetingStartMs);

    const selfRow = rows.find((r) => String(r.userId) === viewerUserId) ?? null;
    const selfAttendedMs = selfRow
      ? computeEffectiveAttendedMs(selfRow.intervals ?? [], effectiveEndMs, selfRow.totalAttendedMs)
      : null;

    const currentlyPresentCount =
      m.status === 'ended'
        ? 0
        : viewerRole === 'host'
          ? rows.filter((r) => r.isCurrentlyPresent).length
          : selfRow?.isCurrentlyPresent
            ? 1
            : 0;

    return {
      meetingCode: m.meetingCode,
      title: m.title,
      hostUsername: m.hostUsername,
      viewerRole,
      status: m.status,
      startedAt: m.startedAt ? new Date(m.startedAt).toISOString() : null,
      endedAt: m.endedAt ? new Date(m.endedAt).toISOString() : null,
      createdAt: new Date(m.createdAt).toISOString(),
      invitedCount: viewerRole === 'host' ? (m.invitedParticipants?.length ?? 0) : 1,
      uniqueJoinedCount: viewerRole === 'host' ? rows.length : selfRow ? 1 : 0,
      currentlyPresentCount,
      meetingDurationMs,
      selfAttendedMs,
      selfAttendanceStatus: selfRow
        ? m.status === 'ended' &&
          (selfRow.isCurrentlyPresent ||
            selfRow.attendanceStatus === 'Currently Present' ||
            selfRow.attendanceStatus === 'Rejoined' ||
            selfRow.attendanceStatus === 'Joined' ||
            selfRow.attendanceStatus === 'Temporarily Disconnected')
          ? 'Meeting Ended'
          : selfRow.attendanceStatus
        : null,
    };
  });
}

export { buildAttendanceCsv };
