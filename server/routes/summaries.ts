import crypto from 'node:crypto';
import express, { Router } from 'express';
import mongoose from 'mongoose';
import { getAiServiceProcessState } from '../config/aiServiceProcess.ts';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.ts';
import { MeetingModel, type IInvitedParticipant, type IMeeting } from '../models/Meeting.ts';
import {
  MeetingSummaryModel,
  type IMeetingActionItem,
  type IMeetingSummary,
  type ITranscriptSegmentRecord,
} from '../models/MeetingSummary.ts';
import {
  appendEphemeralSegment,
  clearEphemeralTranscript,
  generateMeetingSummaryFromTranscript,
  getConfiguredSummaryModel,
  getEphemeralSegments,
  isGeminiConfigured,
  sortAndCombineTranscriptSegments,
  type SummaryFailureCode,
} from '../services/meetingSummarizer.ts';
import { recordSpeechActivitySignal } from '../services/engagementStore.ts';
import { recordParticipationAnalyticsEvent } from '../services/attendanceService.ts';
import {
  broadcastToMeeting,
  emitToUserGlobal,
  notifyHostAttendanceUpdated,
  notifyHostEngagementUpdated,
} from '../socket/index.ts';

export const summariesRouter = Router();

const MEETING_CODE_REGEX = /^[a-z0-9-]{3,40}$/;
const STRICT_BASE64_REGEX = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const TARGET_PCM_SAMPLE_RATE = 16_000;
const MAX_PCM_AUDIO_BYTES = TARGET_PCM_SAMPLE_RATE * 12 * 2;
const MAX_PCM_BASE64_LENGTH = Math.ceil((MAX_PCM_AUDIO_BYTES * 4) / 3) + 128;
const MAX_STORED_SEGMENTS = 500;

const TRANSCRIBE_RATE_WINDOW_MS = 10_000;
const TRANSCRIBE_RATE_MAX = 12;
const transcribeRateByUser = new Map<string, number[]>();

const seenTranscriptSegments = new Set<string>();
const seenTranscriptOrder: string[] = [];
const MAX_SEEN_SEGMENTS = 1500;
const inFlightSummaryGenerations = new Set<string>();

function markSegmentSeen(key: string): boolean {
  if (seenTranscriptSegments.has(key)) return true;
  seenTranscriptSegments.add(key);
  seenTranscriptOrder.push(key);
  while (seenTranscriptOrder.length > MAX_SEEN_SEGMENTS) {
    const oldest = seenTranscriptOrder.shift();
    if (oldest) seenTranscriptSegments.delete(oldest);
  }
  return false;
}

function checkRateLimit(userId: string): boolean {
  const now = Date.now();
  const cutoff = now - TRANSCRIBE_RATE_WINDOW_MS;
  const existing = transcribeRateByUser.get(userId) ?? [];
  const recent = existing.filter((ts) => ts > cutoff);
  if (recent.length >= TRANSCRIBE_RATE_MAX) {
    transcribeRateByUser.set(userId, recent);
    return false;
  }
  recent.push(now);
  transcribeRateByUser.set(userId, recent);
  return true;
}

function resolveAiServiceBaseUrl(): string {
  const raw = (process.env.AI_SERVICE_URL || 'http://127.0.0.1:8001').trim();
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'http://127.0.0.1:8001';
    }
    return parsed.origin;
  } catch {
    return 'http://127.0.0.1:8001';
  }
}

function getTranscribeTimeoutMs(): number {
  const raw = Number(process.env.AI_SERVICE_MODERATION_TIMEOUT_MS ?? 15000);
  if (!Number.isFinite(raw)) return 15000;
  return Math.min(Math.max(Math.trunc(raw), 2000), 30_000);
}

function buildInternalHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  const token = process.env.AI_SERVICE_INTERNAL_TOKEN?.trim();
  if (token) {
    headers['X-SYNORA-AI-Token'] = token;
  }
  return headers;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function serializeSummaryResponse(
  meeting: IMeeting,
  doc: IMeetingSummary | null,
  viewerUsername: string,
) {
  const retainTranscript = meeting.settings?.retainMeetingTranscript !== false;
  const isHost = meeting.hostUsername === viewerUsername;
  const ephemeral =
    !retainTranscript && meeting.status !== 'ended'
      ? getEphemeralSegments(meeting.meetingCode)
      : [];

  const transcriptSegments: ITranscriptSegmentRecord[] = retainTranscript
    ? (doc?.transcriptSegments ?? [])
    : ephemeral;

  const transcriptSegmentCount = retainTranscript
    ? Math.max(doc?.transcriptSegmentCount ?? 0, transcriptSegments.length)
    : Math.max(doc?.transcriptSegmentCount ?? 0, ephemeral.length);

  return {
    meetingId: String(meeting._id),
    meetingCode: meeting.meetingCode,
    meetingTitle: meeting.title,
    meetingStatus: meeting.status,
    hostUsername: meeting.hostUsername,
    viewerRole: isHost ? ('host' as const) : ('participant' as const),
    enableMeetingTranscription: Boolean(meeting.settings?.enableMeetingTranscription),
    retainMeetingTranscript: retainTranscript,
    transcriptionEnabledEver:
      Boolean(doc?.transcriptionEnabledEver) ||
      Boolean(meeting.settings?.enableMeetingTranscription),
    status: doc?.status ?? 'idle',
    summaryMode: doc?.summaryMode ?? 'none',
    modelName: doc?.modelName ?? null,
    aiFallbackReason: doc?.aiFallbackReason ?? null,
    overview: doc?.overview ?? '',
    topicsDiscussed: doc?.topicsDiscussed ?? [],
    importantPoints: doc?.importantPoints ?? [],
    decisionsMade: doc?.decisionsMade ?? [],
    actionItems: (doc?.actionItems ?? []).map((item) => ({
      id: item.id,
      description: item.description,
      assignedTo: item.assignedTo ?? null,
      dueDate: item.dueDate ?? null,
      status: item.status,
      meetingCode: meeting.meetingCode,
      createdAt: item.createdAt
        ? new Date(item.createdAt).toISOString()
        : item.updatedAt
          ? new Date(item.updatedAt).toISOString()
          : new Date().toISOString(),
      updatedAt: item.updatedAt ? new Date(item.updatedAt).toISOString() : new Date().toISOString(),
    })),
    unresolvedQuestions: doc?.unresolvedQuestions ?? [],
    conclusion: doc?.conclusion ?? '',
    transcriptSegments,
    transcriptSegmentCount,
    transcriptLengthChars: doc?.transcriptLengthChars ?? 0,
    lastTrigger: doc?.lastTrigger ?? null,
    transcriptRetentionNote: !retainTranscript
      ? meeting.status === 'ended'
        ? 'Transcript retention was disabled by the host; raw transcript was not saved.'
        : 'Transcript retention is disabled; segments stay only in active session memory and are discarded when the meeting ends.'
      : null,
    errorMessage: doc?.errorMessage ?? null,
    generatedAt: doc?.generatedAt ? new Date(doc.generatedAt).toISOString() : null,
    generatedBy: doc?.generatedBy ?? null,
    lastTranscriptAt: doc?.lastTranscriptAt ? new Date(doc.lastTranscriptAt).toISOString() : null,
    startedAt: meeting.startedAt ? new Date(meeting.startedAt).toISOString() : null,
    endedAt: meeting.endedAt ? new Date(meeting.endedAt).toISOString() : null,
    createdAt: meeting.createdAt ? new Date(meeting.createdAt).toISOString() : new Date().toISOString(),
    aiProviderConfigured: isGeminiConfigured(),
    configuredModel: getConfiguredSummaryModel(),
  };
}

async function verifyAuthorizedMeeting(
  req: AuthenticatedRequest,
  res: express.Response,
  rawCode: unknown,
): Promise<{ meeting: IMeeting; isHost: boolean } | null> {
  if (mongoose.connection.readyState !== 1) {
    res.status(503).json({
      ok: false,
      code: 'database_unavailable',
      error: 'MongoDB connection is not active.',
    });
    return null;
  }

  const authUser = req.authUser!;
  const code = typeof rawCode === 'string' ? rawCode.trim().toLowerCase() : '';
  if (!MEETING_CODE_REGEX.test(code)) {
    res.status(400).json({ ok: false, code: 'invalid_meeting_code', error: 'Valid meeting code is required.' });
    return null;
  }

  const meeting = await MeetingModel.findOne({ meetingCode: code });
  if (!meeting) {
    res.status(404).json({ ok: false, code: 'meeting_not_found', error: 'Meeting not found.' });
    return null;
  }

  const isHost = meeting.hostUsername === authUser.username;
  const invitee = meeting.invitedParticipants.find(
    (p: IInvitedParticipant) => p.username === authUser.username && p.inviteStatus !== 'revoked',
  );
  if (!isHost && !invitee) {
    res.status(403).json({
      ok: false,
      code: 'forbidden',
      error: 'Access denied: you are not authorized to view or manage this meeting summary.',
    });
    return null;
  }

  return { meeting, isHost };
}

export function formatSummaryAsPlainText(
  summary: ReturnType<typeof serializeSummaryResponse>,
): string {
  const lines: string[] = [];
  lines.push('SYNORA MEETING SUMMARY & KEY POINTS');
  lines.push('==================================================');
  lines.push(`Meeting Title: ${summary.meetingTitle}`);
  lines.push(`Meeting Code:  ${summary.meetingCode}`);
  lines.push(`Host:          @${summary.hostUsername}`);
  lines.push(`Meeting State: ${summary.meetingStatus.toUpperCase()}`);
  lines.push(
    `Summary Mode:  ${
      summary.summaryMode === 'ai_gemini'
        ? `AI Summary (${summary.modelName || 'Gemini'})`
        : summary.summaryMode === 'extractive_fallback'
          ? 'Extractive Fallback (Basic Deterministic Summary)'
          : 'Not Generated'
    }`,
  );
  if (summary.generatedAt) {
    lines.push(`Generated At:  ${summary.generatedAt}`);
  }
  lines.push('');

  if (summary.aiFallbackReason) {
    lines.push(`Note: ${summary.aiFallbackReason}`);
    lines.push('');
  }

  lines.push('1. MEETING OVERVIEW');
  lines.push('-------------------');
  lines.push(summary.overview || 'No overview available.');
  lines.push('');

  lines.push('2. MAIN TOPICS DISCUSSED');
  lines.push('------------------------');
  if (summary.topicsDiscussed.length === 0) {
    lines.push('- None captured.');
  } else {
    summary.topicsDiscussed.forEach((t) => lines.push(`- ${t}`));
  }
  lines.push('');

  lines.push('3. IMPORTANT POINTS');
  lines.push('-------------------');
  if (summary.importantPoints.length === 0) {
    lines.push('- None captured.');
  } else {
    summary.importantPoints.forEach((p) => lines.push(`- ${p}`));
  }
  lines.push('');

  lines.push('4. DECISIONS MADE');
  lines.push('-----------------');
  if (summary.decisionsMade.length === 0) {
    lines.push('- No explicit decisions recorded.');
  } else {
    summary.decisionsMade.forEach((d) => lines.push(`- ${d}`));
  }
  lines.push('');

  lines.push('5. ACTION ITEMS');
  lines.push('---------------');
  if (summary.actionItems.length === 0) {
    lines.push('- No explicit action items recorded.');
  } else {
    summary.actionItems.forEach((item) => {
      const check = item.status === 'completed' ? '[x]' : '[ ]';
      const assignee = item.assignedTo ?? 'Unassigned';
      const due = item.dueDate ?? 'No deadline mentioned';
      lines.push(`${check} ${item.description} (Assignee: ${assignee} | Due: ${due})`);
    });
  }
  lines.push('');

  lines.push('6. UNRESOLVED QUESTIONS');
  lines.push('-----------------------');
  if (summary.unresolvedQuestions.length === 0) {
    lines.push('- None recorded.');
  } else {
    summary.unresolvedQuestions.forEach((q) => lines.push(`- ${q}`));
  }
  lines.push('');

  lines.push('7. CONCLUSION');
  lines.push('-------------');
  lines.push(summary.conclusion || 'No conclusion recorded.');
  lines.push('');

  if (summary.transcriptSegments.length > 0) {
    lines.push('RETAINED MEETING TRANSCRIPT');
    lines.push('---------------------------');
    summary.transcriptSegments.forEach((seg) => {
      lines.push(`[${seg.timestampIso}] ${seg.speakerDisplayName} (@${seg.speakerUsername}): ${seg.text}`);
    });
    lines.push('');
  }

  return lines.join('\n');
}

summariesRouter.use(requireAuth);

// List accessible meetings with summary status & optional title/code search
summariesRouter.get('/', async (req: AuthenticatedRequest, res) => {
  if (mongoose.connection.readyState !== 1) {
    res.status(503).json({ ok: false, error: 'MongoDB connection is not active.' });
    return;
  }

  const authUser = req.authUser!;
  const rawQuery = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 80) : '';

  const accessFilter: Record<string, unknown> = {
    $or: [
      { hostId: new mongoose.Types.ObjectId(authUser.id) },
      {
        invitedParticipants: {
          $elemMatch: {
            username: authUser.username,
            inviteStatus: { $ne: 'revoked' },
          },
        },
      },
    ],
  };

  if (rawQuery) {
    const pattern = new RegExp(escapeRegex(rawQuery), 'i');
    accessFilter.$and = [
      {
        $or: [{ title: pattern }, { meetingCode: pattern }],
      },
    ];
  }

  const meetings = await MeetingModel.find(accessFilter).sort({ createdAt: -1 }).limit(100);
  const meetingIds = meetings.map((m) => m._id);
  const summaryDocs = await MeetingSummaryModel.find({ meetingId: { $in: meetingIds } });
  const summaryByMeetingId = new Map<string, IMeetingSummary>(
    summaryDocs.map((doc) => [String(doc.meetingId), doc]),
  );

  const items = meetings.map((m) => {
    const doc = summaryByMeetingId.get(String(m._id)) ?? null;
    const retainTranscript = m.settings?.retainMeetingTranscript !== false;
    const ephemeralCount =
      !retainTranscript && m.status !== 'ended' ? getEphemeralSegments(m.meetingCode).length : 0;
    return {
      meetingCode: m.meetingCode,
      meetingTitle: m.title,
      meetingStatus: m.status,
      hostUsername: m.hostUsername,
      viewerRole: m.hostUsername === authUser.username ? ('host' as const) : ('participant' as const),
      enableMeetingTranscription: Boolean(m.settings?.enableMeetingTranscription),
      retainMeetingTranscript: retainTranscript,
      status: doc?.status ?? 'idle',
      summaryMode: doc?.summaryMode ?? 'none',
      modelName: doc?.modelName ?? null,
      overviewPreview: doc?.overview ? doc.overview.slice(0, 180) : '',
      actionItemCount: doc?.actionItems?.length ?? 0,
      completedActionItemCount:
        doc?.actionItems?.filter((a) => a.status === 'completed').length ?? 0,
      transcriptSegmentCount: retainTranscript
        ? Math.max(doc?.transcriptSegmentCount ?? 0, doc?.transcriptSegments?.length ?? 0)
        : Math.max(doc?.transcriptSegmentCount ?? 0, ephemeralCount),
      generatedAt: doc?.generatedAt ? new Date(doc.generatedAt).toISOString() : null,
      endedAt: m.endedAt ? new Date(m.endedAt).toISOString() : null,
      createdAt: m.createdAt ? new Date(m.createdAt).toISOString() : new Date().toISOString(),
    };
  });

  res.json({
    ok: true,
    aiProviderConfigured: isGeminiConfigured(),
    configuredModel: getConfiguredSummaryModel(),
    summaries: items,
  });
});

// Get full meeting summary, action items, and (if retained) transcript segments
summariesRouter.get('/:code', async (req: AuthenticatedRequest, res) => {
  const ctx = await verifyAuthorizedMeeting(req, res, req.params.code);
  if (!ctx) return;

  const doc = await MeetingSummaryModel.findOne({ meetingId: ctx.meeting._id });
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    summary: serializeSummaryResponse(ctx.meeting, doc, req.authUser!.username),
  });
});

// Export summary as formatted plain text (.txt)
summariesRouter.get('/:code/export', async (req: AuthenticatedRequest, res) => {
  const ctx = await verifyAuthorizedMeeting(req, res, req.params.code);
  if (!ctx) return;

  const doc = await MeetingSummaryModel.findOne({ meetingId: ctx.meeting._id });
  const serialized = serializeSummaryResponse(ctx.meeting, doc, req.authUser!.username);
  const content = formatSummaryAsPlainText(serialized);

  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="synora-summary-${ctx.meeting.meetingCode}.txt"`,
  );
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).send(content);
});

// Transcribe consented live audio segment via Whisper and append timestamped speaker segment
summariesRouter.post(
  '/:code/segments',
  express.json({ limit: '540kb' }),
  async (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    if (!checkRateLimit(authUser.id)) {
      res.status(429).json({
        ok: false,
        code: 'rate_limited',
        message: 'Too many transcription segments queued. Please wait briefly.',
      });
      return;
    }

    const ctx = await verifyAuthorizedMeeting(req, res, req.params.code);
    if (!ctx) return;

    const { meeting } = ctx;
    if (meeting.status === 'ended') {
      res.status(403).json({
        ok: false,
        code: 'meeting_ended',
        message: 'Transcription stopped because this meeting has ended.',
      });
      return;
    }

    if (meeting.settings?.enableMeetingTranscription !== true) {
      res.status(403).json({
        ok: false,
        code: 'transcription_disabled',
        message: 'Meeting transcription is not enabled by the host for this meeting.',
      });
      return;
    }

    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ ok: false, code: 'invalid_payload', message: 'Invalid JSON body.' });
      return;
    }

    // Strict explicit consent gate (cannot capture audio silently)
    if (body.consentGranted !== true) {
      res.status(403).json({
        ok: false,
        code: 'consent_required',
        message: 'Explicit participant transcription consent is required before capturing speech.',
      });
      return;
    }

    const sampleRate = body.sampleRate === undefined ? TARGET_PCM_SAMPLE_RATE : body.sampleRate;
    if (sampleRate !== TARGET_PCM_SAMPLE_RATE) {
      res.status(400).json({
        ok: false,
        code: 'unsupported_sample_rate',
        message: `sampleRate must be ${TARGET_PCM_SAMPLE_RATE} Hz mono Int16 PCM.`,
      });
      return;
    }

    const rawAudio = body.audioBase64;
    if (typeof rawAudio !== 'string') {
      res.status(400).json({ ok: false, code: 'invalid_audio', message: 'audioBase64 must be a string.' });
      return;
    }

    const normalizedB64 = rawAudio.trim().replace(/\s+/g, '');
    if (normalizedB64.length < 16) {
      res.status(400).json({ ok: false, code: 'empty_audio', message: 'Audio segment is empty.' });
      return;
    }
    if (normalizedB64.length > MAX_PCM_BASE64_LENGTH) {
      res.status(413).json({
        ok: false,
        code: 'audio_too_large',
        message: 'Audio segment exceeds the 12-second maximum limit.',
      });
      return;
    }
    if (!STRICT_BASE64_REGEX.test(normalizedB64)) {
      res.status(400).json({ ok: false, code: 'invalid_audio', message: 'Invalid base64 audio.' });
      return;
    }

    const decodedBuf = Buffer.from(normalizedB64, 'base64');
    try {
      if (decodedBuf.length === 0) {
        res.status(400).json({ ok: false, code: 'empty_audio', message: 'Audio segment is empty.' });
        return;
      }
      if (decodedBuf.length > MAX_PCM_AUDIO_BYTES) {
        res.status(413).json({
          ok: false,
          code: 'audio_too_large',
          message: 'Audio segment exceeds the 12-second maximum limit.',
        });
        return;
      }
      if (decodedBuf.length % 2 !== 0) {
        res.status(400).json({
          ok: false,
          code: 'invalid_audio',
          message: 'PCM16 audio payload must contain an even number of bytes.',
        });
        return;
      }
    } finally {
      decodedBuf.fill(0);
    }

    const languageHint =
      typeof body.languageHint === 'string' &&
      (body.languageHint.trim().toLowerCase() === 'en' ||
        body.languageHint.trim().toLowerCase() === 'te')
        ? body.languageHint.trim().toLowerCase()
        : null;

    const rawSegId =
      typeof body.segmentId === 'string' && /^[a-zA-Z0-9_-]{8,80}$/.test(body.segmentId.trim())
        ? body.segmentId.trim()
        : crypto.randomUUID();

    const dedupeKey = `tr:${meeting.meetingCode}:${authUser.id}:${rawSegId}`;
    if (markSegmentSeen(dedupeKey)) {
      res.status(200).json({
        ok: true,
        duplicate: true,
        recorded: false,
        segment: null,
      });
      return;
    }

    const baseUrl = resolveAiServiceBaseUrl();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), getTranscribeTimeoutMs());

    let upstreamJson: Record<string, unknown> | null = null;
    try {
      const upstream = await fetch(`${baseUrl}/transcribe/segment`, {
        method: 'POST',
        headers: {
          ...buildInternalHeaders(),
          'X-Request-Id': crypto.randomUUID(),
        },
        body: JSON.stringify({
          audioBase64: normalizedB64,
          sampleRate: TARGET_PCM_SAMPLE_RATE,
          ...(languageHint ? { languageHint } : {}),
        }),
        signal: controller.signal,
      });

      upstreamJson = (await upstream.json().catch(() => null)) as Record<string, unknown> | null;

      if (upstream.status === 400 || upstream.status === 413 || upstream.status === 429) {
        res.status(upstream.status).json({
          ok: false,
          code: typeof upstreamJson?.code === 'string' ? upstreamJson.code : 'invalid_request',
          message:
            typeof upstreamJson?.message === 'string'
              ? upstreamJson.message
              : 'Unable to transcribe audio segment.',
        });
        return;
      }

      if (!upstream.ok || !upstreamJson || upstreamJson.ok !== true) {
        if (
          authUser.privacyConsent?.attentionAnalyticsOptIn !== false &&
          meeting.settings?.enableAttentionAnalytics !== false
        ) {
          recordSpeechActivitySignal(meeting.meetingCode, authUser.id, {
            optIn: true,
            speechDetected: false,
            analysisAvailable: false,
            analysisEnabled: true,
            source: 'silero_vad',
          });
          notifyHostEngagementUpdated(meeting.meetingCode, 'speech_unavailable');
        }
        res.status(503).json({
          ok: false,
          available: false,
          code: 'transcription_unavailable',
          message:
            typeof upstreamJson?.message === 'string'
              ? upstreamJson.message
              : 'Whisper speech transcription service is currently unavailable.',
        });
        return;
      }
    } catch {
      const procState = getAiServiceProcessState();
      if (
        authUser.privacyConsent?.attentionAnalyticsOptIn !== false &&
        meeting.settings?.enableAttentionAnalytics !== false
      ) {
        recordSpeechActivitySignal(meeting.meetingCode, authUser.id, {
          optIn: true,
          speechDetected: false,
          analysisAvailable: false,
          analysisEnabled: true,
          source: 'silero_vad',
        });
        notifyHostEngagementUpdated(meeting.meetingCode, 'speech_unavailable');
      }
      res.status(503).json({
        ok: false,
        available: false,
        code: 'transcription_unavailable',
        message:
          procState.state === 'starting'
            ? 'Whisper transcription service is still starting up.'
            : 'Whisper transcription service is currently unavailable.',
      });
      return;
    } finally {
      clearTimeout(timeout);
    }

    const transcription = (upstreamJson.transcription ?? {}) as Record<string, unknown>;
    const text = typeof upstreamJson.text === 'string' ? upstreamJson.text.trim() : '';

    if (
      authUser.privacyConsent?.attentionAnalyticsOptIn !== false &&
      meeting.settings?.enableAttentionAnalytics !== false
    ) {
      const vadSpeechDetected =
        transcription.vadSpeechDetected === true ||
        (transcription.status === 'ok' && Boolean(text));
      recordSpeechActivitySignal(meeting.meetingCode, authUser.id, {
        optIn: true,
        speechDetected: vadSpeechDetected,
        analysisAvailable: true,
        analysisEnabled: true,
        source: 'silero_vad',
      });
      if (vadSpeechDetected) {
        void recordParticipationAnalyticsEvent({
          meetingCode: meeting.meetingCode,
          meetingId: meeting._id,
          userId: authUser.id,
          username: authUser.username,
          displayName: authUser.displayName,
          role: meeting.hostUsername === authUser.username ? 'host' : 'participant',
          kind: 'speech_observed',
          consentOptIn: true,
        });
        notifyHostAttendanceUpdated(meeting.meetingCode, 'speech_activity');
      }
      notifyHostEngagementUpdated(
        meeting.meetingCode,
        vadSpeechDetected ? 'speech_activity' : 'speech_status',
      );
    }

    if (transcription.status !== 'ok' || !text) {
      res.status(200).json({
        ok: true,
        available: true,
        recorded: false,
        transcription,
        segment: null,
      });
      return;
    }

    const segmentRecord: ITranscriptSegmentRecord = {
      segmentId: rawSegId,
      speakerUsername: authUser.username,
      speakerDisplayName: authUser.displayName,
      text: text.slice(0, 1800),
      language: typeof transcription.language === 'string' ? transcription.language : null,
      confidence:
        typeof transcription.recognitionConfidence === 'number'
          ? Math.max(0, Math.min(1, transcription.recognitionConfidence))
          : 0,
      durationSeconds:
        typeof transcription.durationSeconds === 'number'
          ? Math.max(0, transcription.durationSeconds)
          : 0,
      timestampIso: new Date().toISOString(),
    };

    const retainTranscript = meeting.settings?.retainMeetingTranscript !== false;
    let summaryDoc = await MeetingSummaryModel.findOne({ meetingId: meeting._id });
    if (!summaryDoc) {
      summaryDoc = new MeetingSummaryModel({
        meetingId: meeting._id,
        meetingCode: meeting.meetingCode,
        meetingTitle: meeting.title,
        hostUsername: meeting.hostUsername,
        retainTranscript,
        transcriptionEnabledEver: true,
      });
    }

    summaryDoc.meetingTitle = meeting.title;
    summaryDoc.retainTranscript = retainTranscript;
    summaryDoc.transcriptionEnabledEver = true;
    summaryDoc.lastTranscriptAt = new Date();

    if (retainTranscript) {
      const exists = summaryDoc.transcriptSegments.some(
        (s: ITranscriptSegmentRecord) => s.segmentId === segmentRecord.segmentId,
      );
      if (!exists) {
        summaryDoc.transcriptSegments.push(segmentRecord);
        if (summaryDoc.transcriptSegments.length > MAX_STORED_SEGMENTS) {
          summaryDoc.transcriptSegments = summaryDoc.transcriptSegments.slice(-MAX_STORED_SEGMENTS);
        }
        summaryDoc.transcriptSegmentCount = Math.max(
          summaryDoc.transcriptSegmentCount + 1,
          summaryDoc.transcriptSegments.length,
        );
      }
    } else {
      const eph = appendEphemeralSegment(meeting.meetingCode, segmentRecord);
      summaryDoc.transcriptSegments = [];
      if (!eph.duplicate) {
        summaryDoc.transcriptSegmentCount = Math.max(
          summaryDoc.transcriptSegmentCount + 1,
          eph.totalCount,
        );
      }
    }

    await summaryDoc.save();
    console.info(
      `[SYNORA Transcript] Recorded meetingId=${String(meeting._id)} code=${meeting.meetingCode} retain=${retainTranscript} segments=${summaryDoc.transcriptSegmentCount} charsAdded=${segmentRecord.text.length}`,
    );

    broadcastToMeeting(meeting.meetingCode, 'transcription:segment-recorded', {
      meetingCode: meeting.meetingCode,
      retainTranscript,
      transcriptSegmentCount: summaryDoc.transcriptSegmentCount,
      segment: segmentRecord,
    });

    res.status(200).json({
      ok: true,
      available: true,
      recorded: true,
      retainTranscript,
      transcriptSegmentCount: summaryDoc.transcriptSegmentCount,
      transcription,
      segment: segmentRecord,
    });
  },
);

function httpStatusForSummaryFailure(code: SummaryFailureCode): number {
  switch (code) {
    case 'ai_not_configured':
    case 'ai_auth_error':
      return 503;
    case 'ai_timeout':
      return 504;
    case 'ai_rate_limited':
      return 429;
    case 'ai_invalid_response':
    case 'ai_network_error':
    case 'ai_provider_error':
      return 502;
    default:
      return 500;
  }
}

export async function executeMeetingSummaryGeneration(params: {
  meeting: IMeeting;
  triggeredBy: string;
  triggerSource: 'manual_api' | 'meeting_end';
  snapshotSegments?: ITranscriptSegmentRecord[];
}): Promise<
  | {
      outcome: 'in_progress';
    }
  | {
      outcome: 'skipped_empty_end';
    }
  | {
      outcome: 'completed';
      status: 'ready' | 'unavailable' | 'failed';
      failureCode: SummaryFailureCode;
      errorMessage: string | null;
      summary: ReturnType<typeof serializeSummaryResponse>;
    }
> {
  const { meeting, triggeredBy, triggerSource, snapshotSegments } = params;
  const retainTranscript = meeting.settings?.retainMeetingTranscript !== false;

  if (inFlightSummaryGenerations.has(meeting.meetingCode)) {
    console.info(
      `[SYNORA Summary] Skipped duplicate generation meetingId=${String(meeting._id)} code=${meeting.meetingCode} trigger=${triggerSource}`,
    );
    return { outcome: 'in_progress' };
  }

  inFlightSummaryGenerations.add(meeting.meetingCode);
  let summaryDoc: IMeetingSummary | null = null;
  try {
    const existingDoc: IMeetingSummary =
      (await MeetingSummaryModel.findOne({ meetingId: meeting._id })) ??
      new MeetingSummaryModel({
        meetingId: meeting._id,
        meetingCode: meeting.meetingCode,
        meetingTitle: meeting.title,
        hostUsername: meeting.hostUsername,
        retainTranscript,
        transcriptionEnabledEver: Boolean(meeting.settings?.enableMeetingTranscription),
      });
    summaryDoc = existingDoc;

    let rawSegments: ITranscriptSegmentRecord[] = [];
    let retrievalStatus = 'empty';
    if (snapshotSegments && snapshotSegments.length > 0) {
      rawSegments = snapshotSegments;
      retrievalStatus = 'meeting_end_snapshot';
    } else if (retainTranscript) {
      rawSegments = existingDoc.transcriptSegments ?? [];
      retrievalStatus = rawSegments.length > 0 ? 'retained_db' : 'empty_retained_db';
    } else if (meeting.status !== 'ended') {
      rawSegments = getEphemeralSegments(meeting.meetingCode);
      retrievalStatus = rawSegments.length > 0 ? 'ephemeral_memory' : 'empty_ephemeral';
    } else {
      rawSegments = [];
      retrievalStatus = 'empty_non_retained_after_end';
    }

    const { orderedSegments, totalChars } = sortAndCombineTranscriptSegments(rawSegments);
    console.info(
      `[SYNORA Summary] Trigger meetingId=${String(meeting._id)} code=${meeting.meetingCode} trigger=${triggerSource} retrieval=${retrievalStatus} segments=${orderedSegments.length} chars=${totalChars}`,
    );

    if (triggerSource === 'meeting_end' && orderedSegments.length === 0) {
      return { outcome: 'skipped_empty_end' };
    }

    existingDoc.status = 'generating';
    existingDoc.meetingTitle = meeting.title;
    existingDoc.retainTranscript = retainTranscript;
    existingDoc.transcriptLengthChars = totalChars;
    existingDoc.lastTrigger = triggerSource;
    existingDoc.errorMessage = null;
    await existingDoc.save();

    const generated = await generateMeetingSummaryFromTranscript({
      meetingTitle: meeting.title,
      meetingCode: meeting.meetingCode,
      segments: orderedSegments,
      previousActionItems: existingDoc.actionItems,
    });

    existingDoc.status = generated.status;
    existingDoc.summaryMode = generated.summaryMode;
    existingDoc.modelName = generated.modelName;
    existingDoc.aiFallbackReason = generated.aiFallbackReason;
    existingDoc.transcriptLengthChars = generated.transcriptLengthChars;
    existingDoc.lastTrigger = triggerSource;
    if (generated.status === 'ready') {
      existingDoc.overview = generated.overview;
      existingDoc.topicsDiscussed = generated.topicsDiscussed;
      existingDoc.importantPoints = generated.importantPoints;
      existingDoc.decisionsMade = generated.decisionsMade;
      existingDoc.actionItems = generated.actionItems;
      existingDoc.unresolvedQuestions = generated.unresolvedQuestions;
      existingDoc.conclusion = generated.conclusion;
      existingDoc.errorMessage = null;
      existingDoc.generatedAt = new Date();
    } else {
      existingDoc.overview = '';
      existingDoc.topicsDiscussed = [];
      existingDoc.importantPoints = [];
      existingDoc.decisionsMade = [];
      existingDoc.unresolvedQuestions = [];
      existingDoc.conclusion = '';
      existingDoc.errorMessage =
        generated.status === 'unavailable' && !retainTranscript && meeting.status === 'ended'
          ? 'Transcript retention was disabled for this meeting and the session has ended, so no raw transcript text remained to summarize.'
          : generated.errorMessage;
    }
    existingDoc.generatedBy = triggeredBy;
    await existingDoc.save();

    const serialized = serializeSummaryResponse(meeting, existingDoc, triggeredBy);
    if (meeting.status !== 'ended') {
      broadcastToMeeting(meeting.meetingCode, 'summary:updated', {
        meetingCode: meeting.meetingCode,
        summary: serialized,
      });
    } else {
      emitToUserGlobal(meeting.hostUsername, 'summary:updated', {
        meetingCode: meeting.meetingCode,
        summary: serializeSummaryResponse(meeting, existingDoc, meeting.hostUsername),
      });
      for (const p of meeting.invitedParticipants) {
        if (p.inviteStatus !== 'revoked') {
          emitToUserGlobal(p.username, 'summary:updated', {
            meetingCode: meeting.meetingCode,
            summary: serializeSummaryResponse(meeting, existingDoc, p.username),
          });
        }
      }
    }

    return {
      outcome: 'completed',
      status: generated.status,
      failureCode: generated.failureCode,
      errorMessage: existingDoc.errorMessage,
      summary: serialized,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'Unexpected summary generation error.';
    console.error(
      `[SYNORA Summary] Unhandled error meetingId=${String(meeting._id)} code=${meeting.meetingCode} trigger=${triggerSource}: ${detail}`,
    );
    if (summaryDoc) {
      try {
        summaryDoc.status = 'failed';
        summaryDoc.summaryMode = 'none';
        summaryDoc.errorMessage = `Summary generation failed: ${detail.slice(0, 200)}`;
        summaryDoc.lastTrigger = triggerSource;
        await summaryDoc.save();
        const serialized = serializeSummaryResponse(meeting, summaryDoc, triggeredBy);
        return {
          outcome: 'completed',
          status: 'failed',
          failureCode: 'ai_provider_error',
          errorMessage: summaryDoc.errorMessage,
          summary: serialized,
        };
      } catch {
        // DB write failed while recording failure state; rethrow below
      }
    }
    throw err;
  } finally {
    inFlightSummaryGenerations.delete(meeting.meetingCode);
  }
}

// Generate or regenerate structured AI Meeting Summary (Gemini API; reports real failures without fake fallbacks)
summariesRouter.post('/:code/generate', async (req: AuthenticatedRequest, res) => {
  const ctx = await verifyAuthorizedMeeting(req, res, req.params.code);
  if (!ctx) return;

  const { meeting } = ctx;
  const authUser = req.authUser!;

  try {
    const result = await executeMeetingSummaryGeneration({
      meeting,
      triggeredBy: authUser.username,
      triggerSource: 'manual_api',
    });

    if (result.outcome === 'in_progress') {
      res.status(409).json({
        ok: false,
        code: 'generation_in_progress',
        error: 'A summary is already being generated for this meeting. Please wait a moment.',
      });
      return;
    }

    if (result.outcome === 'skipped_empty_end') {
      res.status(200).json({ ok: true, summary: null });
      return;
    }

    if (result.status === 'failed') {
      const statusCode = httpStatusForSummaryFailure(result.failureCode);
      res.status(statusCode).json({
        ok: false,
        code: result.failureCode ?? 'ai_provider_error',
        error: result.errorMessage || 'Unable to generate meeting summary.',
        message: result.errorMessage || 'Unable to generate meeting summary.',
        summary: result.summary,
      });
      return;
    }

    res.status(200).json({
      ok: true,
      summary: result.summary,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to generate meeting summary.';
    res.status(500).json({
      ok: false,
      code: 'summary_internal_error',
      error: msg,
      message: msg,
    });
  }
});

// Create a manual action item linked to this meeting summary
summariesRouter.post('/:code/action-items', async (req: AuthenticatedRequest, res) => {
  const ctx = await verifyAuthorizedMeeting(req, res, req.params.code);
  if (!ctx) return;

  const { meeting } = ctx;
  const authUser = req.authUser!;
  const body = req.body as Record<string, unknown> | undefined;
  const rawDescription = typeof body?.description === 'string' ? body.description.trim() : '';
  if (rawDescription.length < 2 || rawDescription.length > 480) {
    res.status(400).json({
      ok: false,
      error: 'Action item description must be between 2 and 480 characters.',
    });
    return;
  }

  let assignedTo: string | null = null;
  if (body?.assignedTo !== undefined && body?.assignedTo !== null) {
    if (typeof body.assignedTo !== 'string') {
      res.status(400).json({ ok: false, error: 'assignedTo must be a string or null.' });
      return;
    }
    const trimmed = body.assignedTo.trim().slice(0, 120);
    assignedTo = trimmed.length > 0 ? trimmed : null;
  }

  let dueDate: string | null = null;
  if (body?.dueDate !== undefined && body?.dueDate !== null) {
    if (typeof body.dueDate !== 'string') {
      res.status(400).json({ ok: false, error: 'dueDate must be a string or null.' });
      return;
    }
    const trimmed = body.dueDate.trim().slice(0, 120);
    dueDate = trimmed.length > 0 ? trimmed : null;
  }

  let summaryDoc = await MeetingSummaryModel.findOne({ meetingId: meeting._id });
  if (!summaryDoc) {
    summaryDoc = new MeetingSummaryModel({
      meetingId: meeting._id,
      meetingCode: meeting.meetingCode,
      meetingTitle: meeting.title,
      hostUsername: meeting.hostUsername,
      retainTranscript: meeting.settings?.retainMeetingTranscript !== false,
      transcriptionEnabledEver: Boolean(meeting.settings?.enableMeetingTranscription),
    });
  }

  if (summaryDoc.actionItems.length >= 50) {
    res.status(400).json({
      ok: false,
      error: 'Maximum of 50 action items per meeting reached.',
    });
    return;
  }

  const now = new Date();
  summaryDoc.actionItems.push({
    id: `act-${crypto.randomBytes(6).toString('hex')}`,
    description: rawDescription,
    assignedTo,
    dueDate,
    status: 'pending',
    createdAt: now,
    updatedAt: now,
  });
  await summaryDoc.save();

  const serialized = serializeSummaryResponse(meeting, summaryDoc, authUser.username);
  if (meeting.status !== 'ended') {
    broadcastToMeeting(meeting.meetingCode, 'summary:updated', {
      meetingCode: meeting.meetingCode,
      summary: serialized,
    });
  }

  res.status(201).json({
    ok: true,
    summary: serialized,
  });
});

// Edit action item status, description, assignee, or due date
summariesRouter.patch('/:code/action-items/:itemId', async (req: AuthenticatedRequest, res) => {
  const ctx = await verifyAuthorizedMeeting(req, res, req.params.code);
  if (!ctx) return;

  const { meeting } = ctx;
  const authUser = req.authUser!;
  const itemId = String(req.params.itemId || '').trim();
  const body = req.body as Record<string, unknown> | undefined;

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    res.status(400).json({ ok: false, error: 'Invalid request body.' });
    return;
  }

  const hasStatus = body.status !== undefined;
  const hasDescription = body.description !== undefined;
  const hasAssignedTo = body.assignedTo !== undefined;
  const hasDueDate = body.dueDate !== undefined;

  if (!hasStatus && !hasDescription && !hasAssignedTo && !hasDueDate) {
    res.status(400).json({
      ok: false,
      error: 'Provide at least one field to update (status, description, assignedTo, or dueDate).',
    });
    return;
  }

  if (hasStatus && body.status !== 'pending' && body.status !== 'completed') {
    res.status(400).json({ ok: false, error: 'Action item status must be "pending" or "completed".' });
    return;
  }

  let nextDescription: string | undefined;
  if (hasDescription) {
    if (typeof body.description !== 'string') {
      res.status(400).json({ ok: false, error: 'Action item description must be a string.' });
      return;
    }
    const trimmed = body.description.trim();
    if (trimmed.length < 2 || trimmed.length > 480) {
      res.status(400).json({
        ok: false,
        error: 'Action item description must be between 2 and 480 characters.',
      });
      return;
    }
    nextDescription = trimmed;
  }

  let nextAssignedTo: string | null | undefined;
  if (hasAssignedTo) {
    if (body.assignedTo === null) {
      nextAssignedTo = null;
    } else if (typeof body.assignedTo === 'string') {
      const trimmed = body.assignedTo.trim().slice(0, 120);
      nextAssignedTo = trimmed.length > 0 ? trimmed : null;
    } else {
      res.status(400).json({ ok: false, error: 'assignedTo must be a string or null.' });
      return;
    }
  }

  let nextDueDate: string | null | undefined;
  if (hasDueDate) {
    if (body.dueDate === null) {
      nextDueDate = null;
    } else if (typeof body.dueDate === 'string') {
      const trimmed = body.dueDate.trim().slice(0, 120);
      nextDueDate = trimmed.length > 0 ? trimmed : null;
    } else {
      res.status(400).json({ ok: false, error: 'dueDate must be a string or null.' });
      return;
    }
  }

  const summaryDoc = await MeetingSummaryModel.findOne({ meetingId: meeting._id });
  if (!summaryDoc) {
    res.status(404).json({ ok: false, error: 'Meeting summary not found.' });
    return;
  }

  const item = summaryDoc.actionItems.find((a: IMeetingActionItem) => a.id === itemId);
  if (!item) {
    res.status(404).json({ ok: false, error: 'Action item not found.' });
    return;
  }

  if (hasStatus) item.status = body.status as 'pending' | 'completed';
  if (nextDescription !== undefined) item.description = nextDescription;
  if (nextAssignedTo !== undefined) item.assignedTo = nextAssignedTo;
  if (nextDueDate !== undefined) item.dueDate = nextDueDate;
  if (!item.createdAt) item.createdAt = new Date();
  item.updatedAt = new Date();
  await summaryDoc.save();

  const serialized = serializeSummaryResponse(meeting, summaryDoc, authUser.username);
  if (meeting.status !== 'ended') {
    broadcastToMeeting(meeting.meetingCode, 'summary:updated', {
      meetingCode: meeting.meetingCode,
      summary: serialized,
    });
  }

  res.json({
    ok: true,
    summary: serialized,
  });
});

// Delete an action item from the meeting summary
summariesRouter.delete('/:code/action-items/:itemId', async (req: AuthenticatedRequest, res) => {
  const ctx = await verifyAuthorizedMeeting(req, res, req.params.code);
  if (!ctx) return;

  const { meeting } = ctx;
  const authUser = req.authUser!;
  const itemId = String(req.params.itemId || '').trim();

  const summaryDoc = await MeetingSummaryModel.findOne({ meetingId: meeting._id });
  if (!summaryDoc) {
    res.status(404).json({ ok: false, error: 'Meeting summary not found.' });
    return;
  }

  const beforeLen = summaryDoc.actionItems.length;
  summaryDoc.actionItems = summaryDoc.actionItems.filter(
    (a: IMeetingActionItem) => a.id !== itemId,
  );
  if (summaryDoc.actionItems.length === beforeLen) {
    res.status(404).json({ ok: false, error: 'Action item not found.' });
    return;
  }

  await summaryDoc.save();
  const serialized = serializeSummaryResponse(meeting, summaryDoc, authUser.username);
  if (meeting.status !== 'ended') {
    broadcastToMeeting(meeting.meetingCode, 'summary:updated', {
      meetingCode: meeting.meetingCode,
      summary: serialized,
    });
  }

  res.json({
    ok: true,
    summary: serialized,
  });
});

// Host-only: purge retained transcript segments while keeping summary metadata
summariesRouter.delete('/:code/transcript', async (req: AuthenticatedRequest, res) => {
  const ctx = await verifyAuthorizedMeeting(req, res, req.params.code);
  if (!ctx) return;

  if (!ctx.isHost) {
    res.status(403).json({
      ok: false,
      code: 'forbidden',
      error: 'Only the meeting host can purge meeting transcript segments.',
    });
    return;
  }

  const { meeting } = ctx;
  clearEphemeralTranscript(meeting.meetingCode);

  const summaryDoc = await MeetingSummaryModel.findOneAndUpdate(
    { meetingId: meeting._id },
    { $set: { transcriptSegments: [], transcriptSegmentCount: 0 } },
    { new: true },
  );

  const serialized = serializeSummaryResponse(meeting, summaryDoc, req.authUser!.username);
  if (meeting.status !== 'ended') {
    broadcastToMeeting(meeting.meetingCode, 'summary:updated', {
      meetingCode: meeting.meetingCode,
      summary: serialized,
    });
  }

  res.json({
    ok: true,
    summary: serialized,
  });
});

// Host-only: delete the entire stored summary & transcript record for this meeting
summariesRouter.delete('/:code', async (req: AuthenticatedRequest, res) => {
  const ctx = await verifyAuthorizedMeeting(req, res, req.params.code);
  if (!ctx) return;

  if (!ctx.isHost) {
    res.status(403).json({
      ok: false,
      code: 'forbidden',
      error: 'Only the meeting host can delete a meeting summary.',
    });
    return;
  }

  const { meeting } = ctx;
  clearEphemeralTranscript(meeting.meetingCode);
  await MeetingSummaryModel.deleteOne({ meetingId: meeting._id });

  res.json({
    ok: true,
    deleted: true,
    meetingCode: meeting.meetingCode,
  });
});
