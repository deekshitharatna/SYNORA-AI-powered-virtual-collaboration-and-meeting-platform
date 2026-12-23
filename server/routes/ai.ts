import crypto from 'node:crypto';
import express, { Router } from 'express';
import mongoose from 'mongoose';
import { getAiServiceProcessState } from '../config/aiServiceProcess.ts';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.ts';
import { MeetingModel, type IMeeting } from '../models/Meeting.ts';
import { applyServerModerationPrediction } from '../services/moderationActions.ts';
import { recordSpeechActivitySignal } from '../services/engagementStore.ts';
import { recordParticipationAnalyticsEvent } from '../services/attendanceService.ts';
import {
  notifyHostAttendanceUpdated,
  notifyHostEngagementUpdated,
} from '../socket/index.ts';

export const aiRouter = Router();

const MEETING_CODE_REGEX = /^[a-z0-9-]{3,40}$/;
const DATA_URL_PREFIX_REGEX = /^data:image\/(jpeg|jpg|png|webp);base64,/i;
const STRICT_BASE64_REGEX = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_DECODED_IMAGE_BYTES = 512 * 1024; // 512 KB
const MAX_BASE64_LENGTH = Math.ceil((MAX_DECODED_IMAGE_BYTES * 4) / 3) + 128;

const FACE_RATE_WINDOW_MS = 10_000;
const FACE_RATE_MAX_REQUESTS = 12;
const faceRateLimitByUser = new Map<string, number[]>();

const TOXICITY_RATE_WINDOW_MS = 10_000;
const TOXICITY_RATE_MAX_REQUESTS = 20;
const toxicityRateLimitByUser = new Map<string, number[]>();

const SPEECH_RATE_WINDOW_MS = 10_000;
const SPEECH_RATE_MAX_REQUESTS = 10;
const speechRateLimitByUser = new Map<string, number[]>();

const MAX_TOXICITY_TEXT_CHARS = 2000;
const TARGET_PCM_SAMPLE_RATE = 16_000;
const MAX_PCM_AUDIO_BYTES = TARGET_PCM_SAMPLE_RATE * 12 * 2; // 12s mono Int16 PCM = 384 KB
const MAX_PCM_BASE64_LENGTH = Math.ceil((MAX_PCM_AUDIO_BYTES * 4) / 3) + 128;

// In-memory deduplication for audio segment retries (avoids re-running Whisper on completed or duplicate in-flight segmentIds)
const MAX_SEEN_SPEECH_SEGMENTS = 1500;
const completedSpeechSegments = new Set<string>();
const completedSpeechSegmentOrder: string[] = [];
const inFlightSpeechSegments = new Set<string>();

function isSpeechSegmentCompleted(dedupeKey: string): boolean {
  return completedSpeechSegments.has(dedupeKey);
}

function markSpeechSegmentCompleted(dedupeKey: string): void {
  if (completedSpeechSegments.has(dedupeKey)) return;
  completedSpeechSegments.add(dedupeKey);
  completedSpeechSegmentOrder.push(dedupeKey);
  while (completedSpeechSegmentOrder.length > MAX_SEEN_SPEECH_SEGMENTS) {
    const oldest = completedSpeechSegmentOrder.shift();
    if (oldest) completedSpeechSegments.delete(oldest);
  }
}

export interface AiServiceHealthSummary {
  configuredUrl: string;
  reachable: boolean;
  ready: boolean;
  status: string;
  phase: string | null;
  experimental: boolean;
  detector: {
    ready: boolean;
    backend: string | null;
    modelName: string | null;
    confidenceType: string | null;
    availableBackends: string[];
  } | null;
  attention?: {
    ready: boolean;
    poseSupported: boolean;
    backend: string | null;
    modelName: string | null;
    confidenceType: string | null;
    coordinateFrame?: string | null;
    fitFormula?: string | null;
    fitMetricDescription?: string | null;
    thresholds?: {
      yawAlignedMaxDeg: number;
      yawAwayMinDeg: number;
      pitchDownAlignedMinDeg: number;
      pitchUpAlignedMaxDeg: number;
      pitchAwayAbsDeg: number;
      rollCenteredMaxDeg: number;
    } | null;
    fallbackReason?: string | null;
  } | null;
  toxicity?: {
    ready: boolean;
    backend: string | null;
    modelName: string | null;
    modelSizeMb?: number | null;
    license?: string | null;
    dataset?: string | null;
    supportedLanguages?: string[];
    limitedLanguages?: string[];
    categories?: Array<{ id: string; label: string; sourceLabel: string }>;
    thresholds?: { review: number; warn: number; high: number } | null;
    maxTextChars?: number;
    fallbackReason?: string | null;
  } | null;
  speech?: {
    ready: boolean;
    backend: string | null;
    modelName: string | null;
    modelSizeMb?: number | null;
    license?: string | null;
    sampleRateHz?: number;
    minSegmentSeconds?: number;
    maxSegmentSeconds?: number;
    supportedLanguages?: string[];
    limitedLanguages?: string[];
    languageNote?: string | null;
    fallbackReason?: string | null;
  } | null;
  modules: Record<string, string> | null;
  privacy: {
    storesFrames: boolean;
    storesAudio?: boolean;
    storesTranscripts?: boolean;
    storesMessages?: boolean;
    inMemoryOnly: boolean;
    externalCalls: boolean;
  } | null;
  error: string | null;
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

function getAiTimeoutMs(): number {
  const raw = Number(process.env.AI_SERVICE_TIMEOUT_MS ?? 4000);
  if (!Number.isFinite(raw)) return 4000;
  return Math.min(Math.max(Math.trunc(raw), 1000), 10_000);
}

function getModerationTimeoutMs(): number {
  const raw = Number(process.env.AI_SERVICE_MODERATION_TIMEOUT_MS ?? 15000);
  if (!Number.isFinite(raw)) return 15000;
  return Math.min(Math.max(Math.trunc(raw), 2000), 30_000);
}

function buildInternalHeaders(includeJson = false): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (includeJson) {
    headers['Content-Type'] = 'application/json';
  }
  const token = process.env.AI_SERVICE_INTERNAL_TOKEN?.trim();
  if (token) {
    headers['X-SYNORA-AI-Token'] = token;
  }
  return headers;
}

function hasValidImageMagicBytes(buf: Buffer): boolean {
  if (buf.length < 12) return false;
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  // PNG
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return true;
  }
  // WebP
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return true;
  }
  return false;
}

function checkRateLimit(
  bucketMap: Map<string, number[]>,
  userId: string,
  windowMs: number,
  maxRequests: number,
): boolean {
  const now = Date.now();
  const cutoff = now - windowMs;
  const existing = bucketMap.get(userId) ?? [];
  const recent = existing.filter((ts) => ts > cutoff);
  if (recent.length >= maxRequests) {
    bucketMap.set(userId, recent);
    return false;
  }
  recent.push(now);
  bucketMap.set(userId, recent);

  if (bucketMap.size > 500) {
    for (const [key, timestamps] of bucketMap.entries()) {
      if (timestamps.length === 0 || timestamps[timestamps.length - 1] <= cutoff) {
        bucketMap.delete(key);
      }
    }
  }
  return true;
}

function checkFaceRateLimit(userId: string): boolean {
  return checkRateLimit(faceRateLimitByUser, userId, FACE_RATE_WINDOW_MS, FACE_RATE_MAX_REQUESTS);
}

export async function probePythonAIService(timeoutMs = 1500): Promise<AiServiceHealthSummary> {
  const configuredUrl = resolveAiServiceBaseUrl();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${configuredUrl}/health`, {
      method: 'GET',
      headers: buildInternalHeaders(false),
      signal: controller.signal,
    });
    if (!res.ok) {
      return {
        configuredUrl,
        reachable: false,
        ready: false,
        status: `http_${res.status}`,
        phase: null,
        experimental: true,
        detector: null,
        modules: null,
        privacy: null,
        error: `AI microservice responded with status ${res.status}`,
      };
    }

    const body = (await res.json()) as {
      service?: unknown;
      phase?: unknown;
      status?: unknown;
      experimental?: unknown;
      detector?: AiServiceHealthSummary['detector'];
      attention?: AiServiceHealthSummary['attention'];
      toxicity?: AiServiceHealthSummary['toxicity'];
      speech?: AiServiceHealthSummary['speech'];
      modules?: Record<string, string>;
      privacy?: AiServiceHealthSummary['privacy'];
    };

    if (body?.service !== 'SYNORA Python AI Microservice') {
      return {
        configuredUrl,
        reachable: false,
        ready: false,
        status: 'offline',
        phase: null,
        experimental: true,
        detector: null,
        attention: null,
        toxicity: null,
        speech: null,
        modules: null,
        privacy: null,
        error: 'Endpoint did not identify as SYNORA Python AI Microservice',
      };
    }

    const ready = Boolean(body.detector?.ready ?? body.status === 'ok');
    return {
      configuredUrl,
      reachable: true,
      ready,
      status: ready ? 'online' : 'degraded',
      phase: typeof body.phase === 'string' ? body.phase : null,
      experimental: body.experimental !== false,
      detector: body.detector ?? null,
      attention: body.attention ?? null,
      toxicity: body.toxicity ?? null,
      speech: body.speech ?? null,
      modules: body.modules ?? null,
      privacy: body.privacy ?? null,
      error: ready ? null : 'Face detection backend is not initialized',
    };
  } catch (err) {
    const procState = getAiServiceProcessState();
    const isStarting = procState.state === 'starting';
    return {
      configuredUrl,
      reachable: false,
      ready: false,
      status: isStarting ? 'starting' : 'offline',
      phase: null,
      experimental: true,
      detector: null,
      attention: null,
      modules: null,
      privacy: null,
      error: isStarting
        ? procState.detail || 'Python AI service is starting up'
        : procState.state === 'unavailable' && procState.detail
          ? procState.detail
          : err instanceof Error
            ? err.message
            : 'Python AI microservice unreachable',
    };
  } finally {
    clearTimeout(timeout);
  }
}

aiRouter.use(requireAuth);

// Authenticated availability check (returns 200 even when offline so client UI avoids console 503 noise)
aiRouter.get('/status', async (_req: AuthenticatedRequest, res) => {
  const probe = await probePythonAIService(1500);
  const available = probe.reachable && probe.ready;
  res.json({
    ok: true,
    available,
    status: probe.status,
    phase: probe.phase,
    experimental: probe.experimental,
    detector: probe.detector,
    attention: probe.attention ?? null,
    toxicity: probe.toxicity ?? null,
    speech: probe.speech ?? null,
    modules: probe.modules,
    privacy: probe.privacy ?? {
      storesFrames: false,
      storesAudio: false,
      storesTranscripts: false,
      storesMessages: false,
      inMemoryOnly: true,
      externalCalls: false,
    },
    message: available
      ? probe.attention?.poseSupported
        ? 'Python AI face visibility and head-pose estimation are ready.'
        : 'Python AI face detection service is ready.'
      : probe.status === 'starting'
        ? probe.error || 'Python AI service is starting up. Please wait a moment…'
        : probe.status === 'degraded'
          ? 'Python AI service is running, but no face detection backend is initialized.'
          : 'AI service is currently unavailable. Your meeting continues normally.',
  });
});

interface ValidatedFrameContext {
  normalizedB64: string;
  body: Record<string, unknown>;
}

async function validateAuthorizedFrameRequest(
  req: AuthenticatedRequest,
  res: express.Response,
): Promise<ValidatedFrameContext | null> {
  const authUser = req.authUser!;

  if (!checkFaceRateLimit(authUser.id)) {
    res.status(429).json({
      ok: false,
      code: 'rate_limited',
      message: 'Too many frame checks. Please wait a moment before sampling again.',
    });
    return null;
  }

  const body = req.body as Record<string, unknown> | undefined;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    res.status(400).json({ ok: false, code: 'invalid_payload', message: 'Invalid JSON body.' });
    return null;
  }

  const rawCode = body.meetingCode;
  const rawImage = body.imageBase64;

  const meetingCode = typeof rawCode === 'string' ? rawCode.trim().toLowerCase() : '';
  if (!MEETING_CODE_REGEX.test(meetingCode)) {
    res.status(400).json({ ok: false, code: 'invalid_meeting_code', message: 'Invalid meeting code.' });
    return null;
  }

  if (typeof rawImage !== 'string') {
    res.status(400).json({ ok: false, code: 'invalid_frame', message: 'imageBase64 must be a string.' });
    return null;
  }

  const trimmedImage = rawImage.trim();
  if (trimmedImage.length < 16) {
    res.status(400).json({ ok: false, code: 'invalid_frame', message: 'Frame payload is empty.' });
    return null;
  }
  if (trimmedImage.length > MAX_BASE64_LENGTH) {
    res.status(413).json({
      ok: false,
      code: 'frame_too_large',
      message: 'Frame exceeds the 512 KB maximum size limit.',
    });
    return null;
  }

  let b64Part = trimmedImage;
  if (trimmedImage.toLowerCase().startsWith('data:')) {
    if (!DATA_URL_PREFIX_REGEX.test(trimmedImage)) {
      res.status(400).json({
        ok: false,
        code: 'unsupported_format',
        message: 'Unsupported image format. Use JPEG, PNG, or WebP.',
      });
      return null;
    }
    b64Part = trimmedImage.slice(trimmedImage.indexOf(',') + 1);
  }

  const normalizedB64 = b64Part.replace(/\s+/g, '');
  if (normalizedB64.length === 0 || !STRICT_BASE64_REGEX.test(normalizedB64)) {
    res.status(400).json({ ok: false, code: 'invalid_frame', message: 'Invalid base64 image data.' });
    return null;
  }

  const decodedBuf = Buffer.from(normalizedB64, 'base64');
  try {
    if (decodedBuf.length === 0) {
      res.status(400).json({ ok: false, code: 'invalid_frame', message: 'Invalid base64 image data.' });
      return null;
    }
    if (decodedBuf.length > MAX_DECODED_IMAGE_BYTES) {
      res.status(413).json({
        ok: false,
        code: 'frame_too_large',
        message: 'Frame exceeds the 512 KB maximum size limit.',
      });
      return null;
    }
    if (!hasValidImageMagicBytes(decodedBuf)) {
      res.status(400).json({
        ok: false,
        code: 'invalid_frame',
        message: 'Unsupported or corrupted image data. Use JPEG, PNG, or WebP.',
      });
      return null;
    }
  } finally {
    // Always zero-fill local validation buffer immediately
    decodedBuf.fill(0);
  }

  if (mongoose.connection.readyState !== 1) {
    res.status(503).json({
      ok: false,
      code: 'database_unavailable',
      message: 'Unable to verify meeting membership right now.',
    });
    return null;
  }

  const meeting = await MeetingModel.findOne({ meetingCode }).lean<IMeeting | null>();
  if (!meeting) {
    res.status(404).json({ ok: false, code: 'meeting_not_found', message: 'Meeting not found.' });
    return null;
  }

  const isHost = meeting.hostUsername === authUser.username;
  const isInvited = meeting.invitedParticipants.some(
    (p) => p.username === authUser.username && p.inviteStatus !== 'revoked',
  );
  if (!isHost && !isInvited) {
    res.status(403).json({
      ok: false,
      code: 'forbidden',
      message: 'You are not authorized for this meeting.',
    });
    return null;
  }

  if (meeting.status === 'ended') {
    res.status(403).json({
      ok: false,
      code: 'meeting_ended',
      message: 'Cannot analyze frames for an ended meeting.',
    });
    return null;
  }

  if (meeting.settings && meeting.settings.enableAttentionAnalytics === false) {
    res.status(403).json({
      ok: false,
      code: 'disabled_by_meeting',
      message: 'AI visibility monitoring is disabled in this meeting’s settings.',
    });
    return null;
  }

  if (authUser.privacyConsent?.attentionAnalyticsOptIn === false) {
    res.status(403).json({
      ok: false,
      code: 'consent_required',
      message: 'AI visibility monitoring is disabled in your account privacy preference.',
    });
    return null;
  }

  return { normalizedB64, body };
}

async function forwardAnonymousFrame(
  endpointPath: '/analyze/face' | '/analyze/attention',
  payload: Record<string, unknown>,
  res: express.Response,
): Promise<void> {
  // Forward anonymously (no user ID, username, email, or auth token sent to Python service)
  const baseUrl = resolveAiServiceBaseUrl();
  const requestId = crypto.randomUUID();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), getAiTimeoutMs());

  try {
    const upstream = await fetch(`${baseUrl}${endpointPath}`, {
      method: 'POST',
      headers: {
        ...buildInternalHeaders(true),
        'X-Request-Id': requestId,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const upstreamJson = (await upstream.json().catch(() => null)) as Record<string, unknown> | null;

    if (upstream.status === 400 || upstream.status === 413) {
      res.status(upstream.status).json({
        ok: false,
        code: typeof upstreamJson?.code === 'string' ? upstreamJson.code : 'invalid_frame',
        message:
          typeof upstreamJson?.message === 'string'
            ? upstreamJson.message
            : 'Invalid video frame.',
      });
      return;
    }

    if (upstream.status === 501) {
      res.status(501).json({
        ok: false,
        code: 'not_implemented',
        message:
          typeof upstreamJson?.message === 'string'
            ? upstreamJson.message
            : 'This AI analysis endpoint is not available in the current microservice version.',
      });
      return;
    }

    if (upstream.status === 401) {
      res.status(503).json({
        ok: false,
        available: false,
        status: 'unavailable',
        code: 'ai_service_misconfigured',
        message: 'AI service authentication is not configured properly.',
      });
      return;
    }

    if (!upstream.ok || !upstreamJson || upstreamJson.ok !== true) {
      res.status(503).json({
        ok: false,
        available: false,
        status: 'unavailable',
        code: 'ai_service_unavailable',
        message: 'Python AI service is currently unavailable. Your meeting continues normally.',
      });
      return;
    }

    res.status(200).json({
      ...upstreamJson,
      available: true,
      checkedAt: new Date().toISOString(),
    });
  } catch {
    const procState = getAiServiceProcessState();
    const isStarting = procState.state === 'starting';
    res.status(503).json({
      ok: false,
      available: false,
      status: isStarting ? 'starting' : 'unavailable',
      code: isStarting ? 'ai_service_starting' : 'ai_service_unavailable',
      message: isStarting
        ? 'Python AI service is still starting up. Please try again in a moment.'
        : 'Python AI service is currently unavailable. Your meeting continues normally.',
    });
  } finally {
    clearTimeout(timeout);
  }
}

// Authenticated, stateless, in-memory face visibility proxy (Phase 4.1 — never stores or logs frames)
aiRouter.post(
  '/face-detect',
  express.json({ limit: '760kb' }),
  async (req: AuthenticatedRequest, res) => {
    const ctx = await validateAuthorizedFrameRequest(req, res);
    if (!ctx) return;

    const rawIncludeBoxes = ctx.body.includeBoxes;
    if (typeof rawIncludeBoxes !== 'undefined' && typeof rawIncludeBoxes !== 'boolean') {
      res.status(400).json({ ok: false, code: 'invalid_payload', message: 'includeBoxes must be a boolean.' });
      return;
    }

    await forwardAnonymousFrame(
      '/analyze/face',
      {
        imageBase64: ctx.normalizedB64,
        includeBoxes: Boolean(rawIncludeBoxes),
      },
      res,
    );
  },
);

// Authenticated, stateless, in-memory head-pose orientation proxy (Phase 4.2 — never stores or logs frames)
aiRouter.post(
  '/attention',
  express.json({ limit: '760kb' }),
  async (req: AuthenticatedRequest, res) => {
    const ctx = await validateAuthorizedFrameRequest(req, res);
    if (!ctx) return;

    const rawIncludeLandmarks = ctx.body.includeLandmarks;
    if (typeof rawIncludeLandmarks !== 'undefined' && typeof rawIncludeLandmarks !== 'boolean') {
      res.status(400).json({
        ok: false,
        code: 'invalid_payload',
        message: 'includeLandmarks must be a boolean.',
      });
      return;
    }

    await forwardAnonymousFrame(
      '/analyze/attention',
      {
        imageBase64: ctx.normalizedB64,
        includeLandmarks: Boolean(rawIncludeLandmarks),
      },
      res,
    );
  },
);

async function verifyMeetingModerationAccess(
  req: AuthenticatedRequest,
  res: express.Response,
  rawCode: unknown,
  channel: 'chat' | 'speech' = 'chat',
): Promise<{ meetingCode: string } | null> {
  const authUser = req.authUser!;
  const meetingCode = typeof rawCode === 'string' ? rawCode.trim().toLowerCase() : '';
  if (!MEETING_CODE_REGEX.test(meetingCode)) {
    res.status(400).json({ ok: false, code: 'invalid_meeting_code', message: 'Invalid meeting code.' });
    return null;
  }

  if (mongoose.connection.readyState !== 1) {
    res.status(503).json({
      ok: false,
      code: 'database_unavailable',
      message: 'Unable to verify meeting membership right now.',
    });
    return null;
  }

  const meeting = await MeetingModel.findOne({ meetingCode }).lean<IMeeting | null>();
  if (!meeting) {
    res.status(404).json({ ok: false, code: 'meeting_not_found', message: 'Meeting not found.' });
    return null;
  }

  const isHost = meeting.hostUsername === authUser.username;
  const isInvited = meeting.invitedParticipants.some(
    (p) => p.username === authUser.username && p.inviteStatus !== 'revoked',
  );
  if (!isHost && !isInvited) {
    res.status(403).json({
      ok: false,
      code: 'forbidden',
      message: 'You are not authorized for this meeting.',
    });
    return null;
  }

  if (meeting.status === 'ended') {
    res.status(403).json({
      ok: false,
      code: 'meeting_ended',
      message: 'Cannot analyze language for an ended meeting.',
    });
    return null;
  }

  if (meeting.settings && meeting.settings.enableToxicityDetection === false) {
    res.status(403).json({
      ok: false,
      code: 'disabled_by_meeting',
      message: 'Toxicity moderation is disabled in this meeting’s settings.',
    });
    return null;
  }

  if (channel === 'chat' && meeting.settings && meeting.settings.enableChatToxicity === false) {
    res.status(403).json({
      ok: false,
      code: 'disabled_by_meeting',
      message: 'Chat toxicity analysis is disabled in this meeting’s settings.',
    });
    return null;
  }

  if (channel === 'speech' && meeting.settings && meeting.settings.enableSpokenToxicity === false) {
    res.status(403).json({
      ok: false,
      code: 'disabled_by_meeting',
      message: 'Spoken language toxicity analysis is disabled in this meeting’s settings.',
    });
    return null;
  }

  if (authUser.privacyConsent?.voiceModerationOptIn === false) {
    res.status(403).json({
      ok: false,
      code: 'consent_required',
      message: 'Moderation checks are disabled in your account privacy preferences.',
    });
    return null;
  }

  return { meetingCode };
}

async function forwardAnonymousModeration(
  endpointPath: '/analyze/toxicity' | '/analyze/speech-toxicity',
  payload: Record<string, unknown>,
  res: express.Response,
  options: { sendResponse?: boolean } = {},
): Promise<Record<string, unknown> | null> {
  const sendResponse = options.sendResponse !== false;
  const baseUrl = resolveAiServiceBaseUrl();
  const requestId = crypto.randomUUID();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), getModerationTimeoutMs());

  try {
    const upstream = await fetch(`${baseUrl}${endpointPath}`, {
      method: 'POST',
      headers: {
        ...buildInternalHeaders(true),
        'X-Request-Id': requestId,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const upstreamJson = (await upstream.json().catch(() => null)) as Record<string, unknown> | null;

    if (
      upstream.status === 400 ||
      upstream.status === 413 ||
      upstream.status === 429 ||
      upstream.status === 501
    ) {
      res.status(upstream.status).json({
        ok: false,
        code: typeof upstreamJson?.code === 'string' ? upstreamJson.code : 'invalid_request',
        message:
          typeof upstreamJson?.message === 'string'
            ? upstreamJson.message
            : 'Unable to process moderation request.',
      });
      return null;
    }

    if (upstream.status === 401) {
      res.status(503).json({
        ok: false,
        available: false,
        code: 'ai_service_misconfigured',
        message: 'AI service authentication is not configured properly.',
      });
      return null;
    }

    if (!upstream.ok || !upstreamJson || upstreamJson.ok !== true) {
      res.status(503).json({
        ok: false,
        available: false,
        code: typeof upstreamJson?.code === 'string' ? upstreamJson.code : 'ai_service_unavailable',
        message:
          typeof upstreamJson?.message === 'string'
            ? upstreamJson.message
            : 'Local toxicity moderation service is currently unavailable.',
      });
      return null;
    }

    const resultPayload = {
      ...upstreamJson,
      available: true,
      checkedAt: new Date().toISOString(),
    };
    if (sendResponse) {
      res.status(200).json(resultPayload);
    }
    return resultPayload;
  } catch {
    res.status(503).json({
      ok: false,
      available: false,
      code: 'ai_service_unavailable',
      message: 'Local toxicity moderation service is currently unavailable or timed out.',
    });
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

// Phase 4.4: Authenticated, local-only, stateless chat toxicity classification
aiRouter.post(
  '/toxicity',
  express.json({ limit: '16kb' }),
  async (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    if (
      !checkRateLimit(
        toxicityRateLimitByUser,
        authUser.id,
        TOXICITY_RATE_WINDOW_MS,
        TOXICITY_RATE_MAX_REQUESTS,
      )
    ) {
      res.status(429).json({
        ok: false,
        code: 'rate_limited',
        message: 'Too many moderation checks. Please slow down slightly.',
      });
      return;
    }

    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ ok: false, code: 'invalid_payload', message: 'Invalid JSON body.' });
      return;
    }

    const rawText = body.text;
    if (typeof rawText !== 'string') {
      res.status(400).json({ ok: false, code: 'invalid_text', message: 'text must be a string.' });
      return;
    }
    if (rawText.length > MAX_TOXICITY_TEXT_CHARS) {
      res.status(413).json({
        ok: false,
        code: 'text_too_long',
        message: `Text exceeds the ${MAX_TOXICITY_TEXT_CHARS}-character limit.`,
      });
      return;
    }

    const channel = body.channel === 'voice_transcript' ? 'voice_transcript' : 'chat';
    if (body.channel !== undefined && body.channel !== 'chat' && body.channel !== 'voice_transcript') {
      res.status(400).json({
        ok: false,
        code: 'invalid_channel',
        message: 'channel must be "chat" or "voice_transcript".',
      });
      return;
    }

    const access = await verifyMeetingModerationAccess(
      req,
      res,
      body.meetingCode,
      channel === 'voice_transcript' ? 'speech' : 'chat',
    );
    if (!access) return;

    await forwardAnonymousModeration(
      '/analyze/toxicity',
      { text: rawText, channel },
      res,
    );
  },
);

// Phase 4.4: Authenticated, local-only, stateless speech-to-text + toxicity classification
aiRouter.post(
  '/speech-toxicity',
  express.json({ limit: '540kb' }),
  async (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    if (
      !checkRateLimit(
        speechRateLimitByUser,
        authUser.id,
        SPEECH_RATE_WINDOW_MS,
        SPEECH_RATE_MAX_REQUESTS,
      )
    ) {
      res.status(429).json({
        ok: false,
        code: 'rate_limited',
        message: 'Too many speech segments queued. Skipping to preserve meeting audio.',
      });
      return;
    }

    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ ok: false, code: 'invalid_payload', message: 'Invalid JSON body.' });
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
      res.status(400).json({
        ok: false,
        code: 'invalid_audio',
        message: 'audioBase64 must be a string.',
      });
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

    // Explicit per-request consent enforcement (never run covert microphone analysis)
    if (body.consentGranted === false) {
      res.status(403).json({
        ok: false,
        code: 'consent_required',
        message: 'Explicit participant consent is required for spoken language analysis.',
      });
      return;
    }

    const access = await verifyMeetingModerationAccess(req, res, body.meetingCode, 'speech');
    if (!access) return;

    const clientProvidedSegmentId =
      typeof body.segmentId === 'string' && /^[a-zA-Z0-9_-]{8,80}$/.test(body.segmentId.trim())
        ? body.segmentId.trim()
        : null;
    const segmentId = clientProvidedSegmentId ?? crypto.randomUUID();

    const requestStartedAt = Date.now();
    const dedupeKey = clientProvidedSegmentId
      ? `${access.meetingCode}:${authUser.id}:${clientProvidedSegmentId}`
      : null;

    // Reject duplicate client segment retries only if already completed or currently in-flight.
    // Transient 429 speech_busy / 503 / timeout failures release inFlight without marking completed so retries succeed.
    if (dedupeKey && (isSpeechSegmentCompleted(dedupeKey) || inFlightSpeechSegments.has(dedupeKey))) {
      console.info(
        `[speech-toxicity] meeting=${access.meetingCode} user=${authUser.username} seg=${segmentId.slice(0, 8)} stage=dedupe status=duplicate`,
      );
      res.status(200).json({
        ok: true,
        available: true,
        duplicate: true,
        channel: 'voice_transcript',
        transcription: {
          status: 'no_speech',
          language: null,
          languageProbability: 0,
          avgLogProb: null,
          avgNoSpeechProb: null,
          recognitionConfidence: 0,
          isCompleteSegment: false,
          durationSeconds: 0,
          inferenceMs: 0,
          message: 'Duplicate audio segment ignored.',
        },
        transcriptLength: 0,
        wordCount: 0,
        toxicity: null,
        moderation: null,
        totalInferenceMs: 0,
        checkedAt: new Date().toISOString(),
        privacy: {
          localInferenceOnly: true,
          storesAudio: false,
          storesTranscripts: false,
          returnsTranscripts: false,
          externalCalls: false,
          automaticPunishment: false,
        },
      });
      return;
    }

    if (dedupeKey) {
      inFlightSpeechSegments.add(dedupeKey);
    }

    let resultPayload: Record<string, unknown> | null = null;
    try {
      resultPayload = await forwardAnonymousModeration(
        '/analyze/speech-toxicity',
        {
          audioBase64: normalizedB64,
          sampleRate: TARGET_PCM_SAMPLE_RATE,
          ...(languageHint ? { languageHint } : {}),
        },
        res,
        { sendResponse: false },
      );
      if (resultPayload && dedupeKey) {
        markSpeechSegmentCompleted(dedupeKey);
      }
    } finally {
      if (dedupeKey) {
        inFlightSpeechSegments.delete(dedupeKey);
      }
    }

    if (!resultPayload) {
      console.warn(
        `[speech-toxicity] meeting=${access.meetingCode} user=${authUser.username} seg=${segmentId.slice(0, 8)} stage=upstream status=failed http=${res.statusCode} latencyMs=${Date.now() - requestStartedAt}`,
      );
      if (res.statusCode === 503 && authUser.privacyConsent?.attentionAnalyticsOptIn !== false) {
        recordSpeechActivitySignal(access.meetingCode, authUser.id, {
          optIn: true,
          speechDetected: false,
          analysisAvailable: false,
          analysisEnabled: true,
          source: 'silero_vad',
        });
        notifyHostEngagementUpdated(access.meetingCode, 'speech_unavailable');
      }
      return;
    }

    // Server-authoritative continuous moderation check on intelligible speech transcripts
    let moderationSummary: Record<string, unknown> | null = null;
    const transcription = resultPayload.transcription as Record<string, unknown> | undefined;
    const tox = resultPayload.toxicity as Record<string, unknown> | undefined;

    // Phase 7.1: Record consented Silero VAD speech activity metadata only (zero speech content stored)
    const vadSpeechDetected =
      transcription?.vadSpeechDetected === true || transcription?.status === 'ok';
    const userAnalyticsOptIn = authUser.privacyConsent?.attentionAnalyticsOptIn !== false;
    const meetingDoc = await MeetingModel.findOne({ meetingCode: access.meetingCode });
    if (
      userAnalyticsOptIn &&
      meetingDoc &&
      meetingDoc.status !== 'ended' &&
      meetingDoc.settings?.enableAttentionAnalytics !== false
    ) {
      recordSpeechActivitySignal(access.meetingCode, authUser.id, {
        optIn: true,
        speechDetected: vadSpeechDetected,
        analysisAvailable: true,
        analysisEnabled: true,
        source: 'silero_vad',
      });
      if (vadSpeechDetected) {
        void recordParticipationAnalyticsEvent({
          meetingCode: access.meetingCode,
          meetingId: meetingDoc._id,
          userId: authUser.id,
          username: authUser.username,
          displayName: authUser.displayName,
          role: meetingDoc.hostUsername === authUser.username ? 'host' : 'participant',
          kind: 'speech_observed',
          consentOptIn: true,
        });
        notifyHostAttendanceUpdated(access.meetingCode, 'speech_activity');
      }
      notifyHostEngagementUpdated(
        access.meetingCode,
        vadSpeechDetected ? 'speech_activity' : 'speech_status',
      );
    }

    const transcriptLength =
      typeof resultPayload.transcriptLength === 'number' && Number.isFinite(resultPayload.transcriptLength)
        ? resultPayload.transcriptLength
        : 0;
    const wordCount =
      typeof resultPayload.wordCount === 'number' && Number.isFinite(resultPayload.wordCount)
        ? resultPayload.wordCount
        : 0;
    const asrConfidence =
      typeof transcription?.recognitionConfidence === 'number' &&
      Number.isFinite(transcription.recognitionConfidence)
        ? transcription.recognitionConfidence
        : undefined;
    const isCompleteSegment =
      typeof transcription?.isCompleteSegment === 'boolean'
        ? transcription.isCompleteSegment
        : undefined;

    if (transcription?.status === 'ok' && tox && typeof tox === 'object') {
      if (meetingDoc && meetingDoc.status !== 'ended') {
        const isHost = meetingDoc.hostUsername === authUser.username;

        const outcome = await applyServerModerationPrediction({
          meetingCode: access.meetingCode,
          userId: authUser.id,
          username: authUser.username,
          displayName: authUser.displayName,
          role: isHost ? 'host' : 'participant',
          source: 'speech',
          sourceId: segmentId,
          meetingDoc,
          prediction: {
            toxicityScore: typeof tox.toxicityScore === 'number' ? tox.toxicityScore : 0,
            severity: typeof tox.severity === 'string' ? tox.severity : 'safe',
            flaggedCategories: Array.isArray(tox.flaggedCategories)
              ? (tox.flaggedCategories as Array<{ id: string; label?: string; score?: number }>)
              : [],
            categoryScores:
              tox.categoryScores && typeof tox.categoryScores === 'object'
                ? (tox.categoryScores as Record<string, number>)
                : {},
            uncertainty:
              tox.uncertainty === 'high' || tox.uncertainty === 'moderate' || tox.uncertainty === 'low'
                ? tox.uncertainty
                : 'low',
            language:
              tox.language && typeof tox.language === 'object'
                ? (tox.language as { detected?: string; script?: string; support?: 'full' | 'limited' | 'unsupported' })
                : { support: 'limited' },
            needsReview: Boolean(tox.needsReview),
            textLength: transcriptLength,
            wordCount,
            source: 'speech',
            asrConfidence,
            isCompleteSegment,
          },
        });

        if (outcome) {
          moderationSummary = {
            eventId: outcome.event?.eventId ?? null,
            source: 'speech',
            sourceLabel: 'Spoken Language',
            duplicate: outcome.duplicate,
            countsAsViolation: outcome.decision.countsAsViolation,
            skipReason: outcome.decision.skipReason,
            decisionReason: outcome.decision.decisionReason,
            action: outcome.action,
            warningLevel: outcome.warningLevel,
            isFinalWarning: outcome.isFinalWarning,
            removed: outcome.shouldRemove || outcome.alreadyRemoved,
            activeViolationCount: outcome.activeViolationCount,
            violationThreshold: outcome.snapshot.violationThreshold,
          };
        }
      }
    }

    console.info(
      `[speech-toxicity] meeting=${access.meetingCode} user=${authUser.username} seg=${segmentId.slice(0, 8)} vad=${vadSpeechDetected} asr=${String(transcription?.status ?? 'unknown')} lang=${String(transcription?.language ?? 'none')} asrConf=${typeof asrConfidence === 'number' ? asrConfidence.toFixed(3) : 'n/a'} words=${wordCount} toxScore=${typeof tox?.toxicityScore === 'number' ? tox.toxicityScore.toFixed(4) : 'n/a'} sev=${String(tox?.severity ?? 'n/a')} counts=${Boolean(moderationSummary?.countsAsViolation)} skip=${String(moderationSummary?.skipReason ?? 'none')} action=${String(moderationSummary?.action ?? 'none')} latencyMs=${Date.now() - requestStartedAt}`,
    );

    // Never leak raw transcript text to the browser
    const { ephemeralTranscript: _strippedTranscript, ...safePayload } = resultPayload;
    res.status(200).json({
      ...safePayload,
      transcriptLength,
      wordCount,
      moderation: moderationSummary,
    });
  },
);

