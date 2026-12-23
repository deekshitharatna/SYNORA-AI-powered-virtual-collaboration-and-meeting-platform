import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { io as ioClient, type Socket } from 'socket.io-client';
import {
  DEFAULT_MODERATION_POLICY,
  evaluateToxicityDecision,
  normalizeModerationPolicy,
} from '../shared/moderationEngine.ts';
import {
  clearMeetingModeration,
  dismissParticipantViolations,
  evaluateAndRecordModerationEvent,
  getHostModerationSummary,
  getParticipantModerationSnapshot,
  markParticipantRejoinAllowed,
  submitModerationAppeal,
} from '../server/services/moderationStore.ts';

const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';

const HIGH_INSULT = {
  toxicityScore: 0.92,
  flaggedCategories: [{ id: 'insult', label: 'Insults / Harassment', score: 0.92 }],
  categoryScores: { general_toxicity: 0.9, insult: 0.92, threat: 0.02, severe_toxicity: 0.05 },
  uncertainty: 'low' as const,
  language: { detected: 'en', script: 'latin', support: 'full' as const },
  textLength: 42,
  wordCount: 8,
};

const SEVERE_THREAT = {
  toxicityScore: 0.94,
  flaggedCategories: [{ id: 'threat', label: 'Threatening Language', score: 0.91 }],
  categoryScores: { general_toxicity: 0.94, threat: 0.91, severe_toxicity: 0.82 },
  uncertainty: 'low' as const,
  language: { detected: 'en', script: 'latin', support: 'full' as const },
  textLength: 48,
  wordCount: 10,
};

describe('Continuous Moderation Engine & Store (unit)', () => {
  it('escalates Level 1 warning -> Level 2 final warning -> Level 3 auto removal', () => {
    const code = 'unit-esc-01';
    clearMeetingModeration(code);
    const t0 = Date.now();

    const r1 = evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'u1',
      username: 'alice',
      displayName: 'Alice',
      role: 'participant',
      source: 'chat',
      sourceId: 'msg-1',
      prediction: HIGH_INSULT,
      nowMs: t0,
    });
    assert.equal(r1.action, 'warning');
    assert.equal(r1.warningLevel, 1);
    assert.equal(r1.isFinalWarning, false);
    assert.equal(r1.shouldRemove, false);
    assert.equal(r1.activeViolationCount, 1);

    const r2 = evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'u1',
      username: 'alice',
      displayName: 'Alice',
      role: 'participant',
      source: 'speech',
      sourceId: 'seg-2',
      prediction: HIGH_INSULT,
      nowMs: t0 + 5_000,
    });
    assert.equal(r2.action, 'final_warning');
    assert.equal(r2.warningLevel, 2);
    assert.equal(r2.isFinalWarning, true);
    assert.equal(r2.shouldRemove, false);
    assert.equal(r2.activeViolationCount, 2);

    const r3 = evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'u1',
      username: 'alice',
      displayName: 'Alice',
      role: 'participant',
      source: 'chat',
      sourceId: 'msg-3',
      prediction: HIGH_INSULT,
      nowMs: t0 + 10_000,
    });
    assert.equal(r3.action, 'auto_removed');
    assert.equal(r3.warningLevel, 3);
    assert.equal(r3.shouldRemove, true);
    assert.equal(r3.activeViolationCount, 3);

    // Ensure privacy: no raw text/audio/transcript fields stored
    const serializedEvent = JSON.stringify(r3.event);
    assert.equal(serializedEvent.includes('transcript'), false);
    assert.equal(serializedEvent.includes('audioBase64'), false);
    assert.equal(serializedEvent.includes('content'), false);

    // Further violations after removal do NOT double-remove
    const r4 = evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'u1',
      username: 'alice',
      displayName: 'Alice',
      role: 'participant',
      source: 'chat',
      sourceId: 'msg-4',
      prediction: HIGH_INSULT,
      nowMs: t0 + 12_000,
    });
    assert.equal(r4.shouldRemove, false);
    assert.equal(r4.alreadyRemoved, true);
    clearMeetingModeration(code);
  });

  it('deduplicates repeated classification of the same message or speech segment', () => {
    const code = 'unit-dedupe-01';
    clearMeetingModeration(code);

    const first = evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'u1',
      username: 'alice',
      displayName: 'Alice',
      role: 'participant',
      source: 'chat',
      sourceId: 'same-msg-id',
      prediction: HIGH_INSULT,
    });
    assert.equal(first.duplicate, false);
    assert.equal(first.activeViolationCount, 1);

    const dup = evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'u1',
      username: 'alice',
      displayName: 'Alice',
      role: 'participant',
      source: 'chat',
      sourceId: 'same-msg-id',
      prediction: HIGH_INSULT,
    });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.activeViolationCount, 1);
    assert.equal(dup.action, 'none');
    clearMeetingModeration(code);
  });

  it('expires violations outside the rolling window', () => {
    const code = 'unit-window-01';
    clearMeetingModeration(code);
    const policy = normalizeModerationPolicy({ rollingWindowMinutes: 10, violationThreshold: 3 });
    const t0 = 1_700_000_000_000;

    evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'u1',
      username: 'alice',
      displayName: 'Alice',
      role: 'participant',
      source: 'chat',
      sourceId: 'old-1',
      prediction: HIGH_INSULT,
      policy,
      nowMs: t0,
    });
    evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'u1',
      username: 'alice',
      displayName: 'Alice',
      role: 'participant',
      source: 'chat',
      sourceId: 'old-2',
      prediction: HIGH_INSULT,
      policy,
      nowMs: t0 + 60_000,
    });

    // 11 minutes later -> both old events expired, fresh violation starts back at Level 1
    const later = evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'u1',
      username: 'alice',
      displayName: 'Alice',
      role: 'participant',
      source: 'chat',
      sourceId: 'fresh-1',
      prediction: HIGH_INSULT,
      policy,
      nowMs: t0 + 12 * 60_000,
    });
    assert.equal(later.activeViolationCount, 1);
    assert.equal(later.warningLevel, 1);
    assert.equal(later.shouldRemove, false);
    clearMeetingModeration(code);
  });

  it('skips non-toxic, low-confidence, sarcastic/quoted, short, and unsupported-language predictions', () => {
    // Non-toxic
    assert.equal(
      evaluateToxicityDecision({
        toxicityScore: 0.02,
        categoryScores: { general_toxicity: 0.02 },
        uncertainty: 'low',
        language: { support: 'full' },
        textLength: 30,
        wordCount: 6,
      }).skipReason,
      'non_toxic',
    );
    // Low confidence (between 0.35 and 0.65)
    assert.equal(
      evaluateToxicityDecision({
        toxicityScore: 0.52,
        categoryScores: { general_toxicity: 0.52 },
        uncertainty: 'low',
        language: { support: 'full' },
        textLength: 30,
        wordCount: 6,
      }).skipReason,
      'below_confidence_threshold',
    );
    // Moderate uncertainty (quote/negation/idiom)
    assert.equal(
      evaluateToxicityDecision({
        toxicityScore: 0.72,
        categoryScores: { insult: 0.72 },
        uncertainty: 'moderate',
        language: { support: 'full' },
        textLength: 45,
        wordCount: 9,
      }).skipReason,
      'moderate_uncertainty_below_override',
    );
    // High uncertainty
    assert.equal(
      evaluateToxicityDecision({
        toxicityScore: 0.91,
        categoryScores: { insult: 0.91 },
        uncertainty: 'high',
        language: { support: 'full' },
        textLength: 45,
        wordCount: 9,
      }).skipReason,
      'high_uncertainty',
    );
    // Very short message without extreme confidence
    assert.equal(
      evaluateToxicityDecision({
        toxicityScore: 0.74,
        categoryScores: { insult: 0.74 },
        uncertainty: 'low',
        language: { support: 'full' },
        textLength: 5,
        wordCount: 1,
      }).skipReason,
      'too_short_context',
    );
    // Telugu / unsupported language
    assert.equal(
      evaluateToxicityDecision({
        toxicityScore: 0.88,
        categoryScores: { insult: 0.88 },
        uncertainty: 'low',
        language: { detected: 'te', support: 'unsupported' },
        textLength: 30,
        wordCount: 5,
      }).skipReason,
      'unsupported_language',
    );
  });

  it('applies severe threat policies (host_review default vs final_warning vs immediate_remove)', () => {
    const code = 'unit-severe-01';
    clearMeetingModeration(code);

    const review = evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'u1',
      username: 'alice',
      displayName: 'Alice',
      role: 'participant',
      source: 'chat',
      sourceId: 'sev-1',
      prediction: SEVERE_THREAT,
      policy: { ...DEFAULT_MODERATION_POLICY, severeThreatPolicy: 'host_review' },
    });
    assert.equal(review.action, 'severe_host_review');
    assert.equal(review.shouldRemove, false);
    assert.equal(review.event?.isSevereEscalation, true);

    clearMeetingModeration(code);
    const immediate = evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'u1',
      username: 'alice',
      displayName: 'Alice',
      role: 'participant',
      source: 'chat',
      sourceId: 'sev-2',
      prediction: SEVERE_THREAT,
      policy: { ...DEFAULT_MODERATION_POLICY, severeThreatPolicy: 'immediate_remove' },
    });
    assert.equal(immediate.action, 'auto_removed');
    assert.equal(immediate.shouldRemove, true);

    // Host is never auto-removed even under immediate_remove
    const hostCheck = evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'h1',
      username: 'hostuser',
      displayName: 'Host',
      role: 'host',
      source: 'chat',
      sourceId: 'sev-3',
      prediction: SEVERE_THREAT,
      policy: { ...DEFAULT_MODERATION_POLICY, severeThreatPolicy: 'immediate_remove' },
    });
    assert.equal(hostCheck.shouldRemove, false);
    clearMeetingModeration(code);
  });

  it('supports appeals, host dismissal override, rejoin pardon, and meeting-end cleanup', () => {
    const code = 'unit-override-01';
    clearMeetingModeration(code);

    for (let i = 1; i <= 3; i += 1) {
      evaluateAndRecordModerationEvent({
        meetingCode: code,
        userId: 'u1',
        username: 'bob',
        displayName: 'Bob',
        role: 'participant',
        source: 'chat',
        sourceId: `bob-${i}`,
        prediction: HIGH_INSULT,
      });
    }

    const appeal = submitModerationAppeal(code, 'u1', 'This was quoted from a bug report.');
    assert.equal(appeal.ok, true);
    assert.equal(appeal.event?.appealRequested, true);

    const summaryBefore = getHostModerationSummary(code);
    assert.equal(summaryBefore.totalRemovedParticipants, 1);
    assert.equal(summaryBefore.pendingAppealsCount, 1);

    const dismissed = dismissParticipantViolations(code, 'bob');
    assert.equal(dismissed.ok, true);
    assert.equal(dismissed.updatedCount, 3);
    assert.equal(dismissed.snapshot?.activeViolationCount, 0);

    const pardoned = markParticipantRejoinAllowed(code, 'bob');
    assert.equal(pardoned, true);
    assert.equal(getParticipantModerationSnapshot(code, 'u1', 'bob').removed, false);

    clearMeetingModeration(code);
    const afterClear = getHostModerationSummary(code);
    assert.equal(afterClear.totalActiveViolations, 0);
    assert.equal(afterClear.recentEvents.length, 0);
  });

  it('distinguishes host_exempt_review from threshold_reached_review when autoRemovalEnabled is true vs false', () => {
    const hostCode = 'unit-host-exempt-01';
    const disabledCode = 'unit-disabled-01';
    clearMeetingModeration(hostCode);
    clearMeetingModeration(disabledCode);

    const enabledPolicy = normalizeModerationPolicy({
      autoModerationEnabled: true,
      autoRemovalEnabled: true,
      violationThreshold: 2,
      severeThreatPolicy: 'immediate_remove',
    });
    const disabledPolicy = normalizeModerationPolicy({
      autoModerationEnabled: true,
      autoRemovalEnabled: false,
      violationThreshold: 2,
    });

    evaluateAndRecordModerationEvent({
      meetingCode: hostCode,
      userId: 'h1',
      username: 'hostuser',
      displayName: 'Host',
      role: 'host',
      source: 'chat',
      sourceId: 'h-1',
      prediction: HIGH_INSULT,
      policy: enabledPolicy,
    });
    const hostThreshold = evaluateAndRecordModerationEvent({
      meetingCode: hostCode,
      userId: 'h1',
      username: 'hostuser',
      displayName: 'Host',
      role: 'host',
      source: 'chat',
      sourceId: 'h-2',
      prediction: HIGH_INSULT,
      policy: enabledPolicy,
    });
    assert.equal(hostThreshold.action, 'host_exempt_review');
    assert.equal(hostThreshold.shouldRemove, false);
    assert.equal(hostThreshold.isFinalWarning, true);

    const hostSevere = evaluateAndRecordModerationEvent({
      meetingCode: hostCode,
      userId: 'h1',
      username: 'hostuser',
      displayName: 'Host',
      role: 'host',
      source: 'chat',
      sourceId: 'h-3',
      prediction: SEVERE_THREAT,
      policy: enabledPolicy,
    });
    assert.equal(hostSevere.action, 'host_exempt_review');
    assert.equal(hostSevere.shouldRemove, false);

    evaluateAndRecordModerationEvent({
      meetingCode: disabledCode,
      userId: 'p1',
      username: 'member',
      displayName: 'Member',
      role: 'participant',
      source: 'chat',
      sourceId: 'd-1',
      prediction: HIGH_INSULT,
      policy: disabledPolicy,
    });
    const disabledThreshold = evaluateAndRecordModerationEvent({
      meetingCode: disabledCode,
      userId: 'p1',
      username: 'member',
      displayName: 'Member',
      role: 'participant',
      source: 'chat',
      sourceId: 'd-2',
      prediction: HIGH_INSULT,
      policy: disabledPolicy,
    });
    assert.equal(disabledThreshold.action, 'threshold_reached_review');
    assert.equal(disabledThreshold.shouldRemove, false);
    assert.equal(disabledThreshold.isFinalWarning, true);

    clearMeetingModeration(hostCode);
    clearMeetingModeration(disabledCode);
  });
});

async function apiJson(
  path: string,
  options: RequestInit & { token?: string } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const { token, headers, ...rest } = options;
  const res = await fetch(`${BASE_URL}${path}`, {
    ...rest,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(headers as Record<string, string> | undefined),
    },
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

function connectSocket(token: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = ioClient(BASE_URL, {
      path: '/socket.io',
      transports: ['polling', 'websocket'],
      auth: { token },
      timeout: 8000,
    });
    const timer = setTimeout(() => {
      s.disconnect();
      reject(new Error('Socket connection timed out'));
    }, 8000);
    s.once('connect', () => {
      clearTimeout(timer);
      resolve(s);
    });
    s.once('connect_error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function emitAck(socket: Socket, event: string, payload: unknown): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    socket.emit(event, payload, (res: Record<string, unknown>) => resolve(res));
  });
}

function waitForSocketEvent<T = Record<string, unknown>>(
  socket: Socket,
  event: string,
  timeoutMs = 10_000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for socket event: ${event}`));
    }, timeoutMs);
    const handler = (data: T) => {
      clearTimeout(timer);
      resolve(data);
    };
    socket.once(event, handler);
  });
}

describe('Continuous Moderation live Socket.IO + REST integration', () => {
  it('enforces L1 warning, appeal, non-toxic pass, L2 final warning, L3 auto-removal, rejoin prevention, host pardon, auth, and cleanup', async () => {
    const stamp = Date.now();
    let hostToken = '';
    let partToken = '';
    let meetingCode = '';
    let hostSock: Socket | null = null;
    let partSock: Socket | null = null;
    let partUsername = '';

    try {
      const hostReg = await apiJson('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          displayName: 'AutoMod Host',
          username: `amhost_${stamp}`,
          email: `amhost_${stamp}@example.com`,
          password: 'StrongPassword!44',
        }),
      });
      assert.equal(hostReg.status, 201);
      hostToken = String(hostReg.body.token);

      partUsername = `ampart_${stamp}`;
      const partReg = await apiJson('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          displayName: 'AutoMod Participant',
          username: partUsername,
          email: `ampart_${stamp}@example.com`,
          password: 'StrongPassword!44',
        }),
      });
      assert.equal(partReg.status, 201);
      partToken = String(partReg.body.token);

      const created = await apiJson('/api/meetings', {
        method: 'POST',
        token: hostToken,
        body: JSON.stringify({
          title: `AutoMod Integration ${stamp}`,
          settings: {
            enableToxicityDetection: true,
            autoModerationEnabled: true,
            autoRemovalEnabled: true,
            moderationViolationThreshold: 3,
            moderationWindowMinutes: 10,
          },
        }),
      });
      assert.equal(created.status, 201);
      meetingCode = String((created.body.meeting as Record<string, unknown>).meetingCode);

      // Invite participant & join lobby for both
      const inv = await apiJson(`/api/meetings/${meetingCode}/invitations`, {
        method: 'POST',
        token: hostToken,
        body: JSON.stringify({ username: partUsername }),
      });
      assert.equal(inv.status, 200);

      assert.equal((await apiJson(`/api/meetings/${meetingCode}/join`, { method: 'POST', token: hostToken })).status, 200);
      assert.equal((await apiJson(`/api/meetings/${meetingCode}/join`, { method: 'POST', token: partToken })).status, 200);

      // Unauthorized participant cannot read host summary or dismiss/remove/pardon
      assert.equal((await apiJson(`/api/moderation/${meetingCode}/host`, { token: partToken })).status, 403);
      assert.equal(
        (
          await apiJson(`/api/moderation/${meetingCode}/host/dismiss`, {
            method: 'POST',
            token: partToken,
            body: JSON.stringify({ username: partUsername }),
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await apiJson(`/api/moderation/${meetingCode}/host/allow-rejoin`, {
            method: 'POST',
            token: partToken,
            body: JSON.stringify({ username: partUsername }),
          })
        ).status,
        403,
      );

      // Connect both Socket.IO sessions and enter room
      hostSock = await connectSocket(hostToken);
      partSock = await connectSocket(partToken);
      const hJoin = await emitAck(hostSock, 'meeting:join', { meetingCode, audioEnabled: false, videoEnabled: false });
      const pJoin = await emitAck(partSock, 'meeting:join', { meetingCode, audioEnabled: false, videoEnabled: false });
      assert.equal(hJoin.ok, true);
      assert.equal(pJoin.ok, true);

      // Non-host Socket.IO removal rejected
      const badRemove = await emitAck(partSock, 'host:remove-participant', {
        meetingCode,
        targetUsername: `amhost_${stamp}`,
      });
      assert.equal(badRemove.ok, false);

      // 1st abusive chat message -> Level 1 private warning + host alert
      const warn1Promise = waitForSocketEvent(partSock, 'moderation:warning');
      const alert1Promise = waitForSocketEvent(hostSock, 'moderation:host-alert');
      const c1 = await emitAck(partSock, 'chat:send', {
        meetingCode,
        content: 'You are a completely useless idiot, shut up!',
      });
      assert.equal(c1.ok, true);
      const warn1 = await warn1Promise;
      const alert1 = await alert1Promise;
      assert.equal(warn1.warningLevel, 1);
      assert.equal(warn1.isFinalWarning, false);
      assert.equal(alert1.targetUsername, partUsername);

      // Participant submits an appeal -> host receives appeal_submitted
      const appealAlertPromise = waitForSocketEvent(hostSock, 'moderation:host-alert');
      const appealRes = await apiJson(`/api/moderation/${meetingCode}/appeal`, {
        method: 'POST',
        token: partToken,
        body: JSON.stringify({ note: 'I was testing the moderation filter.' }),
      });
      assert.equal(appealRes.status, 200);
      const appealAlert = await appealAlertPromise;
      assert.equal(appealAlert.type, 'appeal_submitted');

      // Non-toxic chat message does NOT increment violation count
      const safeChat = await emitAck(partSock, 'chat:send', {
        meetingCode,
        content: 'Thanks everyone, let us review the engineering roadmap now.',
      });
      assert.equal(safeChat.ok, true);
      await new Promise((r) => setTimeout(r, 400));
      const meAfterSafe = await apiJson(`/api/moderation/${meetingCode}/me`, { token: partToken });
      assert.equal((meAfterSafe.body.state as Record<string, unknown>).activeViolationCount, 1);

      // 2nd abusive chat message -> Level 2 FINAL WARNING
      const warn2Promise = waitForSocketEvent(partSock, 'moderation:warning');
      const alert2Promise = waitForSocketEvent(hostSock, 'moderation:host-alert');
      const c2 = await emitAck(partSock, 'chat:send', {
        meetingCode,
        content: 'Shut up you pathetic moron, you ruin everything!',
      });
      assert.equal(c2.ok, true);
      const [warn2, alert2] = await Promise.all([warn2Promise, alert2Promise]);
      assert.equal(warn2.warningLevel, 2);
      assert.equal(warn2.isFinalWarning, true);
      assert.equal(warn2.activeViolationCount, 2);
      assert.equal(alert2.type, 'final_warning');

      // 3rd abusive chat message -> Level 3 AUTOMATIC REMOVAL + meeting:revoked + participant:left
      const removedPromise = waitForSocketEvent(partSock, 'moderation:removed');
      const revokedPromise = waitForSocketEvent(partSock, 'meeting:revoked');
      const leftPromise = waitForSocketEvent(hostSock, 'participant:left');
      const hostRemovedAlertPromise = waitForSocketEvent(hostSock, 'moderation:host-alert');
      const c3 = await emitAck(partSock, 'chat:send', {
        meetingCode,
        content: 'Fuck off you stupid piece of shit loser!',
      });
      assert.equal(c3.ok, true);
      const [removedEv, revokedEv, leftEv, hostRemovedAlert] = await Promise.all([
        removedPromise,
        revokedPromise,
        leftPromise,
        hostRemovedAlertPromise,
      ]);
      assert.equal(removedEv.warningLevel, 3);
      assert.ok(String(revokedEv.reason).includes('Removed automatically'));
      assert.equal(leftEv.username, partUsername);
      assert.equal(hostRemovedAlert.type, 'auto_removed');

      // WebRTC signaling relay is blocked for the removed participant
      const badOffer = await emitAck(partSock, 'webrtc:offer', {
        meetingCode,
        targetSocketId: hostSock.id,
        sdp: { type: 'offer', sdp: 'v=0' },
      });
      assert.equal(badOffer.ok, false);

      // Rejoin prevention enforced on BOTH REST and Socket.IO, returning caller-only removalStatus
      const rejoinRest = await apiJson(`/api/meetings/${meetingCode}/join`, {
        method: 'POST',
        token: partToken,
      });
      assert.equal(rejoinRest.status, 403);
      assert.equal(rejoinRest.body.code, 'removed_moderation');
      const joinStatus = rejoinRest.body.removalStatus as Record<string, unknown>;
      assert.equal(joinStatus.meetingCode, meetingCode);
      assert.equal(joinStatus.removedByAutoModeration, true);
      assert.equal(joinStatus.rejoinStatus, 'restricted');
      assert.equal(joinStatus.violationThreshold, 3);
      assert.ok(joinStatus.removedAt);

      // Removed meeting remains visible in GET /api/meetings with zero other invitees exposed
      const listRes = await apiJson('/api/meetings', { token: partToken });
      assert.equal(listRes.status, 200);
      const removedRow = (listRes.body.meetings as Array<Record<string, unknown>>).find(
        (m) => m.meetingCode === meetingCode,
      );
      assert.ok(removedRow);
      assert.equal(removedRow?.viewerInviteStatus, 'revoked');
      assert.equal((removedRow?.invitedParticipants as unknown[]).length, 0);

      // Participant can read own removal-status endpoint
      const statusRes = await apiJson(`/api/moderation/${meetingCode}/removal-status`, {
        token: partToken,
      });
      assert.equal(statusRes.status, 200);
      assert.equal((statusRes.body.removalStatus as Record<string, unknown>).rejoinStatus, 'restricted');

      // Participant requests re-entry -> host receives reentry_requested alert
      const reentryAlertPromise = waitForSocketEvent(hostSock, 'moderation:host-alert');
      const reentryRes = await apiJson(`/api/moderation/${meetingCode}/request-reentry`, {
        method: 'POST',
        token: partToken,
        body: JSON.stringify({ note: 'Sorry, requesting a second chance.' }),
      });
      assert.equal(reentryRes.status, 200);
      assert.equal(
        (reentryRes.body.removalStatus as Record<string, unknown>).rejoinStatus,
        'reentry_requested',
      );
      const reentryAlert = await reentryAlertPromise;
      assert.equal(reentryAlert.type, 'reentry_requested');

      // Direct rejoin MUST remain blocked while re-entry request is pending
      const rejoinPending = await apiJson(`/api/meetings/${meetingCode}/join`, {
        method: 'POST',
        token: partToken,
      });
      assert.equal(rejoinPending.status, 403);
      const rejoinSock = await emitAck(partSock, 'meeting:join', {
        meetingCode,
        audioEnabled: false,
        videoEnabled: false,
      });
      assert.equal(rejoinSock.ok, false);

      // Host pardon: allow-rejoin emits moderation:reentry-approved globally to removed user
      const approvedPromise = waitForSocketEvent(partSock, 'moderation:reentry-approved');
      const pardon = await apiJson(`/api/moderation/${meetingCode}/host/allow-rejoin`, {
        method: 'POST',
        token: hostToken,
        body: JSON.stringify({ username: partUsername }),
      });
      assert.equal(pardon.status, 200);
      const approvedEv = await approvedPromise;
      assert.equal(approvedEv.meetingCode, meetingCode);

      const rejoinAfterPardon = await apiJson(`/api/meetings/${meetingCode}/join`, {
        method: 'POST',
        token: partToken,
      });
      assert.equal(rejoinAfterPardon.status, 200);

      // End meeting cleans up all in-memory moderation data
      const endRes = await apiJson(`/api/meetings/${meetingCode}/end`, {
        method: 'POST',
        token: hostToken,
      });
      assert.equal(endRes.status, 200);
      const hostAfterEnd = await apiJson(`/api/moderation/${meetingCode}/host`, { token: hostToken });
      assert.equal(hostAfterEnd.status, 200);
      const summaryEnd = hostAfterEnd.body.summary as Record<string, unknown>;
      assert.equal(summaryEnd.totalActiveViolations, 0);
      assert.equal((summaryEnd.recentEvents as unknown[]).length, 0);
    } finally {
      hostSock?.disconnect();
      partSock?.disconnect();
      if (meetingCode && hostToken) {
        await fetch(`${BASE_URL}/api/meetings/${meetingCode}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${hostToken}` },
        }).catch(() => {});
      }
    }
  });

  it('persists autoRemovalEnabled=false on create, reports honest host-exempt copy when ON, and prevents duplicate concurrent removals', async () => {
    const stamp = Date.now() + 1;
    let hostToken = '';
    let partToken = '';
    let disabledCode = '';
    let burstCode = '';
    let hostSock: Socket | null = null;
    let partSock: Socket | null = null;

    try {
      const hostReg = await apiJson('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          displayName: 'Policy Host',
          username: `polhost_${stamp}`,
          email: `polhost_${stamp}@example.com`,
          password: 'StrongPassword!44',
        }),
      });
      assert.equal(hostReg.status, 201);
      hostToken = String(hostReg.body.token);

      const partUsername = `polpart_${stamp}`;
      const partReg = await apiJson('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          displayName: 'Policy Member',
          username: partUsername,
          email: `polpart_${stamp}@example.com`,
          password: 'StrongPassword!44',
        }),
      });
      assert.equal(partReg.status, 201);
      partToken = String(partReg.body.token);

      // Invalid threshold rejected with 400 on create
      const badCreate = await apiJson('/api/meetings', {
        method: 'POST',
        token: hostToken,
        body: JSON.stringify({
          title: 'Invalid Policy',
          settings: { moderationViolationThreshold: 99 },
        }),
      });
      assert.equal(badCreate.status, 400);

      // Create meeting with autoRemovalEnabled: false & threshold: 2
      const createdDisabled = await apiJson('/api/meetings', {
        method: 'POST',
        token: hostToken,
        body: JSON.stringify({
          title: `AutoRemove Off ${stamp}`,
          settings: {
            enableToxicityDetection: true,
            autoModerationEnabled: true,
            autoRemovalEnabled: false,
            moderationViolationThreshold: 2,
          },
        }),
      });
      assert.equal(createdDisabled.status, 201);
      const disabledMeeting = createdDisabled.body.meeting as Record<string, unknown>;
      disabledCode = String(disabledMeeting.meetingCode);
      const savedSettings = disabledMeeting.settings as Record<string, unknown>;
      assert.equal(savedSettings.autoRemovalEnabled, false);
      assert.equal(savedSettings.moderationViolationThreshold, 2);

      // Invite & join disabled meeting
      await apiJson(`/api/meetings/${disabledCode}/invitations`, {
        method: 'POST',
        token: hostToken,
        body: JSON.stringify({ username: partUsername }),
      });
      await apiJson(`/api/meetings/${disabledCode}/join`, { method: 'POST', token: hostToken });
      await apiJson(`/api/meetings/${disabledCode}/join`, { method: 'POST', token: partToken });

      // Unauthorized settings update rejected
      const badPatch = await apiJson(`/api/meetings/${disabledCode}/settings`, {
        method: 'PATCH',
        token: partToken,
        body: JSON.stringify({ settings: { autoRemovalEnabled: true } }),
      });
      assert.equal(badPatch.status, 403);

      hostSock = await connectSocket(hostToken);
      partSock = await connectSocket(partToken);
      await emitAck(hostSock, 'meeting:join', { meetingCode: disabledCode, audioEnabled: false, videoEnabled: false });
      await emitAck(partSock, 'meeting:join', { meetingCode: disabledCode, audioEnabled: false, videoEnabled: false });

      // Participant hits threshold (2/2) with autoRemovalEnabled=false -> NOT removed
      const w1 = waitForSocketEvent(partSock, 'moderation:warning');
      await emitAck(partSock, 'chat:send', { meetingCode: disabledCode, content: 'You are a completely useless idiot, shut up!' });
      await w1;

      const w2 = waitForSocketEvent(partSock, 'moderation:warning');
      await emitAck(partSock, 'chat:send', { meetingCode: disabledCode, content: 'Fuck off you stupid piece of shit loser!' });
      const thresholdWarn = await w2;
      assert.equal(thresholdWarn.action, 'threshold_reached_review');
      assert.ok(String(thresholdWarn.message).toLowerCase().includes('disabled'));

      // Verify participant is still able to fetch meeting / not revoked
      const stillIn = await apiJson(`/api/meetings/${disabledCode}/join`, {
        method: 'POST',
        token: partToken,
      });
      assert.equal(stillIn.status, 200);

      // Re-enable autoRemovalEnabled via host PATCH, then test host hitting threshold -> host_exempt_review
      const enableRes = await apiJson(`/api/meetings/${disabledCode}/settings`, {
        method: 'PATCH',
        token: hostToken,
        body: JSON.stringify({ settings: { autoRemovalEnabled: true, moderationViolationThreshold: 2 } }),
      });
      assert.equal(enableRes.status, 200);

      const hw1 = waitForSocketEvent(hostSock, 'moderation:warning');
      await emitAck(hostSock, 'chat:send', { meetingCode: disabledCode, content: 'You are a completely useless idiot, shut up!' });
      await hw1;

      const hw2 = waitForSocketEvent(hostSock, 'moderation:warning');
      await emitAck(hostSock, 'chat:send', { meetingCode: disabledCode, content: 'Shut up you pathetic moron, you ruin everything!' });
      const hostExemptWarn = await hw2;
      assert.equal(hostExemptWarn.action, 'host_exempt_review');
      assert.ok(String(hostExemptWarn.message).toLowerCase().includes('host cannot be automatically removed'));
      assert.equal(String(hostExemptWarn.message).toLowerCase().includes('disabled'), false);

      // Concurrent burst test on a fresh meeting with threshold=2 & autoRemovalEnabled=true
      const createdBurst = await apiJson('/api/meetings', {
        method: 'POST',
        token: hostToken,
        body: JSON.stringify({
          title: `Burst AutoRemove ${stamp}`,
          settings: {
            enableToxicityDetection: true,
            autoModerationEnabled: true,
            autoRemovalEnabled: true,
            moderationViolationThreshold: 2,
          },
        }),
      });
      assert.equal(createdBurst.status, 201);
      burstCode = String((createdBurst.body.meeting as Record<string, unknown>).meetingCode);
      await apiJson(`/api/meetings/${burstCode}/invitations`, {
        method: 'POST',
        token: hostToken,
        body: JSON.stringify({ username: partUsername }),
      });
      await apiJson(`/api/meetings/${burstCode}/join`, { method: 'POST', token: hostToken });
      await apiJson(`/api/meetings/${burstCode}/join`, { method: 'POST', token: partToken });

      await emitAck(hostSock, 'meeting:join', { meetingCode: burstCode, audioEnabled: false, videoEnabled: false });
      await emitAck(partSock, 'meeting:join', { meetingCode: burstCode, audioEnabled: false, videoEnabled: false });

      let removedCount = 0;
      const onRemoved = (payload: Record<string, unknown>) => {
        if (payload.meetingCode === burstCode) removedCount += 1;
      };
      partSock.on('moderation:removed', onRemoved);
      const burstRevoked = waitForSocketEvent(partSock, 'meeting:revoked');

      await Promise.all([
        emitAck(partSock, 'chat:send', { meetingCode: burstCode, content: 'You are a completely useless idiot, shut up!' }),
        emitAck(partSock, 'chat:send', { meetingCode: burstCode, content: 'Shut up you pathetic moron, you ruin everything!' }),
        emitAck(partSock, 'chat:send', { meetingCode: burstCode, content: 'Fuck off you stupid piece of shit loser!' }),
      ]);
      await burstRevoked;
      await new Promise((r) => setTimeout(r, 1500));
      partSock.off('moderation:removed', onRemoved);
      assert.equal(removedCount, 1);
    } finally {
      hostSock?.disconnect();
      partSock?.disconnect();
      for (const c of [disabledCode, burstCode]) {
        if (c && hostToken) {
          await fetch(`${BASE_URL}/api/meetings/${c}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${hostToken}` },
          }).catch(() => {});
        }
      }
    }
  });
});
