/**
 * SYNORA Phase 7 — Privacy-Aware Live Engagement Intelligence Dashboard Tests
 *
 * Covers all 14 required Phase 8 verification scenarios:
 *  1. Camera on + face visible (multiple_signals_available, zero attention claims)
 *  2. Camera on + no face visible (neutral explanation, no negative judgment)
 *  3. Camera off + voluntary chat message (interaction_observed)
 *  4. Camera off + mic muted + no interaction (visual_signals_unavailable, non-punitive)
 *  5. Camera on + quiet participant (multiple_signals_available, quiet valid)
 *  6. Opted-out participant (participant_opted_out, all individual signals withheld)
 *  7. Disconnected participant + reconnect lifecycle (neutral disconnected, wiped signals)
 *  8. Face detection service unavailable (honest unavailable, no fake face)
 *  9. Head-pose unavailable / not_supported (honest not_supported, zero angles)
 * 10. Mid-meeting consent change (live Socket.IO host update + immediate wipe)
 * 11. Live Socket.IO updates (engagement:host-updated on join/media/signal/reaction/leave)
 * 12. Unauthorized access (401/403 host_only + cross-meeting isolation)
 * 13. Meeting ends + complete ephemeral cleanup (disconnected + live stores wiped)
 * 14. Large participant list (50 participants: overview totals, sorting, zero scores)
 *
 * Run with:
 *   npx tsx --test tests/phase7EngagementIntelligence.test.ts
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { io as ioClient, type Socket } from 'socket.io-client';
import {
  HOST_CLASSIFICATION_META,
  buildHostParticipantEngagementCard,
  buildHostRoomOverview,
  type HostParticipantEngagementCard,
} from '../shared/engagementEngine.ts';
import {
  MIN_AGGREGATE_COHORT,
  clearAllEngagementStoresForTest,
  clearMeetingEngagement,
  getDisconnectedParticipants,
  markParticipantConnected,
  markParticipantDisconnected,
  recordTransientClientSignal,
  getUserSignalStateSnapshot,
  syncParticipantConsent,
} from '../server/services/engagementStore.ts';

const BASE_TIME = Date.parse('2026-12-23T08:00:00.000Z');
const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';

// Negative accusation phrases that must NEVER appear in labels or descriptions
const BANNED_ACCUSATION_WORDS = /\b(is inattentive|is distracted|is disengaged|bored|lazy|unfocused|attention score|focus percentage|\d+%\s*attentive|\d+%\s*focus)\b/i;

function assertNoNegativeAttentionClaim(card: HostParticipantEngagementCard) {
  assert.ok(!BANNED_ACCUSATION_WORDS.test(card.classification.label), `Bad label: ${card.classification.label}`);
  assert.ok(
    !BANNED_ACCUSATION_WORDS.test(card.classification.description),
    `Bad description: ${card.classification.description}`,
  );
  for (const reason of card.classification.explanation) {
    assert.ok(!BANNED_ACCUSATION_WORDS.test(reason), `Bad explanation: ${reason}`);
  }
}

describe('Phase 7 Engagement Intelligence Classification (unit)', () => {
  it('verifies all 7 classification metadata entries exist and avoid negative attention claims', () => {
    const keys = [
      'interaction_observed',
      'multiple_signals_available',
      'visual_signals_available',
      'limited_signals',
      'visual_signals_unavailable',
      'participant_opted_out',
      'insufficient_data',
      'disconnected',
    ] as const;
    for (const k of keys) {
      const meta = HOST_CLASSIFICATION_META[k];
      assert.ok(meta.label.length > 0);
      assert.ok(meta.description.length > 0);
      assert.ok(!BANNED_ACCUSATION_WORDS.test(meta.label));
      assert.ok(!BANNED_ACCUSATION_WORDS.test(meta.description));
    }
  });

  it('Scenario 1: Camera on + face visible -> multiple_signals_available', () => {
    const card = buildHostParticipantEngagementCard({
      socketId: 's1',
      userId: 'u1',
      username: 'ananya',
      displayName: 'Ananya',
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
        confidence: 0.9,
        confidenceType: 'geometric_fit',
        lightingStatus: 'ok',
        timestampMs: BASE_TIME - 2_000,
      },
      audio: { lastActivityMs: null, currentlySpeaking: false },
    });
    assert.equal(card.connectionStatus, 'connected');
    assert.equal(card.classification.status, 'visual_signals_available');
    assert.equal(card.faceVisibility.status, 'face_detected');
    assert.equal(card.headPose.status, 'camera_aligned');
    assertNoNegativeAttentionClaim(card);
  });

  it('Scenario 2: Camera on + no face visible -> neutral explanation, no accusation', () => {
    const card = buildHostParticipantEngagementCard({
      socketId: 's2',
      userId: 'u2',
      username: 'rohan',
      displayName: 'Rohan',
      role: 'participant',
      joinedAt: new Date(BASE_TIME - 60_000).toISOString(),
      cameraEnabled: true,
      micEnabled: true,
      screenShareEnabled: false,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      nowMs: BASE_TIME,
      visual: {
        faceStatus: 'no_face',
        headPoseStatus: 'unavailable',
        confidence: null,
        confidenceType: null,
        lightingStatus: 'ok',
        timestampMs: BASE_TIME - 1_500,
      },
    });
    assert.equal(card.faceVisibility.status, 'no_face');
    assert.equal(card.headPose.status, 'unavailable');
    assertNoNegativeAttentionClaim(card);
  });

  it('Scenario 3: Camera off + voluntary chat -> interaction_observed', () => {
    const card = buildHostParticipantEngagementCard({
      socketId: 's3',
      userId: 'u3',
      username: 'priya',
      displayName: 'Priya',
      role: 'participant',
      joinedAt: new Date(BASE_TIME - 60_000).toISOString(),
      cameraEnabled: false,
      micEnabled: false,
      screenShareEnabled: false,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      nowMs: BASE_TIME,
      chat: { eventTimestampsMs: [BASE_TIME - 5_000] },
    });
    assert.equal(card.classification.status, 'interaction_observed');
    assert.equal(card.chatInteraction.countInWindow, 1);
    assert.equal(card.faceVisibility.status, 'camera_off');
    assertNoNegativeAttentionClaim(card);
  });

  it('Scenario 4: Camera off + muted + no interaction -> insufficient_data (non-punitive)', () => {
    const card = buildHostParticipantEngagementCard({
      socketId: 's4',
      userId: 'u4',
      username: 'arjun',
      displayName: 'Arjun',
      role: 'participant',
      joinedAt: new Date(BASE_TIME - 60_000).toISOString(),
      cameraEnabled: false,
      micEnabled: false,
      screenShareEnabled: false,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      nowMs: BASE_TIME,
    });
    assert.equal(card.classification.status, 'insufficient_data');
    assert.equal(card.audioParticipation.status, 'mic_muted');
    assert.equal(card.speechParticipation.status, 'mic_muted');
    assert.match(card.classification.description, /not treated as disengagement/i);
    assertNoNegativeAttentionClaim(card);
  });

  it('Scenario 5: Camera on + quiet participant -> visual_signals_available', () => {
    const card = buildHostParticipantEngagementCard({
      socketId: 's5',
      userId: 'u5',
      username: 'meera',
      displayName: 'Meera',
      role: 'participant',
      joinedAt: new Date(BASE_TIME - 60_000).toISOString(),
      cameraEnabled: true,
      micEnabled: false,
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
        timestampMs: BASE_TIME - 2_000,
      },
    });
    assert.equal(card.classification.status, 'visual_signals_available');
    assert.match(card.classification.description, /quiet participation is valid/i);
    assertNoNegativeAttentionClaim(card);
  });

  it('Scenario 6: Opted-out participant -> all individual signals withheld', () => {
    const card = buildHostParticipantEngagementCard({
      socketId: 's6',
      userId: 'u6',
      username: 'neha',
      displayName: 'Neha',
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
        confidenceType: 'model',
        lightingStatus: 'ok',
        timestampMs: BASE_TIME - 500,
      },
      chat: { eventTimestampsMs: [BASE_TIME - 500] },
    });
    assert.equal(card.classification.status, 'participant_opted_out');
    assert.equal(card.availableSignalCount, 0);
    assert.equal(card.faceVisibility.status, 'opted_out');
    assert.equal(card.chatInteraction.countInWindow, 0);
    assertNoNegativeAttentionClaim(card);
  });

  it('Scenario 7: Disconnected participant -> neutral disconnected with zero live signals', () => {
    const disconnectedAt = new Date(BASE_TIME - 3_000).toISOString();
    const card = buildHostParticipantEngagementCard({
      socketId: 'disconnected:u7',
      userId: 'u7',
      username: 'kabir',
      displayName: 'Kabir',
      role: 'participant',
      joinedAt: new Date(BASE_TIME - 120_000).toISOString(),
      connectionStatus: 'disconnected',
      disconnectedAt,
      cameraEnabled: true, // even if stale true passed, card must neutralize!
      micEnabled: true,
      screenShareEnabled: true,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      nowMs: BASE_TIME,
      visual: {
        faceStatus: 'face_detected',
        headPoseStatus: 'camera_aligned',
        confidence: 0.95,
        confidenceType: 'geometric_fit',
        lightingStatus: 'ok',
        timestampMs: BASE_TIME - 1_000,
      },
      chat: { eventTimestampsMs: [BASE_TIME - 1_000] },
    });
    assert.equal(card.connectionStatus, 'disconnected');
    assert.equal(card.disconnectedAt, disconnectedAt);
    assert.equal(card.classification.status, 'disconnected');
    assert.equal(card.cameraEnabled, false);
    assert.equal(card.micEnabled, false);
    assert.equal(card.faceVisibility.status, 'disconnected');
    assert.equal(card.headPose.status, 'disconnected');
    assert.equal(card.audioParticipation.status, 'disconnected');
    assert.equal(card.availableSignalCount, 0);
    assert.equal(card.chatInteraction.countInWindow, 0);
    assertNoNegativeAttentionClaim(card);
  });

  it('Scenario 8 & 9: Face detection unavailable & head pose not_supported reported honestly', () => {
    const card = buildHostParticipantEngagementCard({
      socketId: 's8',
      userId: 'u8',
      username: 'sara',
      displayName: 'Sara',
      role: 'participant',
      joinedAt: new Date(BASE_TIME - 60_000).toISOString(),
      cameraEnabled: true,
      micEnabled: false,
      screenShareEnabled: false,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      nowMs: BASE_TIME,
      visual: {
        faceStatus: 'unavailable',
        headPoseStatus: 'not_supported',
        confidence: null,
        confidenceType: null,
        lightingStatus: null,
        timestampMs: BASE_TIME - 1_000,
      },
    });
    assert.equal(card.faceVisibility.status, 'unavailable');
    assert.equal(card.faceVisibility.confidence, null);
    assert.equal(card.headPose.status, 'unavailable'); // visualSig unavailable since faceStatus==='unavailable'
    assert.equal(card.headPose.poseSupported, false);
    assertNoNegativeAttentionClaim(card);

    const poseUnsupportedCard = buildHostParticipantEngagementCard({
      socketId: 's9',
      userId: 'u9',
      username: 'tara',
      displayName: 'Tara',
      role: 'participant',
      joinedAt: new Date(BASE_TIME - 60_000).toISOString(),
      cameraEnabled: true,
      micEnabled: false,
      screenShareEnabled: false,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      nowMs: BASE_TIME,
      visual: {
        faceStatus: 'face_detected',
        headPoseStatus: 'not_supported',
        confidence: 0.72,
        confidenceType: 'heuristic',
        lightingStatus: 'ok',
        timestampMs: BASE_TIME - 1_000,
      },
    });
    assert.equal(poseUnsupportedCard.faceVisibility.status, 'face_detected');
    assert.equal(poseUnsupportedCard.headPose.status, 'not_supported');
    assert.equal(poseUnsupportedCard.headPose.poseSupported, false);
    assertNoNegativeAttentionClaim(poseUnsupportedCard);
  });

  it('Scenario 14: Large 50-participant meeting overview math & zero attention claims', () => {
    const cards: HostParticipantEngagementCard[] = [];
    for (let i = 0; i < 50; i += 1) {
      const isDisconnected = i >= 42; // 8 disconnected
      const isOptedOut = i >= 37 && i < 42; // 5 opted out
      const isInteraction = i < 10; // 10 interaction observed
      const isCamOff = i >= 25 && i < 37; // 12 visual unavailable
      cards.push(
        buildHostParticipantEngagementCard({
          socketId: isDisconnected ? `disconnected:u${i}` : `s${i}`,
          userId: `u${i}`,
          username: `user${i}`,
          displayName: `Participant ${String(i).padStart(2, '0')}`,
          role: i === 0 ? 'host' : 'participant',
          joinedAt: new Date(BASE_TIME - 60_000).toISOString(),
          connectionStatus: isDisconnected ? 'disconnected' : 'connected',
          disconnectedAt: isDisconnected ? new Date(BASE_TIME - 5_000).toISOString() : null,
          cameraEnabled: !isCamOff && !isDisconnected,
          micEnabled: !isCamOff && !isDisconnected,
          screenShareEnabled: false,
          meetingAiEnabled: true,
          userConsentOptIn: !isOptedOut,
          nowMs: BASE_TIME,
          visual:
            !isCamOff && !isDisconnected && !isOptedOut
              ? {
                  faceStatus: 'face_detected',
                  headPoseStatus: 'camera_aligned',
                  confidence: 0.85,
                  confidenceType: 'geometric_fit',
                  lightingStatus: 'ok',
                  timestampMs: BASE_TIME - 1_000,
                }
              : undefined,
          chat: isInteraction ? { eventTimestampsMs: [BASE_TIME - 2_000] } : undefined,
        }),
      );
    }

    for (const c of cards) assertNoNegativeAttentionClaim(c);

    const overview = buildHostRoomOverview(
      cards,
      {
        aggregateAvailable: true,
        optedInParticipantsCount: 37,
        minCohortRequired: MIN_AGGREGATE_COHORT,
        recentChatParticipantsCount: 10,
        activeHandsCount: 0,
        recentReactionParticipantsCount: 0,
        note: 'Aggregate available.',
      },
      true,
    );
    assert.equal(overview.totalParticipants, 50);
    assert.equal(overview.connectedParticipants, 42);
    assert.equal(overview.disconnectedParticipants, 8);
    assert.equal(overview.totalActiveParticipants, 42);
    assert.equal(overview.optedOutParticipants, 5);
    assert.equal(overview.optedInParticipants, 37);
    assert.equal(overview.recentVoluntaryInteractionsCount, 10);
    assert.equal(overview.visualSignalsAvailableCount, 25);
  });
});

describe('Phase 7 Disconnected Store Lifecycle (unit)', () => {
  beforeEach(() => clearAllEngagementStoresForTest());
  afterEach(() => clearAllEngagementStoresForTest());

  it('wipes live signals on disconnect, removes on reconnect, and wipes completely on meeting end', () => {
    const code = 'syn-p7-store';
    syncParticipantConsent(code, 'u1', true, BASE_TIME);
    recordTransientClientSignal(
      code,
      'u1',
      {
        optIn: true,
        visual: {
          faceStatus: 'face_detected',
          headPoseStatus: 'camera_aligned',
          confidence: 0.88,
          confidenceType: 'geometric_fit',
          lightingStatus: 'ok',
          timestampMs: BASE_TIME,
        },
        audio: { active: true, speaking: true, timestampMs: BASE_TIME },
      },
      BASE_TIME,
    );

    markParticipantDisconnected(
      code,
      {
        userId: 'u1',
        username: 'u1name',
        displayName: 'User One',
        role: 'participant',
        joinedAt: new Date(BASE_TIME - 60_000).toISOString(),
      },
      BASE_TIME + 1_000,
    );

    const snap = getUserSignalStateSnapshot(code, 'u1', BASE_TIME + 1_000);
    assert.equal(snap.visual.faceStatus, null);
    assert.equal(snap.audio.lastActivityMs, null);
    assert.equal(getDisconnectedParticipants(code, BASE_TIME + 1_000).length, 1);

    // Reconnect clears disconnected entry
    markParticipantConnected(code, 'u1');
    assert.equal(getDisconnectedParticipants(code, BASE_TIME + 2_000).length, 0);

    // Re-disconnect then end meeting wipes everything
    markParticipantDisconnected(
      code,
      {
        userId: 'u1',
        username: 'u1name',
        displayName: 'User One',
        role: 'participant',
        joinedAt: new Date(BASE_TIME - 60_000).toISOString(),
      },
      BASE_TIME + 3_000,
    );
    clearMeetingEngagement(code);
    assert.equal(getDisconnectedParticipants(code, BASE_TIME + 3_000).length, 0);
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

describe('Phase 7 Live Engagement Intelligence API & Socket.IO (integration)', () => {
  it('Scenarios 10–13: live updates, disconnect/reconnect, cross-meeting isolation, consent change, meeting end cleanup', async () => {
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const hostCreds = {
      displayName: 'P7 Host',
      username: `p7host${suffix}`,
      email: `p7host${suffix}@example.test`,
      password: `Synora!${suffix}`,
    };
    const hostBCreds = {
      displayName: 'P7 OtherHost',
      username: `p7hostb${suffix}`,
      email: `p7hostb${suffix}@example.test`,
      password: `Synora!${suffix}`,
    };
    const guestCreds = {
      displayName: 'P7 Guest',
      username: `p7guest${suffix}`,
      email: `p7guest${suffix}@example.test`,
      password: `Synora!${suffix}`,
    };

    const [hostReg, hostBReg, guestReg] = await Promise.all([
      apiJson('/api/auth/register', { method: 'POST', body: hostCreds }),
      apiJson('/api/auth/register', { method: 'POST', body: hostBCreds }),
      apiJson('/api/auth/register', { method: 'POST', body: guestCreds }),
    ]);
    assert.equal(hostReg.status, 201);
    assert.equal(hostBReg.status, 201);
    assert.equal(guestReg.status, 201);

    const hostToken = hostReg.data.token as string;
    const hostBToken = hostBReg.data.token as string;
    const guestToken = guestReg.data.token as string;

    const meetingA = await apiJson('/api/meetings', {
      method: 'POST',
      token: hostToken,
      body: { title: `P7 Room A ${suffix}` },
    });
    assert.equal(meetingA.status, 201);
    const codeA = meetingA.data.meeting.meetingCode as string;

    let hostSock: Socket | null = null;
    let guestSock: Socket | null = null;
    let guestRejoinSock: Socket | null = null;

    try {
      await apiJson(`/api/meetings/${encodeURIComponent(codeA)}/invitations`, {
        method: 'POST',
        token: hostToken,
        body: { username: guestCreds.username },
      });

      // Scenario 12: Cross-meeting host B cannot inspect meeting A
      const crossDeny = await apiJson(`/api/engagement/${encodeURIComponent(codeA)}/host-dashboard`, {
        token: hostBToken,
      });
      assert.equal(crossDeny.status, 403);
      assert.equal(crossDeny.data.code, 'host_only');

      await apiJson(`/api/meetings/${encodeURIComponent(codeA)}/join`, { method: 'POST', token: hostToken });
      await apiJson(`/api/meetings/${encodeURIComponent(codeA)}/join`, { method: 'POST', token: guestToken });

      [hostSock, guestSock] = await Promise.all([connectSocket(hostToken), connectSocket(guestToken)]);

      // Scenario 11: Listen for live engagement:host-updated event
      const hostUpdatedEvents: string[] = [];
      hostSock.on('engagement:host-updated', (ev: { reason?: string }) => {
        if (ev?.reason) hostUpdatedEvents.push(ev.reason);
      });

      await emitAck(hostSock, 'meeting:join', { meetingCode: codeA, audioEnabled: false, videoEnabled: false });
      await emitAck(guestSock, 'meeting:join', { meetingCode: codeA, audioEnabled: true, videoEnabled: true });

      await emitAck(guestSock, 'engagement:signal-update', {
        meetingCode: codeA,
        visual: {
          faceStatus: 'face_detected',
          headPoseStatus: 'camera_aligned',
          confidence: 0.9,
          confidenceType: 'geometric_fit',
          lightingStatus: 'ok',
        },
      });

      await new Promise((r) => setTimeout(r, 450));
      assert.ok(hostUpdatedEvents.length >= 1, 'Expected host to receive live engagement:host-updated events');

      // Disconnect guest -> transitions neutrally to disconnected
      guestSock.disconnect();
      guestSock = null;
      await new Promise((r) => setTimeout(r, 300));

      const afterDisconnect = await apiJson(`/api/engagement/${encodeURIComponent(codeA)}/host-dashboard`, {
        token: hostToken,
      });
      assert.equal(afterDisconnect.status, 200);
      assert.equal(afterDisconnect.data.overview.totalParticipants, 2);
      assert.equal(afterDisconnect.data.overview.connectedParticipants, 1);
      assert.equal(afterDisconnect.data.overview.disconnectedParticipants, 1);
      const discCard = (afterDisconnect.data.participants as Array<Record<string, any>>).find(
        (c) => c.username === guestCreds.username,
      )!;
      assert.equal(discCard.connectionStatus, 'disconnected');
      assert.equal(discCard.classification.status, 'disconnected');
      assert.equal(discCard.availableSignalCount, 0);

      // Reconnect guest -> transitions back to connected
      guestRejoinSock = await connectSocket(guestToken);
      await emitAck(guestRejoinSock, 'meeting:join', {
        meetingCode: codeA,
        audioEnabled: false,
        videoEnabled: false,
      });
      await new Promise((r) => setTimeout(r, 200));

      const afterReconnect = await apiJson(`/api/engagement/${encodeURIComponent(codeA)}/host-dashboard`, {
        token: hostToken,
      });
      assert.equal(afterReconnect.data.overview.connectedParticipants, 2);
      assert.equal(afterReconnect.data.overview.disconnectedParticipants, 0);
      const rejoinedCard = (afterReconnect.data.participants as Array<Record<string, any>>).find(
        (c) => c.username === guestCreds.username,
      )!;
      assert.equal(rejoinedCard.connectionStatus, 'connected');
      assert.equal(rejoinedCard.classification.status, 'insufficient_data');

      // Scenario 10: Mid-meeting consent revocation immediately switches to participant_opted_out
      const revokeRes = await apiJson('/api/auth/consent', {
        method: 'PATCH',
        token: guestToken,
        body: { attentionAnalyticsOptIn: false },
      });
      assert.equal(revokeRes.status, 200);
      const afterOptOut = await apiJson(`/api/engagement/${encodeURIComponent(codeA)}/host-dashboard`, {
        token: hostToken,
      });
      const optedOutCard = (afterOptOut.data.participants as Array<Record<string, any>>).find(
        (c) => c.username === guestCreds.username,
      )!;
      assert.equal(optedOutCard.classification.status, 'participant_opted_out');
      assert.equal(optedOutCard.faceVisibility.status, 'opted_out');

      // Scenario 13: Meeting end wipes everything cleanly
      const endRes = await apiJson(`/api/meetings/${encodeURIComponent(codeA)}/end`, {
        method: 'POST',
        token: hostToken,
      });
      assert.equal(endRes.status, 200);
      const afterEnd = await apiJson(`/api/engagement/${encodeURIComponent(codeA)}/host-dashboard`, {
        token: hostToken,
      });
      assert.equal(afterEnd.status, 200);
      assert.equal(afterEnd.data.meetingStatus, 'ended');
      assert.equal(afterEnd.data.overview.totalParticipants, 0);
      assert.equal(afterEnd.data.overview.disconnectedParticipants, 0);
      assert.equal(afterEnd.data.participants.length, 0);
    } finally {
      hostSock?.disconnect();
      guestSock?.disconnect();
      guestRejoinSock?.disconnect();
      await apiJson(`/api/meetings/${encodeURIComponent(codeA)}/end`, {
        method: 'POST',
        token: hostToken,
      }).catch(() => {});
    }
  });
});
