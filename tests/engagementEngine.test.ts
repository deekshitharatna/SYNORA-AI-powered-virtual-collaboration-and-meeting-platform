/**
 * SYNORA Phase 4.3 — Engagement Indicator Engine Unit & Integration Tests
 *
 * Run with:
 *   node --import tsx --test tests/engagementEngine.test.ts
 *
 * Live API integration tests hit TEST_BASE_URL (default http://127.0.0.1:3000).
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  DEFAULT_VALIDITY_WINDOWS_MS,
  evaluateEngagementIndicators,
} from '../shared/engagementEngine.ts';
import {
  MIN_AGGREGATE_COHORT,
  clearAllEngagementStoresForTest,
  clearMeetingEngagement,
  getParticipantInteractionSnapshot,
  getPrivacySafeAggregateSnapshot,
  recordInteractionEvent,
} from '../server/services/engagementStore.ts';

const BASE_TIME = Date.parse('2026-12-20T12:00:00.000Z');
const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';

describe('evaluateEngagementIndicators (unit)', () => {
  it('camera on with aligned face and no voluntary activity -> limited_interaction_data (never inattentive)', () => {
    const res = evaluateEngagementIndicators({
      nowMs: BASE_TIME,
      meetingActive: true,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      visual: {
        cameraEnabled: true,
        monitoringActive: true,
        serviceAvailable: true,
        timestampMs: BASE_TIME - 2_000,
        faceCount: 1,
        alignment: 'camera_aligned',
        lightingStatus: 'ok',
      },
      audio: {
        micEnabled: true,
        permissionGranted: true,
        lastActivityMs: null,
        currentlySpeaking: false,
      },
      chat: { available: true, eventTimestampsMs: [] },
      meetingActions: { available: true, handRaised: false, reactionTimestampsMs: [] },
      polls: { implemented: false },
    });

    assert.equal(res.phase, '4.3');
    assert.equal(res.modelType, 'rule_based');
    assert.equal(res.indicator, 'limited_interaction_data');
    assert.equal(res.privacy.participantPrivateByDefault, true);
    assert.equal(res.privacy.recordsSpeechContent, false);
    assert.equal(res.privacy.emotionRecognition, false);
    assert.equal(res.privacy.covertMonitoring, false);
    assert.ok(!res.indicatorLabel.toLowerCase().includes('inattentive'));
    assert.ok(!res.indicatorLabel.toLowerCase().includes('distracted'));
    const visual = res.signals.find((s) => s.category === 'visual_orientation')!;
    assert.equal(visual.availability, 'available');
    assert.equal(visual.isRecentActivity, false);
    const poll = res.signals.find((s) => s.category === 'poll_response')!;
    assert.equal(poll.availability, 'not_implemented');
  });

  it('camera off -> visual_indicators_unavailable with non-punitive explanation', () => {
    const res = evaluateEngagementIndicators({
      nowMs: BASE_TIME,
      meetingActive: true,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      visual: {
        cameraEnabled: false,
        timestampMs: BASE_TIME - 1_000,
        faceCount: 1,
        alignment: 'camera_aligned',
      },
      audio: { micEnabled: false, permissionGranted: true, lastActivityMs: null },
      chat: { available: true, eventTimestampsMs: [] },
      meetingActions: { available: true, handRaised: false, reactionTimestampsMs: [] },
      polls: { implemented: false },
    });

    assert.equal(res.indicator, 'visual_indicators_unavailable');
    const visual = res.signals.find((s) => s.category === 'visual_orientation')!;
    assert.equal(visual.availability, 'camera_off');
    assert.equal(visual.timestamp, null);
    assert.match(visual.summary, /not treated as inattentive/i);
  });

  it('mic enabled with recent speaking activity -> interaction_observed (no speech recorded)', () => {
    const res = evaluateEngagementIndicators({
      nowMs: BASE_TIME,
      meetingActive: true,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      visual: { cameraEnabled: false, timestampMs: null },
      audio: {
        micEnabled: true,
        permissionGranted: true,
        lastActivityMs: BASE_TIME - 5_000,
        currentlySpeaking: true,
      },
      chat: { available: true, eventTimestampsMs: [] },
      meetingActions: { available: true, handRaised: false, reactionTimestampsMs: [] },
      polls: { implemented: false },
    });

    assert.equal(res.indicator, 'interaction_observed');
    const audio = res.signals.find((s) => s.category === 'audio_activity')!;
    assert.equal(audio.availability, 'available');
    assert.equal(audio.isRecentActivity, true);
    assert.match(audio.summary, /no speech content recorded/i);
    assert.equal(res.recentInteractions[0]?.category, 'audio_activity');
  });

  it('mic muted -> mic_muted availability and explicitly not disengagement', () => {
    const res = evaluateEngagementIndicators({
      nowMs: BASE_TIME,
      meetingActive: true,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      audio: {
        micEnabled: false,
        permissionGranted: true,
        lastActivityMs: BASE_TIME - 1_000,
        currentlySpeaking: true,
      },
      chat: { available: true, eventTimestampsMs: [] },
      meetingActions: { available: true, handRaised: false, reactionTimestampsMs: [] },
      polls: { implemented: false },
    });

    const audio = res.signals.find((s) => s.category === 'audio_activity')!;
    assert.equal(audio.availability, 'mic_muted');
    assert.equal(audio.isRecentActivity, false);
    assert.match(audio.summary, /not treated as disengagement/i);
  });

  it('chat activity -> interaction_observed; chat silence -> limited_interaction_data', () => {
    const active = evaluateEngagementIndicators({
      nowMs: BASE_TIME,
      meetingActive: true,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      chat: {
        available: true,
        eventTimestampsMs: [BASE_TIME - 10_000, BASE_TIME - 25_000],
      },
      meetingActions: { available: true, handRaised: false, reactionTimestampsMs: [] },
      polls: { implemented: false },
    });
    assert.equal(active.indicator, 'interaction_observed');
    const chatActive = active.signals.find((s) => s.category === 'chat_interaction')!;
    assert.equal(chatActive.metadata?.countInWindow, 2);
    assert.equal(chatActive.isRecentActivity, true);

    const silent = evaluateEngagementIndicators({
      nowMs: BASE_TIME,
      meetingActive: true,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      chat: { available: true, eventTimestampsMs: [] },
      meetingActions: { available: true, handRaised: false, reactionTimestampsMs: [] },
      polls: { implemented: false },
    });
    assert.equal(silent.indicator, 'limited_interaction_data');
    const chatSilent = silent.signals.find((s) => s.category === 'chat_interaction')!;
    assert.match(chatSilent.summary, /not treated as disengagement/i);
  });

  it('polls: honest not_implemented when absent; interaction_observed when implemented with fresh response', () => {
    const missing = evaluateEngagementIndicators({
      nowMs: BASE_TIME,
      meetingActive: true,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      polls: { implemented: false },
    });
    const missingPoll = missing.signals.find((s) => s.category === 'poll_response')!;
    assert.equal(missingPoll.availability, 'not_implemented');
    assert.ok(missing.limitations.some((l) => l.toLowerCase().includes('polls')));

    const present = evaluateEngagementIndicators({
      nowMs: BASE_TIME,
      meetingActive: true,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      polls: { implemented: true, responseTimestampsMs: [BASE_TIME - 15_000] },
    });
    assert.equal(present.indicator, 'interaction_observed');
    const presentPoll = present.signals.find((s) => s.category === 'poll_response')!;
    assert.equal(presentPoll.availability, 'available');
    assert.equal(presentPoll.isRecentActivity, true);
    assert.equal(presentPoll.metadata?.countInWindow, 1);
  });

  it('missing signals (all unavailable) -> insufficient_data', () => {
    const res = evaluateEngagementIndicators({
      nowMs: BASE_TIME,
      meetingActive: true,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      polls: { implemented: false },
    });
    assert.equal(res.indicator, 'insufficient_data');
    assert.equal(res.availableCategories.length, 0);
    assert.equal(res.unavailableCategories.length, 5);
  });

  it('stale signals beyond validity windows are marked stale and excluded from interaction_observed', () => {
    const res = evaluateEngagementIndicators({
      nowMs: BASE_TIME,
      meetingActive: true,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      visual: {
        cameraEnabled: true,
        serviceAvailable: true,
        timestampMs: BASE_TIME - (DEFAULT_VALIDITY_WINDOWS_MS.visualOrientationMs + 1_000),
        faceCount: 1,
        alignment: 'camera_aligned',
      },
      audio: {
        micEnabled: true,
        permissionGranted: true,
        lastActivityMs: BASE_TIME - (DEFAULT_VALIDITY_WINDOWS_MS.audioActivityMs + 1_000),
        currentlySpeaking: false,
      },
      chat: {
        available: true,
        eventTimestampsMs: [BASE_TIME - (DEFAULT_VALIDITY_WINDOWS_MS.chatInteractionMs + 1_000)],
      },
      meetingActions: {
        available: true,
        handRaised: false,
        recentHandEventMs: BASE_TIME - (DEFAULT_VALIDITY_WINDOWS_MS.meetingInteractionMs + 1_000),
        reactionTimestampsMs: [BASE_TIME - (DEFAULT_VALIDITY_WINDOWS_MS.meetingInteractionMs + 2_000)],
      },
      polls: {
        implemented: true,
        responseTimestampsMs: [BASE_TIME - (DEFAULT_VALIDITY_WINDOWS_MS.pollResponseMs + 1_000)],
      },
    });

    assert.equal(res.indicator, 'insufficient_data');
    for (const sig of res.signals) {
      assert.equal(sig.availability, 'stale', `${sig.category} should be stale`);
      assert.equal(sig.isStale, true);
      assert.equal(sig.isRecentActivity, false);
    }
    assert.equal(res.recentInteractions.length, 0);
  });

  it('conflicting signals (off-axis/no_face + active chat/hand; multiple_faces) are surfaced transparently', () => {
    const offAxisAndChat = evaluateEngagementIndicators({
      nowMs: BASE_TIME,
      meetingActive: true,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      visual: {
        cameraEnabled: true,
        serviceAvailable: true,
        timestampMs: BASE_TIME - 1_000,
        faceCount: 1,
        alignment: 'off_axis',
      },
      meetingActions: {
        available: true,
        handRaised: true,
        handRaisedAtMs: BASE_TIME - 2_000,
        reactionTimestampsMs: [],
      },
      chat: { available: true, eventTimestampsMs: [BASE_TIME - 3_000] },
      polls: { implemented: false },
    });
    assert.equal(offAxisAndChat.indicator, 'interaction_observed');
    assert.ok(offAxisAndChat.conflicts.some((c) => /off-axis|absent/i.test(c)));

    const multiFace = evaluateEngagementIndicators({
      nowMs: BASE_TIME,
      meetingActive: true,
      meetingAiEnabled: true,
      userConsentOptIn: true,
      visual: {
        cameraEnabled: true,
        serviceAvailable: true,
        timestampMs: BASE_TIME - 1_000,
        faceCount: 2,
        alignment: 'multiple_faces',
      },
      polls: { implemented: false },
    });
    assert.ok(multiFace.conflicts.some((c) => /multiple faces/i.test(c)));
  });

  it('meeting ended / inactive -> insufficient_data with cleared signals', () => {
    const res = evaluateEngagementIndicators({
      nowMs: BASE_TIME,
      meetingActive: false,
      meetingEndReason: 'Meeting has ended.',
      meetingAiEnabled: true,
      userConsentOptIn: true,
      chat: { available: true, eventTimestampsMs: [BASE_TIME - 1_000] },
      polls: { implemented: false },
    });
    assert.equal(res.indicator, 'insufficient_data');
    assert.equal(res.availableCategories.length, 0);
    assert.equal(res.recentInteractions.length, 0);
    assert.equal(res.indicatorDescription, 'Meeting has ended.');
  });

  it('privacy consent disabled or meeting AI disabled gates visual and audio signals', () => {
    const userOptOut = evaluateEngagementIndicators({
      nowMs: BASE_TIME,
      meetingActive: true,
      meetingAiEnabled: true,
      userConsentOptIn: false,
      visual: { cameraEnabled: true, serviceAvailable: true, timestampMs: BASE_TIME - 1_000, faceCount: 1 },
      audio: { micEnabled: true, permissionGranted: true, lastActivityMs: BASE_TIME - 1_000, currentlySpeaking: true },
      chat: { available: true, eventTimestampsMs: [] },
      polls: { implemented: false },
    });
    assert.equal(userOptOut.signals.find((s) => s.category === 'visual_orientation')?.availability, 'disabled_consent');
    assert.equal(userOptOut.signals.find((s) => s.category === 'audio_activity')?.availability, 'disabled_consent');
    assert.equal(userOptOut.privacy.userConsentOptIn, false);

    const meetingOff = evaluateEngagementIndicators({
      nowMs: BASE_TIME,
      meetingActive: true,
      meetingAiEnabled: false,
      userConsentOptIn: true,
      visual: { cameraEnabled: true, serviceAvailable: true, timestampMs: BASE_TIME - 1_000, faceCount: 1 },
      polls: { implemented: false },
    });
    assert.equal(meetingOff.signals.find((s) => s.category === 'visual_orientation')?.availability, 'disabled_meeting');
    assert.equal(meetingOff.privacy.meetingAiEnabled, false);
  });
});

describe('engagementStore (unit)', () => {
  beforeEach(() => clearAllEngagementStoresForTest());
  afterEach(() => clearAllEngagementStoresForTest());

  it('retains timestamps across reconnects within TTL and wipes cleanly on clearMeetingEngagement', () => {
    const code = 'SYN-P43-UNIT';
    recordInteractionEvent(code, 'user-1', 'chat', { timestampMs: BASE_TIME - 5_000 });
    recordInteractionEvent(code, 'user-1', 'hand_raise', { timestampMs: BASE_TIME - 4_000 });
    recordInteractionEvent(code, 'user-1', 'reaction', { timestampMs: BASE_TIME - 3_000 });

    const snap = getParticipantInteractionSnapshot(code.toLowerCase(), 'user-1', BASE_TIME);
    assert.equal(snap.chatTimestampsMs.length, 1);
    assert.equal(snap.reactionTimestampsMs.length, 1);
    assert.equal(snap.handRaised, true);
    assert.equal(snap.handRaisedAtMs, BASE_TIME - 4_000);

    recordInteractionEvent(code, 'user-1', 'hand_lower', { timestampMs: BASE_TIME - 1_000 });
    const afterLower = getParticipantInteractionSnapshot(code, 'user-1', BASE_TIME);
    assert.equal(afterLower.handRaised, false);
    assert.equal(afterLower.recentHandEventMs, BASE_TIME - 1_000);

    clearMeetingEngagement(code);
    const cleared = getParticipantInteractionSnapshot(code, 'user-1', BASE_TIME);
    assert.equal(cleared.chatTimestampsMs.length, 0);
    assert.equal(cleared.reactionTimestampsMs.length, 0);
    assert.equal(cleared.handRaised, false);
    assert.equal(cleared.recentHandEventMs, null);
  });

  it(`enforces k >= ${MIN_AGGREGATE_COHORT} opted-in cohort gate and excludes opted-out users`, () => {
    const code = 'syn-k-anon';
    recordInteractionEvent(code, 'u1', 'chat', { optInForAggregate: true, timestampMs: BASE_TIME - 2_000 });
    recordInteractionEvent(code, 'u2', 'hand_raise', { optInForAggregate: true, timestampMs: BASE_TIME - 2_000 });
    recordInteractionEvent(code, 'u3-optout', 'reaction', { optInForAggregate: false, timestampMs: BASE_TIME - 2_000 });

    const below = getPrivacySafeAggregateSnapshot(code, 180_000, BASE_TIME);
    assert.equal(below.aggregateAvailable, false);
    assert.equal(below.optedInParticipantsCount, 2);
    assert.equal(below.recentChatParticipantsCount, null);
    assert.equal(below.activeHandsCount, null);
    assert.equal(below.recentReactionParticipantsCount, null);

    recordInteractionEvent(code, 'u4', 'reaction', { optInForAggregate: true, timestampMs: BASE_TIME - 1_000 });
    const met = getPrivacySafeAggregateSnapshot(code, 180_000, BASE_TIME);
    assert.equal(met.aggregateAvailable, true);
    assert.equal(met.optedInParticipantsCount, 3);
    assert.equal(met.recentChatParticipantsCount, 1);
    assert.equal(met.activeHandsCount, 1);
    // u3 opted out, so only u4's reaction counts
    assert.equal(met.recentReactionParticipantsCount, 1);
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

describe('Phase 4.3 engagement API (live integration)', () => {
  it('enforces auth, membership, host-only aggregate, consent opt-out, and ended-meeting cleanup', async () => {
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const hostCreds = {
      displayName: 'P43 Host',
      username: `p43host${suffix}`,
      email: `p43host${suffix}@example.test`,
      password: `Synora!${suffix}`,
    };
    const guestCreds = {
      displayName: 'P43 Guest',
      username: `p43guest${suffix}`,
      email: `p43guest${suffix}@example.test`,
      password: `Synora!${suffix}`,
      privacyConsent: { attentionAnalyticsOptIn: false },
    };
    const outsiderCreds = {
      displayName: 'P43 Outsider',
      username: `p43out${suffix}`,
      email: `p43out${suffix}@example.test`,
      password: `Synora!${suffix}`,
    };

    const [hostReg, guestReg, outReg] = await Promise.all([
      apiJson('/api/auth/register', { method: 'POST', body: hostCreds }),
      apiJson('/api/auth/register', { method: 'POST', body: guestCreds }),
      apiJson('/api/auth/register', { method: 'POST', body: outsiderCreds }),
    ]);
    assert.equal(hostReg.status, 201, `host register failed: ${JSON.stringify(hostReg.data)}`);
    assert.equal(guestReg.status, 201, `guest register failed: ${JSON.stringify(guestReg.data)}`);
    assert.equal(outReg.status, 201, `outsider register failed: ${JSON.stringify(outReg.data)}`);

    const hostToken = hostReg.data.token as string;
    const guestToken = guestReg.data.token as string;
    const outsiderToken = outReg.data.token as string;

    const created = await apiJson('/api/meetings', {
      method: 'POST',
      token: hostToken,
      body: { title: `P43 Integration ${suffix}` },
    });
    assert.equal(created.status, 201, `meeting create failed: ${JSON.stringify(created.data)}`);
    const meetingCode = created.data.meeting.meetingCode as string;

    try {
      // Invite guest (with attentionAnalyticsOptIn: false)
      const inv = await apiJson(`/api/meetings/${encodeURIComponent(meetingCode)}/invitations`, {
        method: 'POST',
        token: hostToken,
        body: { username: guestCreds.username },
      });
      assert.equal(inv.status, 200, `invite failed: ${JSON.stringify(inv.data)}`);

      // Unauthenticated -> 401
      const unauthSummary = await apiJson(`/api/engagement/${encodeURIComponent(meetingCode)}/summary`);
      assert.equal(unauthSummary.status, 401);
      const unauthAgg = await apiJson(`/api/engagement/${encodeURIComponent(meetingCode)}/aggregate`);
      assert.equal(unauthAgg.status, 401);

      // Invalid code format -> 400
      const badCode = await apiJson('/api/engagement/bad!code/summary', { token: hostToken });
      assert.equal(badCode.status, 400);

      // Outsider non-member -> 403
      const outSummary = await apiJson(`/api/engagement/${encodeURIComponent(meetingCode)}/summary`, {
        token: outsiderToken,
      });
      assert.equal(outSummary.status, 403);

      // Non-host invited participant calling aggregate -> 403 host_only
      const guestAgg = await apiJson(`/api/engagement/${encodeURIComponent(meetingCode)}/aggregate`, {
        token: guestToken,
      });
      assert.equal(guestAgg.status, 403);
      assert.equal(guestAgg.data.code, 'host_only');

      // Host summary -> 200, self_only, phase 4.3, polls module now active in Phase 10
      const hostSummary = await apiJson(`/api/engagement/${encodeURIComponent(meetingCode)}/summary`, {
        token: hostToken,
      });
      assert.equal(hostSummary.status, 200);
      assert.equal(hostSummary.data.ok, true);
      assert.equal(hostSummary.data.scope, 'self_only');
      assert.equal(hostSummary.data.phase, '4.3');
      const hostPoll = (hostSummary.data.signals as Array<{ category: string; availability: string }>).find(
        (s) => s.category === 'poll_response',
      );
      assert.equal(hostPoll?.availability, 'available');

      // Guest with attentionAnalyticsOptIn: false -> disabled_consent on visual & audio
      const guestSummary = await apiJson(`/api/engagement/${encodeURIComponent(meetingCode)}/summary`, {
        token: guestToken,
      });
      assert.equal(guestSummary.status, 200);
      assert.equal(guestSummary.data.privacy.userConsentOptIn, false);
      const guestVisual = (guestSummary.data.signals as Array<{ category: string; availability: string }>).find(
        (s) => s.category === 'visual_orientation',
      );
      assert.equal(guestVisual?.availability, 'disabled_consent');

      // Host aggregate with < 3 participants -> aggregateAvailable: false
      const hostAgg = await apiJson(`/api/engagement/${encodeURIComponent(meetingCode)}/aggregate`, {
        token: hostToken,
      });
      assert.equal(hostAgg.status, 200);
      assert.equal(hostAgg.data.aggregateAvailable, false);
      assert.equal(hostAgg.data.minCohortRequired, 3);
      assert.equal(hostAgg.data.recentChatParticipantsCount, null);

      // End meeting and verify summary resets cleanly
      const ended = await apiJson(`/api/meetings/${encodeURIComponent(meetingCode)}/end`, {
        method: 'POST',
        token: hostToken,
      });
      assert.equal(ended.status, 200);

      const postEndSummary = await apiJson(`/api/engagement/${encodeURIComponent(meetingCode)}/summary`, {
        token: hostToken,
      });
      assert.equal(postEndSummary.status, 200);
      assert.equal(postEndSummary.data.meetingStatus, 'ended');
      assert.equal(postEndSummary.data.indicator, 'insufficient_data');

      const postEndAgg = await apiJson(`/api/engagement/${encodeURIComponent(meetingCode)}/aggregate`, {
        token: hostToken,
      });
      assert.equal(postEndAgg.status, 200);
      assert.equal(postEndAgg.data.meetingStatus, 'ended');
      assert.equal(postEndAgg.data.aggregateAvailable, false);
    } finally {
      await apiJson(`/api/meetings/${encodeURIComponent(meetingCode)}/end`, {
        method: 'POST',
        token: hostToken,
      }).catch(() => {});
    }
  });
});
