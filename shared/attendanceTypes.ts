export type AttendanceStatus =
  | 'Joined'
  | 'Currently Present'
  | 'Temporarily Disconnected'
  | 'Rejoined'
  | 'Left'
  | 'Meeting Ended';

export type AttendanceEndReason =
  | 'left'
  | 'disconnected'
  | 'evicted'
  | 'replaced'
  | 'meeting_ended';

export type MeetingCompletionStatus =
  | 'ongoing'
  | 'left_early'
  | 'present_until_end'
  | 'disconnected_at_end';

export type ParticipationEventKind =
  | 'joined'
  | 'left'
  | 'disconnected'
  | 'reconnected'
  | 'chat_sent'
  | 'reaction_submitted'
  | 'hand_raised'
  | 'hand_lowered'
  | 'speech_observed'
  | 'camera_enabled'
  | 'camera_disabled'
  | 'mic_muted'
  | 'mic_unmuted';

export interface AttendanceIntervalInput {
  joinedAtMs: number;
  leftAtMs: number | null;
  endReason?: AttendanceEndReason | null;
}

export interface SerializedAttendanceInterval {
  joinedAt: string;
  leftAt: string | null;
  durationMs: number;
  endReason: AttendanceEndReason | null;
}

export interface ParticipantParticipationCounts {
  chatMessages: number;
  reactions: number;
  handRaises: number;
  speechObservations: number;
  cameraToggles: number;
  micToggles: number;
}

export interface ParticipantSignalAvailabilityRecord {
  visualSignalAvailable: boolean;
  speechSignalAvailable: boolean;
  optedOut: boolean;
  insufficientData: boolean;
  visualStatusSummary: string;
  speechStatusSummary: string;
}

export interface ParticipantAttendanceRecord {
  userId: string;
  username: string;
  displayName: string;
  role: 'host' | 'participant';
  firstJoinedAt: string | null;
  lastLeftAt: string | null;
  totalAttendedMs: number;
  joinCount: number;
  disconnectCount: number;
  reconnectCount: number;
  isCurrentlyPresent: boolean;
  attendanceStatus: AttendanceStatus;
  meetingCompletionStatus: MeetingCompletionStatus;
  intervals: SerializedAttendanceInterval[];
  participation: ParticipantParticipationCounts;
  signalAvailability: ParticipantSignalAvailabilityRecord;
}

export interface AttendanceTimelineEvent {
  eventId: string;
  timestamp: string;
  userId: string;
  username: string;
  displayName: string;
  role: 'host' | 'participant';
  kind: ParticipationEventKind;
  label: string;
}

export interface MeetingAttendanceSummaryMetrics {
  invitedCount: number;
  uniqueJoinedCount: number;
  currentlyPresentCount: number;
  leftCount: number;
  temporarilyDisconnectedCount: number;
  rejoinedParticipantCount: number;
  totalRejoinEvents: number;
  averageAttendanceMs: number;
  meetingDurationMs: number;
}

export interface MeetingVoluntaryParticipationSummary {
  totalChatMessages: number;
  totalReactions: number;
  totalHandRaises: number;
  totalSpeechObservations: number;
  totalCameraToggles: number;
  totalMicToggles: number;
  activeChatParticipants: number;
  activeReactionParticipants: number;
  activeHandRaiseParticipants: number;
  activeSpeechParticipants: number;
}

export interface MeetingSignalAvailabilitySummary {
  meetingAiEnabled: boolean;
  snapshotCapturedAt: string | null;
  visualAvailableParticipants: number;
  visualUnavailableParticipants: number;
  speechAvailableParticipants: number;
  optedOutParticipants: number;
  insufficientDataParticipants: number;
  note: string;
}

export interface AttendanceReportResponse {
  ok: true;
  scope: 'host_full' | 'self_only';
  viewerRole: 'host' | 'participant';
  meeting: {
    meetingCode: string;
    title: string;
    hostUsername: string;
    status: 'scheduled' | 'active' | 'ended';
    startedAt: string | null;
    endedAt: string | null;
    createdAt: string;
    isLocked: boolean;
  };
  notice: string;
  attendanceSummary: MeetingAttendanceSummaryMetrics;
  voluntaryParticipation: MeetingVoluntaryParticipationSummary;
  visualAvailability: MeetingSignalAvailabilitySummary;
  audioAvailability: {
    speechAnalysisPossible: boolean;
    speechAvailableParticipants: number;
    speechObservedParticipants: number;
    optedOutParticipants: number;
    insufficientDataParticipants: number;
    note: string;
  };
  participants: ParticipantAttendanceRecord[];
  timeline: AttendanceTimelineEvent[];
  privacy: {
    storesRawVideo: false;
    storesRawAudio: false;
    storesChatContent: false;
    storesTranscriptContent: false;
    cognitiveAttentionClaimed: false;
  };
}

export interface AttendanceOverviewItem {
  meetingCode: string;
  title: string;
  hostUsername: string;
  viewerRole: 'host' | 'participant';
  status: 'scheduled' | 'active' | 'ended';
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
  invitedCount: number;
  uniqueJoinedCount: number;
  currentlyPresentCount: number;
  meetingDurationMs: number;
  selfAttendedMs: number | null;
  selfAttendanceStatus: AttendanceStatus | null;
}

export const PHASE8_SEPARATION_NOTICE =
  'Attendance duration and voluntary participation counts record presence and observable interaction metadata only. They do not measure mental focus, comprehension, learning, or cognitive attentiveness.';

export function createEmptyParticipationCounts(): ParticipantParticipationCounts {
  return {
    chatMessages: 0,
    reactions: 0,
    handRaises: 0,
    speechObservations: 0,
    cameraToggles: 0,
    micToggles: 0,
  };
}

/**
 * Pure, deterministic interval-merging calculator that prevents overlapping or
 * duplicate socket intervals from ever double-counting attendance duration.
 */
export function mergeAttendanceIntervals(
  intervals: AttendanceIntervalInput[],
  openEndMs: number,
): {
  merged: Array<{ startMs: number; endMs: number }>;
  totalAttendedMs: number;
} {
  const normalized: Array<{ startMs: number; endMs: number }> = [];

  for (const item of intervals) {
    if (!Number.isFinite(item.joinedAtMs)) continue;
    const startMs = Math.max(0, Math.floor(item.joinedAtMs));
    const rawEnd = item.leftAtMs !== null && Number.isFinite(item.leftAtMs) ? item.leftAtMs : openEndMs;
    const endMs = Math.max(startMs, Math.floor(rawEnd));
    normalized.push({ startMs, endMs });
  }

  if (normalized.length === 0) {
    return { merged: [], totalAttendedMs: 0 };
  }

  normalized.sort((a, b) => (a.startMs !== b.startMs ? a.startMs - b.startMs : a.endMs - b.endMs));

  const merged: Array<{ startMs: number; endMs: number }> = [normalized[0]];
  for (let i = 1; i < normalized.length; i += 1) {
    const current = normalized[i];
    const last = merged[merged.length - 1];
    if (current.startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, current.endMs);
    } else {
      merged.push({ ...current });
    }
  }

  let totalAttendedMs = 0;
  for (const range of merged) {
    totalAttendedMs += Math.max(0, range.endMs - range.startMs);
  }

  return { merged, totalAttendedMs };
}

export function formatAttendanceDuration(ms: number): string {
  const safeMs = Math.max(0, Math.floor(Number.isFinite(ms) ? ms : 0));
  const totalSeconds = Math.floor(safeMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, '0')}m ${String(seconds).padStart(2, '0')}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  }
  return `${seconds}s`;
}

/**
 * Neutralizes spreadsheet formula injection (=, +, -, @, tab, CR) and applies
 * RFC-4180 CSV escaping for safe export in Excel / Google Sheets / LibreOffice.
 */
export function escapeCsvCell(raw: string | number | boolean | null | undefined): string {
  if (raw === null || raw === undefined) {
    return '';
  }
  let text = String(raw).replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  // Neutralize formula payloads even if preceded by whitespace/control characters
  const trimmedLeading = text.replace(/^[\s\u0000-\u001F]+/, '');
  if (/^[=+\-@\t\r]/.test(text) || /^[=+\-@]/.test(trimmedLeading)) {
    text = `'${text}`;
  }

  if (/[",\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export function buildAttendanceCsv(report: AttendanceReportResponse): string {
  const headers = [
    'Meeting Title',
    'Meeting Code',
    'Participant Name',
    'Username',
    'Role',
    'First Joined',
    'Last Left',
    'Attendance Duration',
    'Duration Seconds',
    'Join Count',
    'Disconnect Count',
    'Reconnect Count',
    'Attendance Status',
  ];

  const rows: string[] = [headers.map((h) => escapeCsvCell(h)).join(',')];

  for (const participant of report.participants) {
    const durationSeconds = Math.round(Math.max(0, participant.totalAttendedMs) / 1000);
    rows.push(
      [
        report.meeting.title,
        report.meeting.meetingCode,
        participant.displayName,
        `@${participant.username}`,
        participant.role === 'host' ? 'Host' : 'Participant',
        participant.firstJoinedAt ?? '',
        participant.lastLeftAt ?? '',
        formatAttendanceDuration(participant.totalAttendedMs),
        durationSeconds,
        participant.joinCount,
        participant.disconnectCount,
        participant.reconnectCount,
        participant.attendanceStatus,
      ]
        .map((cell) => escapeCsvCell(cell))
        .join(','),
    );
  }

  return `${rows.join('\r\n')}\r\n`;
}

export function formatParticipationEventLabel(kind: ParticipationEventKind): string {
  switch (kind) {
    case 'joined':
      return 'Joined meeting room';
    case 'reconnected':
      return 'Rejoined meeting room';
    case 'left':
      return 'Left meeting room';
    case 'disconnected':
      return 'Disconnected from meeting room';
    case 'chat_sent':
      return 'Sent chat message (metadata only)';
    case 'reaction_submitted':
      return 'Submitted meeting reaction';
    case 'hand_raised':
      return 'Raised hand';
    case 'hand_lowered':
      return 'Lowered hand';
    case 'speech_observed':
      return 'Speech activity observed (VAD metadata)';
    case 'camera_enabled':
      return 'Turned camera on';
    case 'camera_disabled':
      return 'Turned camera off';
    case 'mic_unmuted':
      return 'Unmuted microphone';
    case 'mic_muted':
      return 'Muted microphone';
    default:
      return 'Meeting event';
  }
}
