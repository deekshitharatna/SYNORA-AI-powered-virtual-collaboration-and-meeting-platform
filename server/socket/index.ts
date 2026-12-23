import { randomUUID } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import mongoose from 'mongoose';
import { Server as SocketIOServer, type Socket } from 'socket.io';
import { verifyBearerToken, type AuthUser } from '../middleware/auth.ts';
import { MeetingModel, type IInvitedParticipant } from '../models/Meeting.ts';
import { MeetingMessageModel, serializeMeetingMessage } from '../models/MeetingMessage.ts';
import {
  clearMeetingEngagement,
  clearParticipantAudioSignal,
  clearParticipantLiveSignals,
  clearParticipantVisualSignal,
  markParticipantConnected,
  markParticipantDisconnected,
  recordInteractionEvent,
  recordSpeechActivitySignal,
  recordTransientClientSignal,
  syncParticipantConsent,
  type TransientConfidenceType,
  type TransientFaceStatus,
  type TransientHeadPoseStatus,
} from '../services/engagementStore.ts';
import {
  evaluateSentChatMessageServerSide,
  registerModerationSocketBridge,
} from '../services/moderationActions.ts';
import { clearMeetingModeration } from '../services/moderationStore.ts';
import { clearEphemeralTranscript } from '../services/meetingSummarizer.ts';
import {
  reconcileAttendanceOnMeetingEnd,
  recordParticipantDeparture,
  recordParticipantJoin,
  recordParticipationAnalyticsEvent,
} from '../services/attendanceService.ts';
import { buildLiveSignalSnapshotForMeeting } from '../services/engagementSnapshot.ts';
import { MeetingPollModel } from '../models/MeetingPoll.ts';
import {
  castPollVoteInternal,
  closeActivePollsOnMeetingEnd,
  createQuestionInternal,
  registerPollQaSocketBridge,
  toggleQuestionUpvoteInternal,
} from '../services/pollQaService.ts';

export interface SocketRuntimeStats {
  initialized: boolean;
  connectedClients: number;
  activeRooms: number;
}

export interface RoomParticipant {
  socketId: string;
  userId: string;
  username: string;
  displayName: string;
  role: 'host' | 'participant';
  audioEnabled: boolean;
  videoEnabled: boolean;
  screenShareEnabled: boolean;
  handRaised: boolean;
  handRaisedAt: string | null;
  handRaisedOrder: number | null;
  joinedAt: string;
}

interface AuthenticatedSocketData {
  authUser: AuthUser;
  sessionId: string;
  activeMeetingCode: string | null;
}

let ioInstance: SocketIOServer | null = null;
const roomParticipants = new Map<string, Map<string, RoomParticipant>>();
const roomHandSequence = new Map<string, number>();
const chatRateLimitByUser = new Map<string, number[]>();
const handRateLimitByUser = new Map<string, number[]>();
const reactionRateLimitByUser = new Map<string, number[]>();
const hostActionRateLimitByUser = new Map<string, number[]>();

const MEETING_CODE_REGEX = /^[a-z0-9-]{3,40}$/;
const ALLOWED_REACTION_EMOJIS = new Set(['👍', '❤️', '😂', '👏', '🎉', '😮', '😢', '🔥']);
const ALLOWED_FACE_STATUSES = new Set<string>([
  'face_detected',
  'multiple_faces',
  'no_face',
  'poor_lighting',
  'unavailable',
]);
const ALLOWED_POSE_STATUSES = new Set<string>([
  'camera_aligned',
  'off_axis',
  'multiple_faces',
  'not_supported',
  'unavailable',
]);
const ALLOWED_CONFIDENCE_TYPES = new Set<string>(['model', 'heuristic', 'geometric_fit']);
const ALLOWED_LIGHTING_STATUSES = new Set<string>([
  'ok',
  'low_light',
  'very_dark',
  'overexposed',
]);
const hostEngagementNotifyTimers = new Map<string, ReturnType<typeof setTimeout>>();
const HOST_ENGAGEMENT_NOTIFY_DEBOUNCE_MS = 250;
const hostAttendanceNotifyTimers = new Map<string, ReturnType<typeof setTimeout>>();
const HOST_ATTENDANCE_NOTIFY_DEBOUNCE_MS = 180;
const roomHostUsernames = new Map<string, string>();
const engagementSignalRateLimitByUser = new Map<string, number[]>();
const SIGNAL_UPDATE_WINDOW_MS = 10_000;
const SIGNAL_UPDATE_WINDOW_MAX = 25;
const meetingAiEnabledCache = new Map<string, { enabled: boolean; checkedAtMs: number }>();
const MEETING_AI_CACHE_TTL_MS = 3_000;

const CHAT_SHORT_WINDOW_MS = 10_000;
const CHAT_SHORT_WINDOW_MAX = 10;
const CHAT_LONG_WINDOW_MS = 60_000;
const CHAT_LONG_WINDOW_MAX = 30;
const CHAT_MAX_LENGTH = 1000;

const HAND_WINDOW_MS = 10_000;
const HAND_WINDOW_MAX = 12;
const REACTION_WINDOW_MS = 10_000;
const REACTION_WINDOW_MAX = 15;
const HOST_ACTION_WINDOW_MS = 10_000;
const HOST_ACTION_WINDOW_MAX = 20;

function nextHandSequence(meetingCode: string): number {
  const next = (roomHandSequence.get(meetingCode) ?? 0) + 1;
  roomHandSequence.set(meetingCode, next);
  return next;
}

function checkSlidingWindowLimit(
  bucketMap: Map<string, number[]>,
  userId: string,
  windowMs: number,
  maxCount: number,
): boolean {
  const now = Date.now();
  const existing = bucketMap.get(userId) ?? [];
  const recent = existing.filter((ts) => now - ts < windowMs);
  if (recent.length >= maxCount) {
    bucketMap.set(userId, recent);
    return false;
  }
  recent.push(now);
  bucketMap.set(userId, recent);
  return true;
}

function pruneSlidingWindowLimit(
  bucketMap: Map<string, number[]>,
  userId: string,
  windowMs: number,
): void {
  const existing = bucketMap.get(userId);
  if (!existing) return;
  const now = Date.now();
  const recent = existing.filter((ts) => now - ts < windowMs);
  if (recent.length === 0) {
    bucketMap.delete(userId);
  } else {
    bucketMap.set(userId, recent);
  }
}

function checkChatRateLimit(userId: string): boolean {
  const now = Date.now();
  const existing = chatRateLimitByUser.get(userId) ?? [];
  const recent = existing.filter((ts) => now - ts < CHAT_LONG_WINDOW_MS);
  const shortCount = recent.filter((ts) => now - ts < CHAT_SHORT_WINDOW_MS).length;

  if (shortCount >= CHAT_SHORT_WINDOW_MAX || recent.length >= CHAT_LONG_WINDOW_MAX) {
    chatRateLimitByUser.set(userId, recent);
    return false;
  }

  recent.push(now);
  chatRateLimitByUser.set(userId, recent);
  return true;
}

function pruneChatRateLimit(userId: string): void {
  pruneSlidingWindowLimit(chatRateLimitByUser, userId, CHAT_LONG_WINDOW_MS);
  pruneSlidingWindowLimit(handRateLimitByUser, userId, HAND_WINDOW_MS);
  pruneSlidingWindowLimit(reactionRateLimitByUser, userId, REACTION_WINDOW_MS);
  pruneSlidingWindowLimit(hostActionRateLimitByUser, userId, HOST_ACTION_WINDOW_MS);
}

function sanitizeChatContent(raw: unknown): { ok: true; content: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Message content must be text.' };
  }
  const normalized = raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();

  if (normalized.length === 0) {
    return { ok: false, error: 'Message cannot be empty.' };
  }
  if (normalized.length > CHAT_MAX_LENGTH) {
    return { ok: false, error: `Message must be ${CHAT_MAX_LENGTH} characters or fewer.` };
  }
  return { ok: true, content: normalized };
}

function getRoomChannel(meetingCode: string): string {
  return `meeting:${meetingCode}`;
}

function getOrCreateRoomMap(meetingCode: string): Map<string, RoomParticipant> {
  let roomMap = roomParticipants.get(meetingCode);
  if (!roomMap) {
    roomMap = new Map<string, RoomParticipant>();
    roomParticipants.set(meetingCode, roomMap);
  }
  return roomMap;
}

function removeSocketFromCurrentRoom(socket: Socket, reason: 'left' | 'disconnected' | 'replaced' = 'left'): void {
  const data = socket.data as AuthenticatedSocketData;
  const code = data.activeMeetingCode;
  if (!code) return;

  const roomMap = roomParticipants.get(code);
  const existing = roomMap?.get(socket.id);
  if (roomMap && existing) {
    roomMap.delete(socket.id);
    const hasAnotherSocket = Array.from(roomMap.values()).some((p) => p.userId === existing.userId);
    if (!hasAnotherSocket) {
      clearParticipantLiveSignals(code, existing.userId);
      if (reason !== 'replaced') {
        markParticipantDisconnected(code, {
          userId: existing.userId,
          username: existing.username,
          displayName: existing.displayName,
          role: existing.role,
          joinedAt: existing.joinedAt,
        });
      }
    }
    if (reason === 'replaced') {
      void recordParticipantDeparture({
        meetingCode: code,
        userId: existing.userId,
        socketId: socket.id,
        reason: 'replaced',
      }).catch(() => {});
    } else if (!hasAnotherSocket) {
      void recordParticipantDeparture({
        meetingCode: code,
        userId: existing.userId,
        socketId: socket.id,
        reason,
      })
        .then(() => {
          notifyHostAttendanceUpdated(
            code,
            reason === 'disconnected' ? 'participant_disconnected' : 'participant_left',
          );
        })
        .catch(() => {});
    }
    if (roomMap.size === 0) {
      roomParticipants.delete(code);
      roomHandSequence.delete(code);
      meetingAiEnabledCache.delete(code);
    } else {
      notifyHostEngagementUpdated(code, 'participant_left');
    }
    socket.to(getRoomChannel(code)).emit('participant:left', {
      meetingCode: code,
      socketId: socket.id,
      username: existing.username,
      reason,
    });
  }

  void socket.leave(getRoomChannel(code));
  data.activeMeetingCode = null;
}

async function authorizeSocketMeetingJoin(
  authUser: AuthUser,
  meetingCode: string,
): Promise<
  | {
      ok: true;
      role: 'host' | 'participant';
      meetingId: mongoose.Types.ObjectId;
      hostUsername: string;
      isLocked: boolean;
    }
  | { ok: false; error: string }
> {
  if (mongoose.connection.readyState !== 1) {
    return { ok: false, error: 'Database unavailable' };
  }

  const meeting = await MeetingModel.findOne({ meetingCode });
  if (!meeting) {
    return { ok: false, error: 'Meeting not found' };
  }

  if (meeting.status === 'ended') {
    return { ok: false, error: 'This meeting has ended' };
  }

  if (meeting.hostUsername === authUser.username) {
    if (meeting.status !== 'active') {
      return {
        ok: false,
        error: 'Please enter the meeting through the authorization lobby first.',
      };
    }
    return {
      ok: true,
      role: 'host',
      meetingId: meeting._id as mongoose.Types.ObjectId,
      hostUsername: meeting.hostUsername,
      isLocked: Boolean(meeting.isLocked),
    };
  }

  const invitee = meeting.invitedParticipants.find(
    (p: IInvitedParticipant) => p.username === authUser.username,
  );
  if (!invitee) {
    return {
      ok: false,
      error: `Access denied: @${authUser.username} is not invited to ${meetingCode}.`,
    };
  }
  if (invitee.inviteStatus === 'revoked') {
    return {
      ok: false,
      error: `Access denied: your invitation to ${meetingCode} was revoked.`,
    };
  }
  if (invitee.inviteStatus !== 'accepted') {
    return {
      ok: false,
      error: 'Please complete meeting join authorization before entering the signaling room.',
    };
  }

  return {
    ok: true,
    role: 'participant',
    meetingId: meeting._id as mongoose.Types.ObjectId,
    hostUsername: meeting.hostUsername,
    isLocked: Boolean(meeting.isLocked),
  };
}

export function isParticipantInRoom(meetingCode: string, username: string): boolean {
  const code = meetingCode.trim().toLowerCase();
  const target = username.trim().toLowerCase();
  const roomMap = roomParticipants.get(code);
  if (!roomMap) return false;
  for (const p of roomMap.values()) {
    if (p.username === target) return true;
  }
  return false;
}

export function notifyLockStateChanged(meetingCode: string, isLocked: boolean): void {
  if (!ioInstance) return;
  const code = meetingCode.trim().toLowerCase();
  ioInstance.to(getRoomChannel(code)).emit('meeting:lock-updated', {
    meetingCode: code,
    isLocked,
  });
}

export function evictParticipantFromMeetingRoom(
  meetingCode: string,
  username: string,
  reason = 'Your invitation was revoked by the host.',
): void {
  if (!ioInstance) return;
  const code = meetingCode.trim().toLowerCase();
  const targetUser = username.trim().toLowerCase();
  const roomMap = roomParticipants.get(code);
  if (!roomMap) return;

  for (const [sockId, participant] of Array.from(roomMap.entries())) {
    if (participant.username === targetUser) {
      const targetSocket = ioInstance.sockets.sockets.get(sockId);
      if (targetSocket) {
        targetSocket.emit('meeting:revoked', { meetingCode: code, reason });
        removeSocketFromCurrentRoom(targetSocket, 'left');
      } else {
        roomMap.delete(sockId);
        const hasAnotherSocket = Array.from(roomMap.values()).some((p) => p.userId === participant.userId);
        if (!hasAnotherSocket) {
          clearParticipantLiveSignals(code, participant.userId);
          markParticipantDisconnected(code, {
            userId: participant.userId,
            username: participant.username,
            displayName: participant.displayName,
            role: participant.role,
            joinedAt: participant.joinedAt,
          });
          void recordParticipantDeparture({
            meetingCode: code,
            userId: participant.userId,
            socketId: sockId,
            reason: 'evicted',
          })
            .then(() => notifyHostAttendanceUpdated(code, 'participant_evicted'))
            .catch(() => {});
        }
        ioInstance.to(getRoomChannel(code)).emit('participant:left', {
          meetingCode: code,
          socketId: sockId,
          username: targetUser,
          reason: 'left',
        });
        notifyHostEngagementUpdated(code, 'participant_left');
      }
    }
  }
  if (roomMap.size === 0) {
    roomParticipants.delete(code);
    roomHandSequence.delete(code);
  }
}

export function closeMeetingRoom(
  meetingCode: string,
  reason = 'The host has ended this meeting.',
): void {
  const code = meetingCode.trim().toLowerCase();
  if (ioInstance) {
    const roomMap = roomParticipants.get(code);
    if (roomMap) {
      ioInstance.to(getRoomChannel(code)).emit('transcription:ended', {
        meetingCode: code,
        reason,
      });
      ioInstance.to(getRoomChannel(code)).emit('meeting:ended', { meetingCode: code, reason });
      for (const sockId of Array.from(roomMap.keys())) {
        const targetSocket = ioInstance.sockets.sockets.get(sockId);
        if (targetSocket) {
          const data = targetSocket.data as AuthenticatedSocketData;
          void targetSocket.leave(getRoomChannel(code));
          data.activeMeetingCode = null;
        }
      }
      roomParticipants.delete(code);
    }
  }
  roomHandSequence.delete(code);
  roomHostUsernames.delete(code);
  meetingAiEnabledCache.delete(code);
  const pendingTimer = hostEngagementNotifyTimers.get(code);
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    hostEngagementNotifyTimers.delete(code);
  }
  const pendingAttendanceTimer = hostAttendanceNotifyTimers.get(code);
  if (pendingAttendanceTimer) {
    clearTimeout(pendingAttendanceTimer);
    hostAttendanceNotifyTimers.delete(code);
  }
  clearMeetingEngagement(code);
  clearMeetingModeration(code);
  clearEphemeralTranscript(code);
}

export async function finalizeMeetingRoomAndAttendance(
  meeting: {
    _id: mongoose.Types.ObjectId;
    meetingCode: string;
    hostUsername: string;
    endedAt?: Date;
    settings?: {
      enableAttentionAnalytics?: boolean;
      enableSpokenToxicity?: boolean;
      enableMeetingTranscription?: boolean;
    };
  },
  reason = 'The host has ended this meeting.',
): Promise<void> {
  const code = meeting.meetingCode.trim().toLowerCase();
  const activeParticipants = getActiveRoomParticipants(code);
  const signalSnapshot = await buildLiveSignalSnapshotForMeeting({
    meeting,
    activeParticipants,
  }).catch(() => null);

  await reconcileAttendanceOnMeetingEnd({
    meeting,
    endedAt: meeting.endedAt ?? new Date(),
    signalSnapshot,
  }).catch((err) => {
    console.error(
      `[SYNORA Attendance] Meeting-end reconciliation failed for ${code}:`,
      err instanceof Error ? err.message : err,
    );
  });

  if (meeting instanceof MeetingModel || (meeting && 'meetingCode' in meeting)) {
    await closeActivePollsOnMeetingEnd(meeting as unknown as import('../models/Meeting.ts').IMeeting).catch((err) => {
      console.error(
        `[SYNORA Polls] Meeting-end poll close failed for ${code}:`,
        err instanceof Error ? err.message : err,
      );
    });
  }

  const hostUsername = meeting.hostUsername || roomHostUsernames.get(code);
  closeMeetingRoom(code, reason);

  if (hostUsername) {
    emitToUserGlobal(hostUsername, 'attendance:updated', {
      meetingCode: code,
      reason: 'meeting_ended',
      updatedAt: new Date().toISOString(),
    });
  }
}

export function emitToUserGlobal(username: string, event: string, payload: unknown): void {
  if (!ioInstance) return;
  const targetUser = username.trim().toLowerCase();
  for (const [, targetSocket] of ioInstance.sockets.sockets.entries()) {
    const data = targetSocket.data as AuthenticatedSocketData | undefined;
    if (data?.authUser?.username?.toLowerCase() === targetUser) {
      targetSocket.emit(event, payload);
    }
  }
}

export function emitToUserInMeeting(
  meetingCode: string,
  username: string,
  event: string,
  payload: unknown,
): void {
  if (!ioInstance) return;
  const code = meetingCode.trim().toLowerCase();
  const targetUser = username.trim().toLowerCase();
  const roomMap = roomParticipants.get(code);
  if (!roomMap) return;
  for (const [sockId, participant] of roomMap.entries()) {
    if (participant.username === targetUser) {
      ioInstance.to(sockId).emit(event, payload);
    }
  }
}

export function emitToHostInMeeting(
  meetingCode: string,
  hostUsername: string,
  event: string,
  payload: unknown,
): void {
  emitToUserInMeeting(meetingCode, hostUsername, event, payload);
}

export function broadcastToMeeting(meetingCode: string, event: string, payload: unknown): void {
  if (!ioInstance) return;
  const code = meetingCode.trim().toLowerCase();
  ioInstance.to(getRoomChannel(code)).emit(event, payload);
}

export function getActiveRoomParticipants(meetingCode: string): RoomParticipant[] {
  const code = meetingCode.trim().toLowerCase();
  const roomMap = roomParticipants.get(code);
  if (!roomMap) return [];
  return Array.from(roomMap.values()).map((p) => ({ ...p }));
}

export function notifyHostEngagementUpdated(meetingCode: string, reason: string): void {
  if (!ioInstance) return;
  const code = meetingCode.trim().toLowerCase();
  if (hostEngagementNotifyTimers.has(code)) return;

  const timer = setTimeout(() => {
    hostEngagementNotifyTimers.delete(code);
    if (!ioInstance) return;
    const roomMap = roomParticipants.get(code);
    if (!roomMap || roomMap.size === 0) return;
    const payload = {
      meetingCode: code,
      reason,
      updatedAt: new Date().toISOString(),
    };
    for (const participant of roomMap.values()) {
      if (participant.role === 'host') {
        ioInstance.to(participant.socketId).emit('engagement:host-updated', payload);
      }
    }
  }, HOST_ENGAGEMENT_NOTIFY_DEBOUNCE_MS);
  hostEngagementNotifyTimers.set(code, timer);
}

export function notifyHostAttendanceUpdated(meetingCode: string, reason: string): void {
  if (!ioInstance) return;
  const code = meetingCode.trim().toLowerCase();
  if (hostAttendanceNotifyTimers.has(code)) return;

  const timer = setTimeout(() => {
    hostAttendanceNotifyTimers.delete(code);
    if (!ioInstance) return;
    const payload = {
      meetingCode: code,
      reason,
      updatedAt: new Date().toISOString(),
    };
    const hostUsername = roomHostUsernames.get(code);
    if (hostUsername) {
      emitToUserGlobal(hostUsername, 'attendance:updated', payload);
      return;
    }
    const roomMap = roomParticipants.get(code);
    if (!roomMap) return;
    for (const participant of roomMap.values()) {
      if (participant.role === 'host') {
        ioInstance.to(participant.socketId).emit('attendance:updated', payload);
      }
    }
  }, HOST_ATTENDANCE_NOTIFY_DEBOUNCE_MS);
  hostAttendanceNotifyTimers.set(code, timer);
}

export function setMeetingAiEnabledCache(meetingCode: string, enabled: boolean): void {
  meetingAiEnabledCache.set(meetingCode.trim().toLowerCase(), {
    enabled,
    checkedAtMs: Date.now(),
  });
}

async function isMeetingAiEnabledCached(meetingCode: string): Promise<boolean> {
  const code = meetingCode.trim().toLowerCase();
  const cached = meetingAiEnabledCache.get(code);
  const now = Date.now();
  if (cached && now - cached.checkedAtMs < MEETING_AI_CACHE_TTL_MS) {
    return cached.enabled;
  }
  if (mongoose.connection.readyState !== 1) return false;
  const meeting = await MeetingModel.findOne({ meetingCode: code }, { 'settings.enableAttentionAnalytics': 1 })
    .lean<{ settings?: { enableAttentionAnalytics?: boolean } } | null>();
  const enabled = meeting ? meeting.settings?.enableAttentionAnalytics !== false : false;
  meetingAiEnabledCache.set(code, { enabled, checkedAtMs: now });
  return enabled;
}

export function syncUserPrivacyConsentAcrossActiveRooms(
  userId: string,
  attentionAnalyticsOptIn: boolean,
  options?: { voiceModerationOptIn?: boolean },
): void {
  if (!ioInstance || !userId) return;
  const impactedRooms = new Set<string>();
  for (const [, targetSocket] of ioInstance.sockets.sockets.entries()) {
    const data = targetSocket.data as AuthenticatedSocketData | undefined;
    if (data?.authUser?.id === userId) {
      data.authUser.privacyConsent = {
        ...data.authUser.privacyConsent,
        attentionAnalyticsOptIn,
        ...(typeof options?.voiceModerationOptIn === 'boolean'
          ? { voiceModerationOptIn: options.voiceModerationOptIn }
          : {}),
      };
      targetSocket.emit('engagement:consent-updated', {
        attentionAnalyticsOptIn,
        ...(typeof options?.voiceModerationOptIn === 'boolean'
          ? { voiceModerationOptIn: options.voiceModerationOptIn }
          : {}),
        updatedAt: new Date().toISOString(),
      });
      if (data.activeMeetingCode) {
        syncParticipantConsent(data.activeMeetingCode, userId, attentionAnalyticsOptIn);
        if (typeof options?.voiceModerationOptIn === 'boolean' && attentionAnalyticsOptIn) {
          recordSpeechActivitySignal(data.activeMeetingCode, userId, {
            optIn: true,
            analysisEnabled: options.voiceModerationOptIn,
          });
        }
        impactedRooms.add(data.activeMeetingCode);
      }
    }
  }
  for (const code of impactedRooms) {
    notifyHostEngagementUpdated(code, 'consent_updated');
  }
}

function extractSocketToken(socket: Socket): string | null {
  if (typeof socket.handshake.auth?.token === 'string' && socket.handshake.auth.token.trim()) {
    return socket.handshake.auth.token.trim();
  }
  if (
    typeof socket.handshake.headers.authorization === 'string' &&
    socket.handshake.headers.authorization.trim()
  ) {
    return socket.handshake.headers.authorization.trim();
  }
  return null;
}

export function initializeSocketServer(httpServer: HttpServer): SocketIOServer {
  const io = new SocketIOServer(httpServer, {
    path: '/socket.io',
    transports: ['polling', 'websocket'],
    allowUpgrades: true,
    cors: {
      origin: true,
      methods: ['GET', 'POST'],
      credentials: true,
    },
  });

  // Unauthenticated diagnostics namespace for Phase 1 /api/health & ping only (zero meeting/WebRTC access)
  const diagnosticsNs = io.of('/diagnostics');
  diagnosticsNs.on('connection', (socket) => {
    socket.emit('system:connected', {
      socketId: socket.id,
      serverTimestamp: Date.now(),
      phase: 'phase-3.1-diagnostics',
    });

    socket.on('system:ping', (payload: { clientTimestamp?: number } | undefined, ack) => {
      const response = {
        ok: true,
        socketId: socket.id,
        clientTimestamp: payload?.clientTimestamp ?? null,
        serverTimestamp: Date.now(),
      };
      if (typeof ack === 'function') {
        ack(response);
      } else {
        socket.emit('system:pong', response);
      }
    });
  });

  // Main namespace strictly requires verified Bearer token backed by MongoDB SessionModel
  io.use(async (socket, next) => {
    const authToken = extractSocketToken(socket);

    const result = await verifyBearerToken(authToken);
    if (!result.ok) {
      next(new Error(result.message || result.error));
      return;
    }

    const data = socket.data as AuthenticatedSocketData;
    data.authUser = result.user;
    data.sessionId = result.sessionId;
    data.activeMeetingCode = null;
    next();
  });

  io.on('connection', (socket) => {
    const data = socket.data as AuthenticatedSocketData;

    socket.emit('system:connected', {
      socketId: socket.id,
      username: data.authUser.username,
      serverTimestamp: Date.now(),
      phase: 'phase-3.1-webrtc-foundation',
    });

    socket.on('system:ping', (payload: { clientTimestamp?: number } | undefined, ack) => {
      const response = {
        ok: true,
        socketId: socket.id,
        username: data.authUser.username,
        clientTimestamp: payload?.clientTimestamp ?? null,
        serverTimestamp: Date.now(),
      };
      if (typeof ack === 'function') {
        ack(response);
      } else {
        socket.emit('system:pong', response);
      }
    });

    socket.on(
      'meeting:join',
      async (
        payload: {
          meetingCode?: unknown;
          audioEnabled?: unknown;
          videoEnabled?: unknown;
          screenShareEnabled?: unknown;
        } | undefined,
        ack?: (res: Record<string, unknown>) => void,
      ) => {
        const reply = (body: Record<string, unknown>) => {
          if (typeof ack === 'function') ack(body);
        };

        if (typeof payload?.meetingCode !== 'string' || !payload.meetingCode.trim()) {
          reply({ ok: false, error: 'Valid meetingCode is required.' });
          return;
        }

        const meetingCode = payload.meetingCode.trim().toLowerCase();
        if (!MEETING_CODE_REGEX.test(meetingCode)) {
          reply({ ok: false, error: 'Valid meetingCode is required.' });
          return;
        }

        // Re-verify session is still active in MongoDB
        const tokenHeader = extractSocketToken(socket);
        const sessionCheck = await verifyBearerToken(tokenHeader);
        if (!sessionCheck.ok) {
          reply({ ok: false, error: sessionCheck.message });
          socket.disconnect(true);
          return;
        }

        const authz = await authorizeSocketMeetingJoin(data.authUser, meetingCode);
        if (!authz.ok) {
          reply({ ok: false, error: authz.error });
          return;
        }

        // Check lock status BEFORE evicting any existing connection for this username
        // so already-connected participants can reconnect cleanly while the room is locked.
        const existingRoomMap = roomParticipants.get(meetingCode);
        const wasAlreadyInSameRoom =
          data.activeMeetingCode === meetingCode && Boolean(existingRoomMap?.has(socket.id));
        const userAlreadyInRoom = isParticipantInRoom(meetingCode, data.authUser.username);

        if (authz.isLocked && authz.role !== 'host' && !wasAlreadyInSameRoom && !userAlreadyInRoom) {
          reply({
            ok: false,
            error: 'This meeting is locked by the host. New participants cannot join.',
          });
          return;
        }

        // Leave any prior meeting room held by this socket
        if (data.activeMeetingCode && data.activeMeetingCode !== meetingCode) {
          removeSocketFromCurrentRoom(socket, 'left');
        }

        const roomMap = getOrCreateRoomMap(meetingCode);

        // Prevent duplicate connections for the same username in the same room
        for (const [existingSockId, existingParticipant] of Array.from(roomMap.entries())) {
          if (
            existingParticipant.username === data.authUser.username &&
            existingSockId !== socket.id
          ) {
            const oldSocket = io.sockets.sockets.get(existingSockId);
            if (oldSocket) {
              oldSocket.emit('meeting:replaced', {
                meetingCode,
                reason: 'Connected from a newer session.',
              });
              removeSocketFromCurrentRoom(oldSocket, 'replaced');
            } else {
              roomMap.delete(existingSockId);
            }
          }
        }

        const anotherActiveSharer = Array.from(roomMap.values()).find(
          (p) => p.socketId !== socket.id && p.screenShareEnabled,
        );
        const requestedScreenShare = Boolean(payload?.screenShareEnabled);

        const existingSelf = wasAlreadyInSameRoom ? roomMap.get(socket.id) : undefined;
        const selfParticipant: RoomParticipant = {
          socketId: socket.id,
          userId: data.authUser.id,
          username: data.authUser.username,
          displayName: data.authUser.displayName,
          role: authz.role,
          audioEnabled: Boolean(payload?.audioEnabled),
          videoEnabled: Boolean(payload?.videoEnabled),
          screenShareEnabled: requestedScreenShare && !anotherActiveSharer,
          handRaised: existingSelf ? existingSelf.handRaised : false,
          handRaisedAt: existingSelf ? existingSelf.handRaisedAt : null,
          handRaisedOrder: existingSelf ? existingSelf.handRaisedOrder : null,
          joinedAt: existingSelf ? existingSelf.joinedAt : new Date().toISOString(),
        };

        roomMap.set(socket.id, selfParticipant);
        roomHostUsernames.set(meetingCode, authz.hostUsername);
        data.activeMeetingCode = meetingCode;
        markParticipantConnected(meetingCode, data.authUser.id);
        const userAnalyticsOptIn = data.authUser.privacyConsent?.attentionAnalyticsOptIn !== false;
        syncParticipantConsent(
          meetingCode,
          data.authUser.id,
          userAnalyticsOptIn,
        );
        await recordParticipantJoin({
          meetingId: authz.meetingId,
          meetingCode,
          userId: data.authUser.id,
          username: data.authUser.username,
          displayName: data.authUser.displayName,
          role: authz.role,
          socketId: socket.id,
          consentOptIn: userAnalyticsOptIn,
        }).catch(() => {});
        await socket.join(getRoomChannel(meetingCode));

        const participants = Array.from(roomMap.values());

        socket.emit('meeting:participants', {
          meetingCode,
          selfSocketId: socket.id,
          participants,
          isLocked: authz.isLocked,
        });

        if (!wasAlreadyInSameRoom) {
          socket.to(getRoomChannel(meetingCode)).emit('participant:joined', {
            meetingCode,
            participant: selfParticipant,
          });
          notifyHostEngagementUpdated(meetingCode, 'participant_joined');
          notifyHostAttendanceUpdated(meetingCode, 'participant_joined');
        }

        reply({
          ok: true,
          meetingCode,
          self: selfParticipant,
          participants,
          isLocked: authz.isLocked,
        });
      },
    );

    socket.on('meeting:leave', (_payload, ack?: (res: Record<string, unknown>) => void) => {
      removeSocketFromCurrentRoom(socket, 'left');
      if (typeof ack === 'function') {
        ack({ ok: true });
      }
    });

    socket.on(
      'media:state',
      (
        payload: {
          meetingCode?: unknown;
          audioEnabled?: unknown;
          videoEnabled?: unknown;
          screenShareEnabled?: unknown;
        } | undefined,
        ack?: (res: Record<string, unknown>) => void,
      ) => {
        const reply = (body: Record<string, unknown>) => {
          if (typeof ack === 'function') ack(body);
        };

        const meetingCode =
          typeof payload?.meetingCode === 'string'
            ? payload.meetingCode.trim().toLowerCase()
            : '';

        if (!meetingCode || data.activeMeetingCode !== meetingCode) {
          reply({ ok: false, error: 'Unauthorized: sender is not in this meeting room.' });
          return;
        }

        const roomMap = roomParticipants.get(meetingCode);
        const participant = roomMap?.get(socket.id);
        if (!participant || !roomMap) {
          reply({ ok: false, error: 'Unauthorized: active room membership not found.' });
          return;
        }

        if (payload?.screenShareEnabled === true) {
          const otherSharer = Array.from(roomMap.values()).find(
            (p) => p.socketId !== socket.id && p.screenShareEnabled,
          );
          if (otherSharer) {
            reply({
              ok: false,
              error: `${otherSharer.displayName} (@${otherSharer.username}) is already sharing their screen.`,
              activeSharerSocketId: otherSharer.socketId,
              activeSharerUsername: otherSharer.username,
            });
            return;
          }
        }

        const prevAudio = participant.audioEnabled;
        const prevVideo = participant.videoEnabled;

        if (typeof payload?.audioEnabled === 'boolean') {
          participant.audioEnabled = payload.audioEnabled;
          if (!payload.audioEnabled) {
            clearParticipantAudioSignal(meetingCode, participant.userId);
          }
        }
        if (typeof payload?.videoEnabled === 'boolean') {
          participant.videoEnabled = payload.videoEnabled;
          if (!payload.videoEnabled) {
            clearParticipantVisualSignal(meetingCode, participant.userId);
          }
        }
        if (typeof payload?.screenShareEnabled === 'boolean') {
          participant.screenShareEnabled = payload.screenShareEnabled;
        }

        if (prevAudio !== participant.audioEnabled) {
          void recordParticipationAnalyticsEvent({
            meetingCode,
            userId: participant.userId,
            username: participant.username,
            displayName: participant.displayName,
            role: participant.role,
            kind: participant.audioEnabled ? 'mic_unmuted' : 'mic_muted',
          });
        }
        if (prevVideo !== participant.videoEnabled) {
          void recordParticipationAnalyticsEvent({
            meetingCode,
            userId: participant.userId,
            username: participant.username,
            displayName: participant.displayName,
            role: participant.role,
            kind: participant.videoEnabled ? 'camera_enabled' : 'camera_disabled',
          });
        }

        socket.to(getRoomChannel(meetingCode)).emit('participant:media-updated', {
          meetingCode,
          socketId: socket.id,
          username: participant.username,
          audioEnabled: participant.audioEnabled,
          videoEnabled: participant.videoEnabled,
          screenShareEnabled: participant.screenShareEnabled,
        });
        notifyHostEngagementUpdated(meetingCode, 'media_updated');
        if (prevAudio !== participant.audioEnabled || prevVideo !== participant.videoEnabled) {
          notifyHostAttendanceUpdated(meetingCode, 'media_updated');
        }

        reply({
          ok: true,
          audioEnabled: participant.audioEnabled,
          videoEnabled: participant.videoEnabled,
          screenShareEnabled: participant.screenShareEnabled,
        });
      },
    );

    socket.on(
      'chat:send',
      async (
        payload: { meetingCode?: unknown; content?: unknown } | undefined,
        ack?: (res: Record<string, unknown>) => void,
      ) => {
        const reply = (body: Record<string, unknown>) => {
          if (typeof ack === 'function') ack(body);
        };

        const meetingCode =
          typeof payload?.meetingCode === 'string'
            ? payload.meetingCode.trim().toLowerCase()
            : '';

        if (
          !meetingCode ||
          !/^[a-z0-9-]{3,40}$/.test(meetingCode) ||
          data.activeMeetingCode !== meetingCode
        ) {
          reply({ ok: false, error: 'Unauthorized: you are not an active member of this meeting.' });
          return;
        }

        const roomMap = roomParticipants.get(meetingCode);
        const participant = roomMap?.get(socket.id);
        if (!participant || !roomMap) {
          reply({ ok: false, error: 'Unauthorized: active room membership not found.' });
          return;
        }

        const validation = sanitizeChatContent(payload?.content);
        if (!validation.ok) {
          reply({ ok: false, error: validation.error });
          return;
        }

        if (!checkChatRateLimit(data.authUser.id)) {
          reply({
            ok: false,
            error: 'You are sending messages too quickly. Please wait a moment.',
          });
          return;
        }

        // Re-verify meeting status & authorization (catches revocation or ended meetings immediately)
        const authz = await authorizeSocketMeetingJoin(data.authUser, meetingCode);
        if (!authz.ok) {
          reply({ ok: false, error: authz.error });
          return;
        }

        try {
          // Sender identity is derived strictly from the authenticated server session, never from payload
          const saved = await MeetingMessageModel.create({
            meetingId: authz.meetingId,
            meetingCode,
            senderId: new mongoose.Types.ObjectId(data.authUser.id),
            senderUsername: data.authUser.username,
            senderDisplayName: data.authUser.displayName,
            senderRole: authz.role,
            content: validation.content,
          });

          const serialized = serializeMeetingMessage(saved);
          recordInteractionEvent(meetingCode, data.authUser.id, 'chat', {
            optInForAggregate: data.authUser.privacyConsent?.attentionAnalyticsOptIn !== false,
          });
          void recordParticipationAnalyticsEvent({
            meetingCode,
            meetingId: authz.meetingId,
            userId: data.authUser.id,
            username: data.authUser.username,
            displayName: data.authUser.displayName,
            role: authz.role,
            kind: 'chat_sent',
          });
          notifyHostEngagementUpdated(meetingCode, 'chat_interaction');
          notifyHostAttendanceUpdated(meetingCode, 'chat_interaction');
          io.to(getRoomChannel(meetingCode)).emit('chat:message', serialized);
          reply({ ok: true, message: serialized });

          // Phase 4.4: Non-blocking server-authoritative evaluation of sent chat message
          void evaluateSentChatMessageServerSide({
            meetingCode,
            messageId: serialized.id,
            content: validation.content,
            userId: data.authUser.id,
            username: data.authUser.username,
            displayName: data.authUser.displayName,
            role: authz.role,
            voiceModerationOptIn: data.authUser.privacyConsent?.voiceModerationOptIn !== false,
          }).catch(() => {});
        } catch {
          reply({ ok: false, error: 'Unable to send message right now. Please try again.' });
        }
      },
    );

    socket.on(
      'engagement:raise-hand',
      async (
        payload: { meetingCode?: unknown; raised?: unknown } | undefined,
        ack?: (res: Record<string, unknown>) => void,
      ) => {
        const reply = (body: Record<string, unknown>) => {
          if (typeof ack === 'function') ack(body);
        };

        const meetingCode =
          typeof payload?.meetingCode === 'string'
            ? payload.meetingCode.trim().toLowerCase()
            : '';

        if (
          !meetingCode ||
          !MEETING_CODE_REGEX.test(meetingCode) ||
          data.activeMeetingCode !== meetingCode
        ) {
          reply({ ok: false, error: 'Unauthorized: you are not an active member of this meeting.' });
          return;
        }

        const roomMap = roomParticipants.get(meetingCode);
        const participant = roomMap?.get(socket.id);
        if (!participant || !roomMap) {
          reply({ ok: false, error: 'Unauthorized: active room membership not found.' });
          return;
        }

        if (typeof payload?.raised !== 'boolean') {
          reply({ ok: false, error: 'Hand status must be a boolean.' });
          return;
        }

        if (
          !checkSlidingWindowLimit(
            handRateLimitByUser,
            data.authUser.id,
            HAND_WINDOW_MS,
            HAND_WINDOW_MAX,
          )
        ) {
          reply({ ok: false, error: 'Please wait a moment before toggling your hand again.' });
          return;
        }

        const authz = await authorizeSocketMeetingJoin(data.authUser, meetingCode);
        if (!authz.ok) {
          reply({ ok: false, error: authz.error });
          return;
        }

        // Re-check after async DB auth in case the socket left or was replaced
        const currentParticipant = roomParticipants.get(meetingCode)?.get(socket.id);
        if (!currentParticipant || data.activeMeetingCode !== meetingCode) {
          reply({ ok: false, error: 'Unauthorized: active room membership not found.' });
          return;
        }

        const prevHandRaised = currentParticipant.handRaised;
        if (payload.raised) {
          if (!currentParticipant.handRaised) {
            currentParticipant.handRaised = true;
            currentParticipant.handRaisedAt = new Date().toISOString();
            currentParticipant.handRaisedOrder = nextHandSequence(meetingCode);
          }
        } else {
          currentParticipant.handRaised = false;
          currentParticipant.handRaisedAt = null;
          currentParticipant.handRaisedOrder = null;
        }

        const eventPayload = {
          meetingCode,
          socketId: socket.id,
          username: currentParticipant.username,
          displayName: currentParticipant.displayName,
          role: currentParticipant.role,
          handRaised: currentParticipant.handRaised,
          handRaisedAt: currentParticipant.handRaisedAt,
          handRaisedOrder: currentParticipant.handRaisedOrder,
        };

        recordInteractionEvent(
          meetingCode,
          data.authUser.id,
          currentParticipant.handRaised ? 'hand_raise' : 'hand_lower',
          {
            optInForAggregate: data.authUser.privacyConsent?.attentionAnalyticsOptIn !== false,
          },
        );
        if (prevHandRaised !== currentParticipant.handRaised) {
          void recordParticipationAnalyticsEvent({
            meetingCode,
            meetingId: authz.meetingId,
            userId: data.authUser.id,
            username: currentParticipant.username,
            displayName: currentParticipant.displayName,
            role: currentParticipant.role,
            kind: currentParticipant.handRaised ? 'hand_raised' : 'hand_lowered',
          });
          notifyHostAttendanceUpdated(meetingCode, 'hand_updated');
        }
        io.to(getRoomChannel(meetingCode)).emit('engagement:hand-updated', eventPayload);
        notifyHostEngagementUpdated(meetingCode, 'hand_updated');
        reply({
          ok: true,
          handRaised: currentParticipant.handRaised,
          handRaisedAt: currentParticipant.handRaisedAt,
          handRaisedOrder: currentParticipant.handRaisedOrder,
        });
      },
    );

    socket.on(
      'engagement:reaction',
      async (
        payload: { meetingCode?: unknown; emoji?: unknown } | undefined,
        ack?: (res: Record<string, unknown>) => void,
      ) => {
        const reply = (body: Record<string, unknown>) => {
          if (typeof ack === 'function') ack(body);
        };

        const meetingCode =
          typeof payload?.meetingCode === 'string'
            ? payload.meetingCode.trim().toLowerCase()
            : '';

        if (
          !meetingCode ||
          !MEETING_CODE_REGEX.test(meetingCode) ||
          data.activeMeetingCode !== meetingCode
        ) {
          reply({ ok: false, error: 'Unauthorized: you are not an active member of this meeting.' });
          return;
        }

        const roomMap = roomParticipants.get(meetingCode);
        const participant = roomMap?.get(socket.id);
        if (!participant || !roomMap) {
          reply({ ok: false, error: 'Unauthorized: active room membership not found.' });
          return;
        }

        const emoji = typeof payload?.emoji === 'string' ? payload.emoji : '';
        if (!ALLOWED_REACTION_EMOJIS.has(emoji)) {
          reply({ ok: false, error: 'Unsupported reaction emoji.' });
          return;
        }

        if (
          !checkSlidingWindowLimit(
            reactionRateLimitByUser,
            data.authUser.id,
            REACTION_WINDOW_MS,
            REACTION_WINDOW_MAX,
          )
        ) {
          reply({ ok: false, error: 'You are sending reactions too quickly. Please pause briefly.' });
          return;
        }

        const authz = await authorizeSocketMeetingJoin(data.authUser, meetingCode);
        if (!authz.ok) {
          reply({ ok: false, error: authz.error });
          return;
        }

        const currentParticipant = roomParticipants.get(meetingCode)?.get(socket.id);
        if (!currentParticipant || data.activeMeetingCode !== meetingCode) {
          reply({ ok: false, error: 'Unauthorized: active room membership not found.' });
          return;
        }

        const reaction = {
          id: randomUUID(),
          meetingCode,
          socketId: socket.id,
          username: currentParticipant.username,
          displayName: currentParticipant.displayName,
          role: currentParticipant.role,
          emoji,
          createdAt: new Date().toISOString(),
        };

        recordInteractionEvent(meetingCode, data.authUser.id, 'reaction', {
          optInForAggregate: data.authUser.privacyConsent?.attentionAnalyticsOptIn !== false,
        });
        void recordParticipationAnalyticsEvent({
          meetingCode,
          meetingId: authz.meetingId,
          userId: data.authUser.id,
          username: currentParticipant.username,
          displayName: currentParticipant.displayName,
          role: currentParticipant.role,
          kind: 'reaction_submitted',
        });
        io.to(getRoomChannel(meetingCode)).emit('engagement:reaction', reaction);
        notifyHostEngagementUpdated(meetingCode, 'reaction');
        notifyHostAttendanceUpdated(meetingCode, 'reaction');
        reply({ ok: true, reaction });
      },
    );

    // Phase 5: Consent-gated minimal ephemeral signal status updates for the Host Engagement Dashboard.
    // Strictly rejects raw frames, landmarks, angles, audio buffers, chat text, or speech content.
    socket.on(
      'engagement:signal-update',
      async (
        payload: {
          meetingCode?: unknown;
          visual?: {
            faceStatus?: unknown;
            headPoseStatus?: unknown;
            confidence?: unknown;
            confidenceType?: unknown;
            lightingStatus?: unknown;
          } | null;
          audio?: {
            active?: unknown;
            speaking?: unknown;
          } | null;
          speech?: {
            analysisAvailable?: unknown;
            analysisEnabled?: unknown;
          } | null;
        } | undefined,
        ack?: (res: Record<string, unknown>) => void,
      ) => {
        const reply = (body: Record<string, unknown>) => {
          if (typeof ack === 'function') ack(body);
        };

        const meetingCode =
          typeof payload?.meetingCode === 'string'
            ? payload.meetingCode.trim().toLowerCase()
            : '';
        if (
          !meetingCode ||
          !MEETING_CODE_REGEX.test(meetingCode) ||
          data.activeMeetingCode !== meetingCode
        ) {
          reply({ ok: false, error: 'Unauthorized: not an active room member.' });
          return;
        }

        const participant = roomParticipants.get(meetingCode)?.get(socket.id);
        if (!participant) {
          reply({ ok: false, error: 'Unauthorized: active membership missing.' });
          return;
        }

        if (
          !checkSlidingWindowLimit(
            engagementSignalRateLimitByUser,
            data.authUser.id,
            SIGNAL_UPDATE_WINDOW_MS,
            SIGNAL_UPDATE_WINDOW_MAX,
          )
        ) {
          reply({ ok: false, error: 'Signal update rate limit reached.' });
          return;
        }

        const userOptIn = data.authUser.privacyConsent?.attentionAnalyticsOptIn !== false;
        const meetingAiEnabled = await isMeetingAiEnabledCached(meetingCode);
        if (!userOptIn || !meetingAiEnabled) {
          syncParticipantConsent(meetingCode, data.authUser.id, userOptIn);
          if (!meetingAiEnabled) {
            clearParticipantVisualSignal(meetingCode, data.authUser.id);
          }
          notifyHostEngagementUpdated(meetingCode, 'signal_gated');
          reply({ ok: true, accepted: false, reason: !userOptIn ? 'opted_out' : 'disabled_meeting' });
          return;
        }

        const nowMs = Date.now();
        let normalizedVisual: {
          faceStatus: TransientFaceStatus;
          headPoseStatus: TransientHeadPoseStatus;
          confidence: number | null;
          confidenceType: TransientConfidenceType;
          lightingStatus: string | null;
          timestampMs: number | null;
        } | null | undefined;

        if (payload?.visual === null || !participant.videoEnabled) {
          normalizedVisual = null;
        } else if (payload?.visual && typeof payload.visual === 'object') {
          const faceRaw = typeof payload.visual.faceStatus === 'string' ? payload.visual.faceStatus : '';
          const poseRaw =
            typeof payload.visual.headPoseStatus === 'string' ? payload.visual.headPoseStatus : '';
          const confTypeRaw =
            typeof payload.visual.confidenceType === 'string' ? payload.visual.confidenceType : '';
          const lightRaw =
            typeof payload.visual.lightingStatus === 'string' ? payload.visual.lightingStatus : '';
          const rawConf = payload.visual.confidence;
          normalizedVisual = {
            faceStatus: ALLOWED_FACE_STATUSES.has(faceRaw) ? (faceRaw as TransientFaceStatus) : 'unavailable',
            headPoseStatus: ALLOWED_POSE_STATUSES.has(poseRaw)
              ? (poseRaw as TransientHeadPoseStatus)
              : 'unavailable',
            confidence:
              typeof rawConf === 'number' && Number.isFinite(rawConf)
                ? Math.max(0, Math.min(1, rawConf))
                : null,
            confidenceType: ALLOWED_CONFIDENCE_TYPES.has(confTypeRaw)
              ? (confTypeRaw as TransientConfidenceType)
              : null,
            lightingStatus: ALLOWED_LIGHTING_STATUSES.has(lightRaw) ? lightRaw : null,
            timestampMs: nowMs,
          };
        }

        let normalizedAudio: { active: boolean; speaking: boolean; timestampMs: number | null } | null | undefined;
        if (payload?.audio === null || !participant.audioEnabled) {
          normalizedAudio = null;
        } else if (payload?.audio && typeof payload.audio === 'object') {
          const speaking = Boolean(payload.audio.speaking);
          const active = Boolean(payload.audio.active) || speaking;
          normalizedAudio = { active, speaking, timestampMs: active ? nowMs : null };
        }

        recordTransientClientSignal(
          meetingCode,
          data.authUser.id,
          {
            optIn: true,
            ...(normalizedVisual !== undefined ? { visual: normalizedVisual } : {}),
            ...(normalizedAudio !== undefined ? { audio: normalizedAudio } : {}),
          },
          nowMs,
        );

        if (payload?.speech && typeof payload.speech === 'object') {
          const analysisAvailable =
            typeof payload.speech.analysisAvailable === 'boolean' || payload.speech.analysisAvailable === null
              ? payload.speech.analysisAvailable
              : undefined;
          const analysisEnabled =
            typeof payload.speech.analysisEnabled === 'boolean'
              ? payload.speech.analysisEnabled
              : undefined;
          if (analysisAvailable !== undefined || analysisEnabled !== undefined) {
            recordSpeechActivitySignal(
              meetingCode,
              data.authUser.id,
              {
                optIn: true,
                analysisAvailable,
                analysisEnabled,
              },
              nowMs,
            );
          }
        }

        notifyHostEngagementUpdated(meetingCode, 'signal_updated');
        reply({ ok: true, accepted: true });
      },
    );

    // Host Management: Request Participant to Mute (strictly a prompt; never toggles remote mic)
    socket.on(
      'host:request-mute',
      async (
        payload: { meetingCode?: unknown; targetSocketId?: unknown } | undefined,
        ack?: (res: Record<string, unknown>) => void,
      ) => {
        const reply = (body: Record<string, unknown>) => {
          if (typeof ack === 'function') ack(body);
        };

        const meetingCode =
          typeof payload?.meetingCode === 'string' ? payload.meetingCode.trim().toLowerCase() : '';
        const targetSocketId =
          typeof payload?.targetSocketId === 'string' ? payload.targetSocketId.trim() : '';

        if (!MEETING_CODE_REGEX.test(meetingCode) || data.activeMeetingCode !== meetingCode) {
          reply({ ok: false, error: 'Unauthorized: sender is not in this meeting.' });
          return;
        }

        if (!targetSocketId || targetSocketId === socket.id) {
          reply({ ok: false, error: 'Valid target socketId is required.' });
          return;
        }

        if (
          !checkSlidingWindowLimit(
            hostActionRateLimitByUser,
            data.authUser.id,
            HOST_ACTION_WINDOW_MS,
            HOST_ACTION_WINDOW_MAX,
          )
        ) {
          reply({ ok: false, error: 'Too many host actions. Please wait a moment.' });
          return;
        }

        const sessionCheck = await verifyBearerToken(extractSocketToken(socket));
        if (!sessionCheck.ok) {
          reply({ ok: false, error: sessionCheck.message });
          socket.disconnect(true);
          return;
        }

        const authz = await authorizeSocketMeetingJoin(data.authUser, meetingCode);
        if (!authz.ok || authz.role !== 'host') {
          reply({ ok: false, error: 'Forbidden: only the host can request participants to mute.' });
          return;
        }

        if (data.activeMeetingCode !== meetingCode) {
          reply({ ok: false, error: 'Unauthorized: sender is no longer in this meeting.' });
          return;
        }

        const roomMap = roomParticipants.get(meetingCode);
        const targetParticipant = roomMap?.get(targetSocketId);
        if (!roomMap || !targetParticipant) {
          reply({ ok: false, error: 'Target participant not found in this meeting room.' });
          return;
        }

        if (
          targetParticipant.role === 'host' ||
          targetParticipant.username === data.authUser.username
        ) {
          reply({ ok: false, error: 'Cannot request host to mute.' });
          return;
        }

        if (!targetParticipant.audioEnabled) {
          reply({
            ok: true,
            alreadyMuted: true,
            targetSocketId,
            targetUsername: targetParticipant.username,
          });
          return;
        }

        const targetSocket = io.sockets.sockets.get(targetSocketId);
        if (!targetSocket) {
          reply({ ok: false, error: 'Target participant socket is disconnected.' });
          return;
        }

        targetSocket.emit('host:mute-request', {
          meetingCode,
          hostUsername: data.authUser.username,
          hostDisplayName: data.authUser.displayName,
          requestedAt: Date.now(),
        });

        reply({
          ok: true,
          alreadyMuted: false,
          targetSocketId,
          targetUsername: targetParticipant.username,
        });
      },
    );

    // Host Management: Remove Participant from Meeting
    socket.on(
      'host:remove-participant',
      async (
        payload: { meetingCode?: unknown; targetUsername?: unknown; targetSocketId?: unknown } | undefined,
        ack?: (res: Record<string, unknown>) => void,
      ) => {
        const reply = (body: Record<string, unknown>) => {
          if (typeof ack === 'function') ack(body);
        };

        const meetingCode =
          typeof payload?.meetingCode === 'string' ? payload.meetingCode.trim().toLowerCase() : '';
        const targetUsername =
          typeof payload?.targetUsername === 'string'
            ? payload.targetUsername.trim().toLowerCase()
            : '';

        if (!MEETING_CODE_REGEX.test(meetingCode) || data.activeMeetingCode !== meetingCode) {
          reply({ ok: false, error: 'Unauthorized: sender is not in this meeting.' });
          return;
        }

        if (targetUsername.length < 2 || targetUsername.length > 64) {
          reply({ ok: false, error: 'Valid target username is required.' });
          return;
        }

        if (targetUsername === data.authUser.username) {
          reply({ ok: false, error: 'Host cannot be removed from the meeting.' });
          return;
        }

        if (
          !checkSlidingWindowLimit(
            hostActionRateLimitByUser,
            data.authUser.id,
            HOST_ACTION_WINDOW_MS,
            HOST_ACTION_WINDOW_MAX,
          )
        ) {
          reply({ ok: false, error: 'Too many host actions. Please wait a moment.' });
          return;
        }

        const sessionCheck = await verifyBearerToken(extractSocketToken(socket));
        if (!sessionCheck.ok) {
          reply({ ok: false, error: sessionCheck.message });
          socket.disconnect(true);
          return;
        }

        const authz = await authorizeSocketMeetingJoin(data.authUser, meetingCode);
        if (!authz.ok || authz.role !== 'host') {
          reply({ ok: false, error: 'Forbidden: only the host can remove participants.' });
          return;
        }

        const meeting = await MeetingModel.findOne({ meetingCode });
        if (!meeting || meeting.status === 'ended') {
          reply({ ok: false, error: 'Meeting is no longer active.' });
          return;
        }

        if (data.activeMeetingCode !== meetingCode) {
          reply({ ok: false, error: 'Unauthorized: sender is no longer in this meeting.' });
          return;
        }

        const inviteEntry = meeting.invitedParticipants.find(
          (p: IInvitedParticipant) => p.username === targetUsername,
        );
        const currentlyInRoom = isParticipantInRoom(meetingCode, targetUsername);

        if (!inviteEntry && !currentlyInRoom) {
          reply({ ok: false, error: `@${targetUsername} is not a participant in this meeting.` });
          return;
        }

        if (inviteEntry) {
          inviteEntry.inviteStatus = 'revoked';
        } else {
          meeting.invitedParticipants.push({
            username: targetUsername,
            inviteStatus: 'revoked',
            invitedAt: new Date(),
          });
        }
        await meeting.save();

        evictParticipantFromMeetingRoom(
          meetingCode,
          targetUsername,
          'You have been removed from the meeting by the host.',
        );

        reply({ ok: true, removedUsername: targetUsername });
      },
    );

    // Host Management: Lock or Unlock Meeting
    socket.on(
      'host:lock-meeting',
      async (
        payload: { meetingCode?: unknown; locked?: unknown } | undefined,
        ack?: (res: Record<string, unknown>) => void,
      ) => {
        const reply = (body: Record<string, unknown>) => {
          if (typeof ack === 'function') ack(body);
        };

        const meetingCode =
          typeof payload?.meetingCode === 'string' ? payload.meetingCode.trim().toLowerCase() : '';

        if (!MEETING_CODE_REGEX.test(meetingCode) || data.activeMeetingCode !== meetingCode) {
          reply({ ok: false, error: 'Unauthorized: sender is not in this meeting.' });
          return;
        }

        if (typeof payload?.locked !== 'boolean') {
          reply({ ok: false, error: 'Boolean locked flag is required.' });
          return;
        }

        const locked = payload.locked;

        if (
          !checkSlidingWindowLimit(
            hostActionRateLimitByUser,
            data.authUser.id,
            HOST_ACTION_WINDOW_MS,
            HOST_ACTION_WINDOW_MAX,
          )
        ) {
          reply({ ok: false, error: 'Too many host actions. Please wait a moment.' });
          return;
        }

        const sessionCheck = await verifyBearerToken(extractSocketToken(socket));
        if (!sessionCheck.ok) {
          reply({ ok: false, error: sessionCheck.message });
          socket.disconnect(true);
          return;
        }

        const authz = await authorizeSocketMeetingJoin(data.authUser, meetingCode);
        if (!authz.ok || authz.role !== 'host') {
          reply({ ok: false, error: 'Forbidden: only the host can lock or unlock the meeting.' });
          return;
        }

        const meeting = await MeetingModel.findOne({ meetingCode });
        if (!meeting || meeting.status === 'ended') {
          reply({ ok: false, error: 'Cannot lock or unlock an ended meeting.' });
          return;
        }

        if (data.activeMeetingCode !== meetingCode) {
          reply({ ok: false, error: 'Unauthorized: sender is no longer in this meeting.' });
          return;
        }

        meeting.isLocked = locked;
        await meeting.save();

        notifyLockStateChanged(meetingCode, locked);

        reply({ ok: true, isLocked: locked });
      },
    );

    // Host Management: End Meeting For Everyone
    socket.on(
      'host:end-meeting',
      async (
        payload: { meetingCode?: unknown } | undefined,
        ack?: (res: Record<string, unknown>) => void,
      ) => {
        const reply = (body: Record<string, unknown>) => {
          if (typeof ack === 'function') ack(body);
        };

        const meetingCode =
          typeof payload?.meetingCode === 'string' ? payload.meetingCode.trim().toLowerCase() : '';

        if (!MEETING_CODE_REGEX.test(meetingCode) || data.activeMeetingCode !== meetingCode) {
          reply({ ok: false, error: 'Unauthorized: sender is not in this meeting.' });
          return;
        }

        if (
          !checkSlidingWindowLimit(
            hostActionRateLimitByUser,
            data.authUser.id,
            HOST_ACTION_WINDOW_MS,
            HOST_ACTION_WINDOW_MAX,
          )
        ) {
          reply({ ok: false, error: 'Too many host actions. Please wait a moment.' });
          return;
        }

        const sessionCheck = await verifyBearerToken(extractSocketToken(socket));
        if (!sessionCheck.ok) {
          reply({ ok: false, error: sessionCheck.message });
          socket.disconnect(true);
          return;
        }

        const authz = await authorizeSocketMeetingJoin(data.authUser, meetingCode);
        if (!authz.ok || authz.role !== 'host') {
          reply({ ok: false, error: 'Forbidden: only the host can end the meeting.' });
          return;
        }

        const meeting = await MeetingModel.findOne({ meetingCode });
        if (!meeting) {
          reply({ ok: false, error: 'Meeting not found.' });
          return;
        }

        if (data.activeMeetingCode !== meetingCode) {
          reply({ ok: false, error: 'Unauthorized: sender is no longer in this meeting.' });
          return;
        }

        meeting.status = 'ended';
        meeting.endedAt = meeting.endedAt ?? new Date();
        await meeting.save();

        await finalizeMeetingRoomAndAttendance(
          meeting,
          'The host has ended this meeting for everyone.',
        );
        reply({ ok: true, status: 'ended' });
      },
    );

    const relaySignaling = (
      eventName: 'webrtc:offer' | 'webrtc:answer' | 'webrtc:ice-candidate',
      payload: Record<string, unknown> | undefined,
      ack?: (res: Record<string, unknown>) => void,
    ) => {
      const reply = (body: Record<string, unknown>) => {
        if (typeof ack === 'function') ack(body);
      };

      const meetingCode =
        typeof payload?.meetingCode === 'string' ? payload.meetingCode.trim().toLowerCase() : '';
      const targetSocketId =
        typeof payload?.targetSocketId === 'string' ? payload.targetSocketId.trim() : '';

      if (!meetingCode || data.activeMeetingCode !== meetingCode) {
        reply({ ok: false, error: 'Unauthorized: sender is not in this meeting room.' });
        return;
      }

      if (!targetSocketId || targetSocketId === socket.id) {
        reply({ ok: false, error: 'Invalid targetSocketId.' });
        return;
      }

      const roomMap = roomParticipants.get(meetingCode);
      const sender = roomMap?.get(socket.id);
      const target = roomMap?.get(targetSocketId);

      if (!sender || !target) {
        reply({
          ok: false,
          error: 'Unauthorized signaling target: peer is not an active member of this room.',
        });
        return;
      }

      if (eventName === 'webrtc:offer' || eventName === 'webrtc:answer') {
        if (!payload?.sdp || typeof payload.sdp !== 'object') {
          reply({ ok: false, error: 'Missing SDP payload.' });
          return;
        }
        io.to(targetSocketId).emit(eventName, {
          meetingCode,
          fromSocketId: socket.id,
          fromUsername: sender.username,
          fromDisplayName: sender.displayName,
          fromRole: sender.role,
          sdp: payload.sdp,
        });
        reply({ ok: true });
        return;
      }

      if (!payload?.candidate || typeof payload.candidate !== 'object') {
        reply({ ok: false, error: 'Missing ICE candidate payload.' });
        return;
      }

      io.to(targetSocketId).emit('webrtc:ice-candidate', {
        meetingCode,
        fromSocketId: socket.id,
        fromUsername: sender.username,
        candidate: payload.candidate,
      });
      reply({ ok: true });
    };

    socket.on('webrtc:offer', (payload, ack) => {
      relaySignaling('webrtc:offer', payload, ack);
    });

    socket.on('webrtc:answer', (payload, ack) => {
      relaySignaling('webrtc:answer', payload, ack);
    });

    socket.on('webrtc:ice-candidate', (payload, ack) => {
      relaySignaling('webrtc:ice-candidate', payload, ack);
    });

    socket.on(
      'poll:vote',
      async (
        payload: { meetingCode?: unknown; pollId?: unknown; optionIds?: unknown } | undefined,
        ack?: (res: Record<string, unknown>) => void,
      ) => {
        const reply = (body: Record<string, unknown>) => {
          if (typeof ack === 'function') ack(body);
        };
        const meetingCode =
          typeof payload?.meetingCode === 'string' ? payload.meetingCode.trim().toLowerCase() : '';
        const pollId = typeof payload?.pollId === 'string' ? payload.pollId.trim() : '';
        if (!MEETING_CODE_REGEX.test(meetingCode) || data.activeMeetingCode !== meetingCode || !pollId) {
          reply({ ok: false, error: 'Unauthorized or invalid poll vote request.' });
          return;
        }
        const authz = await authorizeSocketMeetingJoin(data.authUser, meetingCode);
        if (!authz.ok) {
          reply({ ok: false, error: authz.error });
          return;
        }
        const [meeting, poll] = await Promise.all([
          MeetingModel.findOne({ meetingCode }),
          MeetingPollModel.findOne({ meetingCode, pollId }),
        ]);
        if (!meeting || !poll) {
          reply({ ok: false, error: 'Poll not found.' });
          return;
        }
        const outcome = await castPollVoteInternal({
          meeting,
          poll,
          voter: {
            userId: data.authUser.id,
            username: data.authUser.username,
            displayName: data.authUser.displayName,
            role: authz.role,
            consentOptIn: data.authUser.privacyConsent?.attentionAnalyticsOptIn !== false,
          },
          optionIds: payload?.optionIds,
        });
        if (!outcome.ok) {
          reply({ ok: false, error: outcome.error });
          return;
        }
        reply({ ok: true, poll: outcome.poll, isUpdate: outcome.isUpdate });
      },
    );

    socket.on(
      'qa:submit',
      async (
        payload: { meetingCode?: unknown; text?: unknown; isAnonymous?: unknown } | undefined,
        ack?: (res: Record<string, unknown>) => void,
      ) => {
        const reply = (body: Record<string, unknown>) => {
          if (typeof ack === 'function') ack(body);
        };
        const meetingCode =
          typeof payload?.meetingCode === 'string' ? payload.meetingCode.trim().toLowerCase() : '';
        if (!MEETING_CODE_REGEX.test(meetingCode) || data.activeMeetingCode !== meetingCode) {
          reply({ ok: false, error: 'Unauthorized: sender is not in this meeting.' });
          return;
        }
        const authz = await authorizeSocketMeetingJoin(data.authUser, meetingCode);
        if (!authz.ok) {
          reply({ ok: false, error: authz.error });
          return;
        }
        const meeting = await MeetingModel.findOne({ meetingCode });
        if (!meeting) {
          reply({ ok: false, error: 'Meeting not found.' });
          return;
        }
        const outcome = await createQuestionInternal({
          meeting,
          author: {
            userId: data.authUser.id,
            username: data.authUser.username,
            displayName: data.authUser.displayName,
            role: authz.role,
            consentOptIn: data.authUser.privacyConsent?.attentionAnalyticsOptIn !== false,
          },
          text: payload?.text,
          isAnonymous: payload?.isAnonymous,
        });
        if (!outcome.ok) {
          reply({ ok: false, error: outcome.error });
          return;
        }
        reply({ ok: true, question: outcome.question });
      },
    );

    socket.on(
      'qa:upvote',
      async (
        payload: { meetingCode?: unknown; questionId?: unknown } | undefined,
        ack?: (res: Record<string, unknown>) => void,
      ) => {
        const reply = (body: Record<string, unknown>) => {
          if (typeof ack === 'function') ack(body);
        };
        const meetingCode =
          typeof payload?.meetingCode === 'string' ? payload.meetingCode.trim().toLowerCase() : '';
        const questionId = typeof payload?.questionId === 'string' ? payload.questionId.trim() : '';
        if (!MEETING_CODE_REGEX.test(meetingCode) || data.activeMeetingCode !== meetingCode || !questionId) {
          reply({ ok: false, error: 'Unauthorized or invalid upvote request.' });
          return;
        }
        const authz = await authorizeSocketMeetingJoin(data.authUser, meetingCode);
        if (!authz.ok) {
          reply({ ok: false, error: authz.error });
          return;
        }
        const meeting = await MeetingModel.findOne({ meetingCode });
        if (!meeting) {
          reply({ ok: false, error: 'Meeting not found.' });
          return;
        }
        const outcome = await toggleQuestionUpvoteInternal({
          meeting,
          questionId,
          voter: {
            userId: data.authUser.id,
            username: data.authUser.username,
            role: authz.role,
            consentOptIn: data.authUser.privacyConsent?.attentionAnalyticsOptIn !== false,
          },
        });
        if (!outcome.ok) {
          reply({ ok: false, error: outcome.error });
          return;
        }
        reply({ ok: true, question: outcome.question });
      },
    );

    socket.on('disconnect', () => {
      removeSocketFromCurrentRoom(socket, 'disconnected');
      pruneChatRateLimit(data.authUser.id);
    });
  });

  ioInstance = io;
  registerModerationSocketBridge({
    isParticipantInRoom,
    evictParticipantFromMeetingRoom,
    emitToUserInMeeting,
    emitToUserGlobal,
    emitToHostInMeeting,
    broadcastToMeeting,
  });
  registerPollQaSocketBridge({
    getRoomSocketUsers: (meetingCode) => {
      const code = meetingCode.trim().toLowerCase();
      const roomMap = roomParticipants.get(code);
      if (!roomMap) return [];
      return Array.from(roomMap.values()).map((p) => ({
        socketId: p.socketId,
        userId: p.userId,
        username: p.username,
        role: p.role,
      }));
    },
    emitToSocket: (socketId, event, payload) => {
      ioInstance?.to(socketId).emit(event, payload);
    },
    emitToMeetingHostAndUser: (meetingCode, hostUsername, authorUsername, event, payload) => {
      emitToUserInMeeting(meetingCode, hostUsername, event, payload);
      if (authorUsername && authorUsername.toLowerCase() !== hostUsername.toLowerCase()) {
        emitToUserInMeeting(meetingCode, authorUsername, event, payload);
      }
    },
    notifyHostEngagementUpdated,
    notifyHostAttendanceUpdated,
  });
  return io;
}

export function getSocketStats(): SocketRuntimeStats {
  if (!ioInstance) {
    return { initialized: false, connectedClients: 0, activeRooms: 0 };
  }
  return {
    initialized: true,
    connectedClients:
      ioInstance.engine.clientsCount,
    activeRooms: roomParticipants.size,
  };
}
