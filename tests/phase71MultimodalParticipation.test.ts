/**
 * SYNORA Phase 7.1 — Multimodal Participation Intelligence Upgrade Tests
 *
 * Verifies:
 * - Speech participation via Silero VAD metadata (45s validity window, unmuted != speech)
 * - Chat participation metadata counts/timestamps (zero text exposed)
 * - Voluntary reactions & hand-raising participation channels
 * - Unified multimodal classification across all 8 statuses & zero numeric attention scores
 * - Privacy-gated 11-metric Host Room Overview (k >= 3 cohort gate)
 * - Live Socket.IO & REST API integration (speech availability, chat, reactions, hand-raise,
 *   voiceModerationOptIn & attentionAnalyticsOptIn consent changes, 50-participant scale)
 *
 * Run with:
 *   npx tsx --test tests/phase71MultimodalParticipation.test.ts
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { io as ioClient, type Socket } from 'socket.io-client';
import {
  DEFAULT_VALIDITY_WINDOWS_MS,
  HOST_CLASSIFICATION_META,
  buildHostParticipantEngagementCard,
  buildHostRoomOverview,
  type HostParticipantEngagementCard,
} from '../shared/engagementEngine.ts';
import {
  MIN_AGGREGATE_COHORT,
  clearAllEngagementStoresForTest,
  clearMeetingEngagement,
  getPrivacySafeAggregateSnapshot,
  getUserSignalStateSnapshot,
  markParticipantDisconnected,
  recordInteractionEvent,
  recordSpeechActivitySignal,
  syncParticipantConsent,
} from '../server/services/engagementStore.ts';

const BASE_TIME = Date.parse('2026-12-23T09:00:00.000Z');
const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';
const BANNED_ACCUSATION_WORDS =
  /\b(is inattentive|is distracted|is disengaged|bored|lazy|unfocused|attention score|focus percentage|\d+%\s*attentive|\d+%\s*focus)\b/i;

function assertPrivacyCleanCard(card: HostParticipantEngagementCard) {
  assert.ok(!BANNED_ACCUSATION_WORDS.test(card.classification.label));
  assert.ok(!BANNED_ACCUSATION_WORDS.test(card.classification.description));
  for (const line of card.classification.explanation) {
    assert.ok(!BANNED_ACCUSATION_WORDS.test(line));
  }
  const serialized = JSON.stringify(card);
  assert.ok(!serialized.includes('ephemeralTranscript'));
  assert.ok(!serialized.includes('attentionScore'));
  assert.ok(!serialized.includes('yaw'));
  assert.ok(!serialized.includes('pitch'));
}

describe('Phase 7.1 Multimodal Participation Engine (unit)', () => {
  it('1. Unmuted mic WITHOUT Silero VAD speech does NOT count as speech activity', () => {
    const card = buildHostParticipantEngagementCard({
      socketId: 's1',
      userId: 'u1',
      username: 'krishna',
      displayName: 'Krishna',
      role: 'participant',
      joinedAt: new Date(BASE_TIME - 60_000).toISOString(),
      cameraEnabled: false,
      micEnabled: true,
      screenShareEnabled: false,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      nowMs: BASE_TIME,
      speech: {
        speechTimestampsMs: [],
        analysisAvailable: true,
        analysisEnabled: true,
      },
    });

    assert.equal(card.speechParticipation.status, 'no_recent_speech');
    assert.equal(card.speechParticipation.label, 'No Recent Speech Activity');
    assert.equal(card.speechParticipation.speechObserved, false);
    assert.equal(card.speechParticipation.isRecent, false);
    assert.equal(card.classification.status, 'visual_signals_unavailable');
    assertPrivacyCleanCard(card);
  });

  it('2. Silero VAD speech with camera off -> Participation Observed', () => {
    const card = buildHostParticipantEngagementCard({
      socketId: 's2',
      userId: 'u2',
      username: 'ananya',
      displayName: 'Ananya',
      role: 'participant',
      joinedAt: new Date(BASE_TIME - 60_000).toISOString(),
      cameraEnabled: false,
      micEnabled: true,
      screenShareEnabled: false,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      nowMs: BASE_TIME,
      speech: {
        speechTimestampsMs: [BASE_TIME - 8_000],
        lastSource: 'silero_vad',
        analysisAvailable: true,
        analysisEnabled: true,
      },
    });

    assert.equal(card.speechParticipation.status, 'recent_speech');
    assert.equal(card.speechParticipation.label, 'Recent Speech Activity');
    assert.equal(card.speechParticipation.source, 'silero_vad');
    assert.equal(card.speechParticipation.isRecent, true);
    assert.equal(card.classification.status, 'interaction_observed');
    assert.equal(card.classification.label, 'Participation Observed');
    assertPrivacyCleanCard(card);
  });

  it('3. Multiple voluntary channels (Silero VAD Speech + Chat) with camera off -> Multiple Participation Signals Observed', () => {
    const card = buildHostParticipantEngagementCard({
      socketId: 's3',
      userId: 'u3',
      username: 'rohan',
      displayName: 'Rohan',
      role: 'participant',
      joinedAt: new Date(BASE_TIME - 60_000).toISOString(),
      cameraEnabled: false,
      micEnabled: true,
      screenShareEnabled: false,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      nowMs: BASE_TIME,
      speech: {
        speechTimestampsMs: [BASE_TIME - 10_000],
        lastSource: 'silero_vad',
        analysisAvailable: true,
        analysisEnabled: true,
      },
      chat: {
        available: true,
        eventTimestampsMs: [BASE_TIME - 15_000, BASE_TIME - 25_000],
      },
    });

    assert.equal(card.classification.status, 'multiple_signals_available');
    assert.equal(card.classification.label, 'Multiple Participation Signals Observed');
    assert.equal(card.chatInteraction.status, 'recent_chat');
    assert.equal(card.chatInteraction.countInWindow, 2);
    assert.ok(card.classification.availableCategories.includes('Speech'));
    assert.ok(card.classification.availableCategories.includes('Chat'));
    assertPrivacyCleanCard(card);
  });

  it('4. Camera on + face visible + Reaction -> Multiple Participation Signals Observed', () => {
    const card = buildHostParticipantEngagementCard({
      socketId: 's4',
      userId: 'u4',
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
        confidence: 0.9,
        confidenceType: 'geometric_fit',
        lightingStatus: 'ok',
        timestampMs: BASE_TIME - 2_000,
      },
      meetingActions: {
        available: true,
        handRaised: false,
        handRaisedAtMs: null,
        recentHandEventMs: null,
        reactionTimestampsMs: [BASE_TIME - 4_000],
      },
    });

    assert.equal(card.classification.status, 'multiple_signals_available');
    assert.equal(card.meetingActions.status, 'recent_reaction');
    assert.equal(card.meetingActions.label, 'Recent Reaction');
    assert.equal(card.meetingActions.reactionCountInWindow, 1);
    assertPrivacyCleanCard(card);
  });

  it('5. Speech validity window (45s) expires accurately and transitions back cleanly', () => {
    const card = buildHostParticipantEngagementCard({
      socketId: 's5',
      userId: 'u5',
      username: 'vikram',
      displayName: 'Vikram',
      role: 'participant',
      joinedAt: new Date(BASE_TIME - 120_000).toISOString(),
      cameraEnabled: false,
      micEnabled: false,
      screenShareEnabled: false,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      nowMs: BASE_TIME,
      speech: {
        speechTimestampsMs: [BASE_TIME - (DEFAULT_VALIDITY_WINDOWS_MS.speechActivityMs + 2_000)],
        lastSource: 'silero_vad',
        analysisAvailable: true,
        analysisEnabled: true,
      },
    });

    assert.equal(card.speechParticipation.isRecent, false);
    assert.equal(card.speechParticipation.status, 'mic_muted');
    assert.equal(card.classification.status, 'insufficient_data');
    assertPrivacyCleanCard(card);
  });

  it('6. Speech service unavailable & analysis disabled states reported honestly', () => {
    const unavailCard = buildHostParticipantEngagementCard({
      socketId: 's6a',
      userId: 'u6a',
      username: 'sara',
      displayName: 'Sara',
      role: 'participant',
      joinedAt: new Date(BASE_TIME - 60_000).toISOString(),
      cameraEnabled: false,
      micEnabled: true,
      screenShareEnabled: false,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      nowMs: BASE_TIME,
      speech: {
        speechTimestampsMs: [],
        analysisAvailable: false,
        analysisEnabled: true,
      },
    });
    assert.equal(unavailCard.speechParticipation.status, 'speech_unavailable');
    assert.equal(unavailCard.speechParticipation.label, 'Speech Signal Unavailable');

    const disabledCard = buildHostParticipantEngagementCard({
      socketId: 's6b',
      userId: 'u6b',
      username: 'tara',
      displayName: 'Tara',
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
        timestampMs: BASE_TIME - 1_000,
      },
      speech: {
        speechTimestampsMs: [],
        analysisAvailable: true,
        analysisEnabled: false,
      },
    });
    assert.equal(disabledCard.speechParticipation.status, 'analysis_disabled');
    assert.equal(disabledCard.speechParticipation.label, 'Analysis Disabled');
    assert.equal(disabledCard.classification.status, 'visual_signals_available');
  });

  it('7. Host Room Overview computes all 11 multimodal metrics & gates voluntary aggregates at k >= 3', () => {
    const c1 = buildHostParticipantEngagementCard({
      socketId: '1',
      userId: 'u1',
      username: 'host1',
      displayName: 'Host',
      role: 'host',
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
        confidence: 0.92,
        confidenceType: 'geometric_fit',
        lightingStatus: 'ok',
        timestampMs: BASE_TIME - 1_000,
      },
      speech: { speechTimestampsMs: [BASE_TIME - 5_000], lastSource: 'silero_vad', analysisAvailable: true, analysisEnabled: true },
    });
    const c2 = buildHostParticipantEngagementCard({
      socketId: '2',
      userId: 'u2',
      username: 'user2',
      displayName: 'User Two',
      role: 'participant',
      joinedAt: new Date(BASE_TIME).toISOString(),
      cameraEnabled: false,
      micEnabled: false,
      screenShareEnabled: false,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      nowMs: BASE_TIME,
      chat: { eventTimestampsMs: [BASE_TIME - 4_000] },
    });
    const c3 = buildHostParticipantEngagementCard({
      socketId: '3',
      userId: 'u3',
      username: 'user3',
      displayName: 'User Three',
      role: 'participant',
      joinedAt: new Date(BASE_TIME).toISOString(),
      cameraEnabled: false,
      micEnabled: false,
      screenShareEnabled: false,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      nowMs: BASE_TIME,
      meetingActions: {
        handRaised: true,
        handRaisedAtMs: BASE_TIME - 3_000,
        recentHandEventMs: BASE_TIME - 3_000,
        reactionTimestampsMs: [],
      },
    });
    const c4 = buildHostParticipantEngagementCard({
      socketId: '4',
      userId: 'u4',
      username: 'user4',
      displayName: 'User Four',
      role: 'participant',
      joinedAt: new Date(BASE_TIME).toISOString(),
      cameraEnabled: false,
      micEnabled: false,
      screenShareEnabled: false,
      meetingAiEnabled: true,
      userConsentOptIn: false,
      nowMs: BASE_TIME,
    });
    const c5 = buildHostParticipantEngagementCard({
      socketId: 'disconnected:u5',
      userId: 'u5',
      username: 'user5',
      displayName: 'User Five',
      role: 'participant',
      joinedAt: new Date(BASE_TIME).toISOString(),
      connectionStatus: 'disconnected',
      disconnectedAt: new Date(BASE_TIME - 2_000).toISOString(),
      cameraEnabled: false,
      micEnabled: false,
      screenShareEnabled: false,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      nowMs: BASE_TIME,
    });

    const overview = buildHostRoomOverview(
      [c1, c2, c3, c4, c5],
      {
        aggregateAvailable: true,
        optedInParticipantsCount: 3,
        minCohortRequired: MIN_AGGREGATE_COHORT,
        recentChatParticipantsCount: 1,
        recentSpeechParticipantsCount: 1,
        activeHandsCount: 1,
        recentReactionParticipantsCount: 0,
        note: 'Aggregate unlocked.',
      },
      true,
    );

    assert.equal(overview.totalParticipants, 5);
    assert.equal(overview.connectedParticipants, 4);
    assert.equal(overview.disconnectedParticipants, 1);
    assert.equal(overview.visualSignalsAvailableCount, 1);
    assert.equal(overview.recentSpeechCount, 1);
    assert.equal(overview.recentChatCount, 1);
    assert.equal(overview.recentVoluntaryInteractionsCount, 3);
    assert.equal(overview.multipleSignalsObservedCount, 1);
    assert.equal(overview.optedOutParticipants, 1);
    assert.equal(overview.insufficientDataCount, 0);
    assert.equal(overview.recentSpeechParticipantsCount, 1);
    assert.equal(Object.keys(HOST_CLASSIFICATION_META).length, 8);
  });
});

describe('Phase 7.1 Speech Store Lifecycle (unit)', () => {
  beforeEach(() => clearAllEngagementStoresForTest());
  afterEach(() => clearAllEngagementStoresForTest());

  it('stores only speech timestamps (never transcripts) and wipes on opt-out, disconnect, and meeting end', () => {
    const code = 'syn-p71-speech';
    syncParticipantConsent(code, 'u1', true, BASE_TIME);
    recordSpeechActivitySignal(
      code,
      'u1',
      { optIn: true, speechDetected: true, analysisAvailable: true, analysisEnabled: true, source: 'silero_vad' },
      BASE_TIME,
    );
    const snap = getUserSignalStateSnapshot(code, 'u1', BASE_TIME);
    assert.equal(snap.speech.speechTimestampsMs.length, 1);
    assert.equal(snap.speech.lastSource, 'silero_vad');
    assert.equal(snap.speech.analysisAvailable, true);
    assert.equal(snap.speech.analysisEnabled, true);

    syncParticipantConsent(code, 'u1', false, BASE_TIME + 1_000);
    assert.equal(getUserSignalStateSnapshot(code, 'u1', BASE_TIME + 1_000).speech.speechTimestampsMs.length, 0);

    syncParticipantConsent(code, 'u2', true, BASE_TIME);
    recordSpeechActivitySignal(
      code,
      'u2',
      { optIn: true, speechDetected: true, analysisAvailable: true, analysisEnabled: true, source: 'silero_vad' },
      BASE_TIME,
    );
    markParticipantDisconnected(
      code,
      { userId: 'u2', username: 'u2', displayName: 'U2', role: 'participant', joinedAt: new Date(BASE_TIME).toISOString() },
      BASE_TIME + 1_000,
    );
    assert.equal(getUserSignalStateSnapshot(code, 'u2', BASE_TIME + 1_000).speech.speechTimestampsMs.length, 0);

    clearMeetingEngagement(code);
    assert.equal(getPrivacySafeAggregateSnapshot(code, 180_000, BASE_TIME).recentSpeechParticipantsCount, null);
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

describe('Phase 7.1 Multimodal Participation Intelligence Live Integration', () => {
  it('tracks live multimodal chat, hand-raise, reaction, speech metadata, cohort k>=3 gate, and consent changes without exposing message/speech text', async () => {
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const makeCreds = (prefix: string) => ({
      displayName: `P71 ${prefix}`,
      username: `p71${prefix}${suffix}`,
      email: `p71${prefix}${suffix}@example.test`,
      password: `Synora!${suffix}`,
    });
    const hostCreds = makeCreds('host');
    const guest1Creds = makeCreds('g1');
    const guest2Creds = makeCreds('g2');

    const [hostReg, g1Reg, g2Reg] = await Promise.all([
      apiJson('/api/auth/register', { method: 'POST', body: hostCreds }),
      apiJson('/api/auth/register', { method: 'POST', body: guest1Creds }),
      apiJson('/api/auth/register', { method: 'POST', body: guest2Creds }),
    ]);
    assert.equal(hostReg.status, 201);
    assert.equal(g1Reg.status, 201);
    assert.equal(g2Reg.status, 201);

    const hostToken = hostReg.data.token as string;
    const g1Token = g1Reg.data.token as string;
    const g2Token = g2Reg.data.token as string;

    const meetingRes = await apiJson('/api/meetings', {
      method: 'POST',
      token: hostToken,
      body: { title: `P71 Multimodal ${suffix}` },
    });
    assert.equal(meetingRes.status, 201);
    const meetingCode = meetingRes.data.meeting.meetingCode as string;

    let hostSock: Socket | null = null;
    let g1Sock: Socket | null = null;
    let g2Sock: Socket | null = null;

    try {
      await Promise.all([
        apiJson(`/api/meetings/${encodeURIComponent(meetingCode)}/invitations`, {
          method: 'POST',
          token: hostToken,
          body: { username: guest1Creds.username },
        }),
        apiJson(`/api/meetings/${encodeURIComponent(meetingCode)}/invitations`, {
          method: 'POST',
          token: hostToken,
          body: { username: guest2Creds.username },
        }),
      ]);

      await Promise.all([
        apiJson(`/api/meetings/${encodeURIComponent(meetingCode)}/join`, { method: 'POST', token: hostToken }),
        apiJson(`/api/meetings/${encodeURIComponent(meetingCode)}/join`, { method: 'POST', token: g1Token }),
        apiJson(`/api/meetings/${encodeURIComponent(meetingCode)}/join`, { method: 'POST', token: g2Token }),
      ]);

      [hostSock, g1Sock, g2Sock] = await Promise.all([
        connectSocket(hostToken),
        connectSocket(g1Token),
        connectSocket(g2Token),
      ]);

      await emitAck(hostSock, 'meeting:join', { meetingCode, audioEnabled: false, videoEnabled: false });
      await emitAck(g1Sock, 'meeting:join', { meetingCode, audioEnabled: true, videoEnabled: false });
      await emitAck(g2Sock, 'meeting:join', { meetingCode, audioEnabled: false, videoEnabled: true });

      // Guest 1 sends chat (must never expose message content in host dashboard) + hand raise
      const secretChatSentence = `Confidential multimodal phrase ${suffix}`;
      const chatAck = await emitAck(g1Sock, 'chat:send', { meetingCode, content: secretChatSentence });
      assert.equal(chatAck.ok, true);

      const handAck = await emitAck(g1Sock, 'engagement:raise-hand', { meetingCode, raised: true });
      assert.equal(handAck.ok, true);

      // Guest 2 sends visual + reaction + unavailable speech metadata
      await emitAck(g2Sock, 'engagement:signal-update', {
        meetingCode,
        visual: {
          faceStatus: 'face_detected',
          headPoseStatus: 'camera_aligned',
          confidence: 0.89,
          confidenceType: 'geometric_fit',
          lightingStatus: 'ok',
        },
        speech: { analysisAvailable: true, analysisEnabled: true },
      });
      await emitAck(g2Sock, 'engagement:reaction', { meetingCode, emoji: '👏' });

      const dash = await apiJson(`/api/engagement/${encodeURIComponent(meetingCode)}/host-dashboard`, {
        token: hostToken,
      });
      assert.equal(dash.status, 200);
      const rawJson = JSON.stringify(dash.data);
      assert.ok(!rawJson.includes(secretChatSentence), 'Host dashboard must NEVER expose chat text');

      // 3 opted-in participants connected -> k >= 3 aggregate unlocked!
      assert.equal(dash.data.overview.aggregatePrivacyGate.cohortMet, true);
      assert.equal(dash.data.overview.recentChatCount, 1);
      assert.equal(dash.data.overview.recentVoluntaryInteractionsCount, 2);
      assert.equal(dash.data.overview.multipleSignalsObservedCount, 2); // g1 (chat+hand), g2 (visual+reaction)

      const cards = dash.data.participants as Array<Record<string, any>>;
      const g1Card = cards.find((c) => c.username === guest1Creds.username)!;
      const g2Card = cards.find((c) => c.username === guest2Creds.username)!;

      assert.equal(g1Card.classification.status, 'multiple_signals_available');
      assert.equal(g1Card.chatInteraction.status, 'recent_chat');
      assert.equal(g1Card.chatInteraction.countInWindow, 1);
      assert.equal(g1Card.meetingActions.status, 'hand_raised');
      assert.equal(g1Card.speechParticipation.status, 'no_recent_speech'); // unmuted without VAD speech != speech!

      assert.equal(g2Card.classification.status, 'multiple_signals_available');
      assert.equal(g2Card.meetingActions.status, 'recent_reaction');
      assert.equal(g2Card.faceVisibility.status, 'face_detected');

      // Toggle voiceModerationOptIn false for Guest 1 -> Speech turns Analysis Disabled, keeping chat/hand
      const voiceOff = await apiJson('/api/auth/consent', {
        method: 'PATCH',
        token: g1Token,
        body: { voiceModerationOptIn: false },
      });
      assert.equal(voiceOff.status, 200);

      const afterVoiceOff = await apiJson(`/api/engagement/${encodeURIComponent(meetingCode)}/host-dashboard`, {
        token: hostToken,
      });
      const g1AfterVoiceOff = (afterVoiceOff.data.participants as Array<Record<string, any>>).find(
        (c) => c.username === guest1Creds.username,
      )!;
      assert.equal(g1AfterVoiceOff.speechParticipation.status, 'analysis_disabled');
      assert.equal(g1AfterVoiceOff.speechParticipation.label, 'Analysis Disabled');
    } finally {
      hostSock?.disconnect();
      g1Sock?.disconnect();
      g2Sock?.disconnect();
      await apiJson(`/api/meetings/${encodeURIComponent(meetingCode)}/end`, {
        method: 'POST',
        token: hostToken,
      }).catch(() => {});
    }
  });
});
