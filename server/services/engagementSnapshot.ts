import mongoose from 'mongoose';
import type { ParticipantSignalAvailabilityRecord } from '../../shared/attendanceTypes.ts';
import {
  buildHostParticipantEngagementCard,
  buildHostRoomOverview,
} from '../../shared/engagementEngine.ts';
import type { IMeeting } from '../models/Meeting.ts';
import { UserModel } from '../models/User.ts';
import type { LiveSignalSnapshotInput } from './attendanceService.ts';
import {
  getDisconnectedParticipants,
  getPrivacySafeAggregateSnapshot,
  getUserSignalStateSnapshot,
} from './engagementStore.ts';

export interface ActiveParticipantLite {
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
  joinedAt: string;
}

export async function buildLiveSignalSnapshotForMeeting(params: {
  meeting: {
    meetingCode: string;
    settings?: Partial<IMeeting['settings']>;
  };
  activeParticipants: ActiveParticipantLite[];
  nowMs?: number;
}): Promise<LiveSignalSnapshotInput | null> {
  const nowMs = params.nowMs ?? Date.now();
  const code = params.meeting.meetingCode.trim().toLowerCase();
  const active = params.activeParticipants;
  const connectedIds = new Set(active.map((p) => p.userId));
  const disconnected = getDisconnectedParticipants(code, nowMs).filter(
    (p) => !connectedIds.has(p.userId),
  );

  if (active.length === 0 && disconnected.length === 0) {
    return null;
  }

  const validObjectIds = [
    ...active.map((p) => p.userId),
    ...disconnected.map((p) => p.userId),
  ].filter((id) => mongoose.isValidObjectId(id));

  const consentByUserId = new Map<string, { attention: boolean; voice: boolean }>();
  if (mongoose.connection.readyState === 1 && validObjectIds.length > 0) {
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

  const meetingAiEnabled = params.meeting.settings?.enableAttentionAnalytics !== false;
  const meetingSpeechPossible =
    params.meeting.settings?.enableSpokenToxicity !== false ||
    Boolean(params.meeting.settings?.enableMeetingTranscription);

  const cards = [
    ...active.map((p) => {
      const consent = consentByUserId.get(p.userId);
      const userConsentOptIn = consent ? consent.attention : true;
      const voiceModOptIn = consent ? consent.voice : true;
      const snap = getUserSignalStateSnapshot(code, p.userId, nowMs);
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
    }),
    ...disconnected.map((p) => {
      const consent = consentByUserId.get(p.userId);
      const userConsentOptIn = consent ? consent.attention : true;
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
    }),
  ];

  const aggregate = getPrivacySafeAggregateSnapshot(code, 180_000, nowMs);
  const overview = buildHostRoomOverview(cards, aggregate, meetingAiEnabled);

  const perParticipant = new Map<string, ParticipantSignalAvailabilityRecord>();
  let speechAvailableParticipants = 0;

  for (const card of cards) {
    const optedOut = card.consentStatus === 'opted_out';
    const visualAvailable =
      !optedOut &&
      card.faceVisibility.status !== 'unavailable' &&
      card.faceVisibility.status !== 'camera_off' &&
      card.faceVisibility.status !== 'opted_out' &&
      card.faceVisibility.status !== 'disconnected';
    const speechAvailable =
      !optedOut &&
      (card.speechParticipation.isRecent ||
        card.speechParticipation.status === 'recent_speech' ||
        card.speechParticipation.status === 'no_recent_speech');
    if (speechAvailable) speechAvailableParticipants += 1;

    perParticipant.set(card.userId, {
      visualSignalAvailable: visualAvailable,
      speechSignalAvailable: speechAvailable,
      optedOut,
      insufficientData: card.classification.status === 'insufficient_data',
      visualStatusSummary: optedOut ? 'Opted out' : card.faceVisibility.label,
      speechStatusSummary: optedOut ? 'Analysis disabled' : card.speechParticipation.label,
    });
  }

  return {
    meetingAiEnabled,
    visualAvailableParticipants: overview.visualSignalsAvailableCount,
    visualUnavailableParticipants: Math.max(
      0,
      cards.length - overview.visualSignalsAvailableCount - overview.optedOutParticipants,
    ),
    speechAvailableParticipants,
    optedOutParticipants: overview.optedOutParticipants,
    insufficientDataParticipants: overview.insufficientDataCount,
    perParticipant,
  };
}
