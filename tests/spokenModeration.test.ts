import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_MODERATION_POLICY,
  evaluateToxicityDecision,
  getModerationSourceLabel,
  normalizeModerationPolicy,
} from '../shared/moderationEngine.ts';
import { ContinuousPcm16Downsampler } from '../shared/pcmResampler.ts';
import {
  clearMeetingModeration,
  evaluateAndRecordModerationEvent,
  getHostModerationSummary,
  getParticipantRemovalStatus,
  markParticipantRejoinAllowed,
  rollbackParticipantRemoval,
} from '../server/services/moderationStore.ts';

const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';

const CLEAR_SPOKEN_INSULT = {
  toxicityScore: 0.91,
  flaggedCategories: [{ id: 'insult', label: 'Insults / Harassment', score: 0.91 }],
  categoryScores: { general_toxicity: 0.89, insult: 0.91, threat: 0.02, severe_toxicity: 0.05 },
  uncertainty: 'low' as const,
  language: { detected: 'en', script: 'latin', support: 'full' as const },
  textLength: 44,
  wordCount: 8,
  source: 'speech' as const,
  asrConfidence: 0.84,
  isCompleteSegment: true,
};

const CLEAR_SPOKEN_THREAT = {
  toxicityScore: 0.95,
  flaggedCategories: [{ id: 'threat', label: 'Threatening Language', score: 0.92 }],
  categoryScores: { general_toxicity: 0.95, threat: 0.92, severe_toxicity: 0.84 },
  uncertainty: 'low' as const,
  language: { detected: 'en', script: 'latin', support: 'full' as const },
  textLength: 46,
  wordCount: 10,
  source: 'speech' as const,
  asrConfidence: 0.87,
  isCompleteSegment: true,
};

function makeSilenceBase64(durationSeconds = 1.0, sampleRate = 16000): string {
  const bytes = Math.floor(durationSeconds * sampleRate) * 2;
  return Buffer.alloc(bytes, 0).toString('base64');
}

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

describe('Phase 4.5 Spoken Toxicity & Unified Moderation (unit)', () => {
  it('maps speech and chat source labels transparently', () => {
    assert.equal(getModerationSourceLabel('speech'), 'Spoken Language');
    assert.equal(getModerationSourceLabel('spoken_language'), 'Spoken Language');
    assert.equal(getModerationSourceLabel('chat'), 'Chat');
  });

  it('rejects low ASR confidence and incomplete spoken segments from counting as violations, while allowing calibrated >=0.38 short 2-word insults', () => {
    const lowAsr = evaluateToxicityDecision({
      ...CLEAR_SPOKEN_INSULT,
      asrConfidence: 0.31,
    });
    assert.equal(lowAsr.countsAsViolation, false);
    assert.equal(lowAsr.skipReason, 'low_asr_confidence');

    // Calibrated Whisper-tiny ASR confidence >= 0.38 with 2-word directed insult counts
    const calibratedShortInsult = evaluateToxicityDecision({
      ...CLEAR_SPOKEN_INSULT,
      textLength: 9,
      wordCount: 2,
      asrConfidence: 0.42,
      toxicityScore: 0.99,
    });
    assert.equal(calibratedShortInsult.countsAsViolation, true);
    assert.equal(calibratedShortInsult.skipReason, null);

    // Single-word fragment (< 2 words) skips < 0.90 as too_short_context, while extreme >= 0.90 severe abuse counts
    const singleWordFragment = evaluateToxicityDecision({
      ...CLEAR_SPOKEN_INSULT,
      textLength: 5,
      wordCount: 1,
      toxicityScore: 0.72,
      categoryScores: { general_toxicity: 0.72, insult: 0.72 },
      asrConfidence: 0.75,
    });
    assert.equal(singleWordFragment.countsAsViolation, false);
    assert.equal(singleWordFragment.skipReason, 'too_short_context');

    const singleWordSevereAbuse = evaluateToxicityDecision({
      ...CLEAR_SPOKEN_INSULT,
      textLength: 7,
      wordCount: 1,
      toxicityScore: 0.99,
      uncertainty: 'moderate',
      categoryScores: { general_toxicity: 0.99, insult: 0.99, obscene: 0.98 },
      asrConfidence: 0.75,
      isCompleteSegment: true,
    });
    assert.equal(singleWordSevereAbuse.countsAsViolation, true);
    assert.equal(singleWordSevereAbuse.skipReason, null);

    const incomplete = evaluateToxicityDecision({
      ...CLEAR_SPOKEN_INSULT,
      isCompleteSegment: false,
    });
    assert.equal(incomplete.countsAsViolation, false);
    assert.equal(incomplete.skipReason, 'incomplete_speech_segment');

    // Threatening speech with low ASR confidence MUST NOT trigger severe escalation
    const lowAsrThreat = evaluateToxicityDecision({
      ...CLEAR_SPOKEN_THREAT,
      asrConfidence: 0.28,
    });
    assert.equal(lowAsrThreat.countsAsViolation, false);
    assert.equal(lowAsrThreat.skipReason, 'low_asr_confidence');
  });

  it('skips safe speech, harmless profanity in context, and uncertain classifications', () => {
    const safe = evaluateToxicityDecision({
      ...CLEAR_SPOKEN_INSULT,
      toxicityScore: 0.04,
      categoryScores: { general_toxicity: 0.04, insult: 0.01 },
      flaggedCategories: [],
    });
    assert.equal(safe.countsAsViolation, false);
    assert.equal(safe.skipReason, 'non_toxic');

    // Harmless/idiomatic/quoted profanity marked moderate uncertainty by classifier
    const harmlessContext = evaluateToxicityDecision({
      ...CLEAR_SPOKEN_INSULT,
      toxicityScore: 0.72,
      uncertainty: 'moderate',
      categoryScores: { obscene: 0.72, general_toxicity: 0.68 },
      flaggedCategories: [{ id: 'obscene', label: 'Obscene / Profane Language', score: 0.72 }],
    });
    assert.equal(harmlessContext.countsAsViolation, false);
    assert.equal(harmlessContext.skipReason, 'moderate_uncertainty_below_override');

    const highUncertain = evaluateToxicityDecision({
      ...CLEAR_SPOKEN_INSULT,
      uncertainty: 'high',
    });
    assert.equal(highUncertain.countsAsViolation, false);
    assert.equal(highUncertain.skipReason, 'high_uncertainty');
  });

  it('counts clear abusive and threatening speech, deduplicates segments, and never stores transcripts', () => {
    const code = 'p45-unit-01';
    clearMeetingModeration(code);

    const s1 = evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'u-sp-1',
      username: 'speaker',
      displayName: 'Speaker',
      role: 'participant',
      source: 'speech',
      sourceId: 'seg-unique-1',
      prediction: CLEAR_SPOKEN_INSULT,
    });
    assert.equal(s1.duplicate, false);
    assert.equal(s1.action, 'warning');
    assert.equal(s1.warningLevel, 1);
    assert.equal(s1.event?.source, 'speech');

    // Duplicate audio segment ID must be ignored
    const s1Dup = evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'u-sp-1',
      username: 'speaker',
      displayName: 'Speaker',
      role: 'participant',
      source: 'speech',
      sourceId: 'seg-unique-1',
      prediction: CLEAR_SPOKEN_INSULT,
    });
    assert.equal(s1Dup.duplicate, true);
    assert.equal(s1Dup.activeViolationCount, 1);

    // Mixed chat + speech escalates through L2 final warning -> L3 auto-removal
    const c2 = evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'u-sp-1',
      username: 'speaker',
      displayName: 'Speaker',
      role: 'participant',
      source: 'chat',
      sourceId: 'chat-unique-2',
      prediction: { ...CLEAR_SPOKEN_INSULT, source: 'chat' },
    });
    assert.equal(c2.action, 'final_warning');
    assert.equal(c2.warningLevel, 2);

    const s3 = evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'u-sp-1',
      username: 'speaker',
      displayName: 'Speaker',
      role: 'participant',
      source: 'speech',
      sourceId: 'seg-unique-3',
      prediction: CLEAR_SPOKEN_THREAT,
      policy: { ...DEFAULT_MODERATION_POLICY, severeThreatPolicy: 'final_warning' },
    });
    // severeThreatPolicy='final_warning' applies until removed; host_review / threshold handles removal
    assert.equal(s3.event?.isSevereEscalation, true);

    const serialized = JSON.stringify(getHostModerationSummary(code));
    assert.equal(serialized.includes('transcript'), false);
    assert.equal(serialized.includes('audioBase64'), false);
    assert.equal(serialized.includes('rawAudio'), false);

    // Host pardon resets cleanly
    assert.equal(markParticipantRejoinAllowed(code, 'speaker'), true);
    clearMeetingModeration(code);
  });

  it('supports combined speech + chat threshold auto-removal and respects autoRemovalEnabled=false', () => {
    const code = 'p45-unit-auto-02';
    clearMeetingModeration(code);
    const policyOn = normalizeModerationPolicy({
      autoModerationEnabled: true,
      autoRemovalEnabled: true,
      violationThreshold: 3,
      rollingWindowMinutes: 10,
    });

    evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'u2',
      username: 'mixuser',
      displayName: 'Mix User',
      role: 'participant',
      source: 'speech',
      sourceId: 'mix-seg-1',
      prediction: CLEAR_SPOKEN_INSULT,
      policy: policyOn,
    });
    evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'u2',
      username: 'mixuser',
      displayName: 'Mix User',
      role: 'participant',
      source: 'chat',
      sourceId: 'mix-chat-2',
      prediction: { ...CLEAR_SPOKEN_INSULT, source: 'chat' },
      policy: policyOn,
    });
    const third = evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'u2',
      username: 'mixuser',
      displayName: 'Mix User',
      role: 'participant',
      source: 'speech',
      sourceId: 'mix-seg-3',
      prediction: CLEAR_SPOKEN_INSULT,
      policy: policyOn,
    });
    assert.equal(third.action, 'auto_removed');
    assert.equal(third.shouldRemove, true);
    assert.equal(third.warningLevel, 3);

    // When autoRemovalEnabled=false, reaching threshold produces threshold_reached_review
    clearMeetingModeration(code);
    const policyOff = { ...policyOn, autoRemovalEnabled: false, violationThreshold: 2 };
    evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'u2',
      username: 'mixuser',
      displayName: 'Mix User',
      role: 'participant',
      source: 'speech',
      sourceId: 'off-seg-1',
      prediction: CLEAR_SPOKEN_INSULT,
      policy: policyOff,
    });
    const off2 = evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'u2',
      username: 'mixuser',
      displayName: 'Mix User',
      role: 'participant',
      source: 'speech',
      sourceId: 'off-seg-2',
      prediction: CLEAR_SPOKEN_INSULT,
      policy: policyOff,
    });
    assert.equal(off2.action, 'threshold_reached_review');
    assert.equal(off2.shouldRemove, false);
    clearMeetingModeration(code);
  });

  it('ignores ASR segments when spoken moderation is gated at engine level with policy_disabled', () => {
    const decision = evaluateToxicityDecision(CLEAR_SPOKEN_INSULT, {
      ...DEFAULT_MODERATION_POLICY,
      autoModerationEnabled: false,
    });
    assert.equal(decision.countsAsViolation, false);
    assert.equal(decision.skipReason, 'policy_disabled');
  });

  it('tracks removalSource=speech on pure speech-only L1->L2->L3 auto-removal and cleans up on rollback and host pardon', () => {
    const code = 'p45-unit-speech-parity';
    clearMeetingModeration(code);
    const policy = normalizeModerationPolicy({
      autoModerationEnabled: true,
      autoRemovalEnabled: true,
      violationThreshold: 3,
      rollingWindowMinutes: 10,
    });

    const r1 = evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'u-sp-only',
      username: 'sponly',
      displayName: 'Speech Only',
      role: 'participant',
      source: 'speech',
      sourceId: 'sp-only-1',
      prediction: CLEAR_SPOKEN_INSULT,
      policy,
    });
    assert.equal(r1.action, 'warning');
    assert.equal(r1.warningLevel, 1);

    const r2 = evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'u-sp-only',
      username: 'sponly',
      displayName: 'Speech Only',
      role: 'participant',
      source: 'speech',
      sourceId: 'sp-only-2',
      prediction: CLEAR_SPOKEN_INSULT,
      policy,
    });
    assert.equal(r2.action, 'final_warning');
    assert.equal(r2.warningLevel, 2);
    assert.equal(r2.isFinalWarning, true);

    const r3 = evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'u-sp-only',
      username: 'sponly',
      displayName: 'Speech Only',
      role: 'participant',
      source: 'speech',
      sourceId: 'sp-only-3',
      prediction: CLEAR_SPOKEN_INSULT,
      policy,
    });
    assert.equal(r3.action, 'auto_removed');
    assert.equal(r3.warningLevel, 3);
    assert.equal(r3.shouldRemove, true);

    const status = getParticipantRemovalStatus({
      meetingCode: code,
      meetingTitle: 'Speech Parity Room',
      meetingStatus: 'active',
      userId: 'u-sp-only',
      username: 'sponly',
      isRevokedInDb: true,
      policy,
    });
    assert.equal(status.removed, true);
    assert.equal(status.removedByAutoModeration, true);
    assert.equal(status.removalSource, 'speech');
    assert.ok(status.removalReason.includes('Spoken Language'));
    assert.equal(status.activeViolationCount, 3);
    assert.equal(status.violationThreshold, 3);

    // Host pardon clears removalSource, active violations, and restriction
    assert.equal(markParticipantRejoinAllowed(code, 'sponly'), true);
    const afterPardon = getParticipantRemovalStatus({
      meetingCode: code,
      meetingTitle: 'Speech Parity Room',
      meetingStatus: 'active',
      userId: 'u-sp-only',
      username: 'sponly',
      isRevokedInDb: false,
      policy,
    });
    assert.equal(afterPardon.removed, false);
    assert.equal(afterPardon.removalSource, null);
    assert.equal(afterPardon.activeViolationCount, 0);

    // Rollback on DB failure clears removedByAutoModeration, removalReason, and removalSource
    evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'u-sp-rb',
      username: 'sprb',
      displayName: 'Speech Rollback',
      role: 'participant',
      source: 'speech',
      sourceId: 'sp-rb-1',
      prediction: CLEAR_SPOKEN_INSULT,
      policy: { ...policy, violationThreshold: 2 },
    });
    evaluateAndRecordModerationEvent({
      meetingCode: code,
      userId: 'u-sp-rb',
      username: 'sprb',
      displayName: 'Speech Rollback',
      role: 'participant',
      source: 'speech',
      sourceId: 'sp-rb-2',
      prediction: CLEAR_SPOKEN_INSULT,
      policy: { ...policy, violationThreshold: 2 },
    });
    rollbackParticipantRemoval(code, 'sprb');
    const afterRollback = getParticipantRemovalStatus({
      meetingCode: code,
      meetingTitle: 'Speech Parity Room',
      meetingStatus: 'active',
      userId: 'u-sp-rb',
      username: 'sprb',
      isRevokedInDb: false,
      policy: { ...policy, violationThreshold: 2 },
    });
    assert.equal(afterRollback.removed, false);
    assert.equal(afterRollback.removedByAutoModeration, false);
    assert.equal(afterRollback.removedAt, null);
    clearMeetingModeration(code);
  });

  it('downsamples continuous 128-sample AudioWorklet blocks from 48 kHz and 44.1 kHz to 16 kHz without dropping samples or adding boundary glitches', () => {
    // 300 blocks of 128 samples @ 48 kHz = 38,400 samples (0.800 s) -> exact 12,800 samples @ 16 kHz
    const down48 = new ContinuousPcm16Downsampler(16000);
    const collected48: number[] = [];
    const total48 = 300 * 128;
    const freqHz = 440;
    const amp = 0.5;
    let sampleIdx = 0;

    for (let b = 0; b < 300; b += 1) {
      const block = new Float32Array(128);
      for (let i = 0; i < 128; i += 1) {
        block[i] = amp * Math.sin((2 * Math.PI * freqHz * sampleIdx) / 48000);
        sampleIdx += 1;
      }
      const pcm = down48.push(block, 48000);
      for (let k = 0; k < pcm.length; k += 1) {
        collected48.push(pcm[k]);
      }
    }

    assert.equal(collected48.length, total48 / 3);
    // Verify sine continuity at every output sample against analytical 16 kHz 440 Hz reference
    let maxErr = 0;
    for (let n = 0; n < collected48.length; n += 1) {
      const expected = Math.round(amp * Math.sin((2 * Math.PI * freqHz * n) / 16000) * 32767);
      const err = Math.abs(collected48[n] - expected);
      if (err > maxErr) maxErr = err;
    }
    assert.ok(maxErr <= 2, `Expected max quantization diff <= 2 LSB, got ${maxErr}`);

    // 44.1 kHz -> 16 kHz across 256 consecutive 128-sample blocks (32,768 input samples)
    const down44 = new ContinuousPcm16Downsampler(16000);
    const collected44: number[] = [];
    sampleIdx = 0;
    for (let b = 0; b < 256; b += 1) {
      const block = new Float32Array(128);
      for (let i = 0; i < 128; i += 1) {
        block[i] = amp * Math.sin((2 * Math.PI * freqHz * sampleIdx) / 44100);
        sampleIdx += 1;
      }
      const pcm = down44.push(block, 44100);
      for (let k = 0; k < pcm.length; k += 1) {
        collected44.push(pcm[k]);
      }
    }
    const expected44Count = (256 * 128 * 16000) / 44100;
    assert.ok(
      Math.abs(collected44.length - expected44Count) <= 2,
      `Expected ~${expected44Count.toFixed(1)} samples at 44.1->16kHz, got ${collected44.length}`,
    );

    // Ensure consecutive steps stay smooth (no block-boundary jumps)
    const maxStepAllowed = Math.ceil(amp * 32767 * ((2 * Math.PI * freqHz) / 16000)) + 64;
    let worstStep = 0;
    for (let n = 1; n < collected44.length; n += 1) {
      const diff = Math.abs(collected44[n] - collected44[n - 1]);
      if (diff > worstStep) worstStep = diff;
    }
    assert.ok(
      worstStep <= maxStepAllowed,
      `Expected smooth 440Hz waveform step <= ${maxStepAllowed}, got ${worstStep}`,
    );

    down44.reset();
    assert.equal(down44.push(new Float32Array(0), 44100).length, 0);
  });
});

describe('Phase 4.5 Spoken Toxicity API gates & privacy (live)', () => {
  it('enforces consentGranted, enableSpokenToxicity, ended meeting, segment deduplication, and zero returned transcripts', async () => {
    const stamp = Date.now();
    let hostToken = '';
    let partToken = '';
    let meetingCode = '';

    try {
      const hostReg = await apiJson('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          displayName: 'Spoken Host',
          username: `sphost_${stamp}`,
          email: `sphost_${stamp}@example.com`,
          password: 'StrongPassword!45',
        }),
      });
      assert.equal(hostReg.status, 201);
      hostToken = String(hostReg.body.token);

      const partUsername = `sppart_${stamp}`;
      const partReg = await apiJson('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          displayName: 'Spoken Part',
          username: partUsername,
          email: `sppart_${stamp}@example.com`,
          password: 'StrongPassword!45',
        }),
      });
      assert.equal(partReg.status, 201);
      partToken = String(partReg.body.token);

      const created = await apiJson('/api/meetings', {
        method: 'POST',
        token: hostToken,
        body: JSON.stringify({
          title: `Spoken Toxicity Test ${stamp}`,
          settings: {
            enableToxicityDetection: true,
            enableChatToxicity: true,
            enableSpokenToxicity: true,
            autoModerationEnabled: true,
            autoRemovalEnabled: true,
          },
        }),
      });
      assert.equal(created.status, 201);
      meetingCode = String((created.body.meeting as Record<string, unknown>).meetingCode);

      await apiJson(`/api/meetings/${meetingCode}/invitations`, {
        method: 'POST',
        token: hostToken,
        body: JSON.stringify({ username: partUsername }),
      });
      await apiJson(`/api/meetings/${meetingCode}/join`, { method: 'POST', token: hostToken });
      await apiJson(`/api/meetings/${meetingCode}/join`, { method: 'POST', token: partToken });

      // 1) Explicit consentGranted=false rejected with 403
      const noConsent = await apiJson('/api/ai/speech-toxicity', {
        method: 'POST',
        token: partToken,
        body: JSON.stringify({
          meetingCode,
          audioBase64: makeSilenceBase64(1.0),
          sampleRate: 16000,
          consentGranted: false,
          segmentId: `noconsent-${stamp}`,
        }),
      });
      assert.equal(noConsent.status, 403);
      assert.equal(noConsent.body.code, 'consent_required');

      // 2) Valid consented silence returns no raw transcript, storesAudio=false, storesTranscripts=false
      const segId = `validseg-${stamp}`;
      const okSilence = await apiJson('/api/ai/speech-toxicity', {
        method: 'POST',
        token: partToken,
        body: JSON.stringify({
          meetingCode,
          audioBase64: makeSilenceBase64(1.0),
          sampleRate: 16000,
          consentGranted: true,
          segmentId: segId,
        }),
      });
      assert.equal(okSilence.status, 200);
      assert.equal('ephemeralTranscript' in okSilence.body, false);
      const privacy = okSilence.body.privacy as Record<string, unknown>;
      assert.equal(privacy.storesAudio, false);
      assert.equal(privacy.storesTranscripts, false);
      assert.equal(privacy.returnsTranscripts, false);
      assert.equal(privacy.externalCalls, false);
      const transcription = okSilence.body.transcription as Record<string, unknown>;
      assert.equal(transcription.status, 'no_speech');
      assert.equal(transcription.vadSpeechDetected, false);
      assert.equal(transcription.vadSegmentCount, 0);

      // 3) Duplicate segmentId is skipped immediately without reprocessing
      const dupSeg = await apiJson('/api/ai/speech-toxicity', {
        method: 'POST',
        token: partToken,
        body: JSON.stringify({
          meetingCode,
          audioBase64: makeSilenceBase64(1.0),
          sampleRate: 16000,
          consentGranted: true,
          segmentId: segId,
        }),
      });
      assert.equal(dupSeg.status, 200);
      assert.equal(dupSeg.body.duplicate, true);

      // 4) Host disables spoken toxicity while keeping chat toxicity enabled
      const patchOff = await apiJson(`/api/meetings/${meetingCode}/settings`, {
        method: 'PATCH',
        token: hostToken,
        body: JSON.stringify({ settings: { enableSpokenToxicity: false, enableChatToxicity: true } }),
      });
      assert.equal(patchOff.status, 200);
      const updatedSettings = (patchOff.body.meeting as Record<string, unknown>)
        .settings as Record<string, unknown>;
      assert.equal(updatedSettings.enableSpokenToxicity, false);
      assert.equal(updatedSettings.enableChatToxicity, true);

      const spokenDisabled = await apiJson('/api/ai/speech-toxicity', {
        method: 'POST',
        token: partToken,
        body: JSON.stringify({
          meetingCode,
          audioBase64: makeSilenceBase64(1.0),
          sampleRate: 16000,
          consentGranted: true,
          segmentId: `spoff-${stamp}`,
        }),
      });
      assert.equal(spokenDisabled.status, 403);
      assert.equal(spokenDisabled.body.code, 'disabled_by_meeting');

      // Chat toxicity still works when only spoken is disabled
      const chatStillOk = await apiJson('/api/ai/toxicity', {
        method: 'POST',
        token: partToken,
        body: JSON.stringify({
          meetingCode,
          text: 'Thanks for sharing the update.',
          channel: 'chat',
        }),
      });
      assert.equal(chatStillOk.status, 200);

      // 5) Re-enable spoken, end meeting -> analysis rejected with 403 meeting_ended
      await apiJson(`/api/meetings/${meetingCode}/settings`, {
        method: 'PATCH',
        token: hostToken,
        body: JSON.stringify({ settings: { enableSpokenToxicity: true } }),
      });
      await apiJson(`/api/meetings/${meetingCode}/end`, {
        method: 'POST',
        token: hostToken,
      });
      const afterEnd = await apiJson('/api/ai/speech-toxicity', {
        method: 'POST',
        token: partToken,
        body: JSON.stringify({
          meetingCode,
          audioBase64: makeSilenceBase64(1.0),
          sampleRate: 16000,
          consentGranted: true,
          segmentId: `ended-${stamp}`,
        }),
      });
      assert.equal(afterEnd.status, 403);
      assert.equal(afterEnd.body.code, 'meeting_ended');
    } finally {
      if (meetingCode && hostToken) {
        await fetch(`${BASE_URL}/api/meetings/${meetingCode}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${hostToken}` },
        }).catch(() => {});
      }
    }
  });

  it('classifies normal vs controlled abusive voice_transcript phrases and syncs spoken policy over Socket.IO', async () => {
    const { io: ioClient } = await import('socket.io-client');
    const stamp = `${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    let hostToken = '';
    let partToken = '';
    let meetingCode = '';
    let hostSocket: ReturnType<typeof ioClient> | null = null;
    let partSocket: ReturnType<typeof ioClient> | null = null;

    try {
      const hostReg = await apiJson('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          displayName: 'Spoken Sync Host',
          username: `spshost_${stamp}`,
          email: `spshost_${stamp}@example.com`,
          password: 'StrongPassword!45',
        }),
      });
      assert.equal(hostReg.status, 201);
      hostToken = String(hostReg.body.token);

      const partUsername = `spspart_${stamp}`;
      const partReg = await apiJson('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          displayName: 'Spoken Sync Part',
          username: partUsername,
          email: `spspart_${stamp}@example.com`,
          password: 'StrongPassword!45',
        }),
      });
      assert.equal(partReg.status, 201);
      partToken = String(partReg.body.token);

      const created = await apiJson('/api/meetings', {
        method: 'POST',
        token: hostToken,
        body: JSON.stringify({
          title: `Spoken Sync Test ${stamp}`,
          settings: {
            enableToxicityDetection: true,
            enableChatToxicity: true,
            enableSpokenToxicity: true,
            autoModerationEnabled: true,
            autoRemovalEnabled: true,
          },
        }),
      });
      assert.equal(created.status, 201);
      meetingCode = String((created.body.meeting as Record<string, unknown>).meetingCode);

      await apiJson(`/api/meetings/${meetingCode}/invitations`, {
        method: 'POST',
        token: hostToken,
        body: JSON.stringify({ username: partUsername }),
      });
      await apiJson(`/api/meetings/${meetingCode}/join`, { method: 'POST', token: hostToken });
      await apiJson(`/api/meetings/${meetingCode}/join`, { method: 'POST', token: partToken });

      // 1) Classifier separation on voice_transcript channel (normal vs controlled abusive phrasing)
      const normalVoice = await apiJson('/api/ai/toxicity', {
        method: 'POST',
        token: partToken,
        body: JSON.stringify({
          meetingCode,
          text: 'Good morning team, let us review the slides.',
          channel: 'voice_transcript',
        }),
      });
      assert.equal(normalVoice.status, 200);
      assert.equal(normalVoice.body.assessmentTier, 'safe');
      assert.equal(normalVoice.body.needsReview, false);

      const abusiveVoice = await apiJson('/api/ai/toxicity', {
        method: 'POST',
        token: partToken,
        body: JSON.stringify({
          meetingCode,
          text: 'You are an absolute idiot and shut the fuck up.',
          channel: 'voice_transcript',
        }),
      });
      assert.equal(abusiveVoice.status, 200);
      assert.equal(abusiveVoice.body.assessmentTier, 'confirmed_policy_violation');
      assert.equal(abusiveVoice.body.needsReview, true);

      // 2) Socket.IO live policy sync when host toggles enableSpokenToxicity off & back on
      hostSocket = ioClient(BASE_URL, { auth: { token: hostToken }, transports: ['websocket'] });
      partSocket = ioClient(BASE_URL, { auth: { token: partToken }, transports: ['websocket'] });

      await Promise.all([
        new Promise<void>((resolve, reject) => {
          hostSocket!.once('connect', () => {
            hostSocket!.emit('meeting:join', { meetingCode }, (ack: Record<string, unknown>) =>
              ack?.ok ? resolve() : reject(new Error(String(ack?.error || 'host join failed'))),
            );
          });
        }),
        new Promise<void>((resolve, reject) => {
          partSocket!.once('connect', () => {
            partSocket!.emit('meeting:join', { meetingCode }, (ack: Record<string, unknown>) =>
              ack?.ok ? resolve() : reject(new Error(String(ack?.error || 'part join failed'))),
            );
          });
        }),
      ]);

      const policyEventPromise = new Promise<Record<string, unknown>>((resolve) => {
        partSocket!.once('moderation:policy-updated', (payload: Record<string, unknown>) => {
          resolve(payload);
        });
      });

      const patchRes = await apiJson(`/api/meetings/${meetingCode}/settings`, {
        method: 'PATCH',
        token: hostToken,
        body: JSON.stringify({ settings: { enableSpokenToxicity: false } }),
      });
      assert.equal(patchRes.status, 200);

      const syncedPayload = await policyEventPromise;
      assert.equal(syncedPayload.meetingCode, meetingCode);
      assert.equal(syncedPayload.enableSpokenToxicity, false);
    } finally {
      hostSocket?.disconnect();
      partSocket?.disconnect();
      if (meetingCode && hostToken) {
        await fetch(`${BASE_URL}/api/meetings/${meetingCode}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${hostToken}` },
        }).catch(() => {});
      }
    }
  });
});

