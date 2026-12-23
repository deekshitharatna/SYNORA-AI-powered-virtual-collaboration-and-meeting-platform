/**
 * SYNORA Phase 5 — Host Participant Engagement Dashboard Tests
 *
 * Covers:
 * - Unit tests for buildHostParticipantEngagementCard & buildHostRoomOverview
 * - Ephemeral store consent sync, immediate opt-out wiping, and leave cleanup
 * - Live API & Socket.IO integration tests against TEST_BASE_URL (default http://127.0.0.1:3000)
 *
 * Run with:
 *   npx tsx --test tests/hostEngagementDashboard.test.ts
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { io as ioClient, type Socket } from 'socket.io-client';
import {
  DEFAULT_VALIDITY_WINDOWS_MS,
  buildHostParticipantEngagementCard,
  buildHostRoomOverview,
} from '../shared/engagementEngine.ts';
import {
  MIN_AGGREGATE_COHORT,
  clearAllEngagementStoresForTest,
  clearParticipantAudioSignal,
  clearParticipantLiveSignals,
  clearParticipantVisualSignal,
  getPrivacySafeAggregateSnapshot,
  getUserSignalStateSnapshot,
  recordInteractionEvent,
  recordTransientClientSignal,
  syncParticipantConsent,
} from '../server/services/engagementStore.ts';

const BASE_TIME = Date.parse('2026-12-22T12:00:00.000Z');
const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';

const BANNED_LABELS = /\b(inattentive|distracted|bored|disengaged|lazy|unfocused)\b/i;

describe('Host Participant Engagement Dashboard (unit)', () => {
  it('quiet participant with camera + mic + chat available -> multiple_signals_available (never negative)', () => {
    const card = buildHostParticipantEngagementCard({
      socketId: 's1',
      userId: 'u1',
      username: 'alice',
      displayName: 'Alice',
      role: 'participant',
      joinedAt: new Date(BASE_TIME - 60_000).toISOString(),
      cameraEnabled: true,
      micEnabled: true,
      screenShareEnabled: false,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      nowMs: BASE_TIME,
      visual: {
        faceStatus: 'face_detected',
        headPoseStatus: 'camera_aligned',
        confidence: 0.91,
        confidenceType: 'geometric_fit',
        lightingStatus: 'ok',
        timestampMs: BASE_TIME - 2_000,
      },
      audio: { lastActivityMs: null, currentlySpeaking: false },
      chat: { eventTimestampsMs: [] },
      meetingActions: {
        handRaised: false,
        handRaisedAtMs: null,
        recentHandEventMs: null,
        reactionTimestampsMs: [],
      },
      polls: { implemented: false },
    });

    assert.equal(card.classification.status, 'visual_signals_available');
    assert.equal(card.classification.label, 'Visual Signals Available');
    assert.equal(card.faceVisibility.status, 'face_detected');
    assert.equal(card.faceVisibility.confidence, 0.91);
    assert.equal(card.faceVisibility.confidenceType, 'geometric_fit');
    assert.equal(card.headPose.status, 'camera_aligned');
    assert.equal(card.headPose.poseSupported, true);
    assert.equal(card.signalAvailability.polls, 'not_implemented');
    assert.equal(card.availableSignalCount, 4);
    assert.ok(!BANNED_LABELS.test(card.classification.label));
    assert.ok(card.classification.explanation.length > 0);
  });

  it('muted participant with camera off -> visual_signals_unavailable & mic_muted (explicitly non-punitive)', () => {
    const card = buildHostParticipantEngagementCard({
      socketId: 's2',
      userId: 'u2',
      username: 'bob',
      displayName: 'Bob',
      role: 'participant',
      joinedAt: new Date(BASE_TIME - 60_000).toISOString(),
      cameraEnabled: false,
      micEnabled: false,
      screenShareEnabled: false,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      nowMs: BASE_TIME,
      visual: {
        faceStatus: 'face_detected',
        headPoseStatus: 'camera_aligned',
        confidence: 0.9,
        confidenceType: 'model',
        lightingStatus: 'ok',
        timestampMs: BASE_TIME - 1_000,
      },
      audio: { lastActivityMs: BASE_TIME - 500, currentlySpeaking: true },
      chat: { eventTimestampsMs: [] },
      meetingActions: {
        handRaised: false,
        handRaisedAtMs: null,
        recentHandEventMs: null,
        reactionTimestampsMs: [],
      },
      polls: { implemented: false },
    });

    assert.equal(card.classification.status, 'insufficient_data');
    assert.equal(card.faceVisibility.status, 'camera_off');
    assert.equal(card.faceVisibility.confidence, null);
    assert.equal(card.headPose.status, 'camera_off');
    assert.equal(card.audioParticipation.status, 'mic_muted');
    assert.match(card.audioParticipation.label, /not disengagement/i);
    assert.equal(card.speechParticipation.status, 'mic_muted');
    assert.ok(!BANNED_LABELS.test(card.classification.label));
  });

  it('voluntary chat/hand/reaction with camera off -> interaction_observed', () => {
    const card = buildHostParticipantEngagementCard({
      socketId: 's3',
      userId: 'u3',
      username: 'carol',
      displayName: 'Carol',
      role: 'participant',
      joinedAt: new Date(BASE_TIME - 120_000).toISOString(),
      cameraEnabled: false,
      micEnabled: false,
      screenShareEnabled: false,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      nowMs: BASE_TIME,
      chat: { eventTimestampsMs: [BASE_TIME - 10_000, BASE_TIME - 20_000] },
      meetingActions: {
        handRaised: true,
        handRaisedAtMs: BASE_TIME - 5_000,
        recentHandEventMs: BASE_TIME - 5_000,
        reactionTimestampsMs: [BASE_TIME - 3_000],
      },
      polls: { implemented: false },
    });

    assert.equal(card.classification.status, 'multiple_signals_available');
    assert.equal(card.chatInteraction.countInWindow, 2);
    assert.equal(card.meetingActions.handRaised, true);
    assert.equal(card.meetingActions.reactionCountInWindow, 1);
    assert.ok(card.classification.explanation.some((e) => /2 message/i.test(e)));
    assert.ok(card.classification.explanation.some((e) => /actual cognitive attention cannot be determined/i.test(e)));
  });

  it('opted-out participant -> participant_opted_out with ALL individual signals withheld', () => {
    const card = buildHostParticipantEngagementCard({
      socketId: 's4',
      userId: 'u4',
      username: 'dave',
      displayName: 'Dave',
      role: 'participant',
      joinedAt: new Date(BASE_TIME - 60_000).toISOString(),
      cameraEnabled: true,
      micEnabled: true,
      screenShareEnabled: false,
      meetingAiEnabled: true,
      userConsentOptIn: false,
      nowMs: BASE_TIME,
      visual: {
        faceStatus: 'face_detected',
        headPoseStatus: 'camera_aligned',
        confidence: 0.99,
        confidenceType: 'geometric_fit',
        lightingStatus: 'ok',
        timestampMs: BASE_TIME - 1_000,
      },
      audio: { lastActivityMs: BASE_TIME - 1_000, currentlySpeaking: true },
      chat: { eventTimestampsMs: [BASE_TIME - 1_000] },
      meetingActions: {
        handRaised: true,
        handRaisedAtMs: BASE_TIME - 1_000,
        recentHandEventMs: BASE_TIME - 1_000,
        reactionTimestampsMs: [BASE_TIME - 1_000],
      },
    });

    assert.equal(card.classification.status, 'participant_opted_out');
    assert.equal(card.consentStatus, 'opted_out');
    assert.equal(card.faceVisibility.status, 'opted_out');
    assert.equal(card.faceVisibility.confidence, null);
    assert.equal(card.headPose.status, 'opted_out');
    assert.equal(card.audioParticipation.status, 'opted_out');
    assert.equal(card.chatInteraction.countInWindow, 0);
    assert.equal(card.meetingActions.handRaised, false);
    assert.equal(card.recentInteractions.length, 0);
    assert.equal(card.lastSignalUpdateAt, null);
    assert.equal(card.availableSignalCount, 0);
    assert.equal(card.basePhase43Indicator, null);
  });

  it('expired visual and audio signals transition honestly to stale', () => {
    const card = buildHostParticipantEngagementCard({
      socketId: 's5',
      userId: 'u5',
      username: 'eve',
      displayName: 'Eve',
      role: 'participant',
      joinedAt: new Date(BASE_TIME - 120_000).toISOString(),
      cameraEnabled: true,
      micEnabled: true,
      screenShareEnabled: false,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      nowMs: BASE_TIME,
      visual: {
        faceStatus: 'face_detected',
        headPoseStatus: 'camera_aligned',
        confidence: 0.85,
        confidenceType: 'geometric_fit',
        lightingStatus: 'ok',
        timestampMs: BASE_TIME - (DEFAULT_VALIDITY_WINDOWS_MS.visualOrientationMs + 2_000),
      },
      audio: {
        lastActivityMs: BASE_TIME - (DEFAULT_VALIDITY_WINDOWS_MS.audioActivityMs + 2_000),
        currentlySpeaking: false,
      },
    });

    assert.equal(card.faceVisibility.status, 'stale');
    assert.equal(card.faceVisibility.isStale, true);
    assert.equal(card.faceVisibility.confidence, null);
    assert.equal(card.headPose.status, 'stale');
    assert.equal(card.audioParticipation.status, 'stale');
  });

  it('buildHostRoomOverview respects k >= 3 privacy cohort gate for aggregate counts', () => {
    const cardA = buildHostParticipantEngagementCard({
      socketId: 'a',
      userId: 'ua',
      username: 'alice',
      displayName: 'Alice',
      role: 'host',
      joinedAt: new Date(BASE_TIME).toISOString(),
      cameraEnabled: true,
      micEnabled: true,
      screenShareEnabled: false,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      nowMs: BASE_TIME,
      chat: { eventTimestampsMs: [BASE_TIME - 2_000] },
    });
    const cardB = buildHostParticipantEngagementCard({
      socketId: 'b',
      userId: 'ub',
      username: 'bob',
      displayName: 'Bob',
      role: 'participant',
      joinedAt: new Date(BASE_TIME).toISOString(),
      cameraEnabled: false,
      micEnabled: false,
      screenShareEnabled: false,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      nowMs: BASE_TIME,
    });
    const cardC = buildHostParticipantEngagementCard({
      socketId: 'c',
      userId: 'uc',
      username: 'carol',
      displayName: 'Carol',
      role: 'participant',
      joinedAt: new Date(BASE_TIME).toISOString(),
      cameraEnabled: true,
      micEnabled: true,
      screenShareEnabled: false,
      meetingAiEnabled: true,
      userConsentOptIn: false,
      nowMs: BASE_TIME,
    });

    const belowOverview = buildHostRoomOverview(
      [cardA, cardB, cardC],
      {
        aggregateAvailable: false,
        optedInParticipantsCount: 2,
        minCohortRequired: MIN_AGGREGATE_COHORT,
        recentChatParticipantsCount: null,
        activeHandsCount: null,
        recentReactionParticipantsCount: null,
        note: 'Need 3 opted-in participants.',
      },
      true,
    );
    assert.equal(belowOverview.totalActiveParticipants, 3);
    assert.equal(belowOverview.optedOutParticipants, 1);
    assert.equal(belowOverview.optedInParticipants, 2);
    assert.equal(belowOverview.aggregatePrivacyGate.cohortMet, false);
    assert.equal(belowOverview.recentVoluntaryInteractionsCount, null);
    assert.equal(belowOverview.recentChatParticipantsCount, null);

    const cardD = buildHostParticipantEngagementCard({
      socketId: 'd',
      userId: 'ud',
      username: 'dan',
      displayName: 'Dan',
      role: 'participant',
      joinedAt: new Date(BASE_TIME).toISOString(),
      cameraEnabled: true,
      micEnabled: true,
      screenShareEnabled: false,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      nowMs: BASE_TIME,
      visual: {
        faceStatus: 'face_detected',
        headPoseStatus: 'camera_aligned',
        confidence: 0.88,
        confidenceType: 'geometric_fit',
        lightingStatus: 'ok',
        timestampMs: BASE_TIME - 1_000,
      },
    });
    const metOverview = buildHostRoomOverview(
      [cardA, cardB, cardC, cardD],
      {
        aggregateAvailable: true,
        optedInParticipantsCount: 3,
        minCohortRequired: MIN_AGGREGATE_COHORT,
        recentChatParticipantsCount: 1,
        activeHandsCount: 0,
        recentReactionParticipantsCount: 0,
        note: 'Aggregate available.',
      },
      true,
    );
    assert.equal(metOverview.aggregatePrivacyGate.cohortMet, true);
    assert.equal(metOverview.visualSignalsAvailableCount, 1);
    assert.equal(metOverview.recentVoluntaryInteractionsCount, 1);
    assert.equal(metOverview.recentChatParticipantsCount, 1);
  });
});

describe('engagementStore transient signal lifecycle (unit)', () => {
  beforeEach(() => clearAllEngagementStoresForTest());
  afterEach(() => clearAllEngagementStoresForTest());

  it('wipes transient visual/audio signals immediately on opt-out, media off, and room exit', () => {
    const code = 'syn-p5-store';
    syncParticipantConsent(code, 'u1', true, BASE_TIME);
    recordTransientClientSignal(
      code,
      'u1',
      {
        optIn: true,
        visual: {
          faceStatus: 'face_detected',
          headPoseStatus: 'camera_aligned',
          confidence: 0.92,
          confidenceType: 'geometric_fit',
          lightingStatus: 'ok',
          timestampMs: BASE_TIME,
        },
        audio: { active: true, speaking: true, timestampMs: BASE_TIME },
      },
      BASE_TIME,
    );
    recordInteractionEvent(code, 'u1', 'chat', { optInForAggregate: true, timestampMs: BASE_TIME });

    const before = getUserSignalStateSnapshot(code, 'u1', BASE_TIME);
    assert.equal(before.visual.faceStatus, 'face_detected');
    assert.equal(before.audio.currentlySpeaking, true);
    assert.equal(before.interactions.chatTimestampsMs.length, 1);

    // Camera off clears visual only
    clearParticipantVisualSignal(code, 'u1');
    assert.equal(getUserSignalStateSnapshot(code, 'u1', BASE_TIME).visual.faceStatus, null);
    assert.equal(getUserSignalStateSnapshot(code, 'u1', BASE_TIME).audio.currentlySpeaking, true);

    // Mic mute clears audio only
    clearParticipantAudioSignal(code, 'u1');
    assert.equal(getUserSignalStateSnapshot(code, 'u1', BASE_TIME).audio.lastActivityMs, null);

    // Opt-out immediately wipes everything and excludes from aggregate
    recordTransientClientSignal(
      code,
      'u1',
      {
        optIn: true,
        visual: {
          faceStatus: 'face_detected',
          headPoseStatus: 'camera_aligned',
          confidence: 0.88,
          confidenceType: 'model',
          lightingStatus: 'ok',
          timestampMs: BASE_TIME,
        },
      },
      BASE_TIME,
    );
    syncParticipantConsent(code, 'u1', false, BASE_TIME);
    const optedOutSnap = getUserSignalStateSnapshot(code, 'u1', BASE_TIME);
    assert.equal(optedOutSnap.optInForAggregate, false);
    assert.equal(optedOutSnap.visual.faceStatus, null);
    assert.equal(optedOutSnap.audio.lastActivityMs, null);
    assert.equal(optedOutSnap.interactions.chatTimestampsMs.length, 0);
    assert.equal(getPrivacySafeAggregateSnapshot(code, 180_000, BASE_TIME).optedInParticipantsCount, 0);

    // Leave clears transient live signals while keeping store safe
    syncParticipantConsent(code, 'u2', true, BASE_TIME);
    recordTransientClientSignal(
      code,
      'u2',
      {
        optIn: true,
        visual: {
          faceStatus: 'face_detected',
          headPoseStatus: 'off_axis',
          confidence: 0.8,
          confidenceType: 'geometric_fit',
          lightingStatus: 'ok',
          timestampMs: BASE_TIME,
        },
      },
      BASE_TIME,
    );
    clearParticipantLiveSignals(code, 'u2');
    assert.equal(getUserSignalStateSnapshot(code, 'u2', BASE_TIME).visual.faceStatus, null);
  });
});

async function apiJson(
  path: string,
  options: { method?: string; token?: string; body?: unknown } = {},
) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: options.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  return { status: res.status, data };
}

function connectSocket(token: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const sock = ioClient(BASE_URL, {
      auth: { token },
      transports: ['websocket'],
      timeout: 8000,
    });
    const timer = setTimeout(() => {
      sock.disconnect();
      reject(new Error('Socket connection timed out'));
    }, 8000);
    sock.once('connect', () => {
      clearTimeout(timer);
      resolve(sock);
    });
    sock.once('connect_error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function emitAck(sock: Socket, event: string, payload: unknown): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Socket ack timeout for ${event}`)), 8000);
    sock.emit(event, payload, (res: Record<string, any>) => {
      clearTimeout(timer);
      resolve(res ?? {});
    });
  });
}

describe('Phase 5 Host Engagement Dashboard API & Socket.IO (live integration)', () => {
  it('enforces host-only RBAC, live join/leave, signal updates, consent revocation, and privacy boundaries', async () => {
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const hostCreds = {
      displayName: 'P5 Host',
      username: `p5host${suffix}`,
      email: `p5host${suffix}@example.test`,
      password: `Synora!${suffix}`,
    };
    const guestCreds = {
      displayName: 'P5 Guest',
      username: `p5guest${suffix}`,
      email: `p5guest${suffix}@example.test`,
      password: `Synora!${suffix}`,
    };
    const optOutCreds = {
      displayName: 'P5 OptOut',
      username: `p5optout${suffix}`,
      email: `p5optout${suffix}@example.test`,
      password: `Synora!${suffix}`,
      privacyConsent: { attentionAnalyticsOptIn: false },
    };
    const outsiderCreds = {
      displayName: 'P5 Outsider',
      username: `p5out${suffix}`,
      email: `p5out${suffix}@example.test`,
      password: `Synora!${suffix}`,
    };

    const [hostReg, guestReg, optOutReg, outReg] = await Promise.all([
      apiJson('/api/auth/register', { method: 'POST', body: hostCreds }),
      apiJson('/api/auth/register', { method: 'POST', body: guestCreds }),
      apiJson('/api/auth/register', { method: 'POST', body: optOutCreds }),
      apiJson('/api/auth/register', { method: 'POST', body: outsiderCreds }),
    ]);
    assert.equal(hostReg.status, 201);
    assert.equal(guestReg.status, 201);
    assert.equal(optOutReg.status, 201);
    assert.equal(outReg.status, 201);

    const hostToken = hostReg.data.token as string;
    const guestToken = guestReg.data.token as string;
    const optOutToken = optOutReg.data.token as string;
    const outsiderToken = outReg.data.token as string;

    const created = await apiJson('/api/meetings', {
      method: 'POST',
      token: hostToken,
      body: { title: `P5 Dashboard ${suffix}` },
    });
    assert.equal(created.status, 201);
    const meetingCode = created.data.meeting.meetingCode as string;

    let hostSock: Socket | null = null;
    let guestSock: Socket | null = null;
    let optOutSock: Socket | null = null;

    try {
      await apiJson(`/api/meetings/${encodeURIComponent(meetingCode)}/invitations`, {
        method: 'POST',
        token: hostToken,
        body: { username: guestCreds.username },
      });
      await apiJson(`/api/meetings/${encodeURIComponent(meetingCode)}/invitations`, {
        method: 'POST',
        token: hostToken,
        body: { username: optOutCreds.username },
      });

      // Unauthenticated -> 401
      const unauth = await apiJson(`/api/engagement/${encodeURIComponent(meetingCode)}/host-dashboard`);
      assert.equal(unauth.status, 401);

      // Non-host invited participant -> 403 host_only
      const guestDeny = await apiJson(`/api/engagement/${encodeURIComponent(meetingCode)}/host-dashboard`, {
        token: guestToken,
      });
      assert.equal(guestDeny.status, 403);
      assert.equal(guestDeny.data.code, 'host_only');

      // Outsider -> 403 host_only
      const outDeny = await apiJson(`/api/engagement/${encodeURIComponent(meetingCode)}/host-dashboard`, {
        token: outsiderToken,
      });
      assert.equal(outDeny.status, 403);

      // Enter lobby for host so meeting becomes active
      const hostLobby = await apiJson(`/api/meetings/${encodeURIComponent(meetingCode)}/join`, {
        method: 'POST',
        token: hostToken,
      });
      assert.equal(hostLobby.status, 200);
      await apiJson(`/api/meetings/${encodeURIComponent(meetingCode)}/join`, {
        method: 'POST',
        token: guestToken,
      });
      await apiJson(`/api/meetings/${encodeURIComponent(meetingCode)}/join`, {
        method: 'POST',
        token: optOutToken,
      });

      // Connect all three sockets & join room
      [hostSock, guestSock, optOutSock] = await Promise.all([
        connectSocket(hostToken),
        connectSocket(guestToken),
        connectSocket(optOutToken),
      ]);

      await emitAck(hostSock, 'meeting:join', { meetingCode, audioEnabled: false, videoEnabled: false });
      await emitAck(guestSock, 'meeting:join', { meetingCode, audioEnabled: true, videoEnabled: true });
      await emitAck(optOutSock, 'meeting:join', { meetingCode, audioEnabled: true, videoEnabled: true });

      // Guest sends consented minimal visual signal update
      const sigAck = await emitAck(guestSock, 'engagement:signal-update', {
        meetingCode,
        visual: {
          faceStatus: 'face_detected',
          headPoseStatus: 'camera_aligned',
          confidence: 0.9,
          confidenceType: 'geometric_fit',
          lightingStatus: 'ok',
        },
        audio: { active: false, speaking: false },
      });
      assert.equal(sigAck.ok, true);
      assert.equal(sigAck.accepted, true);

      // Opted-out user attempts to send visual signal -> MUST be rejected/ignored
      const optOutAck = await emitAck(optOutSock, 'engagement:signal-update', {
        meetingCode,
        visual: {
          faceStatus: 'face_detected',
          headPoseStatus: 'camera_aligned',
          confidence: 0.95,
          confidenceType: 'geometric_fit',
          lightingStatus: 'ok',
        },
      });
      assert.equal(optOutAck.ok, true);
      assert.equal(optOutAck.accepted, false);
      assert.equal(optOutAck.reason, 'opted_out');

      // Host fetches live dashboard
      const dash = await apiJson(`/api/engagement/${encodeURIComponent(meetingCode)}/host-dashboard`, {
        token: hostToken,
      });
      assert.equal(dash.status, 200);
      assert.equal(dash.data.ok, true);
      assert.equal(dash.data.privacy.cognitiveAttentionClaimed, false);
      assert.equal(dash.data.privacy.storesRawFrames, false);
      assert.equal(dash.data.overview.totalActiveParticipants, 3);
      assert.equal(dash.data.overview.optedOutParticipants, 1);
      assert.equal(dash.data.overview.visualSignalsAvailableCount, 1);
      // Only 2 opted-in participants (< 3 cohort) -> aggregate voluntary counts MUST stay null
      assert.equal(dash.data.overview.aggregatePrivacyGate.cohortMet, false);
      assert.equal(dash.data.overview.recentVoluntaryInteractionsCount, null);

      const cards = dash.data.participants as Array<Record<string, any>>;
      const hostCard = cards.find((c) => c.username === hostCreds.username)!;
      const guestCard = cards.find((c) => c.username === guestCreds.username)!;
      const optOutCard = cards.find((c) => c.username === optOutCreds.username)!;

      assert.equal(hostCard.classification.status, 'insufficient_data');
      assert.equal(hostCard.audioParticipation.status, 'mic_muted');
      assert.equal(guestCard.classification.status, 'visual_signals_available');
      assert.equal(guestCard.faceVisibility.status, 'face_detected');
      assert.equal(guestCard.headPose.status, 'camera_aligned');
      assert.equal(optOutCard.classification.status, 'participant_opted_out');
      assert.equal(optOutCard.faceVisibility.status, 'opted_out');
      assert.equal(optOutCard.faceVisibility.confidence, null);

      // Guest has visual face_detected + sends a real reaction -> becomes multiple_signals_available
      const reactAck = await emitAck(guestSock, 'engagement:reaction', { meetingCode, emoji: '👍' });
      assert.equal(reactAck.ok, true);

      const afterReact = await apiJson(`/api/engagement/${encodeURIComponent(meetingCode)}/host-dashboard`, {
        token: hostToken,
      });
      const guestAfterReact = (afterReact.data.participants as Array<Record<string, any>>).find(
        (c) => c.username === guestCreds.username,
      )!;
      assert.equal(guestAfterReact.classification.status, 'multiple_signals_available');
      assert.equal(guestAfterReact.meetingActions.reactionCountInWindow, 1);

      // Guest revokes consent live via PATCH /api/auth/consent -> immediately becomes participant_opted_out
      const revokeRes = await apiJson('/api/auth/consent', {
        method: 'PATCH',
        token: guestToken,
        body: { attentionAnalyticsOptIn: false },
      });
      assert.equal(revokeRes.status, 200);

      const afterRevoke = await apiJson(`/api/engagement/${encodeURIComponent(meetingCode)}/host-dashboard`, {
        token: hostToken,
      });
      const guestAfterRevoke = (afterRevoke.data.participants as Array<Record<string, any>>).find(
        (c) => c.username === guestCreds.username,
      )!;
      assert.equal(guestAfterRevoke.classification.status, 'participant_opted_out');
      assert.equal(guestAfterRevoke.faceVisibility.status, 'opted_out');
      assert.equal(guestAfterRevoke.meetingActions.reactionCountInWindow, 0);
      assert.equal(afterRevoke.data.overview.optedOutParticipants, 2);

      // Opt-out participant leaves -> transitions neutrally to Disconnected (zero live signals)
      optOutSock.disconnect();
      optOutSock = null;
      await new Promise((r) => setTimeout(r, 250));

      const afterLeave = await apiJson(`/api/engagement/${encodeURIComponent(meetingCode)}/host-dashboard`, {
        token: hostToken,
      });
      assert.equal(afterLeave.data.overview.totalActiveParticipants, 2);
      assert.equal(afterLeave.data.overview.connectedParticipants, 2);
      assert.equal(afterLeave.data.overview.disconnectedParticipants, 1);
      assert.equal(afterLeave.data.overview.totalParticipants, 3);
      const departedCard = (afterLeave.data.participants as Array<Record<string, any>>).find(
        (c) => c.username === optOutCreds.username,
      );
      assert.ok(departedCard);
      assert.equal(departedCard.connectionStatus, 'disconnected');
      assert.equal(departedCard.classification.status, 'disconnected');
      assert.equal(departedCard.availableSignalCount, 0);
      assert.equal(departedCard.faceVisibility.status, 'disconnected');
    } finally {
      hostSock?.disconnect();
      guestSock?.disconnect();
      optOutSock?.disconnect();
      await apiJson(`/api/meetings/${encodeURIComponent(meetingCode)}/end`, {
        method: 'POST',
        token: hostToken,
      }).catch(() => {});
    }
  });
});
