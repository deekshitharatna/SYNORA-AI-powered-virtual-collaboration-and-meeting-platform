import crypto from 'node:crypto';
import { GoogleGenAI } from '@google/genai';
import type {
  IMeetingActionItem,
  ITranscriptSegmentRecord,
  SummaryGenerationStatus,
  SummaryMode,
} from '../models/MeetingSummary.ts';

const MAX_SEGMENTS_PER_MEETING = 500;
// gemini-3.5-flash-lite responds in ~1.5-3s with structured JSON vs 170-270s on gemini-helium
const DEFAULT_SUMMARY_MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_AI_TIMEOUT_MS = 25_000;
const MAX_SINGLE_PASS_CHARS = 18_000;
const CHUNK_TARGET_CHARS = 14_000;
const MAX_CHUNKS = 8;

// Ephemeral in-memory transcript storage used ONLY when host disables transcript retention.
// Wiped automatically when the meeting ends/closes (after any meeting-end summary snapshot is taken).
const ephemeralSegmentsByMeeting = new Map<string, ITranscriptSegmentRecord[]>();

export function appendEphemeralSegment(
  meetingCode: string,
  segment: ITranscriptSegmentRecord,
): { duplicate: boolean; totalCount: number } {
  const code = meetingCode.trim().toLowerCase();
  const list = ephemeralSegmentsByMeeting.get(code) ?? [];
  if (list.some((item) => item.segmentId === segment.segmentId)) {
    return { duplicate: true, totalCount: list.length };
  }
  list.push(segment);
  while (list.length > MAX_SEGMENTS_PER_MEETING) {
    list.shift();
  }
  ephemeralSegmentsByMeeting.set(code, list);
  return { duplicate: false, totalCount: list.length };
}

export function getEphemeralSegments(meetingCode: string): ITranscriptSegmentRecord[] {
  const code = meetingCode.trim().toLowerCase();
  return [...(ephemeralSegmentsByMeeting.get(code) ?? [])];
}

export function clearEphemeralTranscript(meetingCode: string): void {
  const code = meetingCode.trim().toLowerCase();
  ephemeralSegmentsByMeeting.delete(code);
}

export function isGeminiConfigured(): boolean {
  return Boolean(process.env.GEMINI_API_KEY?.trim());
}

export function getConfiguredSummaryModel(): string {
  return process.env.GEMINI_SUMMARY_MODEL?.trim() || DEFAULT_SUMMARY_MODEL;
}

export function getSummaryAiTimeoutMs(): number {
  const raw = Number(process.env.SUMMARY_AI_TIMEOUT_MS ?? DEFAULT_AI_TIMEOUT_MS);
  if (!Number.isFinite(raw)) return DEFAULT_AI_TIMEOUT_MS;
  return Math.min(Math.max(Math.trunc(raw), 5_000), 120_000);
}

export type SummaryFailureCode =
  | 'ai_not_configured'
  | 'ai_timeout'
  | 'ai_rate_limited'
  | 'ai_auth_error'
  | 'ai_invalid_response'
  | 'ai_network_error'
  | 'ai_provider_error'
  | null;

export interface GeneratedMeetingSummaryOutput {
  status: Extract<SummaryGenerationStatus, 'ready' | 'unavailable' | 'failed'>;
  summaryMode: SummaryMode;
  modelName: string | null;
  aiFallbackReason: string | null;
  failureCode: SummaryFailureCode;
  overview: string;
  topicsDiscussed: string[];
  importantPoints: string[];
  decisionsMade: string[];
  actionItems: IMeetingActionItem[];
  unresolvedQuestions: string[];
  conclusion: string;
  errorMessage: string | null;
  transcriptLengthChars: number;
}

/**
 * Chronologically order transcript segments belonging to a single meeting.
 * Deduplicates by segmentId and skips blank text segments.
 */
export function sortAndCombineTranscriptSegments(
  segments: ITranscriptSegmentRecord[],
): {
  orderedSegments: ITranscriptSegmentRecord[];
  combinedText: string;
  totalChars: number;
} {
  const seen = new Set<string>();
  const valid: Array<{ seg: ITranscriptSegmentRecord; origIdx: number; tsMs: number }> = [];
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!seg || typeof seg.text !== 'string') continue;
    const text = seg.text.trim();
    if (!text) continue;
    const idKey = seg.segmentId || `idx-${i}`;
    if (seen.has(idKey)) continue;
    seen.add(idKey);
    const parsedTs = Date.parse(seg.timestampIso || '');
    valid.push({
      seg: { ...seg, text },
      origIdx: i,
      tsMs: Number.isNaN(parsedTs) ? Number.MAX_SAFE_INTEGER : parsedTs,
    });
  }

  valid.sort((a, b) => (a.tsMs !== b.tsMs ? a.tsMs - b.tsMs : a.origIdx - b.origIdx));
  const orderedSegments = valid.map((v) => v.seg);
  const lines = orderedSegments.map((seg) => {
    const timePart = seg.timestampIso ? seg.timestampIso.slice(11, 19) : '00:00:00';
    return `[${timePart} UTC] ${seg.speakerDisplayName} (@${seg.speakerUsername}): ${seg.text}`;
  });
  const combinedText = lines.join('\n');
  return {
    orderedSegments,
    combinedText,
    totalChars: combinedText.length,
  };
}

function splitTranscriptIntoChunks(lines: string[], targetChars = CHUNK_TARGET_CHARS): string[] {
  const chunks: string[] = [];
  let current: string[] = [];
  let currentLen = 0;

  for (const line of lines) {
    const added = line.length + 1;
    if (current.length > 0 && currentLen + added > targetChars) {
      chunks.push(current.join('\n'));
      current = [];
      currentLen = 0;
    }
    current.push(line);
    currentLen += added;
  }
  if (current.length > 0) {
    chunks.push(current.join('\n'));
  }

  if (chunks.length <= MAX_CHUNKS) {
    return chunks;
  }
  // Preserve opening context and most recent discussion chunks when a meeting is exceptionally long
  return [chunks[0], ...chunks.slice(-(MAX_CHUNKS - 1))];
}

function cleanStringList(raw: unknown, maxItems = 12, maxLen = 400): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().replace(/\s+/g, ' ').slice(0, maxLen);
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeOptionalField(raw: unknown, maxLen = 120): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\s+/g, ' ').slice(0, maxLen);
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (
    lower === 'null' ||
    lower === 'none' ||
    lower === 'n/a' ||
    lower === 'unassigned' ||
    lower === 'not mentioned' ||
    lower === 'no deadline' ||
    lower === 'no deadline mentioned' ||
    lower === 'unknown'
  ) {
    return null;
  }
  return trimmed;
}

function mergePriorActionStatuses(
  items: IMeetingActionItem[],
  previousItems: IMeetingActionItem[],
): IMeetingActionItem[] {
  if (previousItems.length === 0) return items;
  const prevByDesc = new Map<string, IMeetingActionItem>();
  for (const prev of previousItems) {
    prevByDesc.set(prev.description.trim().toLowerCase(), prev);
  }
  return items.map((item) => {
    const prev = prevByDesc.get(item.description.trim().toLowerCase());
    if (!prev) return item;
    return {
      ...item,
      id: prev.id,
      status: prev.status,
      createdAt: prev.createdAt ? new Date(prev.createdAt) : item.createdAt,
      updatedAt: prev.updatedAt ? new Date(prev.updatedAt) : item.updatedAt,
    };
  });
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'have', 'from', 'they', 'will', 'would', 'about',
  'there', 'their', 'what', 'when', 'where', 'which', 'your', 'just', 'like', 'into', 'also',
  'some', 'then', 'than', 'them', 'been', 'were', 'being', 'could', 'should', 'because', 'very',
  'more', 'most', 'only', 'make', 'made', 'going', 'need', 'needs', 'want', 'think', 'know',
  'yeah', 'okay', 'sure', 'right', 'well', 'hello', 'guys', 'everyone', 'team', 'meeting',
  'today', 'lets', 'let', 'can', 'are', 'you', 'our', 'not', 'but', 'all', 'one', 'two',
]);

function extractExplicitDeadline(text: string): string | null {
  const patterns = [
    /\bby\s+(?:tomorrow|today|tonight|eod|end of (?:day|week)|next\s+(?:week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?|\d{4}-\d{2}-\d{2})\b/i,
    /\bbefore\s+(?:tomorrow|next\s+week|monday|tuesday|wednesday|thursday|friday|the\s+release|launch)\b/i,
    /\bon\s+(?:monday|tuesday|wednesday|thursday|friday|\d{4}-\d{2}-\d{2})\b/i,
    /\bdue\s+(?:tomorrow|today|next\s+week|monday|tuesday|wednesday|thursday|friday|\d{4}-\d{2}-\d{2})\b/i,
  ];
  for (const re of patterns) {
    const match = text.match(re);
    if (match?.[0]) {
      return match[0].trim();
    }
  }
  return null;
}

function extractExplicitAssignee(
  sentence: string,
  speakerUsername: string,
  speakerDisplayName: string,
  knownParticipants: Array<{ username: string; displayName: string }>,
): string | null {
  const mentionMatch = sentence.match(/@([a-z0-9_.-]{2,32})/i);
  if (mentionMatch?.[1]) {
    return `@${mentionMatch[1].toLowerCase()}`;
  }

  const lowerSentence = sentence.toLowerCase();
  for (const p of knownParticipants) {
    const firstWord = p.displayName.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
    if (
      (p.username &&
        new RegExp(`\\b${p.username}\\b(?=\\s+(?:will|should|needs?\\s+to|to\\s+))`, 'i').test(
          lowerSentence,
        )) ||
      (firstWord.length >= 2 &&
        new RegExp(`\\b${firstWord}\\b(?=\\s+(?:will|should|needs?\\s+to|to\\s+))`, 'i').test(
          lowerSentence,
        ))
    ) {
      return p.displayName;
    }
  }

  if (/\b(?:i\s+will|i'll|i\s+am\s+going\s+to|i\s+need\s+to|i\s+can)\b/i.test(sentence)) {
    return `${speakerDisplayName} (@${speakerUsername})`;
  }

  return null;
}

/**
 * Deterministic extractive helper (kept for explicit offline/unit testing only;
 * live summary generation does NOT silently substitute this for real AI errors).
 */
export function generateExtractiveSummary(params: {
  meetingTitle: string;
  segments: ITranscriptSegmentRecord[];
  previousActionItems?: IMeetingActionItem[];
  aiFallbackReason?: string | null;
}): GeneratedMeetingSummaryOutput {
  const { meetingTitle, segments, previousActionItems = [], aiFallbackReason = null } = params;
  const { orderedSegments, totalChars } = sortAndCombineTranscriptSegments(segments);

  if (orderedSegments.length === 0) {
    return {
      status: 'unavailable',
      summaryMode: 'none',
      modelName: null,
      aiFallbackReason,
      failureCode: null,
      overview: '',
      topicsDiscussed: [],
      importantPoints: [],
      decisionsMade: [],
      actionItems: [],
      unresolvedQuestions: [],
      conclusion: '',
      errorMessage:
        'No intelligible spoken transcript segments were recorded for this meeting yet.',
      transcriptLengthChars: 0,
    };
  }

  const participantsMap = new Map<string, { username: string; displayName: string }>();
  for (const seg of orderedSegments) {
    if (!participantsMap.has(seg.speakerUsername)) {
      participantsMap.set(seg.speakerUsername, {
        username: seg.speakerUsername,
        displayName: seg.speakerDisplayName,
      });
    }
  }
  const knownParticipants = Array.from(participantsMap.values());
  const speakerSummaryList = knownParticipants
    .map((p) => `${p.displayName} (@${p.username})`)
    .join(', ');

  const sentenceRecords: Array<{
    sentence: string;
    speakerUsername: string;
    speakerDisplayName: string;
  }> = [];
  for (const seg of orderedSegments) {
    const parts = seg.text
      .split(/(?<=[.!?])\s+|\n+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 6);
    if (parts.length === 0 && seg.text.trim().length > 0) {
      sentenceRecords.push({
        sentence: seg.text.trim(),
        speakerUsername: seg.speakerUsername,
        speakerDisplayName: seg.speakerDisplayName,
      });
    } else {
      for (const part of parts) {
        sentenceRecords.push({
          sentence: part,
          speakerUsername: seg.speakerUsername,
          speakerDisplayName: seg.speakerDisplayName,
        });
      }
    }
  }

  const freq = new Map<string, number>();
  for (const rec of sentenceRecords) {
    const tokens = rec.sentence.toLowerCase().match(/[a-z][a-z0-9-]{2,24}/g) ?? [];
    for (const tok of tokens) {
      if (STOPWORDS.has(tok)) continue;
      freq.set(tok, (freq.get(tok) ?? 0) + 1);
    }
  }

  const topKeywords = Array.from(freq.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([word]) => word);

  const scoredSentences = sentenceRecords.map((rec, idx) => {
    const tokens = rec.sentence.toLowerCase().match(/[a-z][a-z0-9-]{2,24}/g) ?? [];
    let score = 0;
    for (const tok of tokens) {
      score += freq.get(tok) ?? 0;
    }
    const normalizedScore = tokens.length > 0 ? score / Math.sqrt(tokens.length) : 0;
    return { ...rec, idx, score: normalizedScore };
  });

  const decisionRegex =
    /\b(?:decided|agreed|approved|confirmed|finalized|settled on|we will use|we're going with|let's go with|conclusion is)\b/i;
  const actionRegex =
    /\b(?:action item|follow up|follow-up|todo|i'll|i will|we need to|needs to|need to|will (?:send|prepare|update|fix|deploy|schedule|share|review|verify|check|handle|complete)|assigned to|please\s+(?:@[a-z0-9_.-]+\s+)?(?:send|update|prepare|verify|review|check|share|fix)|make sure to)\b/i;
  const questionRegex =
    /(?:\?\s*$|\b(?:open question|still unclear|need to clarify|not sure whether|should we|how should we|who will)\b)/i;

  const decisionsMade = cleanStringList(
    sentenceRecords
      .filter((r) => decisionRegex.test(r.sentence))
      .map((r) => `${r.speakerDisplayName}: ${r.sentence}`),
    6,
  );

  const actionItemsRaw: IMeetingActionItem[] = [];
  const seenActionDesc = new Set<string>();
  for (const rec of sentenceRecords) {
    if (!actionRegex.test(rec.sentence)) continue;
    const cleanedDesc = rec.sentence.replace(/\s+/g, ' ').trim().slice(0, 400);
    const key = cleanedDesc.toLowerCase();
    if (seenActionDesc.has(key)) continue;
    seenActionDesc.add(key);
    const now = new Date();
    actionItemsRaw.push({
      id: `act-${crypto.createHash('sha1').update(key).digest('hex').slice(0, 12)}`,
      description: cleanedDesc,
      assignedTo: extractExplicitAssignee(
        rec.sentence,
        rec.speakerUsername,
        rec.speakerDisplayName,
        knownParticipants,
      ),
      dueDate: extractExplicitDeadline(rec.sentence),
      status: 'pending',
      createdAt: now,
      updatedAt: now,
    });
    if (actionItemsRaw.length >= 10) break;
  }
  const actionItems = mergePriorActionStatuses(actionItemsRaw, previousActionItems);

  const unresolvedQuestions = cleanStringList(
    sentenceRecords
      .filter((r) => questionRegex.test(r.sentence))
      .map((r) => `${r.speakerDisplayName}: ${r.sentence}`),
    6,
  );

  const importantPoints = cleanStringList(
    [...scoredSentences]
      .sort((a, b) => b.score - a.score)
      .slice(0, 5)
      .sort((a, b) => a.idx - b.idx)
      .map((r) => `${r.speakerDisplayName}: ${r.sentence}`),
    5,
  );

  const topicsDiscussed =
    topKeywords.length > 0
      ? topKeywords.map((kw) => {
          const matching = sentenceRecords.find((r) =>
            new RegExp(`\\b${kw}\\b`, 'i').test(r.sentence),
          );
          const formattedKw = kw.charAt(0).toUpperCase() + kw.slice(1);
          return matching
            ? `${formattedKw} — ${matching.sentence.slice(0, 160)}`
            : formattedKw;
        })
      : importantPoints.slice(0, 3);

  const firstTs = orderedSegments[0]?.timestampIso?.slice(11, 19) ?? '';
  const lastTs = orderedSegments[orderedSegments.length - 1]?.timestampIso?.slice(11, 19) ?? '';
  const timeSpanNote = firstTs && lastTs ? ` between ${firstTs} and ${lastTs} UTC` : '';

  const overview =
    `Extractive summary for "${meetingTitle}" based on ${orderedSegments.length} transcribed speech ` +
    `${orderedSegments.length === 1 ? 'segment' : 'segments'} recorded${timeSpanNote} from ` +
    `${knownParticipants.length} ${knownParticipants.length === 1 ? 'speaker' : 'speakers'} (${speakerSummaryList}).` +
    (topKeywords.length > 0
      ? ` Primary discussion keywords: ${topKeywords.slice(0, 4).join(', ')}.`
      : '');

  const lastSegment = orderedSegments[orderedSegments.length - 1];
  const conclusion =
    `Captured ${decisionsMade.length} explicit ${decisionsMade.length === 1 ? 'decision' : 'decisions'}, ` +
    `${actionItems.length} ${actionItems.length === 1 ? 'action item' : 'action items'}, and ` +
    `${unresolvedQuestions.length} unresolved ${unresolvedQuestions.length === 1 ? 'question' : 'questions'}. ` +
    `Final recorded remark (${lastSegment.speakerDisplayName}): "${lastSegment.text.slice(0, 200)}"`;

  return {
    status: 'ready',
    summaryMode: 'extractive_fallback',
    modelName: null,
    aiFallbackReason,
    failureCode: null,
    overview,
    topicsDiscussed,
    importantPoints,
    decisionsMade,
    actionItems,
    unresolvedQuestions,
    conclusion,
    errorMessage: null,
    transcriptLengthChars: totalChars,
  };
}

export function validateAndNormalizeAiSummary(params: {
  rawText: string;
  meetingTitle: string;
  segmentCount: number;
  modelName: string;
  previousActionItems?: IMeetingActionItem[];
  transcriptLengthChars?: number;
}): GeneratedMeetingSummaryOutput {
  const {
    rawText,
    modelName,
    previousActionItems = [],
    transcriptLengthChars = 0,
  } = params;
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error('AI provider returned an empty response.');
  }

  const strippedJson = trimmed
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const parsedUnknown: unknown = JSON.parse(strippedJson);
  if (!parsedUnknown || typeof parsedUnknown !== 'object' || Array.isArray(parsedUnknown)) {
    throw new Error('AI provider returned a malformed JSON structure (expected object).');
  }

  const parsed = parsedUnknown as Record<string, unknown>;
  if (typeof parsed.overview !== 'string' || parsed.overview.trim().length < 5) {
    throw new Error('AI provider response is missing a valid meeting overview.');
  }

  const overview = parsed.overview.trim().slice(0, 2000);
  const conclusion =
    typeof parsed.conclusion === 'string' && parsed.conclusion.trim().length > 0
      ? parsed.conclusion.trim().slice(0, 1500)
      : 'Meeting discussion concluded based on the recorded transcript.';

  const arrayFields = [
    'topicsDiscussed',
    'importantPoints',
    'decisionsMade',
    'unresolvedQuestions',
  ] as const;
  for (const field of arrayFields) {
    if (parsed[field] !== undefined && !Array.isArray(parsed[field])) {
      throw new Error(`AI provider response field "${field}" must be an array.`);
    }
  }

  if (parsed.actionItems !== undefined && !Array.isArray(parsed.actionItems)) {
    throw new Error('AI provider response field "actionItems" must be an array.');
  }

  const parsedActionItems: IMeetingActionItem[] = [];
  const seenDesc = new Set<string>();
  const now = new Date();
  if (Array.isArray(parsed.actionItems)) {
    for (const rawItem of parsed.actionItems) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
      const item = rawItem as Record<string, unknown>;
      if (typeof item.description !== 'string' || !item.description.trim()) continue;
      const description = item.description.trim().replace(/\s+/g, ' ').slice(0, 480);
      const key = description.toLowerCase();
      if (seenDesc.has(key)) continue;
      seenDesc.add(key);
      parsedActionItems.push({
        id: `act-${crypto.createHash('sha1').update(key).digest('hex').slice(0, 12)}`,
        description,
        assignedTo: normalizeOptionalField(item.assignedTo, 120),
        dueDate: normalizeOptionalField(item.dueDate, 120),
        status: 'pending',
        createdAt: now,
        updatedAt: now,
      });
      if (parsedActionItems.length >= 15) break;
    }
  }

  return {
    status: 'ready',
    summaryMode: 'ai_gemini',
    modelName,
    aiFallbackReason: null,
    failureCode: null,
    overview,
    topicsDiscussed: cleanStringList(parsed.topicsDiscussed, 10),
    importantPoints: cleanStringList(parsed.importantPoints, 10),
    decisionsMade: cleanStringList(parsed.decisionsMade, 10),
    actionItems: mergePriorActionStatuses(parsedActionItems, previousActionItems),
    unresolvedQuestions: cleanStringList(parsed.unresolvedQuestions, 10),
    conclusion,
    errorMessage: null,
    transcriptLengthChars,
  };
}

function classifyAiError(err: unknown): {
  code: Exclude<SummaryFailureCode, null>;
  transient: boolean;
  userMessage: string;
  diagnosticMessage: string;
} {
  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();

  if (lower.includes('summary_ai_timeout') || lower.includes('timeout') || lower.includes('aborted')) {
    return {
      code: 'ai_timeout',
      transient: true,
      userMessage:
        'AI summary generation timed out waiting for the Gemini API. Please retry in a moment.',
      diagnosticMessage: raw.slice(0, 180),
    };
  }
  if (lower.includes('429') || lower.includes('resource_exhausted') || lower.includes('rate limit')) {
    return {
      code: 'ai_rate_limited',
      transient: true,
      userMessage:
        'Gemini API rate limit or quota was reached. Wait briefly and click Retry.',
      diagnosticMessage: raw.slice(0, 180),
    };
  }
  if (
    lower.includes('api_key_invalid') ||
    lower.includes('permission_denied') ||
    lower.includes('401') ||
    lower.includes('403')
  ) {
    return {
      code: 'ai_auth_error',
      transient: false,
      userMessage:
        'Gemini API rejected the configured server credentials. Verify GEMINI_API_KEY in server configuration.',
      diagnosticMessage: raw.slice(0, 180),
    };
  }
  if (
    err instanceof SyntaxError ||
    lower.includes('malformed json') ||
    lower.includes('missing a valid meeting overview') ||
    lower.includes('empty response') ||
    lower.includes('must be an array')
  ) {
    return {
      code: 'ai_invalid_response',
      transient: false,
      userMessage:
        'AI provider returned an invalid or incomplete summary structure. Please click Retry.',
      diagnosticMessage: raw.slice(0, 180),
    };
  }
  if (
    lower.includes('econnreset') ||
    lower.includes('enotfound') ||
    lower.includes('fetch failed') ||
    lower.includes('network')
  ) {
    return {
      code: 'ai_network_error',
      transient: true,
      userMessage:
        'Network error reaching the Gemini AI provider. Please verify connectivity and retry.',
      diagnosticMessage: raw.slice(0, 180),
    };
  }
  const transient =
    lower.includes('500') || lower.includes('502') || lower.includes('503') || lower.includes('504');
  return {
    code: 'ai_provider_error',
    transient,
    userMessage: `AI summary generation failed: ${raw.slice(0, 160) || 'upstream provider error'}.`,
    diagnosticMessage: raw.slice(0, 180),
  };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`summary_ai_timeout after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const SUMMARY_JSON_SCHEMA = {
  type: 'object' as const,
  properties: {
    overview: {
      type: 'string' as const,
      description: 'Concise 2-4 sentence factual overview of what occurred in the meeting.',
    },
    topicsDiscussed: {
      type: 'array' as const,
      items: { type: 'string' as const },
      description: 'Main topics discussed in chronological or logical order.',
    },
    importantPoints: {
      type: 'array' as const,
      items: { type: 'string' as const },
      description: 'Important discussion points, observations, or arguments raised.',
    },
    decisionsMade: {
      type: 'array' as const,
      items: { type: 'string' as const },
      description: 'Concrete decisions explicitly agreed upon (empty array if none).',
    },
    actionItems: {
      type: 'array' as const,
      items: {
        type: 'object' as const,
        properties: {
          description: {
            type: 'string' as const,
            description: 'Clear description of the follow-up task.',
          },
          assignedTo: {
            type: ['string', 'null'] as const,
            description:
              'Assignee name/@username ONLY if explicitly stated in transcript, otherwise null.',
          },
          dueDate: {
            type: ['string', 'null'] as const,
            description:
              'Deadline/date ONLY if explicitly mentioned in transcript, otherwise null.',
          },
        },
        required: ['description', 'assignedTo', 'dueDate'],
      },
    },
    unresolvedQuestions: {
      type: 'array' as const,
      items: { type: 'string' as const },
      description: 'Open questions or unresolved blockers raised (empty array if none).',
    },
    conclusion: {
      type: 'string' as const,
      description: 'Short closing summary wrapping up meeting state and next steps.',
    },
  },
  required: [
    'overview',
    'topicsDiscussed',
    'importantPoints',
    'decisionsMade',
    'actionItems',
    'unresolvedQuestions',
    'conclusion',
  ],
};

const SUMMARY_SYSTEM_INSTRUCTION =
  'You are SYNORA Meeting Summarizer. Produce an accurate, factual JSON summary grounded strictly in the provided meeting transcript. ' +
  'CRITICAL RULES: ' +
  '1. Never invent facts, topics, decisions, participants, names, tasks, or deadlines not explicitly supported by the transcript. ' +
  '2. For actionItems, set assignedTo to null unless a specific person or speaker explicitly volunteered or was explicitly assigned in the transcript. ' +
  '3. For actionItems, set dueDate to null unless a specific deadline/date was explicitly spoken in the transcript. ' +
  '4. If there are no explicit decisions, unresolved questions, or action items, return empty arrays [].';

async function invokeSummaryInteraction(params: {
  ai: GoogleGenAI;
  modelName: string;
  systemInstruction: string;
  promptInput: string;
  timeoutMs: number;
  structuredJson: boolean;
}): Promise<string> {
  const { ai, modelName, systemInstruction, promptInput, timeoutMs, structuredJson } = params;
  const generationConfig =
    modelName === 'gemini-3.5-flash-lite' || modelName === 'gemini-helium'
      ? { thinking_level: 'minimal' as const }
      : { thinking_level: 'low' as const };

  let lastError: unknown = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const interaction = await withTimeout(
        ai.interactions.create({
          model: modelName,
          store: false,
          generation_config: generationConfig,
          system_instruction: systemInstruction,
          input: promptInput,
          ...(structuredJson
            ? {
                response_format: {
                  type: 'text' as const,
                  mime_type: 'application/json' as const,
                  schema: SUMMARY_JSON_SCHEMA,
                },
              }
            : {}),
        }),
        timeoutMs,
      );
      return interaction.output_text ?? '';
    } catch (err) {
      lastError = err;
      const classified = classifyAiError(err);
      if (attempt < 2 && classified.transient && classified.code !== 'ai_timeout') {
        await new Promise((resolve) => setTimeout(resolve, 650));
        continue;
      }
      throw err;
    }
  }
  throw lastError ?? new Error('AI summarization failed.');
}

export async function generateMeetingSummaryFromTranscript(params: {
  meetingTitle: string;
  meetingCode?: string;
  segments: ITranscriptSegmentRecord[];
  previousActionItems?: IMeetingActionItem[];
}): Promise<GeneratedMeetingSummaryOutput> {
  const { meetingTitle, meetingCode = 'unknown', segments, previousActionItems = [] } = params;
  const { orderedSegments, combinedText, totalChars } = sortAndCombineTranscriptSegments(segments);

  if (orderedSegments.length === 0) {
    return {
      status: 'unavailable',
      summaryMode: 'none',
      modelName: null,
      aiFallbackReason: null,
      failureCode: null,
      overview: '',
      topicsDiscussed: [],
      importantPoints: [],
      decisionsMade: [],
      actionItems: [],
      unresolvedQuestions: [],
      conclusion: '',
      errorMessage:
        'No intelligible spoken transcript segments are available yet. Enable live transcription with participant consent during speech to generate a summary.',
      transcriptLengthChars: 0,
    };
  }

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    console.warn(
      `[SYNORA Summary] Missing GEMINI_API_KEY for meeting=${meetingCode} segments=${orderedSegments.length} chars=${totalChars}`,
    );
    return {
      status: 'failed',
      summaryMode: 'none',
      modelName: null,
      aiFallbackReason: null,
      failureCode: 'ai_not_configured',
      overview: '',
      topicsDiscussed: [],
      importantPoints: [],
      decisionsMade: [],
      actionItems: [],
      unresolvedQuestions: [],
      conclusion: '',
      errorMessage:
        'GEMINI_API_KEY is not configured in the server environment. Configure GEMINI_API_KEY in server secrets and retry summary generation.',
      transcriptLengthChars: totalChars,
    };
  }

  const modelName = getConfiguredSummaryModel();
  const timeoutMs = getSummaryAiTimeoutMs();
  const startedAtMs = Date.now();
  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });

  try {
    let promptInput: string;
    let systemInstruction = SUMMARY_SYSTEM_INSTRUCTION;

    if (totalChars <= MAX_SINGLE_PASS_CHARS) {
      promptInput =
        `Meeting Title: ${meetingTitle}\n\n` +
        `Transcript (${orderedSegments.length} segments, chronological):\n${combinedText}\n\n` +
        'Generate the structured meeting summary JSON.';
    } else {
      // Safe chunking (map-reduce) for long transcripts so context stays well bounded
      const lines = combinedText.split('\n');
      const chunks = splitTranscriptIntoChunks(lines, CHUNK_TARGET_CHARS);
      const chunkNotes: string[] = [];
      for (let i = 0; i < chunks.length; i += 1) {
        const note = await invokeSummaryInteraction({
          ai,
          modelName,
          timeoutMs,
          structuredJson: false,
          systemInstruction:
            'Extract concise factual bullet notes (topics, key points, explicit decisions, explicit action items with named assignee/deadline ONLY if spoken, and open questions) strictly grounded in this transcript excerpt. Never invent details.',
          promptInput:
            `Meeting Title: ${meetingTitle}\n` +
            `Part ${i + 1} of ${chunks.length}:\n${chunks[i]}`,
        });
        if (note.trim()) {
          chunkNotes.push(`Part ${i + 1}:\n${note.trim()}`);
        }
      }
      if (chunkNotes.length === 0) {
        throw new Error('AI provider returned empty notes while summarizing transcript chunks.');
      }
      systemInstruction = SUMMARY_SYSTEM_INSTRUCTION;
      promptInput =
        `Meeting Title: ${meetingTitle}\n\n` +
        `Consolidated factual notes from ${orderedSegments.length} chronological transcript segments (${chunks.length} parts):\n` +
        `${chunkNotes.join('\n\n')}\n\n` +
        'Generate the final structured meeting summary JSON.';
    }

    const rawOutput = await invokeSummaryInteraction({
      ai,
      modelName,
      timeoutMs,
      structuredJson: true,
      systemInstruction,
      promptInput,
    });

    const normalized = validateAndNormalizeAiSummary({
      rawText: rawOutput,
      meetingTitle,
      segmentCount: orderedSegments.length,
      modelName,
      previousActionItems,
      transcriptLengthChars: totalChars,
    });

    console.info(
      `[SYNORA Summary] Generated meeting=${meetingCode} model=${modelName} segments=${orderedSegments.length} chars=${totalChars} latencyMs=${Date.now() - startedAtMs} status=ready`,
    );
    return normalized;
  } catch (err) {
    const classified = classifyAiError(err);
    console.error(
      `[SYNORA Summary] Failed meeting=${meetingCode} model=${modelName} segments=${orderedSegments.length} chars=${totalChars} latencyMs=${Date.now() - startedAtMs} code=${classified.code} detail=${classified.diagnosticMessage}`,
    );
    return {
      status: 'failed',
      summaryMode: 'none',
      modelName,
      aiFallbackReason: null,
      failureCode: classified.code,
      overview: '',
      topicsDiscussed: [],
      importantPoints: [],
      decisionsMade: [],
      actionItems: [],
      unresolvedQuestions: [],
      conclusion: '',
      errorMessage: classified.userMessage,
      transcriptLengthChars: totalChars,
    };
  }
}
