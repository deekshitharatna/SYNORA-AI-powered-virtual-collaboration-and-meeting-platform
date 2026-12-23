/**
 * SYNORA Phase 9 — Live Engagement Graph Analytics Tests
 *
 * Covers:
 * - Mutually exclusive category distribution & largest-remainder percentages
 * - Minimum cohort privacy gate (k >= 3 connected opted-in participants)
 * - Camera off / mic muted ethical neutrality (never classified as inattentive)
 * - Empty and ended meeting states
 * - Live REST API + Socket.IO real-time updates (join, chat, visual, opt-out, disconnect/reconnect, meeting isolation)
 *
 * Run with:
 *   npx tsx --test tests/phase9EngagementGraph.test.ts
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { io as ioClient, type Socket } from 'socket.io-client';
import {
  buildHostCategoryDistribution,
  buildHostParticipantEngagementCard,
  buildHostRoomOverview,
  type HostCategoryDistribution,
  type HostParticipantEngagementCard,
} from '../shared/engagementEngine.ts';

const BASE_TIME = Date.parse('2026-12-23T10:00:00.000Z');
const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';
const BANNED_LABELS =
  /\b(is attentive|is inattentive|inattentive|distracted|disengaged|focus score|attention score|ephemeralTranscript)\b/i;

function assertCleanDistributionPayload(dist: HostCategoryDistribution, contextMsg: string) {
  const serialized = JSON.stringify(dist);
  assert.ok(!BANNED_LABELS.test(serialized), `${contextMsg}: banned accusation label leaked`);
  assert.equal(dist.privacy.aggregateOnly, true);
  assert.equal(dist.privacy.mutuallyExclusive, true);
  assert.equal(dist.privacy.cognitiveAttentionClaimed, false);
  assert.equal(dist.privacy.rawMediaOrTextExposed, false);
}

function makeCard(
  overrides: Partial<Parameters<typeof buildHostParticipantEngagementCard>[0]> & { userId: string },
): HostParticipantEngagementCard {
  return buildHostParticipantEngagementCard({
    socketId: `sock-${overrides.userId}`,
    username: overrides.userId,
    displayName: `User ${overrides.userId}`,
    role: 'participant',
    joinedAt: new Date(BASE_TIME - 60_000).toISOString(),
    cameraEnabled: false,
    micEnabled: false,
    screenShareEnabled: false,
    meetingAiEnabled: true,
    userConsentOptIn: true,
    nowMs: BASE_TIME,
    ...overrides,
  });
}

describe('Phase 9 Live Engagement Graph Distribution (unit)', () => {
  it('1. Empty cohort returns available=false and 0 counts across all categories', () => {
    const dist = buildHostCategoryDistribution([], false, 3);
    assert.equal(dist.available, false);
    assert.equal(dist.cohortMet, false);
    assert.equal(dist.totalParticipants, 0);
    assert.equal(dist.categories.length, 7);
    for (const seg of dist.categories) {
      assert.equal(seg.count, 0);
      assert.equal(seg.percentage, 0);
    }
    assertCleanDistributionPayload(dist, 'empty');
  });

  it('2. Privacy gate suppresses granular behavioral slices when optedIn < 3 while preserving non-behavioral counts', () => {
    const cards = [
      makeCard({
        userId: 'u1',
        cameraEnabled: false,
        micEnabled: false,
        chat: { available: true, eventTimestampsMs: [BASE_TIME - 4_000] },
      }),
      makeCard({
        userId: 'u2',
        cameraEnabled: true,
        micEnabled: false,
        visual: {
          faceStatus: 'face_detected',
          headPoseStatus: 'camera_aligned',
          confidence: 0.9,
          confidenceType: 'geometric_fit',
          lightingStatus: 'good',
          timestampMs: BASE_TIME - 2_000,
        },
      }),
      makeCard({ userId: 'u3', userConsentOptIn: false }),
      makeCard({
        userId: 'u4',
        connectionStatus: 'disconnected',
        disconnectedAt: new Date(BASE_TIME - 5_000).toISOString(),
      }),
    ];

    const dist = buildHostCategoryDistribution(cards, false, 3);
    assert.equal(dist.available, true);
    assert.equal(dist.cohortMet, false);
    assert.equal(dist.totalParticipants, 4);
    assert.equal(dist.optedInParticipants, 2);
    assert.equal(dist.gatedOptedInCount, 2);

    const behavioral = dist.categories.filter((c) => c.isBehavioral);
    assert.ok(behavioral.length >= 5);
    for (const seg of behavioral) {
      assert.equal(seg.gated, true);
      assert.equal(seg.count, null);
      assert.equal(seg.percentage, null);
    }

    const optedOut = dist.categories.find((c) => c.status === 'participant_opted_out');
    const disconnected = dist.categories.find((c) => c.status === 'disconnected');
    assert.equal(optedOut?.count, 1);
    assert.equal(optedOut?.percentage, 25);
    assert.equal(disconnected?.count, 1);
    assert.equal(disconnected?.percentage, 25);
    assertCleanDistributionPayload(dist, 'gated');
  });

  it('3. Cohort >= 3 produces mutually exclusive counts summing to totalParticipants and percentages summing to 100%', () => {
    const cards = [
      // Multiple signals: visual + chat
      makeCard({
        userId: 'multi',
        cameraEnabled: true,
        visual: {
          faceStatus: 'face_detected',
          headPoseStatus: 'camera_aligned',
          confidence: 0.92,
          confidenceType: 'model',
          lightingStatus: 'good',
          timestampMs: BASE_TIME - 3_000,
        },
        chat: { available: true, eventTimestampsMs: [BASE_TIME - 3_000] },
      }),
      // Participation observed: speech only with camera off
      makeCard({
        userId: 'speech',
        cameraEnabled: false,
        micEnabled: true,
        speech: {
          speechTimestampsMs: [BASE_TIME - 4_000],
          lastSource: 'silero_vad',
          analysisAvailable: true,
          analysisEnabled: true,
        },
      }),
      // Limited signals: camera on with no_face + chat channel quiet
      makeCard({
        userId: 'limited',
        cameraEnabled: true,
        visual: {
          faceStatus: 'no_face',
          headPoseStatus: 'unavailable',
          confidence: null,
          confidenceType: null,
          lightingStatus: null,
          timestampMs: BASE_TIME - 2_000,
        },
      }),
      // Insufficient data: camera off + mic muted + no live signals
      makeCard({
        userId: 'insufficient',
        cameraEnabled: false,
        micEnabled: false,
      }),
      // Visual signals unavailable: camera off + mic on quiet (not speaking)
      makeCard({
        userId: 'vis-unavail',
        cameraEnabled: false,
        micEnabled: true,
        speech: {
          speechTimestampsMs: [],
          analysisAvailable: true,
          analysisEnabled: true,
        },
      }),
      // Opted out
      makeCard({ userId: 'opted-out', userConsentOptIn: false }),
      // Disconnected
      makeCard({
        userId: 'disconn',
        connectionStatus: 'disconnected',
        disconnectedAt: new Date(BASE_TIME - 10_000).toISOString(),
      }),
    ];

    const overview = buildHostRoomOverview(
      cards,
      {
        aggregateAvailable: true,
        optedInParticipantsCount: 5,
        minCohortRequired: 3,
        recentChatParticipantsCount: 1,
        recentSpeechParticipantsCount: 1,
        activeHandsCount: 0,
        recentReactionParticipantsCount: 0,
        note: 'Cohort privacy threshold met',
      },
      true,
    );

    const dist = overview.categoryDistribution;
    assert.equal(dist.available, true);
    assert.equal(dist.cohortMet, true);
    assert.equal(dist.totalParticipants, 7);

    const totalCount = dist.categories.reduce((acc, s) => acc + (s.count ?? 0), 0);
    const totalPct = Math.round(
      dist.categories.reduce((acc, s) => acc + (s.percentage ?? 0), 0) * 10,
    ) / 10;

    assert.equal(totalCount, 7, 'Must never double-count or omit participants');
    assert.equal(totalPct, 100, 'Largest-remainder percentages must sum cleanly to 100');

    const byStatus = new Map(dist.categories.map((c) => [c.status, c]));
    assert.equal(byStatus.get('multiple_signals_available')?.count, 1);
    assert.equal(byStatus.get('interaction_observed')?.count, 1);
    assert.equal(byStatus.get('limited_signals')?.count, 1);
    assert.equal(byStatus.get('insufficient_data')?.count, 1);
    assert.equal(byStatus.get('visual_signals_unavailable')?.count, 1);
    assert.equal(byStatus.get('participant_opted_out')?.count, 1);
    assert.equal(byStatus.get('disconnected')?.count, 1);
    assertCleanDistributionPayload(dist, 'unlocked-7');
  });

  it('4. Handles 3 opted-in participants where percentages must still round cleanly to 100%', () => {
    const cards = [
      makeCard({ userId: 'a', chat: { available: true, eventTimestampsMs: [BASE_TIME - 1_000] } }),
      makeCard({ userId: 'b', cameraEnabled: false, micEnabled: false }),
      makeCard({
        userId: 'c',
        cameraEnabled: false,
        micEnabled: true,
        speech: { speechTimestampsMs: [], analysisAvailable: true, analysisEnabled: true },
      }),
    ];
    const dist = buildHostCategoryDistribution(cards, true, 3);
    const sumPct = Math.round(
      dist.categories.reduce((acc, s) => acc + (s.percentage ?? 0), 0) * 10,
    ) / 10;
    assert.equal(sumPct, 100);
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

function waitForHostUpdate(sock: Socket, timeoutMs = 4000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for engagement:host-updated')), timeoutMs);
    sock.once('engagement:host-updated', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

describe('Phase 9 Live Engagement Graph Integration (REST + Socket.IO)', () => {
  it('streams real-time classification counts, enforces cohort k>=3 & host auth, handles opt-out/disconnect/reconnect, and isolates meetings', async () => {
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const makeCreds = (tag: string) => ({
      displayName: `P9 ${tag}`,
      username: `p9${tag}${suffix}`,
      email: `p9${tag}${suffix}@example.test`,
      password: `Synora!${suffix}`,
    });

    const cHost = makeCreds('host');
    const c1 = makeCreds('u1');
    const c2 = makeCreds('u2');
    const c3 = makeCreds('u3');

    const [hReg, u1Reg, u2Reg, u3Reg] = await Promise.all([
      apiJson('/api/auth/register', { method: 'POST', body: cHost }),
      apiJson('/api/auth/register', { method: 'POST', body: c1 }),
      apiJson('/api/auth/register', { method: 'POST', body: c2 }),
      apiJson('/api/auth/register', { method: 'POST', body: c3 }),
    ]);
    assert.equal(hReg.status, 201);
    assert.equal(u1Reg.status, 201);
    assert.equal(u2Reg.status, 201);
    assert.equal(u3Reg.status, 201);

    const hostToken = hReg.data.token as string;
    const u1Token = u1Reg.data.token as string;
    const u2Token = u2Reg.data.token as string;
    const u3Token = u3Reg.data.token as string;

    const [meetingARes, meetingBRes] = await Promise.all([
      apiJson('/api/meetings', {
        method: 'POST',
        token: hostToken,
        body: { title: `P9 Graph A ${suffix}`, settings: { enableAttentionAnalytics: true } },
      }),
      apiJson('/api/meetings', {
        method: 'POST',
        token: hostToken,
        body: { title: `P9 Graph B ${suffix}`, settings: { enableAttentionAnalytics: true } },
      }),
    ]);
    assert.equal(meetingARes.status, 201);
    assert.equal(meetingBRes.status, 201);
    const codeA = meetingARes.data.meeting.meetingCode as string;
    const codeB = meetingBRes.data.meeting.meetingCode as string;

    let hostSock: Socket | null = null;
    let u1Sock: Socket | null = null;
    let u2Sock: Socket | null = null;
    let u3Sock: Socket | null = null;

    try {
      // Empty meeting B initially
      const emptyB = await apiJson(`/api/engagement/${codeB}/host-dashboard`, { token: hostToken });
      assert.equal(emptyB.status, 200);
      assert.equal(emptyB.data.overview.categoryDistribution.available, false);
      assert.equal(emptyB.data.overview.categoryDistribution.totalParticipants, 0);

      // Invite guests & authorize room join via REST
      await Promise.all([
        apiJson(`/api/meetings/${codeA}/invitations`, {
          method: 'POST',
          token: hostToken,
          body: { username: c1.username },
        }),
        apiJson(`/api/meetings/${codeA}/invitations`, {
          method: 'POST',
          token: hostToken,
          body: { username: c2.username },
        }),
        apiJson(`/api/meetings/${codeA}/invitations`, {
          method: 'POST',
          token: hostToken,
          body: { username: c3.username },
        }),
      ]);
      await Promise.all([
        apiJson(`/api/meetings/${codeA}/join`, { method: 'POST', token: hostToken }),
        apiJson(`/api/meetings/${codeA}/join`, { method: 'POST', token: u1Token }),
        apiJson(`/api/meetings/${codeA}/join`, { method: 'POST', token: u2Token }),
        apiJson(`/api/meetings/${codeA}/join`, { method: 'POST', token: u3Token }),
      ]);

      [hostSock, u1Sock, u2Sock, u3Sock] = await Promise.all([
        connectSocket(hostToken),
        connectSocket(u1Token),
        connectSocket(u2Token),
        connectSocket(u3Token),
      ]);

      const joinHost = await emitAck(hostSock, 'meeting:join', {
        meetingCode: codeA,
        audioEnabled: false,
        videoEnabled: false,
      });
      assert.equal(joinHost.ok, true);

      // Non-host access rejected with 403
      const forbidden = await apiJson(`/api/engagement/${codeA}/host-dashboard`, { token: u1Token });
      assert.equal(forbidden.status, 403);

      // Join u1 -> 2 opted-in (< 3 cohort) -> privacy gate active!
      const hostWait1 = waitForHostUpdate(hostSock);
      const join1 = await emitAck(u1Sock, 'meeting:join', {
        meetingCode: codeA,
        audioEnabled: false,
        videoEnabled: false,
      });
      assert.equal(join1.ok, true);
      await hostWait1;

      const gatedDash = await apiJson(`/api/engagement/${codeA}/host-dashboard`, { token: hostToken });
      assert.equal(gatedDash.status, 200);
      const gatedDist = gatedDash.data.overview.categoryDistribution as HostCategoryDistribution;
      assert.equal(gatedDist.cohortMet, false);
      assert.equal(gatedDist.totalParticipants, 2);
      assert.equal(gatedDist.gatedOptedInCount, 2);
      assert.ok(
        gatedDist.categories.filter((c) => c.isBehavioral).every((c) => c.gated === true && c.count === null),
      );

      // Join u2 -> 3 opted-in -> privacy gate unlocks!
      const hostWait2 = waitForHostUpdate(hostSock);
      const join2 = await emitAck(u2Sock, 'meeting:join', {
        meetingCode: codeA,
        audioEnabled: false,
        videoEnabled: true,
      });
      assert.equal(join2.ok, true);
      await hostWait2;

      // Also join u3 so we have 4 opted-in participants to test opt-out + disconnect keeping k >= 3
      const hostWait3 = waitForHostUpdate(hostSock);
      const join3 = await emitAck(u3Sock, 'meeting:join', {
        meetingCode: codeA,
        audioEnabled: false,
        videoEnabled: false,
      });
      assert.equal(join3.ok, true);
      await hostWait3;

      // u1 sends a private chat message -> moves u1 to Participation Observed; verify text never leaks
      const secretChatText = `PRIVATE_SECRET_${suffix}`;
      const chatUpdateWait = waitForHostUpdate(hostSock);
      const chatAck = await emitAck(u1Sock, 'chat:send', {
        meetingCode: codeA,
        content: secretChatText,
      });
      assert.equal(chatAck.ok, true);
      await chatUpdateWait;

      // u2 sends visual report + reaction -> moves u2 to Multiple Participation Signals Observed
      const multiUpdateWait = waitForHostUpdate(hostSock);
      await emitAck(u2Sock, 'engagement:signal-update', {
        meetingCode: codeA,
        visual: {
          faceStatus: 'face_detected',
          headPoseStatus: 'camera_aligned',
          confidence: 0.91,
          confidenceType: 'model',
          lightingStatus: 'good',
        },
      });
      await emitAck(u2Sock, 'engagement:reaction', { meetingCode: codeA, emoji: '👍' });
      await multiUpdateWait;

      const dashLive = await apiJson(`/api/engagement/${codeA}/host-dashboard`, { token: hostToken });
      assert.equal(dashLive.status, 200);
      const distLive = dashLive.data.overview.categoryDistribution as HostCategoryDistribution;
      assert.equal(distLive.cohortMet, true);
      assert.equal(distLive.totalParticipants, 4);
      assert.ok(!JSON.stringify(dashLive.data).includes(secretChatText));
      assertCleanDistributionPayload(distLive, 'live-unlocked');

      const mapLive = new Map(distLive.categories.map((c) => [c.status, c.count]));
      assert.equal(mapLive.get('multiple_signals_available'), 1);
      assert.equal(mapLive.get('interaction_observed'), 1);
      const sumLive = distLive.categories.reduce((acc, c) => acc + (c.count ?? 0), 0);
      assert.equal(sumLive, 4);

      // u3 opts out via consent API -> moves to participant_opted_out
      const optOutWait = waitForHostUpdate(hostSock);
      const consentRes = await apiJson('/api/auth/consent', {
        method: 'PATCH',
        token: u3Token,
        body: { attentionAnalyticsOptIn: false },
      });
      assert.equal(consentRes.status, 200);
      await optOutWait;

      const dashOptOut = await apiJson(`/api/engagement/${codeA}/host-dashboard`, { token: hostToken });
      const distOptOut = dashOptOut.data.overview.categoryDistribution as HostCategoryDistribution;
      assert.equal(distOptOut.cohortMet, true);
      assert.equal(distOptOut.optedOutParticipants, 1);
      assert.equal(
        distOptOut.categories.find((c) => c.status === 'participant_opted_out')?.count,
        1,
      );

      // Opt back in -> becomes 4 opted in again, then disconnect u3 -> becomes Disconnected
      const optInWait = waitForHostUpdate(hostSock);
      await apiJson('/api/auth/consent', {
        method: 'PATCH',
        token: u3Token,
        body: { attentionAnalyticsOptIn: true },
      });
      await optInWait;

      const disconnWait = waitForHostUpdate(hostSock);
      u3Sock.disconnect();
      u3Sock = null;
      await disconnWait;

      const dashDisconn = await apiJson(`/api/engagement/${codeA}/host-dashboard`, { token: hostToken });
      const distDisconn = dashDisconn.data.overview.categoryDistribution as HostCategoryDistribution;
      assert.equal(distDisconn.cohortMet, true);
      assert.equal(distDisconn.disconnectedParticipants, 1);
      assert.equal(distDisconn.categories.find((c) => c.status === 'disconnected')?.count, 1);

      // Reconnect u3 -> Disconnected returns to 0
      const reconnWait = waitForHostUpdate(hostSock);
      u3Sock = await connectSocket(u3Token);
      await emitAck(u3Sock, 'meeting:join', {
        meetingCode: codeA,
        audioEnabled: false,
        videoEnabled: false,
      });
      await reconnWait;

      const dashReconn = await apiJson(`/api/engagement/${codeA}/host-dashboard`, { token: hostToken });
      const distReconn = dashReconn.data.overview.categoryDistribution as HostCategoryDistribution;
      assert.equal(distReconn.disconnectedParticipants, 0);
      assert.equal(distReconn.totalParticipants, 4);

      // Verify Meeting B remained completely isolated at 0 participants
      const isolatedB = await apiJson(`/api/engagement/${codeB}/host-dashboard`, { token: hostToken });
      assert.equal(isolatedB.data.overview.categoryDistribution.totalParticipants, 0);

      // End Meeting A -> ended state cleanly returns empty distribution
      const endRes = await apiJson(`/api/meetings/${codeA}/end`, {
        method: 'POST',
        token: hostToken,
      });
      assert.equal(endRes.status, 200);
      const dashEnded = await apiJson(`/api/engagement/${codeA}/host-dashboard`, { token: hostToken });
      assert.equal(dashEnded.data.meetingStatus, 'ended');
      assert.equal(dashEnded.data.overview.categoryDistribution.available, false);
      assert.equal(dashEnded.data.overview.categoryDistribution.totalParticipants, 0);
    } finally {
      hostSock?.disconnect();
      u1Sock?.disconnect();
      u2Sock?.disconnect();
      u3Sock?.disconnect();
    }
  });
});
