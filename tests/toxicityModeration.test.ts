import assert from 'node:assert/strict';
import test from 'node:test';

const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';

function makePcm16Base64(samples: Int16Array): string {
  return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength).toString('base64');
}

function makeSilencePcm16(durationSeconds: number, sampleRate = 16000): string {
  return makePcm16Base64(new Int16Array(Math.floor(durationSeconds * sampleRate)));
}

function makeNoisePcm16(durationSeconds: number, sampleRate = 16000): string {
  const n = Math.floor(durationSeconds * sampleRate);
  const out = new Int16Array(n);
  let x = 123456789;
  for (let i = 0; i < n; i += 1) {
    x = (x * 1664525 + 1013904223) >>> 0;
    out[i] = ((x >>> 16) % 6000) - 3000;
  }
  return makePcm16Base64(out);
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

test('Phase 4.4 live API integration: auth, consent, settings, chat & speech toxicity', async () => {
  const stamp = Date.now();
  const hostCreds = {
    displayName: 'Moderation Host',
    username: `modhost_${stamp}`,
    email: `modhost_${stamp}@example.com`,
    password: 'StrongPassword!44',
  };
  const outsiderCreds = {
    displayName: 'Moderation Outsider',
    username: `modout_${stamp}`,
    email: `modout_${stamp}@example.com`,
    password: 'StrongPassword!44',
  };

  let hostToken = '';
  let outsiderToken = '';
  let meetingCode = '';

  try {
    // 1. Register host & outsider
    const hostReg = await apiJson('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(hostCreds),
    });
    assert.equal(hostReg.status, 201, `host register failed: ${JSON.stringify(hostReg.body)}`);
    hostToken = String(hostReg.body.token);

    const outReg = await apiJson('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(outsiderCreds),
    });
    assert.equal(outReg.status, 201, `outsider register failed: ${JSON.stringify(outReg.body)}`);
    outsiderToken = String(outReg.body.token);

    // 2. Verify /api/ai/status reports both toxicity & speech ready
    const statusRes = await apiJson('/api/ai/status', { token: hostToken });
    assert.equal(statusRes.status, 200);
    const tox = statusRes.body.toxicity as Record<string, unknown>;
    const speech = statusRes.body.speech as Record<string, unknown>;
    assert.equal(tox?.ready, true, 'toxicity model should be ready');
    assert.equal(speech?.ready, true, 'speech ASR model should be ready');

    // 3. Unauthenticated request -> 401
    const unauth = await apiJson('/api/ai/toxicity', {
      method: 'POST',
      body: JSON.stringify({ meetingCode: 'SYN-AAAA', text: 'hello' }),
    });
    assert.equal(unauth.status, 401);

    // 4. Create meeting
    const created = await apiJson('/api/meetings', {
      method: 'POST',
      token: hostToken,
      body: JSON.stringify({
        title: `Phase 4.4 Moderation Test ${stamp}`,
        settings: { enableToxicityDetection: true },
      }),
    });
    assert.equal(created.status, 201, `meeting create failed: ${JSON.stringify(created.body)}`);
    meetingCode = String((created.body.meeting as Record<string, unknown>).meetingCode);

    // 5. Invalid/unknown meeting code -> 400 or 404
    const badCode = await apiJson('/api/ai/toxicity', {
      method: 'POST',
      token: hostToken,
      body: JSON.stringify({ meetingCode: 'BAD', text: 'hello' }),
    });
    assert.ok(badCode.status === 400 || badCode.status === 404, `expected 400/404, got ${badCode.status}`);

    // 6. Non-member -> 403
    const nonMember = await apiJson('/api/ai/toxicity', {
      method: 'POST',
      token: outsiderToken,
      body: JSON.stringify({ meetingCode, text: 'hello' }),
    });
    assert.equal(nonMember.status, 403);

    // 7. Oversized text -> 400/413
    const tooLong = await apiJson('/api/ai/toxicity', {
      method: 'POST',
      token: hostToken,
      body: JSON.stringify({ meetingCode, text: 'x'.repeat(2500) }),
    });
    assert.ok(tooLong.status === 400 || tooLong.status === 413, `expected 400/413, got ${tooLong.status}`);

    // 8. Real safe chat check
    const safeChat = await apiJson('/api/ai/toxicity', {
      method: 'POST',
      token: hostToken,
      body: JSON.stringify({
        meetingCode,
        text: 'Hello everyone, let us review the slides.',
        channel: 'chat',
      }),
    });
    assert.equal(safeChat.status, 200, JSON.stringify(safeChat.body));
    assert.equal(safeChat.body.needsReview, false);
    assert.equal((safeChat.body.privacy as Record<string, unknown>)?.storesMessageText, false);
    assert.equal((safeChat.body.privacy as Record<string, unknown>)?.externalCalls, false);

    // 9. Real insulting chat check
    const toxicChat = await apiJson('/api/ai/toxicity', {
      method: 'POST',
      token: hostToken,
      body: JSON.stringify({
        meetingCode,
        text: 'You are a completely useless idiot, shut up!',
        channel: 'chat',
      }),
    });
    assert.equal(toxicChat.status, 200, JSON.stringify(toxicChat.body));
    assert.equal(toxicChat.body.needsReview, true);
    assert.equal(toxicChat.body.recommendedAction, 'warn_before_send');
    assert.ok(Array.isArray(toxicChat.body.flaggedCategories) && toxicChat.body.flaggedCategories.length > 0);

    // 10. Real Telugu chat check (honestly flagged limited/unsupported)
    const teChat = await apiJson('/api/ai/toxicity', {
      method: 'POST',
      token: hostToken,
      body: JSON.stringify({
        meetingCode,
        text: 'నమస్కారం అందరికీ, మీటింగ్ ఎలా ఉంది?',
        source: 'chat',
      }),
    });
    assert.equal(teChat.status, 200);
    assert.equal((teChat.body.language as Record<string, unknown>)?.support, 'unsupported');
    assert.equal(teChat.body.uncertainty, 'high');

    // 10b. Consent gate: toggle voiceModerationOptIn -> false => 403 consent_required on BOTH chat and speech
    const optOut = await apiJson('/api/auth/consent', {
      method: 'PATCH',
      token: hostToken,
      body: JSON.stringify({ voiceModerationOptIn: false }),
    });
    assert.equal(optOut.status, 200);
    assert.equal(
      ((optOut.body.user as Record<string, unknown>).privacyConsent as Record<string, unknown>)
        .voiceModerationOptIn,
      false,
    );

    const consentBlocked = await apiJson('/api/ai/toxicity', {
      method: 'POST',
      token: hostToken,
      body: JSON.stringify({ meetingCode, text: 'hello' }),
    });
    assert.equal(consentBlocked.status, 403);
    assert.equal(consentBlocked.body.code, 'consent_required');

    const speechConsentBlocked = await apiJson('/api/ai/speech-toxicity', {
      method: 'POST',
      token: hostToken,
      body: JSON.stringify({ meetingCode, audioBase64: makeSilencePcm16(1.0), sampleRate: 16000 }),
    });
    assert.equal(speechConsentBlocked.status, 403);
    assert.equal(speechConsentBlocked.body.code, 'consent_required');

    // Re-enable consent
    const optIn = await apiJson('/api/auth/consent', {
      method: 'PATCH',
      token: hostToken,
      body: JSON.stringify({ voiceModerationOptIn: true }),
    });
    assert.equal(optIn.status, 200);

    // 11. Speech toxicity invalid inputs (staying within 6 req/10s rate limit)
    const emptyAudio = await apiJson('/api/ai/speech-toxicity', {
      method: 'POST',
      token: hostToken,
      body: JSON.stringify({ meetingCode, audioBase64: '', sampleRate: 16000 }),
    });
    assert.equal(emptyAudio.status, 400);

    const badSr = await apiJson('/api/ai/speech-toxicity', {
      method: 'POST',
      token: hostToken,
      body: JSON.stringify({ meetingCode, audioBase64: makeSilencePcm16(1.0), sampleRate: 44100 }),
    });
    assert.equal(badSr.status, 400);

    const tooBigAudio = await apiJson('/api/ai/speech-toxicity', {
      method: 'POST',
      token: hostToken,
      body: JSON.stringify({ meetingCode, audioBase64: makeSilencePcm16(13.0), sampleRate: 16000 }),
    });
    assert.ok(
      tooBigAudio.status === 400 || tooBigAudio.status === 413,
      `expected 400/413 for oversized audio, got ${tooBigAudio.status}`,
    );

    // 12. Real speech silence, noise, short segment checks (accept 429 if rate limiter triggers on rapid burst)
    const silenceRes = await apiJson('/api/ai/speech-toxicity', {
      method: 'POST',
      token: hostToken,
      body: JSON.stringify({ meetingCode, audioBase64: makeSilencePcm16(2.0), sampleRate: 16000 }),
    });
    assert.equal(silenceRes.status, 200, JSON.stringify(silenceRes.body));
    assert.equal((silenceRes.body.transcription as Record<string, unknown>)?.status, 'no_speech');
    assert.equal((silenceRes.body.privacy as Record<string, unknown>)?.storesAudio, false);
    assert.equal((silenceRes.body.privacy as Record<string, unknown>)?.storesTranscripts, false);

    const noiseRes = await apiJson('/api/ai/speech-toxicity', {
      method: 'POST',
      token: hostToken,
      body: JSON.stringify({ meetingCode, audioBase64: makeNoisePcm16(1.5), sampleRate: 16000 }),
    });
    if (noiseRes.status === 200) {
      const noiseStatus = (noiseRes.body.transcription as Record<string, unknown>)?.status;
      assert.ok(noiseStatus === 'no_speech' || noiseStatus === 'insufficient_confidence');
    } else {
      assert.equal(noiseRes.status, 429, `unexpected status ${noiseRes.status}`);
    }

    const shortRes = await apiJson('/api/ai/speech-toxicity', {
      method: 'POST',
      token: hostToken,
      body: JSON.stringify({ meetingCode, audioBase64: makeSilencePcm16(0.2), sampleRate: 16000 }),
    });
    if (shortRes.status === 200) {
      assert.equal((shortRes.body.transcription as Record<string, unknown>)?.status, 'short_segment');
    } else {
      assert.equal(shortRes.status, 429, `unexpected status ${shortRes.status}`);
    }

    // 14. Meeting setting disabled -> 403 disabled_by_meeting
    const disableSetting = await apiJson(`/api/meetings/${meetingCode}/settings`, {
      method: 'PATCH',
      token: hostToken,
      body: JSON.stringify({ settings: { enableToxicityDetection: false } }),
    });
    assert.equal(disableSetting.status, 200);

    const meetingDisabled = await apiJson('/api/ai/toxicity', {
      method: 'POST',
      token: hostToken,
      body: JSON.stringify({ meetingCode, text: 'hello' }),
    });
    assert.equal(meetingDisabled.status, 403);
    assert.equal(meetingDisabled.body.code, 'disabled_by_meeting');

    // Re-enable setting, then end meeting -> 403 meeting_ended
    await apiJson(`/api/meetings/${meetingCode}/settings`, {
      method: 'PATCH',
      token: hostToken,
      body: JSON.stringify({ settings: { enableToxicityDetection: true } }),
    });

    const endRes = await apiJson(`/api/meetings/${meetingCode}/end`, {
      method: 'POST',
      token: hostToken,
    });
    assert.equal(endRes.status, 200);

    const endedBlocked = await apiJson('/api/ai/toxicity', {
      method: 'POST',
      token: hostToken,
      body: JSON.stringify({ meetingCode, text: 'hello' }),
    });
    assert.equal(endedBlocked.status, 403);
    assert.equal(endedBlocked.body.code, 'meeting_ended');
  } finally {
    // Best-effort cleanup of temp meeting and test accounts if DELETE routes exist
    if (meetingCode && hostToken) {
      await fetch(`${BASE_URL}/api/meetings/${meetingCode}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${hostToken}` },
      }).catch(() => {});
    }
  }
});
