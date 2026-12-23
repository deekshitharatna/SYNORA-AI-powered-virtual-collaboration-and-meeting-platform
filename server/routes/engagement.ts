import { Router } from 'express';
import mongoose from 'mongoose';
import {
  buildHostParticipantEngagementCard,
  buildHostRoomOverview,
  evaluateEngagementIndicators,
} from '../../shared/engagementEngine.ts';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.ts';
import { MeetingModel, type IMeeting } from '../models/Meeting.ts';
import { UserModel } from '../models/User.ts';
import {
  MIN_AGGREGATE_COHORT,
  getDisconnectedParticipants,
  getParticipantInteractionSnapshot,
  getPrivacySafeAggregateSnapshot,
  getUserSignalStateSnapshot,
} from '../services/engagementStore.ts';
import { getActiveRoomParticipants } from '../socket/index.ts';

export const engagementRouter = Router();

const MEETING_CODE_REGEX = /^[a-z0-9-]{3,40}$/;

engagementRouter.use(requireAuth);

/**
 * Participant-private engagement indicator summary (Phase 4.3).
 *
 * Returns only the authenticated caller's own server-side voluntary interaction
 * signals (chat timestamps, raise-hand events, reactions, and honest poll
 * module status). Visual orientation and audio RMS remain strictly local to
 * the participant's browser and are never collected or shared with hosts.
 */
engagementRouter.get('/:meetingCode/summary', async (req: AuthenticatedRequest, res) => {
  const authUser = req.authUser!;
  const meetingCode = String(req.params.meetingCode ?? '').trim().toLowerCase();

  if (!MEETING_CODE_REGEX.test(meetingCode)) {
    res.status(400).json({
      ok: false,
      code: 'invalid_meeting_code',
      message: 'Invalid meeting code format.',
    });
    return;
  }

  if (mongoose.connection.readyState !== 1) {
    res.status(503).json({
      ok: false,
      code: 'database_unavailable',
      message: 'Unable to verify meeting access right now.',
    });
    return;
  }

  const meeting = await MeetingModel.findOne({ meetingCode }).lean<IMeeting | null>();
  if (!meeting) {
    res.status(404).json({
      ok: false,
      code: 'meeting_not_found',
      message: 'Meeting not found.',
    });
    return;
  }

  const isHost = meeting.hostUsername === authUser.username;
  const isInvited = meeting.invitedParticipants.some(
    (p) => p.username === authUser.username && p.inviteStatus !== 'revoked',
  );
  if (!isHost && !isInvited) {
    res.status(403).json({
      ok: false,
      code: 'forbidden',
      message: 'You are not authorized to access engagement insights for this meeting.',
    });
    return;
  }

  const meetingAiEnabled = meeting.settings?.enableAttentionAnalytics !== false;
  const userConsentOptIn = authUser.privacyConsent?.attentionAnalyticsOptIn !== false;

  if (meeting.status === 'ended') {
    const endedResult = evaluateEngagementIndicators({
      meetingActive: false,
      meetingEndReason: 'Meeting has ended; transient interaction buffer was cleared.',
      meetingAiEnabled,
      userConsentOptIn,
      polls: { implemented: true, responseTimestampsMs: [] },
    });
    res.json({
      ok: true,
      meetingCode,
      meetingStatus: 'ended',
      viewerRole: isHost ? 'host' : 'participant',
      scope: 'self_only',
      ...endedResult,
    });
    return;
  }

  const snapshot = getParticipantInteractionSnapshot(meetingCode, authUser.id);
  const result = evaluateEngagementIndicators({
    meetingActive: true,
    meetingAiEnabled,
    userConsentOptIn,
    chat: {
      available: true,
      eventTimestampsMs: snapshot.chatTimestampsMs,
    },
    meetingActions: {
      available: true,
      handRaised: snapshot.handRaised,
      handRaisedAtMs: snapshot.handRaisedAtMs,
      recentHandEventMs: snapshot.recentHandEventMs,
      reactionTimestampsMs: snapshot.reactionTimestampsMs,
    },
    polls: {
      implemented: true,
      responseTimestampsMs: snapshot.pollResponseTimestampsMs,
    },
  });

  res.json({
    ok: true,
    meetingCode,
    meetingStatus: meeting.status,
    viewerRole: isHost ? 'host' : 'participant',
    scope: 'self_only',
    ...result,
  });
});

/**
 * Host-only privacy-conscious aggregate summary (Phase 4.3).
 *
 * Strictly denies non-hosts (HTTP 403). Returns anonymous room-level counts
 * only when at least 3 opted-in participants are present; never exposes
 * individual identities, visual orientation, audio activity, or scores.
 */
engagementRouter.get('/:meetingCode/aggregate', async (req: AuthenticatedRequest, res) => {
  const authUser = req.authUser!;
  const meetingCode = String(req.params.meetingCode ?? '').trim().toLowerCase();

  if (!MEETING_CODE_REGEX.test(meetingCode)) {
    res.status(400).json({
      ok: false,
      code: 'invalid_meeting_code',
      message: 'Invalid meeting code format.',
    });
    return;
  }

  if (mongoose.connection.readyState !== 1) {
    res.status(503).json({
      ok: false,
      code: 'database_unavailable',
      message: 'Unable to verify meeting access right now.',
    });
    return;
  }

  const meeting = await MeetingModel.findOne({ meetingCode }).lean<IMeeting | null>();
  if (!meeting) {
    res.status(404).json({
      ok: false,
      code: 'meeting_not_found',
      message: 'Meeting not found.',
    });
    return;
  }

  if (meeting.hostUsername !== authUser.username) {
    res.status(403).json({
      ok: false,
      code: 'host_only',
      message: 'Only the meeting host can view anonymous room-level aggregate counts.',
    });
    return;
  }

  if (meeting.settings?.enableAttentionAnalytics === false) {
    res.json({
      ok: true,
      meetingCode,
      meetingStatus: meeting.status,
      aggregateAvailable: false,
      optedInParticipantsCount: 0,
      minCohortRequired: 3,
      recentChatParticipantsCount: null,
      recentSpeechParticipantsCount: null,
      activeHandsCount: null,
      recentReactionParticipantsCount: null,
      note: 'Engagement analytics are disabled in this meeting’s settings.',
    });
    return;
  }

  if (meeting.status === 'ended') {
    res.json({
      ok: true,
      meetingCode,
      meetingStatus: 'ended',
      aggregateAvailable: false,
      optedInParticipantsCount: 0,
      minCohortRequired: 3,
      recentChatParticipantsCount: null,
      recentSpeechParticipantsCount: null,
      activeHandsCount: null,
      recentReactionParticipantsCount: null,
      note: 'Meeting has ended; transient interaction buffer was cleared.',
    });
    return;
  }

  const aggregate = getPrivacySafeAggregateSnapshot(meetingCode);
  res.json({
    ok: true,
    meetingCode,
    meetingStatus: meeting.status,
    ...aggregate,
  });
});

/**
 * Host-only Phase 5 Participant Engagement Dashboard endpoint.
 *
 * Strictly denies non-hosts and outsiders (HTTP 403 host_only).
 * Returns observable, non-punitive, rule-based participant signal cards derived
 * from the active room roster and consent-gated ephemeral store — zero raw
 * frames, landmarks, head angles, audio buffers, speech transcripts, chat text,
 * or arbitrary attention percentages.
 */
engagementRouter.get('/:meetingCode/host-dashboard', async (req: AuthenticatedRequest, res) => {
  const authUser = req.authUser!;
  const meetingCode = String(req.params.meetingCode ?? '').trim().toLowerCase();

  if (!MEETING_CODE_REGEX.test(meetingCode)) {
    res.status(400).json({
      ok: false,
      code: 'invalid_meeting_code',
      message: 'Invalid meeting code format.',
    });
    return;
  }

  if (mongoose.connection.readyState !== 1) {
    res.status(503).json({
      ok: false,
      code: 'database_unavailable',
      message: 'Unable to verify meeting access right now.',
    });
    return;
  }

  const meeting = await MeetingModel.findOne({ meetingCode }).lean<IMeeting | null>();
  if (!meeting) {
    res.status(404).json({
      ok: false,
      code: 'meeting_not_found',
      message: 'Meeting not found.',
    });
    return;
  }

  if (meeting.hostUsername !== authUser.username) {
    res.status(403).json({
      ok: false,
      code: 'host_only',
      message: 'Only the meeting host can view the Host Engagement Dashboard.',
    });
    return;
  }

  const nowMs = Date.now();
  const meetingAiEnabled = meeting.settings?.enableAttentionAnalytics !== false;

  if (meeting.status === 'ended') {
    const emptyOverview = buildHostRoomOverview(
      [],
      {
        aggregateAvailable: false,
        optedInParticipantsCount: 0,
        minCohortRequired: MIN_AGGREGATE_COHORT,
        recentChatParticipantsCount: null,
        recentSpeechParticipantsCount: null,
        activeHandsCount: null,
        recentReactionParticipantsCount: null,
        note: 'Meeting has ended; transient engagement signals were cleared.',
      },
      meetingAiEnabled,
    );
    res.json({
      ok: true,
      meetingCode,
      meetingStatus: 'ended',
      meetingAiEnabled,
      evaluatedAt: new Date(nowMs).toISOString(),
      overview: emptyOverview,
      participants: [],
      privacy: {
        hostOnly: true,
        storesRawFrames: false,
        storesFacialLandmarks: false,
        storesRawHeadAngles: false,
        recordsSpeechContent: false,
        storesChatContent: false,
        emotionRecognition: false,
        cognitiveAttentionClaimed: false,
        minAggregateCohort: MIN_AGGREGATE_COHORT,
      },
    });
    return;
  }

  const activeParticipants = getActiveRoomParticipants(meetingCode);
  const connectedUserIds = new Set(activeParticipants.map((p) => p.userId));
  const disconnectedParticipants = getDisconnectedParticipants(meetingCode, nowMs).filter(
    (p) => !connectedUserIds.has(p.userId),
  );

  const validObjectIds = [
    ...activeParticipants.map((p) => p.userId),
    ...disconnectedParticipants.map((p) => p.userId),
  ].filter((id) => mongoose.isValidObjectId(id));

  const consentByUserId = new Map<string, { attention: boolean; voice: boolean }>();
  if (validObjectIds.length > 0) {
    const users = await UserModel.find(
      { _id: { $in: validObjectIds } },
      { privacyConsent: 1 },
    ).lean<
      Array<{
        _id: mongoose.Types.ObjectId;
        privacyConsent?: { attentionAnalyticsOptIn?: boolean; voiceModerationOptIn?: boolean };
      }>
    >();
    for (const u of users) {
      consentByUserId.set(String(u._id), {
        attention: u.privacyConsent?.attentionAnalyticsOptIn !== false,
        voice: u.privacyConsent?.voiceModerationOptIn !== false,
      });
    }
  }

  const meetingSpeechPossible =
    meeting.settings?.enableSpokenToxicity !== false ||
    Boolean(meeting.settings?.enableMeetingTranscription);

  const connectedCards = activeParticipants.map((p) => {
    const consentRec = consentByUserId.get(p.userId);
    const userConsentOptIn = consentRec ? consentRec.attention : true;
    const voiceModOptIn = consentRec ? consentRec.voice : true;
    const snap = getUserSignalStateSnapshot(meetingCode, p.userId, nowMs);
    const effectiveOptIn = userConsentOptIn && snap.optInForAggregate;
    const speechAnalysisEnabled =
      snap.speech.analysisEnabled !== null
        ? snap.speech.analysisEnabled
        : voiceModOptIn && meetingSpeechPossible;

    return buildHostParticipantEngagementCard({
      socketId: p.socketId,
      userId: p.userId,
      username: p.username,
      displayName: p.displayName,
      role: p.role,
      joinedAt: p.joinedAt,
      connectionStatus: 'connected',
      disconnectedAt: null,
      cameraEnabled: p.videoEnabled,
      micEnabled: p.audioEnabled,
      screenShareEnabled: p.screenShareEnabled,
      meetingAiEnabled,
      userConsentOptIn: effectiveOptIn,
      nowMs,
      visual: effectiveOptIn ? snap.visual : undefined,
      audio: effectiveOptIn ? snap.audio : undefined,
      speech: effectiveOptIn
        ? {
            speechTimestampsMs: snap.speech.speechTimestampsMs,
            lastSource: snap.speech.lastSource,
            analysisAvailable: snap.speech.analysisAvailable,
            analysisEnabled: speechAnalysisEnabled,
          }
        : undefined,
      chat: effectiveOptIn
        ? { available: true, eventTimestampsMs: snap.interactions.chatTimestampsMs }
        : undefined,
      meetingActions: effectiveOptIn
        ? {
            available: true,
            handRaised: p.handRaised || snap.interactions.handRaised,
            handRaisedAtMs: p.handRaisedAt
              ? Date.parse(p.handRaisedAt)
              : snap.interactions.handRaisedAtMs,
            recentHandEventMs: snap.interactions.recentHandEventMs,
            reactionTimestampsMs: snap.interactions.reactionTimestampsMs,
          }
        : undefined,
      polls: effectiveOptIn
        ? {
            implemented: true,
            responseTimestampsMs: snap.interactions.pollResponseTimestampsMs,
          }
        : { implemented: true, responseTimestampsMs: [] },
    });
  });

  const disconnectedCards = disconnectedParticipants.map((p) => {
    const consentRec = consentByUserId.get(p.userId);
    const userConsentOptIn = consentRec ? consentRec.attention : true;
    return buildHostParticipantEngagementCard({
      socketId: `disconnected:${p.userId}`,
      userId: p.userId,
      username: p.username,
      displayName: p.displayName,
      role: p.role,
      joinedAt: p.joinedAt,
      connectionStatus: 'disconnected',
      disconnectedAt: p.disconnectedAt,
      cameraEnabled: false,
      micEnabled: false,
      screenShareEnabled: false,
      meetingAiEnabled,
      userConsentOptIn,
      nowMs,
      polls: { implemented: true, responseTimestampsMs: [] },
    });
  });

  const cards = [...connectedCards, ...disconnectedCards].sort((a, b) => {
    // Keep host first, connected before disconnected, then alphabetical by display name (never ranked by activity!)
    if (a.role !== b.role) return a.role === 'host' ? -1 : 1;
    if (a.connectionStatus !== b.connectionStatus) {
      return a.connectionStatus === 'connected' ? -1 : 1;
    }
    return a.displayName.localeCompare(b.displayName);
  });

  const aggregate = getPrivacySafeAggregateSnapshot(meetingCode, 180_000, nowMs);
  const overview = buildHostRoomOverview(cards, aggregate, meetingAiEnabled);

  res.json({
    ok: true,
    meetingCode,
    meetingStatus: meeting.status,
    meetingAiEnabled,
    evaluatedAt: new Date(nowMs).toISOString(),
    overview,
    participants: cards,
    privacy: {
      hostOnly: true,
      storesRawFrames: false,
      storesFacialLandmarks: false,
      storesRawHeadAngles: false,
      recordsSpeechContent: false,
      storesChatContent: false,
      emotionRecognition: false,
      cognitiveAttentionClaimed: false,
      minAggregateCohort: MIN_AGGREGATE_COHORT,
    },
  });
});

