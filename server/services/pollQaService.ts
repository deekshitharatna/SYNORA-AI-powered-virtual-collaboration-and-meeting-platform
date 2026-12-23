import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import type {
  CreatePollInput,
  MeetingPollQaReport,
  PollOptionView,
  PollResultsVisibility,
  PollView,
  QuestionStatus,
  QuestionView,
} from '../../shared/pollQaTypes.ts';
import type { IMeeting } from '../models/Meeting.ts';
import { MeetingPollModel, type IMeetingPoll } from '../models/MeetingPoll.ts';
import { MeetingQuestionModel, type IMeetingQuestion } from '../models/MeetingQuestion.ts';
import { recordParticipationAnalyticsEvent } from './attendanceService.ts';
import { recordInteractionEvent } from './engagementStore.ts';

const pollQaRateBuckets = new Map<string, number[]>();

export function checkPollQaRateLimit(
  bucketKey: string,
  windowMs: number,
  maxCount: number,
): boolean {
  const now = Date.now();
  const existing = pollQaRateBuckets.get(bucketKey) ?? [];
  const recent = existing.filter((ts) => now - ts < windowMs);
  if (recent.length >= maxCount) {
    pollQaRateBuckets.set(bucketKey, recent);
    return false;
  }
  recent.push(now);
  pollQaRateBuckets.set(bucketKey, recent);
  return true;
}

const MAX_POLL_TITLE_LEN = 200;
const MAX_POLL_DESC_LEN = 500;
const MAX_OPTION_LEN = 160;
const MIN_POLL_OPTIONS = 2;
const MAX_POLL_OPTIONS = 10;
const MAX_QUESTION_LEN = 500;
const MAX_ANSWER_LEN = 800;

export interface PollQaViewerContext {
  userId: string;
  username: string;
  role: 'host' | 'participant';
}

export interface PollQaSocketBridge {
  getRoomSocketUsers: (
    meetingCode: string,
  ) => Array<{ socketId: string; userId: string; username: string; role: 'host' | 'participant' }>;
  emitToSocket: (socketId: string, event: string, payload: unknown) => void;
  emitToMeetingHostAndUser: (
    meetingCode: string,
    hostUsername: string,
    authorUsername: string,
    event: string,
    payload: unknown,
  ) => void;
  notifyHostEngagementUpdated: (meetingCode: string, reason: string) => void;
  notifyHostAttendanceUpdated: (meetingCode: string, reason: string) => void;
}

let socketBridge: PollQaSocketBridge | null = null;
const pollExpiryTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function registerPollQaSocketBridge(bridge: PollQaSocketBridge): void {
  socketBridge = bridge;
}

function normalizeCode(meetingCode: string): string {
  return String(meetingCode || '').trim().toLowerCase();
}

export function cleanPlainText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function computeMeetingEligibleVotersCount(meeting: IMeeting, activeRoomUsersCount = 0): number {
  const uniqueUsers = new Set<string>();
  uniqueUsers.add(meeting.hostUsername.toLowerCase());
  for (const inv of meeting.invitedParticipants ?? []) {
    if (inv.inviteStatus === 'accepted' || inv.joinedAt) {
      uniqueUsers.add(inv.username.toLowerCase());
    }
  }
  return Math.max(uniqueUsers.size, activeRoomUsersCount, 1);
}

export function computeOptionPercentages(counts: number[], denominator: number): number[] {
  if (denominator <= 0) return counts.map(() => 0);
  return counts.map((count) => Math.round((Math.max(0, count) / denominator) * 1000) / 10);
}

export function serializePollForViewer(
  poll: IMeetingPoll,
  viewer: PollQaViewerContext,
  eligibleCount: number,
): PollView {
  const myVote = poll.votes.find((v) => v.userId === viewer.userId);
  const mySelectedOptionIds = myVote ? [...myVote.optionIds] : [];
  const hasVoted = mySelectedOptionIds.length > 0;

  const totalVotersCount = poll.votes.length;
  const totalSelections = poll.votes.reduce((acc, v) => acc + v.optionIds.length, 0);
  const effectiveEligible = Math.max(eligibleCount, poll.eligibleVotersSnapshot || 0, totalVotersCount, 1);
  const participationRate = Math.min(
    100,
    Math.round((totalVotersCount / effectiveEligible) * 1000) / 10,
  );

  const resultsVisibleToViewer =
    viewer.role === 'host' || poll.resultsVisibility === 'live' || poll.status === 'closed';

  const countsByOption = new Map<string, number>();
  const votersByOption = new Map<string, Array<{ userId: string; username: string; displayName: string }>>();
  for (const opt of poll.options) {
    countsByOption.set(opt.optionId, 0);
    votersByOption.set(opt.optionId, []);
  }
  for (const vote of poll.votes) {
    for (const optId of vote.optionIds) {
      if (countsByOption.has(optId)) {
        countsByOption.set(optId, (countsByOption.get(optId) ?? 0) + 1);
        if (!poll.isAnonymous && resultsVisibleToViewer && viewer.role === 'host') {
          votersByOption.get(optId)?.push({
            userId: vote.userId,
            username: vote.username,
            displayName: vote.displayName,
          });
        }
      }
    }
  }

  const orderedCounts = poll.options.map((o) => countsByOption.get(o.optionId) ?? 0);
  const pctDenominator = poll.allowMultipleChoice ? Math.max(totalVotersCount, 0) : totalSelections;
  const orderedPercentages = computeOptionPercentages(orderedCounts, pctDenominator);

  const options: PollOptionView[] = poll.options.map((opt, idx) => ({
    optionId: opt.optionId,
    text: opt.text,
    voteCount: resultsVisibleToViewer ? orderedCounts[idx] : null,
    percentage: resultsVisibleToViewer ? orderedPercentages[idx] : null,
    ...(!poll.isAnonymous && resultsVisibleToViewer && viewer.role === 'host'
      ? { voters: votersByOption.get(opt.optionId) ?? [] }
      : {}),
  }));

  return {
    pollId: poll.pollId,
    meetingCode: poll.meetingCode,
    title: poll.title,
    description: poll.description || '',
    allowMultipleChoice: Boolean(poll.allowMultipleChoice),
    isAnonymous: Boolean(poll.isAnonymous),
    allowVoteChange: Boolean(poll.allowVoteChange),
    resultsVisibility: poll.resultsVisibility,
    durationSeconds: poll.durationSeconds ?? null,
    status: poll.status,
    createdByUsername: poll.createdByUsername,
    createdAt: new Date(poll.createdAt).toISOString(),
    startedAt: poll.startedAt ? new Date(poll.startedAt).toISOString() : null,
    pausedAt: poll.pausedAt ? new Date(poll.pausedAt).toISOString() : null,
    closesAt: poll.closesAt ? new Date(poll.closesAt).toISOString() : null,
    closedAt: poll.closedAt ? new Date(poll.closedAt).toISOString() : null,
    totalVotesSubmitted: resultsVisibleToViewer ? totalSelections : null,
    totalVotersCount,
    eligibleVotersCount: effectiveEligible,
    participationRate,
    resultsVisibleToViewer,
    hasVoted,
    mySelectedOptionIds,
    options,
  };
}

export function serializeQuestionForViewer(
  question: IMeetingQuestion,
  viewer: PollQaViewerContext,
): QuestionView | null {
  const isMine = question.authorUserId === viewer.userId;
  if (
    viewer.role !== 'host' &&
    !isMine &&
    (question.status === 'pending' || question.status === 'rejected')
  ) {
    return null;
  }

  return {
    questionId: question.questionId,
    meetingCode: question.meetingCode,
    text: question.text,
    isAnonymous: Boolean(question.isAnonymous),
    authorUsername: question.isAnonymous ? null : question.authorUsername,
    authorDisplayName: question.isAnonymous ? 'Anonymous Participant' : question.authorDisplayName,
    status: question.status,
    isPinned: Boolean(question.isPinned),
    upvoteCount: question.upvoterIds.length,
    hasUpvoted: question.upvoterIds.includes(viewer.userId),
    isMine,
    answerText: question.answerText ?? null,
    answeredByUsername: question.answeredByUsername ?? null,
    answeredAt: question.answeredAt ? new Date(question.answeredAt).toISOString() : null,
    moderatedByUsername: viewer.role === 'host' ? question.moderatedByUsername ?? null : null,
    moderationFlagged:
      viewer.role === 'host' || isMine ? Boolean(question.moderationFlagged) : false,
    moderationNote: viewer.role === 'host' || isMine ? question.moderationNote ?? null : null,
    createdAt: new Date(question.createdAt).toISOString(),
    updatedAt: new Date(question.updatedAt).toISOString(),
  };
}

export function validatePollDraftInput(raw: unknown):
  | {
      ok: true;
      data: {
        title: string;
        description: string;
        options: Array<{ optionId: string; text: string }>;
        allowMultipleChoice: boolean;
        isAnonymous: boolean;
        allowVoteChange: boolean;
        resultsVisibility: PollResultsVisibility;
        durationSeconds: number | null;
        launchImmediately: boolean;
      };
    }
  | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Poll payload must be a valid object.' };
  }
  const input = raw as Partial<CreatePollInput>;
  const title = cleanPlainText(input.title);
  if (title.length < 2 || title.length > MAX_POLL_TITLE_LEN) {
    return {
      ok: false,
      error: `Poll question must be between 2 and ${MAX_POLL_TITLE_LEN} characters.`,
    };
  }
  const description = cleanPlainText(input.description).slice(0, MAX_POLL_DESC_LEN);
  if (!Array.isArray(input.options)) {
    return { ok: false, error: 'Poll options must be provided as a list.' };
  }

  const normalizedOptions: Array<{ optionId: string; text: string }> = [];
  const seenLower = new Set<string>();
  for (const rawOpt of input.options) {
    const cleanOpt = cleanPlainText(rawOpt);
    if (!cleanOpt) {
      return { ok: false, error: 'Poll options cannot be empty.' };
    }
    if (cleanOpt.length > MAX_OPTION_LEN) {
      return {
        ok: false,
        error: `Each option must be ${MAX_OPTION_LEN} characters or fewer.`,
      };
    }
    const lower = cleanOpt.toLowerCase();
    if (seenLower.has(lower)) {
      return { ok: false, error: `Duplicate option "${cleanOpt}" is not allowed.` };
    }
    seenLower.add(lower);
    normalizedOptions.push({ optionId: randomUUID(), text: cleanOpt });
  }

  if (normalizedOptions.length < MIN_POLL_OPTIONS) {
    return { ok: false, error: 'At least 2 distinct poll options are required.' };
  }
  if (normalizedOptions.length > MAX_POLL_OPTIONS) {
    return { ok: false, error: `Maximum ${MAX_POLL_OPTIONS} options are allowed per poll.` };
  }

  let durationSeconds: number | null = null;
  if (input.durationSeconds !== null && input.durationSeconds !== undefined) {
    const parsed = Number(input.durationSeconds);
    if (!Number.isFinite(parsed) || parsed < 15 || parsed > 3600) {
      return { ok: false, error: 'Optional poll duration must be between 15 and 3600 seconds.' };
    }
    durationSeconds = Math.round(parsed);
  }

  const resultsVisibility: PollResultsVisibility =
    input.resultsVisibility === 'after_close' ? 'after_close' : 'live';

  return {
    ok: true,
    data: {
      title,
      description,
      options: normalizedOptions,
      allowMultipleChoice: Boolean(input.allowMultipleChoice),
      isAnonymous: input.isAnonymous !== false,
      allowVoteChange: Boolean(input.allowVoteChange),
      resultsVisibility,
      durationSeconds,
      launchImmediately: Boolean(input.launchImmediately),
    },
  };
}

export function clearPollExpiryTimer(pollId: string): void {
  const existing = pollExpiryTimers.get(pollId);
  if (existing) {
    clearTimeout(existing);
    pollExpiryTimers.delete(pollId);
  }
}

export function broadcastPollEventPersonalized(
  meeting: IMeeting,
  poll: IMeetingPoll,
  eventName:
    | 'poll:created'
    | 'poll:started'
    | 'poll:paused'
    | 'poll:reopened'
    | 'poll:closed'
    | 'poll:vote-submitted'
    | 'poll:vote-updated'
    | 'poll:results-updated',
): void {
  if (!socketBridge) return;
  const code = normalizeCode(meeting.meetingCode);
  const recipients = socketBridge.getRoomSocketUsers(code);
  const eligible = computeMeetingEligibleVotersCount(meeting, recipients.length);

  for (const recipient of recipients) {
    const view = serializePollForViewer(
      poll,
      { userId: recipient.userId, username: recipient.username, role: recipient.role },
      eligible,
    );
    socketBridge.emitToSocket(recipient.socketId, eventName, {
      meetingCode: code,
      poll: view,
    });
  }
}

export function broadcastPollDeleted(meetingCode: string, pollId: string): void {
  if (!socketBridge) return;
  const code = normalizeCode(meetingCode);
  for (const recipient of socketBridge.getRoomSocketUsers(code)) {
    socketBridge.emitToSocket(recipient.socketId, 'poll:deleted', {
      meetingCode: code,
      pollId,
    });
  }
}

export function broadcastQuestionEventPersonalized(
  meeting: IMeeting,
  question: IMeetingQuestion,
  eventName:
    | 'qa:question-submitted'
    | 'qa:question-updated'
    | 'qa:question-approved'
    | 'qa:question-rejected'
    | 'qa:question-pinned'
    | 'qa:question-answered'
    | 'qa:question-upvoted',
): void {
  if (!socketBridge) return;
  const code = normalizeCode(meeting.meetingCode);
  const recipients = socketBridge.getRoomSocketUsers(code);

  for (const recipient of recipients) {
    const view = serializeQuestionForViewer(question, {
      userId: recipient.userId,
      username: recipient.username,
      role: recipient.role,
    });
    if (view) {
      socketBridge.emitToSocket(recipient.socketId, eventName, {
        meetingCode: code,
        question: view,
      });
    } else {
      // Remove from participant list if host just rejected someone else's question
      socketBridge.emitToSocket(recipient.socketId, 'qa:question-deleted', {
        meetingCode: code,
        questionId: question.questionId,
      });
    }
  }
}

export function broadcastQuestionDeleted(meetingCode: string, questionId: string): void {
  if (!socketBridge) return;
  const code = normalizeCode(meetingCode);
  for (const recipient of socketBridge.getRoomSocketUsers(code)) {
    socketBridge.emitToSocket(recipient.socketId, 'qa:question-deleted', {
      meetingCode: code,
      questionId,
    });
  }
}

export function broadcastQaSettingsUpdated(
  meetingCode: string,
  settings: { qaModerationRequired: boolean; anonymousQaEnabled: boolean },
): void {
  if (!socketBridge) return;
  const code = normalizeCode(meetingCode);
  for (const recipient of socketBridge.getRoomSocketUsers(code)) {
    socketBridge.emitToSocket(recipient.socketId, 'qa:settings-updated', {
      meetingCode: code,
      ...settings,
    });
  }
}

export function schedulePollExpiryTimer(meeting: IMeeting, poll: IMeetingPoll): void {
  clearPollExpiryTimer(poll.pollId);
  if (poll.status !== 'active' || !poll.closesAt) return;

  const delayMs = new Date(poll.closesAt).getTime() - Date.now();
  if (delayMs <= 0) return;

  const timer = setTimeout(() => {
    pollExpiryTimers.delete(poll.pollId);
    void (async () => {
      if (mongoose.connection.readyState !== 1) return;
      const freshPoll = await MeetingPollModel.findOne({ pollId: poll.pollId });
      if (!freshPoll || freshPoll.status !== 'active') return;
      freshPoll.status = 'closed';
      freshPoll.closedAt = new Date();
      await freshPoll.save();
      broadcastPollEventPersonalized(meeting, freshPoll, 'poll:closed');
    })().catch(() => {});
  }, Math.min(delayMs, 3_600_000));
  pollExpiryTimers.set(poll.pollId, timer);
}

export async function expireOverduePollsForMeeting(meeting: IMeeting): Promise<void> {
  if (mongoose.connection.readyState !== 1) return;
  const code = normalizeCode(meeting.meetingCode);
  const now = new Date();
  const overdue = await MeetingPollModel.find({
    meetingCode: code,
    status: 'active',
    closesAt: { $ne: null, $lte: now },
  });
  for (const poll of overdue) {
    poll.status = 'closed';
    poll.closedAt = now;
    await poll.save();
    clearPollExpiryTimer(poll.pollId);
    broadcastPollEventPersonalized(meeting, poll, 'poll:closed');
  }
}

export async function closeActivePollsOnMeetingEnd(meeting: IMeeting): Promise<void> {
  if (mongoose.connection.readyState !== 1) return;
  const code = normalizeCode(meeting.meetingCode);
  const now = new Date();
  const openPolls = await MeetingPollModel.find({
    meetingCode: code,
    status: { $in: ['active', 'paused'] },
  });
  for (const poll of openPolls) {
    poll.status = 'closed';
    poll.closedAt = now;
    await poll.save();
    clearPollExpiryTimer(poll.pollId);
    broadcastPollEventPersonalized(meeting, poll, 'poll:closed');
  }
}

export async function checkQuestionToxicityNonBlocking(
  text: string,
): Promise<{ flagged: boolean; severe: boolean; note: string | null }> {
  const baseUrl = (process.env.AI_SERVICE_URL || 'http://127.0.0.1:8001').trim();
  let origin: string;
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { flagged: false, severe: false, note: null };
    origin = parsed.origin;
  } catch {
    return { flagged: false, severe: false, note: null };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1600);
  try {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };
    const internalToken = process.env.AI_SERVICE_INTERNAL_TOKEN?.trim();
    if (internalToken) {
      headers['X-SYNORA-AI-Token'] = internalToken;
    }
    const res = await fetch(`${origin}/analyze/toxicity`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text, channel: 'chat' }),
      signal: controller.signal,
    });
    if (!res.ok) return { flagged: false, severe: false, note: null };
    const body = (await res.json().catch(() => null)) as {
      ok?: boolean;
      severity?: string;
      toxicityScore?: number;
      recommendedAction?: string;
    } | null;
    if (!body || body.ok !== true) return { flagged: false, severe: false, note: null };

    const score = typeof body.toxicityScore === 'number' ? body.toxicityScore : 0;
    const isSevere = body.severity === 'severe' || score >= 0.85;
    const isFlagged =
      isSevere ||
      body.severity === 'moderate' ||
      body.recommendedAction === 'warn_before_send' ||
      score >= 0.65;
    if (!isFlagged) return { flagged: false, severe: false, note: null };
    return {
      flagged: true,
      severe: isSevere,
      note: isSevere
        ? 'Flagged for host review by automated safety screening.'
        : 'Held for host review by automated Q&A safety screening.',
    };
  } catch {
    return { flagged: false, severe: false, note: null };
  } finally {
    clearTimeout(timer);
  }
}

export async function castPollVoteInternal(params: {
  meeting: IMeeting;
  poll: IMeetingPoll;
  voter: { userId: string; username: string; displayName: string; role: 'host' | 'participant'; consentOptIn: boolean };
  optionIds: unknown;
}): Promise<{ ok: true; poll: PollView; isUpdate: boolean } | { ok: false; status: number; error: string }> {
  const { meeting, poll, voter } = params;

  if (meeting.status === 'ended') {
    return { ok: false, status: 400, error: 'Cannot vote after a meeting has ended.' };
  }
  if (poll.status !== 'active') {
    return {
      ok: false,
      status: 409,
      error:
        poll.status === 'paused'
          ? 'This poll is currently paused by the host.'
          : poll.status === 'closed'
            ? 'This poll is closed and no longer accepts votes.'
            : 'This poll has not been started yet.',
    };
  }
  if (poll.closesAt && Date.now() > new Date(poll.closesAt).getTime()) {
    poll.status = 'closed';
    poll.closedAt = new Date();
    await poll.save();
    clearPollExpiryTimer(poll.pollId);
    broadcastPollEventPersonalized(meeting, poll, 'poll:closed');
    return { ok: false, status: 409, error: 'This poll timer has expired and is now closed.' };
  }

  if (!Array.isArray(params.optionIds) || params.optionIds.length === 0) {
    return { ok: false, status: 400, error: 'Please select at least one valid option.' };
  }
  const uniqueSelected = Array.from(
    new Set(params.optionIds.filter((id): id is string => typeof id === 'string').map((id) => id.trim()).filter(Boolean)),
  );
  if (uniqueSelected.length === 0) {
    return { ok: false, status: 400, error: 'Please select a valid option.' };
  }
  if (!poll.allowMultipleChoice && uniqueSelected.length > 1) {
    return { ok: false, status: 400, error: 'Single-choice polls accept only one option.' };
  }

  const validOptionIds = new Set(poll.options.map((o) => o.optionId));
  for (const selectedId of uniqueSelected) {
    if (!validOptionIds.has(selectedId)) {
      return { ok: false, status: 400, error: 'Selected poll option does not exist.' };
    }
  }

  const now = new Date();
  const existingIdx = poll.votes.findIndex((v) => v.userId === voter.userId);
  let isUpdate = false;

  if (existingIdx >= 0) {
    if (!poll.allowVoteChange) {
      return {
        ok: false,
        status: 409,
        error: 'Vote already submitted. This poll does not allow changing votes.',
      };
    }
    const prevIds = [...poll.votes[existingIdx].optionIds].sort().join('|');
    const nextIds = [...uniqueSelected].sort().join('|');
    if (prevIds === nextIds) {
      const roomUsersCount = socketBridge?.getRoomSocketUsers(meeting.meetingCode).length ?? 0;
      const eligible = computeMeetingEligibleVotersCount(meeting, roomUsersCount);
      return {
        ok: true,
        isUpdate: false,
        poll: serializePollForViewer(poll, { userId: voter.userId, username: voter.username, role: voter.role }, eligible),
      };
    }
    poll.votes[existingIdx].optionIds = uniqueSelected;
    poll.votes[existingIdx].updatedAt = now;
    isUpdate = true;
  } else {
    poll.votes.push({
      userId: voter.userId,
      username: voter.username,
      displayName: voter.displayName,
      optionIds: uniqueSelected,
      votedAt: now,
      updatedAt: now,
    });
  }

  await poll.save();

  // Feed honest voluntary poll response into Phase 4.3 / 7.1 Engagement Engine & Attendance Timeline
  recordInteractionEvent(meeting.meetingCode, voter.userId, 'poll_response', {
    optInForAggregate: voter.consentOptIn,
  });
  void recordParticipationAnalyticsEvent({
    meetingCode: meeting.meetingCode,
    meetingId: meeting._id as mongoose.Types.ObjectId,
    userId: voter.userId,
    username: voter.username,
    displayName: voter.displayName,
    role: voter.role,
    kind: 'reaction_submitted', // Safe existing analytics timeline category without schema breakage; poll totals are preserved authoritatively in MeetingPoll
  }).catch(() => {});

  socketBridge?.notifyHostEngagementUpdated(meeting.meetingCode, 'poll_vote');
  broadcastPollEventPersonalized(meeting, poll, isUpdate ? 'poll:vote-updated' : 'poll:vote-submitted');
  broadcastPollEventPersonalized(meeting, poll, 'poll:results-updated');

  const roomUsersCount = socketBridge?.getRoomSocketUsers(meeting.meetingCode).length ?? 0;
  const eligible = computeMeetingEligibleVotersCount(meeting, roomUsersCount);
  return {
    ok: true,
    isUpdate,
    poll: serializePollForViewer(
      poll,
      { userId: voter.userId, username: voter.username, role: voter.role },
      eligible,
    ),
  };
}

export async function buildMeetingPollQaReport(
  meeting: IMeeting,
  viewer: PollQaViewerContext,
): Promise<MeetingPollQaReport> {
  const code = normalizeCode(meeting.meetingCode);
  await expireOverduePollsForMeeting(meeting);

  const [polls, questions] = await Promise.all([
    MeetingPollModel.find({ meetingCode: code }).sort({ createdAt: 1 }).lean<IMeetingPoll[]>(),
    MeetingQuestionModel.find({ meetingCode: code }).sort({ createdAt: 1 }).lean<IMeetingQuestion[]>(),
  ]);

  const activeUsersCount = socketBridge?.getRoomSocketUsers(code).length ?? 0;
  const defaultEligible = computeMeetingEligibleVotersCount(meeting, activeUsersCount);

  const visiblePolls = polls.filter((p) => viewer.role === 'host' || p.status !== 'draft');
  const serializedPolls = visiblePolls.map((p) => {
    const totalVoters = p.votes.length;
    const totalSelections = p.votes.reduce((sum, v) => sum + v.optionIds.length, 0);
    const eligible = Math.max(defaultEligible, p.eligibleVotersSnapshot || 0, totalVoters, 1);
    const participationRate = Math.min(100, Math.round((totalVoters / eligible) * 1000) / 10);
    const resultsAllowed =
      viewer.role === 'host' || p.resultsVisibility === 'live' || p.status === 'closed' || meeting.status === 'ended';

    const counts = p.options.map((opt) =>
      p.votes.reduce((sum, v) => sum + (v.optionIds.includes(opt.optionId) ? 1 : 0), 0),
    );
    const pctDenom = p.allowMultipleChoice ? totalVoters : totalSelections;
    const percentages = computeOptionPercentages(counts, pctDenom);

    return {
      pollId: p.pollId,
      title: p.title,
      description: p.description || '',
      status: p.status,
      allowMultipleChoice: Boolean(p.allowMultipleChoice),
      isAnonymous: Boolean(p.isAnonymous),
      totalVotesSubmitted: resultsAllowed ? totalSelections : 0,
      totalVotersCount: totalVoters,
      eligibleVotersCount: eligible,
      participationRate,
      createdAt: new Date(p.createdAt).toISOString(),
      startedAt: p.startedAt ? new Date(p.startedAt).toISOString() : null,
      closedAt: p.closedAt ? new Date(p.closedAt).toISOString() : null,
      options: p.options.map((opt, idx) => ({
        optionId: opt.optionId,
        text: opt.text,
        voteCount: resultsAllowed ? counts[idx] : 0,
        percentage: resultsAllowed ? percentages[idx] : 0,
      })),
    };
  });

  const visibleQuestions = questions.filter(
    (q) =>
      viewer.role === 'host'
        ? q.status !== 'rejected'
        : q.status === 'approved' || q.status === 'answered' || q.authorUserId === viewer.userId,
  );

  const publicQuestions = visibleQuestions.filter(
    (q) => q.status === 'approved' || q.status === 'answered',
  );
  const answeredQuestions = publicQuestions.filter((q) => q.status === 'answered').length;
  const unansweredQuestions = publicQuestions.filter((q) => q.status === 'approved').length;
  const totalQuestionUpvotes = publicQuestions.reduce((acc, q) => acc + q.upvoterIds.length, 0);

  const closedOrActivePolls = serializedPolls.filter((p) => p.status !== 'draft');
  const totalPollVotesSubmitted = closedOrActivePolls.reduce(
    (acc, p) => acc + p.totalVotesSubmitted,
    0,
  );
  const averagePollParticipationRate =
    closedOrActivePolls.length > 0
      ? Math.round(
          (closedOrActivePolls.reduce((acc, p) => acc + p.participationRate, 0) /
            closedOrActivePolls.length) *
            10,
        ) / 10
      : 0;

  return {
    meetingCode: code,
    meetingTitle: meeting.title,
    meetingStatus: meeting.status,
    viewerRole: viewer.role,
    generatedAt: new Date().toISOString(),
    summaryStats: {
      totalPolls: closedOrActivePolls.length,
      closedPolls: closedOrActivePolls.filter((p) => p.status === 'closed').length,
      totalPollVotesSubmitted,
      averagePollParticipationRate,
      totalQuestions: visibleQuestions.length,
      approvedOrAnsweredQuestions: publicQuestions.length,
      answeredQuestions,
      unansweredQuestions,
      totalQuestionUpvotes,
    },
    polls: serializedPolls,
    questions: visibleQuestions.map((q) => ({
      questionId: q.questionId,
      text: q.text,
      isAnonymous: Boolean(q.isAnonymous),
      authorDisplayName: q.isAnonymous ? 'Anonymous Participant' : q.authorDisplayName,
      authorUsername: q.isAnonymous ? null : q.authorUsername,
      status: q.status as QuestionStatus,
      isPinned: Boolean(q.isPinned),
      upvoteCount: q.upvoterIds.length,
      answerText: q.answerText ?? null,
      answeredAt: q.answeredAt ? new Date(q.answeredAt).toISOString() : null,
      createdAt: new Date(q.createdAt).toISOString(),
    })),
  };
}

export async function createQuestionInternal(params: {
  meeting: IMeeting;
  author: {
    userId: string;
    username: string;
    displayName: string;
    role: 'host' | 'participant';
    consentOptIn: boolean;
  };
  text: unknown;
  isAnonymous?: unknown;
}): Promise<{ ok: true; question: QuestionView } | { ok: false; status: number; code: string; error: string }> {
  const { meeting, author } = params;
  const code = normalizeCode(meeting.meetingCode);

  if (meeting.status === 'ended') {
    return {
      ok: false,
      status: 400,
      code: 'meeting_ended',
      error: 'Cannot submit questions after a meeting has ended.',
    };
  }

  const anonymousRequested = Boolean(params.isAnonymous);
  if (anonymousRequested && meeting.settings?.allowAnonymousQa === false) {
    return {
      ok: false,
      status: 403,
      code: 'anonymous_qa_disabled',
      error: 'Anonymous questions are disabled by the host for this meeting.',
    };
  }

  const cleanText = cleanPlainText(params.text);
  if (cleanText.length < 3 || cleanText.length > MAX_QUESTION_LEN) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_question',
      error: `Questions must be between 3 and ${MAX_QUESTION_LEN} characters.`,
    };
  }

  if (!checkPollQaRateLimit(`qa_submit:${code}:${author.userId}`, 60_000, 8)) {
    return {
      ok: false,
      status: 429,
      code: 'rate_limited',
      error: 'You are submitting questions too quickly. Please wait a moment.',
    };
  }

  // Prevent duplicate identical non-rejected questions by the same participant
  const existingMine = await MeetingQuestionModel.find({
    meetingCode: code,
    authorUserId: author.userId,
    status: { $ne: 'rejected' },
  })
    .sort({ createdAt: -1 })
    .limit(20)
    .lean<Array<{ text: string; createdAt: Date }>>();

  const normalizedLower = cleanText.toLowerCase();
  if (existingMine.some((item) => item.text.trim().toLowerCase() === normalizedLower)) {
    return {
      ok: false,
      status: 409,
      code: 'duplicate_question',
      error: 'You already submitted this question in this meeting.',
    };
  }

  const moderationRequired = Boolean(meeting.settings?.enableQaModeration);
  const toxicity = await checkQuestionToxicityNonBlocking(cleanText);
  const shouldHoldForReview =
    author.role !== 'host' && (moderationRequired || toxicity.flagged);

  const saved = await MeetingQuestionModel.create({
    questionId: randomUUID(),
    meetingId: meeting._id as mongoose.Types.ObjectId,
    meetingCode: code,
    authorUserId: author.userId,
    authorUsername: author.username,
    authorDisplayName: author.displayName,
    isAnonymous: anonymousRequested,
    text: cleanText,
    status: shouldHoldForReview ? 'pending' : 'approved',
    isPinned: false,
    upvoterIds: [],
    moderationFlagged: toxicity.flagged,
    moderationNote: toxicity.flagged
      ? toxicity.note
      : shouldHoldForReview
        ? 'Awaiting host approval before appearing to everyone.'
        : null,
  });

  if (saved.status === 'approved') {
    recordInteractionEvent(code, author.userId, 'poll_response', {
      optInForAggregate: author.consentOptIn,
    });
    socketBridge?.notifyHostEngagementUpdated(code, 'qa_question_submitted');
  }

  broadcastQuestionEventPersonalized(meeting, saved, 'qa:question-submitted');

  const view = serializeQuestionForViewer(saved, {
    userId: author.userId,
    username: author.username,
    role: author.role,
  })!;

  return { ok: true, question: view };
}

export async function toggleQuestionUpvoteInternal(params: {
  meeting: IMeeting;
  questionId: string;
  voter: {
    userId: string;
    username: string;
    role: 'host' | 'participant';
    consentOptIn: boolean;
  };
}): Promise<{ ok: true; question: QuestionView } | { ok: false; status: number; code: string; error: string }> {
  const { meeting, questionId, voter } = params;
  const code = normalizeCode(meeting.meetingCode);

  if (meeting.status === 'ended') {
    return {
      ok: false,
      status: 400,
      code: 'meeting_ended',
      error: 'Cannot upvote questions after a meeting has ended.',
    };
  }

  if (!checkPollQaRateLimit(`qa_upvote:${code}:${voter.userId}`, 10_000, 25)) {
    return {
      ok: false,
      status: 429,
      code: 'rate_limited',
      error: 'You are upvoting too quickly. Please wait a moment.',
    };
  }

  const question = await MeetingQuestionModel.findOne({ meetingCode: code, questionId });
  if (!question) {
    return { ok: false, status: 404, code: 'question_not_found', error: 'Question not found.' };
  }

  if (question.status === 'pending' || question.status === 'rejected') {
    return {
      ok: false,
      status: 409,
      code: 'question_not_upvoteable',
      error: 'Only approved or answered questions can be upvoted.',
    };
  }

  const existingIdx = question.upvoterIds.indexOf(voter.userId);
  if (existingIdx >= 0) {
    question.upvoterIds.splice(existingIdx, 1);
  } else {
    question.upvoterIds.push(voter.userId);
    recordInteractionEvent(code, voter.userId, 'poll_response', {
      optInForAggregate: voter.consentOptIn,
    });
    socketBridge?.notifyHostEngagementUpdated(code, 'qa_question_upvoted');
  }

  await question.save();
  broadcastQuestionEventPersonalized(meeting, question, 'qa:question-upvoted');

  const view = serializeQuestionForViewer(question, {
    userId: voter.userId,
    username: voter.username,
    role: voter.role,
  })!;

  return { ok: true, question: view };
}

export {
  MAX_ANSWER_LEN,
  MAX_QUESTION_LEN,
};
