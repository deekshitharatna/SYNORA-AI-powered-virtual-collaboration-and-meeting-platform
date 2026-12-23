import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MeetingSummaryModel } from '../server/models/MeetingSummary.ts';
import { formatSummaryAsPlainText } from '../server/routes/summaries.ts';
import {
  appendEphemeralSegment,
  clearEphemeralTranscript,
  generateExtractiveSummary,
  generateMeetingSummaryFromTranscript,
  getEphemeralSegments,
  sortAndCombineTranscriptSegments,
  validateAndNormalizeAiSummary,
} from '../server/services/meetingSummarizer.ts';

const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';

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

describe('Phase 5 Meeting Summarizer & Ephemeral Retention (unit)', () => {
  it('returns unavailable status when transcript has zero segments instead of inventing content', async () => {
    const empty = await generateMeetingSummaryFromTranscript({
      meetingTitle: 'Empty Check Meeting',
      segments: [],
    });
    assert.equal(empty.status, 'unavailable');
    assert.equal(empty.summaryMode, 'none');
    assert.equal(empty.overview, '');
    assert.equal(empty.actionItems.length, 0);
  });

  it('orders transcript segments chronologically and deduplicates segmentIds', () => {
    const ordered = sortAndCombineTranscriptSegments([
      {
        segmentId: 'seg-late',
        speakerUsername: 'bob',
        speakerDisplayName: 'Bob',
        text: 'Second remark.',
        language: 'en',
        confidence: 0.9,
        durationSeconds: 1.2,
        timestampIso: '2026-12-22T10:00:10.000Z',
      },
      {
        segmentId: 'seg-early',
        speakerUsername: 'alice',
        speakerDisplayName: 'Alice',
        text: 'First remark.',
        language: 'en',
        confidence: 0.9,
        durationSeconds: 1.2,
        timestampIso: '2026-12-22T10:00:02.000Z',
      },
      {
        segmentId: 'seg-early',
        speakerUsername: 'alice',
        speakerDisplayName: 'Alice',
        text: 'Duplicate remark.',
        language: 'en',
        confidence: 0.9,
        durationSeconds: 1.2,
        timestampIso: '2026-12-22T10:00:02.000Z',
      },
    ]);
    assert.equal(ordered.orderedSegments.length, 2);
    assert.equal(ordered.orderedSegments[0].segmentId, 'seg-early');
    assert.equal(ordered.orderedSegments[1].segmentId, 'seg-late');
    assert.ok(ordered.combinedText.indexOf('First remark.') < ordered.combinedText.indexOf('Second remark.'));
  });

  it('returns honest failed status with ai_not_configured when GEMINI_API_KEY is missing', async () => {
    const prevKey = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
      const res = await generateMeetingSummaryFromTranscript({
        meetingTitle: 'Missing Key Meeting',
        meetingCode: 'syn-nokey',
        segments: [
          {
            segmentId: 'nk-1',
            speakerUsername: 'alice',
            speakerDisplayName: 'Alice',
            text: 'We agreed to review the roadmap tomorrow.',
            language: 'en',
            confidence: 0.92,
            durationSeconds: 2.1,
            timestampIso: '2026-12-22T10:00:00.000Z',
          },
        ],
      });
      assert.equal(res.status, 'failed');
      assert.equal(res.summaryMode, 'none');
      assert.equal(res.failureCode, 'ai_not_configured');
      assert.equal(res.overview, '');
      assert.ok(res.errorMessage?.includes('GEMINI_API_KEY'));
    } finally {
      if (prevKey !== undefined) {
        process.env.GEMINI_API_KEY = prevKey;
      }
    }
  });

  it('extracts all 7 sections cleanly without fabricating assignees or deadlines', () => {
    const result = generateExtractiveSummary({
      meetingTitle: 'Architecture Sprint Sync',
      segments: [
        {
          segmentId: 'seg-1',
          speakerUsername: 'alice',
          speakerDisplayName: 'Alice',
          text: 'Today we need to review the WebRTC reconnect handling and database indexing.',
          language: 'en',
          confidence: 0.91,
          durationSeconds: 3.1,
          timestampIso: '2026-12-22T10:00:00.000Z',
        },
        {
          segmentId: 'seg-2',
          speakerUsername: 'bob',
          speakerDisplayName: 'Bob',
          text: 'We decided to keep MongoDB connection pooling at ten workers.',
          language: 'en',
          confidence: 0.89,
          durationSeconds: 2.6,
          timestampIso: '2026-12-22T10:00:12.000Z',
        },
        {
          segmentId: 'seg-3',
          speakerUsername: 'alice',
          speakerDisplayName: 'Alice',
          text: 'Action item: update the deployment checklist before releasing.',
          language: 'en',
          confidence: 0.92,
          durationSeconds: 2.4,
          timestampIso: '2026-12-22T10:00:25.000Z',
        },
        {
          segmentId: 'seg-4',
          speakerUsername: 'bob',
          speakerDisplayName: 'Bob',
          text: 'Should we schedule an extra load test before Friday?',
          language: 'en',
          confidence: 0.88,
          durationSeconds: 2.1,
          timestampIso: '2026-12-22T10:00:38.000Z',
        },
      ],
      aiFallbackReason: 'Test fallback mode reason',
    });

    assert.equal(result.status, 'ready');
    assert.equal(result.summaryMode, 'extractive_fallback');
    assert.equal(result.aiFallbackReason, 'Test fallback mode reason');
    assert.ok(result.overview.length > 20);
    assert.ok(result.topicsDiscussed.length >= 1);
    assert.ok(result.importantPoints.length >= 1);
    assert.ok(result.decisionsMade.some((d) => d.toLowerCase().includes('decided')));
    assert.ok(result.unresolvedQuestions.some((q) => q.endsWith('?')));
    assert.ok(result.conclusion.length > 10);

    // Unmentioned assignee/dueDate MUST be null — never guessed
    const checklistItem = result.actionItems.find((a) =>
      a.description.toLowerCase().includes('deployment checklist'),
    );
    assert.ok(checklistItem);
    assert.equal(checklistItem?.assignedTo, null);
    assert.equal(checklistItem?.dueDate, null);
    assert.equal(checklistItem?.status, 'pending');
  });

  it('extracts explicit assignee and deadline only when stated and preserves completion on regeneration', () => {
    const first = generateExtractiveSummary({
      meetingTitle: 'Release Sync',
      segments: [
        {
          segmentId: 's1',
          speakerUsername: 'lead',
          speakerDisplayName: 'Lead',
          text: 'Please @bob verify the fallback telemetry by Friday.',
          language: 'en',
          confidence: 0.9,
          durationSeconds: 2.0,
          timestampIso: '2026-12-22T11:00:00.000Z',
        },
      ],
    });
    assert.equal(first.actionItems.length, 1);
    assert.equal(first.actionItems[0].assignedTo, '@bob');
    assert.ok(first.actionItems[0].dueDate?.toLowerCase().includes('friday'));
    assert.equal(first.actionItems[0].status, 'pending');

    const regenerated = generateExtractiveSummary({
      meetingTitle: 'Release Sync',
      segments: [
        {
          segmentId: 's1',
          speakerUsername: 'lead',
          speakerDisplayName: 'Lead',
          text: 'Please @bob verify the fallback telemetry by Friday.',
          language: 'en',
          confidence: 0.9,
          durationSeconds: 2.0,
          timestampIso: '2026-12-22T11:00:00.000Z',
        },
      ],
      aiFallbackReason: null,
      previousActionItems: [
        {
          ...first.actionItems[0],
          status: 'completed',
          createdAt: new Date('2026-12-22T10:00:00.000Z'),
          updatedAt: new Date('2026-12-22T10:05:00.000Z'),
        },
      ],
    });
    assert.equal(regenerated.actionItems[0].status, 'completed');
    assert.equal(
      new Date(regenerated.actionItems[0].createdAt).toISOString(),
      '2026-12-22T10:00:00.000Z',
    );
  });

  it('rejects malformed AI responses and normalizes placeholder assignee/deadline fields to null', () => {
    const base = { meetingTitle: 'Audit', segmentCount: 2, modelName: 'gemini-helium' };
    assert.throws(() => validateAndNormalizeAiSummary({ ...base, rawText: '' }));
    assert.throws(() => validateAndNormalizeAiSummary({ ...base, rawText: 'not-json' }));
    assert.throws(() => validateAndNormalizeAiSummary({ ...base, rawText: '["array"]' }));
    assert.throws(() =>
      validateAndNormalizeAiSummary({ ...base, rawText: JSON.stringify({ overview: '' }) }),
    );
    assert.throws(() =>
      validateAndNormalizeAiSummary({
        ...base,
        rawText: JSON.stringify({
          overview: 'Valid overview text for meeting.',
          topicsDiscussed: 'should-be-array',
        }),
      }),
    );

    const priorCreated = new Date('2026-12-20T09:00:00.000Z');
    const normalized = validateAndNormalizeAiSummary({
      ...base,
      rawText:
        '```json\n' +
        JSON.stringify({
          overview: 'Team reviewed rollout readiness and open QA questions.',
          topicsDiscussed: ['Rollout', 'Rollout', 'QA'],
          importantPoints: ['CPU latency stayed steady.'],
          decisionsMade: [],
          actionItems: [
            {
              description: 'Publish release checklist',
              assignedTo: 'Unassigned',
              dueDate: 'No deadline mentioned',
            },
            {
              description: 'Verify staging metrics',
              assignedTo: 'alice',
              dueDate: 'Friday',
            },
          ],
          unresolvedQuestions: ['Should we archive old transcripts?'],
          conclusion: 'Follow up after staging verification.',
        }) +
        '\n```',
      previousActionItems: [
        {
          id: 'custom-prev-id',
          description: 'Publish release checklist',
          assignedTo: null,
          dueDate: null,
          status: 'completed',
          createdAt: priorCreated,
          updatedAt: priorCreated,
        },
      ],
    });

    assert.equal(normalized.summaryMode, 'ai_gemini');
    assert.deepEqual(normalized.topicsDiscussed, ['Rollout', 'QA']);
    assert.equal(normalized.actionItems.length, 2);
    assert.equal(normalized.actionItems[0].assignedTo, null);
    assert.equal(normalized.actionItems[0].dueDate, null);
    assert.equal(normalized.actionItems[0].id, 'custom-prev-id');
    assert.equal(normalized.actionItems[0].status, 'completed');
    assert.equal(
      new Date(normalized.actionItems[0].createdAt).toISOString(),
      priorCreated.toISOString(),
    );
    assert.equal(normalized.actionItems[1].assignedTo, 'alice');
    assert.equal(normalized.actionItems[1].dueDate, 'Friday');
  });

  it('manages in-memory non-retained transcript buffer and clears cleanly on meeting end', () => {
    const code = 'syn-eph-test';
    clearEphemeralTranscript(code);

    const first = appendEphemeralSegment(code, {
      segmentId: 'eph-1',
      speakerUsername: 'user1',
      speakerDisplayName: 'User One',
      text: 'This stays in memory only.',
      language: 'en',
      confidence: 0.9,
      durationSeconds: 1.8,
      timestampIso: new Date().toISOString(),
    });
    assert.equal(first.duplicate, false);
    assert.equal(first.totalCount, 1);
    assert.equal(getEphemeralSegments(code).length, 1);

    const dup = appendEphemeralSegment(code, {
      segmentId: 'eph-1',
      speakerUsername: 'user1',
      speakerDisplayName: 'User One',
      text: 'This stays in memory only.',
      language: 'en',
      confidence: 0.9,
      durationSeconds: 1.8,
      timestampIso: new Date().toISOString(),
    });
    assert.equal(dup.duplicate, true);
    assert.equal(getEphemeralSegments(code).length, 1);

    clearEphemeralTranscript(code);
    assert.equal(getEphemeralSegments(code).length, 0);
  });

  it('formats plain text summary exports cleanly with honest defaults', () => {
    const text = formatSummaryAsPlainText({
      meetingId: '507f1f77bcf86cd799439011',
      meetingCode: 'syn-txt-1234',
      meetingTitle: 'Export Check',
      meetingStatus: 'ended',
      hostUsername: 'hostuser',
      viewerRole: 'host',
      enableMeetingTranscription: true,
      retainMeetingTranscript: true,
      transcriptionEnabledEver: true,
      status: 'ready',
      summaryMode: 'extractive_fallback',
      modelName: null,
      aiFallbackReason: 'API key missing.',
      overview: 'Overview line.',
      topicsDiscussed: ['Topic A'],
      importantPoints: ['Point 1'],
      decisionsMade: ['Decision X'],
      actionItems: [
        {
          id: 'item-1',
          description: 'Send follow-up notes',
          assignedTo: null,
          dueDate: null,
          status: 'pending',
          meetingCode: 'syn-exp-0001',
          createdAt: '2026-12-22T12:00:00.000Z',
          updatedAt: '2026-12-22T12:00:00.000Z',
        },
      ],
      unresolvedQuestions: ['Open question?'],
      conclusion: 'Wrapped up.',
      transcriptSegments: [],
      transcriptSegmentCount: 1,
      transcriptLengthChars: 42,
      lastTrigger: 'manual_api',
      transcriptRetentionNote: null,
      errorMessage: null,
      generatedAt: '2026-12-22T12:00:00.000Z',
      generatedBy: 'hostuser',
      lastTranscriptAt: null,
      startedAt: null,
      endedAt: null,
      createdAt: '2026-12-22T11:30:00.000Z',
      aiProviderConfigured: false,
      configuredModel: 'gemini-3.5-flash-lite',
    });

    assert.ok(text.includes('1. MEETING OVERVIEW'));
    assert.ok(text.includes('5. ACTION ITEMS'));
    assert.ok(text.includes('[ ] Send follow-up notes (Assignee: Unassigned | Due: No deadline mentioned)'));
    assert.ok(text.includes('7. CONCLUSION'));
  });
});

describe('Phase 5 Summaries, Transcription Consent, RBAC & Socket Sync (live)', () => {
  it('enforces auth, invite/revoked RBAC, consent gates, retention toggle, summary generation, action items, search, export, and meeting end', async () => {
    const { io: ioClient } = await import('socket.io-client');
    const stamp = `${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    let hostToken = '';
    let partToken = '';
    let outsiderToken = '';
    let meetingCode = '';
    let hostSocket: ReturnType<typeof ioClient> | null = null;
    let partSocket: ReturnType<typeof ioClient> | null = null;

    try {
      // 1) Unauthenticated access blocked
      const unauth = await apiJson('/api/summaries');
      assert.equal(unauth.status, 401);

      // Register host, participant, outsider
      const hostUsername = `sumhost_${stamp}`;
      const partUsername = `sumpart_${stamp}`;
      const outUsername = `sumout_${stamp}`;

      const [hReg, pReg, oReg] = await Promise.all([
        apiJson('/api/auth/register', {
          method: 'POST',
          body: JSON.stringify({
            displayName: 'Summary Host',
            username: hostUsername,
            email: `${hostUsername}@example.com`,
            password: 'StrongPassword!50',
          }),
        }),
        apiJson('/api/auth/register', {
          method: 'POST',
          body: JSON.stringify({
            displayName: 'Summary Participant',
            username: partUsername,
            email: `${partUsername}@example.com`,
            password: 'StrongPassword!50',
          }),
        }),
        apiJson('/api/auth/register', {
          method: 'POST',
          body: JSON.stringify({
            displayName: 'Summary Outsider',
            username: outUsername,
            email: `${outUsername}@example.com`,
            password: 'StrongPassword!50',
          }),
        }),
      ]);

      assert.equal(hReg.status, 201);
      assert.equal(pReg.status, 201);
      assert.equal(oReg.status, 201);
      hostToken = String(hReg.body.token);
      partToken = String(pReg.body.token);
      outsiderToken = String(oReg.body.token);

      // 2) Create meeting with default transcription=false, retain=true
      const meetingTitle = `Phase 5 Planning ${stamp}`;
      const created = await apiJson('/api/meetings', {
        method: 'POST',
        token: hostToken,
        body: JSON.stringify({
          title: meetingTitle,
          settings: {
            enableMeetingTranscription: false,
            retainMeetingTranscript: true,
          },
          invitedUsernames: [partUsername],
        }),
      });
      assert.equal(created.status, 201);
      const meetingObj = created.body.meeting as Record<string, unknown>;
      meetingCode = String(meetingObj.meetingCode);
      assert.equal(
        (meetingObj.settings as Record<string, unknown>).enableMeetingTranscription,
        false,
      );
      assert.equal(
        (meetingObj.settings as Record<string, unknown>).retainMeetingTranscript,
        true,
      );

      // Outsider blocked (403)
      const outsiderSummary = await apiJson(`/api/summaries/${meetingCode}`, { token: outsiderToken });
      assert.equal(outsiderSummary.status, 403);

      // Participant can access summary metadata
      const partSummary = await apiJson(`/api/summaries/${meetingCode}`, { token: partToken });
      assert.equal(partSummary.status, 200);

      // 3) Segment upload rejected when host has not enabled transcription
      const disabledSeg = await apiJson(`/api/summaries/${meetingCode}/segments`, {
        method: 'POST',
        token: partToken,
        body: JSON.stringify({
          audioBase64: makeSilenceBase64(1.0),
          sampleRate: 16000,
          consentGranted: true,
          segmentId: `disabled_${stamp}`,
        }),
      });
      assert.equal(disabledSeg.status, 403);
      assert.equal(disabledSeg.body.code, 'transcription_disabled');

      // Join rooms over Socket.IO to verify real-time policy, end, and summary events
      await apiJson(`/api/meetings/${meetingCode}/join`, { method: 'POST', token: hostToken });
      await apiJson(`/api/meetings/${meetingCode}/join`, { method: 'POST', token: partToken });

      hostSocket = ioClient(BASE_URL, { auth: { token: hostToken }, transports: ['websocket'] });
      partSocket = ioClient(BASE_URL, { auth: { token: partToken }, transports: ['websocket'] });

      await Promise.all([
        new Promise<void>((resolve, reject) => {
          hostSocket!.once('connect', () => {
            hostSocket!.emit('meeting:join', { meetingCode }, (ack: Record<string, unknown>) =>
              ack?.ok ? resolve() : reject(new Error(String(ack?.error || 'host socket join failed'))),
            );
          });
        }),
        new Promise<void>((resolve, reject) => {
          partSocket!.once('connect', () => {
            partSocket!.emit('meeting:join', { meetingCode }, (ack: Record<string, unknown>) =>
              ack?.ok ? resolve() : reject(new Error(String(ack?.error || 'part socket join failed'))),
            );
          });
        }),
      ]);

      // 4) Non-host cannot toggle meeting settings (403)
      const partToggle = await apiJson(`/api/meetings/${meetingCode}/settings`, {
        method: 'PATCH',
        token: partToken,
        body: JSON.stringify({ settings: { enableMeetingTranscription: true } }),
      });
      assert.equal(partToggle.status, 403);

      // Host enables transcription -> Socket.IO broadcasts transcription:policy-updated
      const policyPromise = new Promise<Record<string, unknown>>((resolve) => {
        partSocket!.once('transcription:policy-updated', (payload: Record<string, unknown>) => {
          resolve(payload);
        });
      });

      const hostEnable = await apiJson(`/api/meetings/${meetingCode}/settings`, {
        method: 'PATCH',
        token: hostToken,
        body: JSON.stringify({ settings: { enableMeetingTranscription: true } }),
      });
      assert.equal(hostEnable.status, 200);
      const policyEvt = await policyPromise;
      assert.equal(policyEvt.meetingCode, meetingCode);
      assert.equal(policyEvt.enableMeetingTranscription, true);

      // 5) Missing/false explicit consent MUST reject with 403 consent_required
      const noConsent = await apiJson(`/api/summaries/${meetingCode}/segments`, {
        method: 'POST',
        token: partToken,
        body: JSON.stringify({
          audioBase64: makeSilenceBase64(1.0),
          sampleRate: 16000,
          consentGranted: false,
          segmentId: `noconsent_${stamp}`,
        }),
      });
      assert.equal(noConsent.status, 403);
      assert.equal(noConsent.body.code, 'consent_required');

      // 6) Consented silence passes consent + local Whisper VAD and cleanly skips storing empty audio
      const okSilence = await apiJson(`/api/summaries/${meetingCode}/segments`, {
        method: 'POST',
        token: partToken,
        body: JSON.stringify({
          audioBase64: makeSilenceBase64(1.0),
          sampleRate: 16000,
          consentGranted: true,
          segmentId: `silence_${stamp}`,
        }),
      });
      assert.equal(okSilence.status, 200);
      assert.equal(okSilence.body.recorded, false);
      assert.equal(
        (okSilence.body.transcription as Record<string, unknown>).status,
        'no_speech',
      );

      // 7) Empty transcript generate -> returns 'unavailable' (never invents summary)
      const emptyGen = await apiJson(`/api/summaries/${meetingCode}/generate`, {
        method: 'POST',
        token: hostToken,
      });
      assert.equal(emptyGen.status, 200);
      assert.equal((emptyGen.body.summary as Record<string, unknown>).status, 'unavailable');

      // 8) Seed realistic transcript segments into MongoDB to verify Gemini/fallback generation, action-item toggle, search & TXT export
      const mongoose = (await import('mongoose')).default;
      const dotenv = (await import('dotenv')).default;
      dotenv.config();
      const mongoUri = process.env.MONGODB_URI?.trim();
      if (mongoUri && mongoose.connection.readyState !== 1) {
        await mongoose.connect(mongoUri);
      }

      if (mongoose.connection.readyState === 1) {
        const meetingDoc = await (
          await import('../server/models/Meeting.ts')
        ).MeetingModel.findOne({ meetingCode });
        assert.ok(meetingDoc);

        await MeetingSummaryModel.findOneAndUpdate(
          { meetingId: meetingDoc!._id },
          {
            $set: {
              meetingTitle,
              hostUsername,
              retainTranscript: true,
              transcriptionEnabledEver: true,
              transcriptSegmentCount: 3,
              transcriptSegments: [
                {
                  segmentId: `seed-1-${stamp}`,
                  speakerUsername: hostUsername,
                  speakerDisplayName: 'Summary Host',
                  text: 'We agreed to deploy the Phase 5 summary pipeline after final verification.',
                  language: 'en',
                  confidence: 0.92,
                  durationSeconds: 3.0,
                  timestampIso: new Date().toISOString(),
                },
                {
                  segmentId: `seed-2-${stamp}`,
                  speakerUsername: partUsername,
                  speakerDisplayName: 'Summary Participant',
                  text: 'Action item: finalize the release notes before launch.',
                  language: 'en',
                  confidence: 0.9,
                  durationSeconds: 2.5,
                  timestampIso: new Date().toISOString(),
                },
                {
                  segmentId: `seed-3-${stamp}`,
                  speakerUsername: hostUsername,
                  speakerDisplayName: 'Summary Host',
                  text: 'Do we need a separate archive view for quarterly audits?',
                  language: 'en',
                  confidence: 0.89,
                  durationSeconds: 2.2,
                  timestampIso: new Date().toISOString(),
                },
              ],
            },
          },
          { upsert: true, new: true },
        );

        const summaryUpdateEventPromise = new Promise<Record<string, unknown>>((resolve) => {
          partSocket!.once('summary:updated', (payload: Record<string, unknown>) => resolve(payload));
        });

        const generated = await apiJson(`/api/summaries/${meetingCode}/generate`, {
          method: 'POST',
          token: hostToken,
        });
        assert.equal(generated.status, 200);
        const genSummary = generated.body.summary as Record<string, unknown>;
        assert.equal(genSummary.status, 'ready');
        assert.ok(
          genSummary.summaryMode === 'ai_gemini' || genSummary.summaryMode === 'extractive_fallback',
        );
        assert.ok(typeof genSummary.overview === 'string' && genSummary.overview.length > 10);
        assert.ok(Array.isArray(genSummary.topicsDiscussed));
        assert.ok(Array.isArray(genSummary.importantPoints));
        assert.ok(Array.isArray(genSummary.decisionsMade));
        assert.ok(Array.isArray(genSummary.actionItems));
        assert.ok(Array.isArray(genSummary.unresolvedQuestions));
        assert.ok(typeof genSummary.conclusion === 'string' && genSummary.conclusion.length > 5);
        console.log(
          `[LIVE SUMMARY MODE] status=${String(genSummary.status)} mode=${String(genSummary.summaryMode)} model=${String(genSummary.modelName)} fallback=${String(genSummary.aiFallbackReason)}`,
        );

        await summaryUpdateEventPromise;

        // Toggle action item if at least one extracted
        const items = genSummary.actionItems as Array<Record<string, unknown>>;
        if (items.length > 0) {
          const itemId = String(items[0].id);
          assert.equal(items[0].meetingCode, meetingCode);
          assert.ok(typeof items[0].createdAt === 'string');
          const toggleRes = await apiJson(
            `/api/summaries/${meetingCode}/action-items/${encodeURIComponent(itemId)}`,
            {
              method: 'PATCH',
              token: partToken,
              body: JSON.stringify({ status: 'completed' }),
            },
          );
          assert.equal(toggleRes.status, 200);
          const toggledItems = (toggleRes.body.summary as Record<string, unknown>)
            .actionItems as Array<Record<string, unknown>>;
          assert.equal(toggledItems.find((a) => a.id === itemId)?.status, 'completed');
        }

        // Full manual Action Item CRUD: create -> edit fields & clear optional fields -> delete
        const createRes = await apiJson(`/api/summaries/${meetingCode}/action-items`, {
          method: 'POST',
          token: partToken,
          body: JSON.stringify({
            description: 'Double-check PDF export alignment',
            assignedTo: 'alice',
            dueDate: 'Next Monday',
          }),
        });
        assert.equal(createRes.status, 201);
        const createdItems = (createRes.body.summary as Record<string, unknown>)
          .actionItems as Array<Record<string, unknown>>;
        const manualItem = createdItems.find(
          (a) => a.description === 'Double-check PDF export alignment',
        );
        assert.ok(manualItem);
        const manualId = String(manualItem!.id);
        assert.equal(manualItem!.meetingCode, meetingCode);
        assert.ok(typeof manualItem!.createdAt === 'string');

        const editRes = await apiJson(
          `/api/summaries/${meetingCode}/action-items/${encodeURIComponent(manualId)}`,
          {
            method: 'PATCH',
            token: hostToken,
            body: JSON.stringify({
              description: 'Verify PDF and TXT export alignment',
              assignedTo: null,
              dueDate: null,
              status: 'completed',
            }),
          },
        );
        assert.equal(editRes.status, 200);
        const editedItem = (
          (editRes.body.summary as Record<string, unknown>).actionItems as Array<
            Record<string, unknown>
          >
        ).find((a) => a.id === manualId);
        assert.equal(editedItem?.description, 'Verify PDF and TXT export alignment');
        assert.equal(editedItem?.assignedTo, null);
        assert.equal(editedItem?.dueDate, null);
        assert.equal(editedItem?.status, 'completed');

        const delItemRes = await apiJson(
          `/api/summaries/${meetingCode}/action-items/${encodeURIComponent(manualId)}`,
          {
            method: 'DELETE',
            token: hostToken,
          },
        );
        assert.equal(delItemRes.status, 200);
        const afterDelItems = (delItemRes.body.summary as Record<string, unknown>)
          .actionItems as Array<Record<string, unknown>>;
        assert.equal(afterDelItems.some((a) => a.id === manualId), false);

        // Participant cannot purge transcript or delete summary (403 host-only)
        const partPurge = await apiJson(`/api/summaries/${meetingCode}/transcript`, {
          method: 'DELETE',
          token: partToken,
        });
        assert.equal(partPurge.status, 403);

        const partDelSummary = await apiJson(`/api/summaries/${meetingCode}`, {
          method: 'DELETE',
          token: partToken,
        });
        assert.equal(partDelSummary.status, 403);

        // Search endpoint filters by title/code and excludes outsider
        const searchRes = await apiJson(`/api/summaries?q=${encodeURIComponent(meetingCode)}`, {
          token: partToken,
        });
        assert.equal(searchRes.status, 200);
        assert.equal((searchRes.body.summaries as unknown[]).length, 1);

        const outsiderSearch = await apiJson(
          `/api/summaries?q=${encodeURIComponent(meetingCode)}`,
          { token: outsiderToken },
        );
        assert.equal(outsiderSearch.status, 200);
        assert.equal((outsiderSearch.body.summaries as unknown[]).length, 0);

        // Plain-text export works & sets Content-Disposition
        const exportRes = await fetch(`${BASE_URL}/api/summaries/${meetingCode}/export`, {
          headers: { Authorization: `Bearer ${partToken}` },
        });
        assert.equal(exportRes.status, 200);
        assert.ok(exportRes.headers.get('content-disposition')?.includes(meetingCode));
        const exportedText = await exportRes.text();
        assert.ok(exportedText.includes('SYNORA MEETING SUMMARY & KEY POINTS'));
        assert.ok(exportedText.includes(meetingTitle));

        // Disabling transcript retention immediately wipes persisted segments
        const disableRetention = await apiJson(`/api/meetings/${meetingCode}/settings`, {
          method: 'PATCH',
          token: hostToken,
          body: JSON.stringify({ settings: { retainMeetingTranscript: false } }),
        });
        assert.equal(disableRetention.status, 200);

        const afterWipe = await apiJson(`/api/summaries/${meetingCode}`, { token: hostToken });
        assert.equal(afterWipe.status, 200);
        assert.equal(
          ((afterWipe.body.summary as Record<string, unknown>).transcriptSegments as unknown[])
            .length,
          0,
        );

        // Host can purge transcript segments & count explicitly
        const hostPurge = await apiJson(`/api/summaries/${meetingCode}/transcript`, {
          method: 'DELETE',
          token: hostToken,
        });
        assert.equal(hostPurge.status, 200);
        assert.equal(
          (hostPurge.body.summary as Record<string, unknown>).transcriptSegmentCount,
          0,
        );
      }

      // 9) Ending meeting stops transcription & broadcasts transcription:ended
      const endedEventPromise = new Promise<Record<string, unknown>>((resolve) => {
        partSocket!.once('transcription:ended', (payload: Record<string, unknown>) =>
          resolve(payload),
        );
      });

      const endRes = await apiJson(`/api/meetings/${meetingCode}/end`, {
        method: 'POST',
        token: hostToken,
      });
      assert.equal(endRes.status, 200);
      const endedPayload = await endedEventPromise;
      assert.equal(endedPayload.meetingCode, meetingCode);

      const postEndSeg = await apiJson(`/api/summaries/${meetingCode}/segments`, {
        method: 'POST',
        token: partToken,
        body: JSON.stringify({
          audioBase64: makeSilenceBase64(1.0),
          sampleRate: 16000,
          consentGranted: true,
          segmentId: `postend_${stamp}`,
        }),
      });
      assert.equal(postEndSeg.status, 403);
      assert.equal(postEndSeg.body.code, 'meeting_ended');
    } finally {
      hostSocket?.disconnect();
      partSocket?.disconnect();
      if (meetingCode) {
        await MeetingSummaryModel.deleteOne({ meetingCode }).catch(() => {});
        if (hostToken) {
          await fetch(`${BASE_URL}/api/meetings/${meetingCode}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${hostToken}` },
          }).catch(() => {});
        }
      }
      const mongoose = (await import('mongoose')).default;
      if (mongoose.connection.readyState === 1) {
        await mongoose.disconnect().catch(() => {});
      }
    }
  });
});
