import { randomUUID } from 'node:crypto';
import { Router, type Response } from 'express';
import mongoose from 'mongoose';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.ts';
import { MeetingModel, type IInvitedParticipant, type IMeeting } from '../models/Meeting.ts';
import { MeetingPollModel } from '../models/MeetingPoll.ts';
import { MeetingQuestionModel } from '../models/MeetingQuestion.ts';
import {
  MAX_ANSWER_LEN,
  MAX_QUESTION_LEN,
  broadcastPollDeleted,
  broadcastPollEventPersonalized,
  broadcastQaSettingsUpdated,
  broadcastQuestionDeleted,
  broadcastQuestionEventPersonalized,
  buildMeetingPollQaReport,
  castPollVoteInternal,
  checkPollQaRateLimit,
  checkQuestionToxicityNonBlocking,
  cleanPlainText,
  clearPollExpiryTimer,
  computeMeetingEligibleVotersCount,
  createQuestionInternal,
  expireOverduePollsForMeeting,
  schedulePollExpiryTimer,
  serializePollForViewer,
  serializeQuestionForViewer,
  toggleQuestionUpvoteInternal,
  validatePollDraftInput,
} from '../services/pollQaService.ts';
import { getActiveRoomParticipants } from '../socket/index.ts';

export const pollsQaRouter = Router();

const MEETING_CODE_REGEX = /^[a-z0-9-]{3,40}$/;

pollsQaRouter.use(requireAuth);

function ensureDbReady(res: Response): boolean {
  if (mongoose.connection.readyState !== 1) {
    res.status(503).json({
      ok: false,
      code: 'database_unavailable',
      message: 'Database connection is unavailable.',
    });
    return false;
  }
  return true;
}

async function authorizeMeetingAccess(
  req: AuthenticatedRequest,
  res: Response,
  options: { hostOnly?: boolean } = {},
): Promise<{
  meeting: IMeeting;
  meetingCode: string;
  role: 'host' | 'participant';
} | null> {
  if (!ensureDbReady(res)) return null;
  const authUser = req.authUser!;
  const meetingCode = String(req.params.meetingCode ?? '').trim().toLowerCase();

  if (!MEETING_CODE_REGEX.test(meetingCode)) {
    res.status(400).json({
      ok: false,
      code: 'invalid_meeting_code',
      message: 'Valid meeting code is required.',
    });
    return null;
  }

  const meeting = await MeetingModel.findOne({ meetingCode });
  if (!meeting) {
    res.status(404).json({
      ok: false,
      code: 'meeting_not_found',
      message: 'Meeting not found.',
    });
    return null;
  }

  const isHost = meeting.hostUsername === authUser.username;
  const invitedEntry = meeting.invitedParticipants.find(
    (p: IInvitedParticipant) => p.username === authUser.username,
  );
  if (invitedEntry?.inviteStatus === 'revoked' && !isHost) {
    res.status(403).json({
      ok: false,
      code: 'forbidden',
      message: 'Your access to this meeting was revoked by the host.',
    });
    return null;
  }

  if (!isHost && !invitedEntry) {
    res.status(403).json({
      ok: false,
      code: 'forbidden',
      message: 'You are not authorized to access Polls & Q&A for this meeting.',
    });
    return null;
  }

  if (options.hostOnly && !isHost) {
    res.status(403).json({
      ok: false,
      code: 'host_only',
      message: 'Only the meeting host can perform this action.',
    });
    return null;
  }

  return {
    meeting,
    meetingCode,
    role: isHost ? 'host' : 'participant',
  };
}

// Fetch live Polls & Q&A state for a meeting (supports late joiners and reconnect recovery)
pollsQaRouter.get('/:meetingCode/state', async (req: AuthenticatedRequest, res) => {
  const access = await authorizeMeetingAccess(req, res);
  if (!access) return;

  const { meeting, meetingCode, role } = access;
  const authUser = req.authUser!;

  await expireOverduePollsForMeeting(meeting);

  const [pollDocs, questionDocs] = await Promise.all([
    MeetingPollModel.find({ meetingCode }).sort({ createdAt: -1 }),
    MeetingQuestionModel.find({ meetingCode }).sort({ createdAt: -1 }),
  ]);

  const activeUsersCount = getActiveRoomParticipants(meetingCode).length;
  const eligibleCount = computeMeetingEligibleVotersCount(meeting, activeUsersCount);
  const viewer = { userId: authUser.id, username: authUser.username, role };

  const visiblePolls = pollDocs
    .filter((p) => role === 'host' || p.status !== 'draft')
    .map((p) => serializePollForViewer(p, viewer, eligibleCount));

  const visibleQuestions = questionDocs
    .map((q) => serializeQuestionForViewer(q, viewer))
    .filter((q): q is NonNullable<typeof q> => q !== null);

  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    meetingCode,
    meetingStatus: meeting.status,
    viewerRole: role,
    qaModerationRequired: Boolean(meeting.settings?.enableQaModeration),
    anonymousQaEnabled: meeting.settings?.allowAnonymousQa !== false,
    polls: visiblePolls,
    questions: visibleQuestions,
  });
});

// Host: Create a draft or immediately launched poll
pollsQaRouter.post('/:meetingCode/polls', async (req: AuthenticatedRequest, res) => {
  const access = await authorizeMeetingAccess(req, res, { hostOnly: true });
  if (!access) return;

  const { meeting, meetingCode, role } = access;
  const authUser = req.authUser!;

  if (meeting.status === 'ended') {
    res.status(400).json({
      ok: false,
      code: 'meeting_ended',
      message: 'Cannot create a poll after a meeting has ended.',
    });
    return;
  }

  if (!checkPollQaRateLimit(`poll_create:${meetingCode}:${authUser.id}`, 60_000, 12)) {
    res.status(429).json({
      ok: false,
      code: 'rate_limited',
      message: 'You are creating polls too quickly. Please wait a moment.',
    });
    return;
  }

  const validated = validatePollDraftInput(req.body);
  if (!validated.ok) {
    res.status(400).json({
      ok: false,
      code: 'invalid_poll_input',
      message: validated.error,
    });
    return;
  }

  const now = new Date();
  const activeUsersCount = getActiveRoomParticipants(meetingCode).length;
  const eligibleSnapshot = computeMeetingEligibleVotersCount(meeting, activeUsersCount);
  const status = validated.data.launchImmediately ? 'active' : 'draft';
  const closesAt =
    status === 'active' && validated.data.durationSeconds
      ? new Date(now.getTime() + validated.data.durationSeconds * 1000)
      : null;

  const poll = await MeetingPollModel.create({
    pollId: randomUUID(),
    meetingId: meeting._id as mongoose.Types.ObjectId,
    meetingCode,
    title: validated.data.title,
    description: validated.data.description,
    options: validated.data.options,
    allowMultipleChoice: validated.data.allowMultipleChoice,
    isAnonymous: validated.data.isAnonymous,
    allowVoteChange: validated.data.allowVoteChange,
    resultsVisibility: validated.data.resultsVisibility,
    durationSeconds: validated.data.durationSeconds,
    status,
    createdByUserId: authUser.id,
    createdByUsername: authUser.username,
    startedAt: status === 'active' ? now : null,
    pausedAt: null,
    closesAt,
    closedAt: null,
    eligibleVotersSnapshot: eligibleSnapshot,
    votes: [],
  });

  if (status === 'active') {
    schedulePollExpiryTimer(meeting, poll);
    broadcastPollEventPersonalized(meeting, poll, 'poll:started');
  } else {
    broadcastPollEventPersonalized(meeting, poll, 'poll:created');
  }

  const view = serializePollForViewer(
    poll,
    { userId: authUser.id, username: authUser.username, role },
    eligibleSnapshot,
  );

  res.status(201).json({ ok: true, poll: view });
});

// Host: Start a draft poll or resume a paused poll
pollsQaRouter.post('/:meetingCode/polls/:pollId/start', async (req: AuthenticatedRequest, res) => {
  const access = await authorizeMeetingAccess(req, res, { hostOnly: true });
  if (!access) return;

  const { meeting, meetingCode, role } = access;
  const authUser = req.authUser!;
  if (meeting.status === 'ended') {
    res.status(400).json({
      ok: false,
      code: 'meeting_ended',
      message: 'Cannot start a poll after a meeting has ended.',
    });
    return;
  }

  const poll = await MeetingPollModel.findOne({
    meetingCode,
    pollId: String(req.params.pollId ?? '').trim(),
  });
  if (!poll) {
    res.status(404).json({ ok: false, code: 'poll_not_found', message: 'Poll not found.' });
    return;
  }

  if (poll.status === 'closed') {
    res.status(409).json({
      ok: false,
      code: 'poll_closed',
      message: 'Use reopen to restart a closed poll.',
    });
    return;
  }

  if (poll.status === 'active') {
    const activeCount = getActiveRoomParticipants(meetingCode).length;
    const eligible = computeMeetingEligibleVotersCount(meeting, activeCount);
    res.json({
      ok: true,
      poll: serializePollForViewer(poll, { userId: authUser.id, username: authUser.username, role }, eligible),
    });
    return;
  }

  const now = new Date();
  const activeCount = getActiveRoomParticipants(meetingCode).length;
  const eligible = computeMeetingEligibleVotersCount(meeting, activeCount);
  poll.eligibleVotersSnapshot = Math.max(poll.eligibleVotersSnapshot || 0, eligible);
  poll.status = 'active';
  if (!poll.startedAt) poll.startedAt = now;
  poll.pausedAt = null;
  if (poll.durationSeconds) {
    poll.closesAt = new Date(now.getTime() + poll.durationSeconds * 1000);
  }
  await poll.save();

  schedulePollExpiryTimer(meeting, poll);
  broadcastPollEventPersonalized(meeting, poll, 'poll:started');

  res.json({
    ok: true,
    poll: serializePollForViewer(poll, { userId: authUser.id, username: authUser.username, role }, eligible),
  });
});

// Host: Pause an active poll
pollsQaRouter.post('/:meetingCode/polls/:pollId/pause', async (req: AuthenticatedRequest, res) => {
  const access = await authorizeMeetingAccess(req, res, { hostOnly: true });
  if (!access) return;

  const { meeting, meetingCode, role } = access;
  const authUser = req.authUser!;
  const poll = await MeetingPollModel.findOne({
    meetingCode,
    pollId: String(req.params.pollId ?? '').trim(),
  });
  if (!poll) {
    res.status(404).json({ ok: false, code: 'poll_not_found', message: 'Poll not found.' });
    return;
  }
  if (poll.status !== 'active') {
    res.status(409).json({
      ok: false,
      code: 'invalid_poll_state',
      message: 'Only active polls can be paused.',
    });
    return;
  }

  clearPollExpiryTimer(poll.pollId);
  poll.status = 'paused';
  poll.pausedAt = new Date();
  poll.closesAt = null;
  await poll.save();

  broadcastPollEventPersonalized(meeting, poll, 'poll:paused');
  const activeCount = getActiveRoomParticipants(meetingCode).length;
  const eligible = computeMeetingEligibleVotersCount(meeting, activeCount);

  res.json({
    ok: true,
    poll: serializePollForViewer(poll, { userId: authUser.id, username: authUser.username, role }, eligible),
  });
});

// Host: Close an active or paused poll
pollsQaRouter.post('/:meetingCode/polls/:pollId/close', async (req: AuthenticatedRequest, res) => {
  const access = await authorizeMeetingAccess(req, res, { hostOnly: true });
  if (!access) return;

  const { meeting, meetingCode, role } = access;
  const authUser = req.authUser!;
  const poll = await MeetingPollModel.findOne({
    meetingCode,
    pollId: String(req.params.pollId ?? '').trim(),
  });
  if (!poll) {
    res.status(404).json({ ok: false, code: 'poll_not_found', message: 'Poll not found.' });
    return;
  }

  if (poll.status === 'draft') {
    res.status(409).json({
      ok: false,
      code: 'invalid_poll_state',
      message: 'Draft polls have not started yet; launch or delete the draft instead.',
    });
    return;
  }

  clearPollExpiryTimer(poll.pollId);
  if (poll.status !== 'closed') {
    poll.status = 'closed';
    poll.closedAt = new Date();
    poll.pausedAt = null;
    await poll.save();
    broadcastPollEventPersonalized(meeting, poll, 'poll:closed');
  }

  const activeCount = getActiveRoomParticipants(meetingCode).length;
  const eligible = computeMeetingEligibleVotersCount(meeting, activeCount);
  res.json({
    ok: true,
    poll: serializePollForViewer(poll, { userId: authUser.id, username: authUser.username, role }, eligible),
  });
});

// Host: Reopen a closed poll (while meeting is not ended)
pollsQaRouter.post('/:meetingCode/polls/:pollId/reopen', async (req: AuthenticatedRequest, res) => {
  const access = await authorizeMeetingAccess(req, res, { hostOnly: true });
  if (!access) return;

  const { meeting, meetingCode, role } = access;
  const authUser = req.authUser!;
  if (meeting.status === 'ended') {
    res.status(400).json({
      ok: false,
      code: 'meeting_ended',
      message: 'Cannot reopen polls after a meeting has ended.',
    });
    return;
  }

  const poll = await MeetingPollModel.findOne({
    meetingCode,
    pollId: String(req.params.pollId ?? '').trim(),
  });
  if (!poll) {
    res.status(404).json({ ok: false, code: 'poll_not_found', message: 'Poll not found.' });
    return;
  }
  if (poll.status !== 'closed') {
    res.status(409).json({
      ok: false,
      code: 'invalid_poll_state',
      message: 'Only closed polls can be reopened.',
    });
    return;
  }

  const now = new Date();
  const activeCount = getActiveRoomParticipants(meetingCode).length;
  const eligible = computeMeetingEligibleVotersCount(meeting, activeCount);
  poll.eligibleVotersSnapshot = Math.max(poll.eligibleVotersSnapshot || 0, eligible);
  poll.status = 'active';
  poll.closedAt = null;
  poll.pausedAt = null;
  if (poll.durationSeconds) {
    poll.closesAt = new Date(now.getTime() + poll.durationSeconds * 1000);
  }
  await poll.save();

  schedulePollExpiryTimer(meeting, poll);
  broadcastPollEventPersonalized(meeting, poll, 'poll:reopened');

  res.json({
    ok: true,
    poll: serializePollForViewer(poll, { userId: authUser.id, username: authUser.username, role }, eligible),
  });
});

// Host: Delete an unlaunched draft poll
pollsQaRouter.delete('/:meetingCode/polls/:pollId', async (req: AuthenticatedRequest, res) => {
  const access = await authorizeMeetingAccess(req, res, { hostOnly: true });
  if (!access) return;

  const { meetingCode } = access;
  const pollId = String(req.params.pollId ?? '').trim();
  const poll = await MeetingPollModel.findOne({ meetingCode, pollId });
  if (!poll) {
    res.status(404).json({ ok: false, code: 'poll_not_found', message: 'Poll not found.' });
    return;
  }
  if (poll.status !== 'draft') {
    res.status(409).json({
      ok: false,
      code: 'poll_already_launched',
      message: 'Only draft polls can be deleted. Close active polls instead.',
    });
    return;
  }

  clearPollExpiryTimer(pollId);
  await MeetingPollModel.deleteOne({ meetingCode, pollId });
  broadcastPollDeleted(meetingCode, pollId);

  res.json({ ok: true, deleted: true, pollId });
});

// Participant / Host: Submit or update vote in an active poll
pollsQaRouter.post('/:meetingCode/polls/:pollId/vote', async (req: AuthenticatedRequest, res) => {
  const access = await authorizeMeetingAccess(req, res);
  if (!access) return;

  const { meeting, meetingCode, role } = access;
  const authUser = req.authUser!;
  if (!checkPollQaRateLimit(`poll_vote:${meetingCode}:${authUser.id}`, 10_000, 20)) {
    res.status(429).json({
      ok: false,
      code: 'rate_limited',
      message: 'Too many vote attempts. Please wait a moment.',
    });
    return;
  }

  const pollId = String(req.params.pollId ?? '').trim();
  const poll = await MeetingPollModel.findOne({ meetingCode, pollId });
  if (!poll) {
    res.status(404).json({ ok: false, code: 'poll_not_found', message: 'Poll not found.' });
    return;
  }

  const outcome = await castPollVoteInternal({
    meeting,
    poll,
    voter: {
      userId: authUser.id,
      username: authUser.username,
      displayName: authUser.displayName,
      role,
      consentOptIn: authUser.privacyConsent?.attentionAnalyticsOptIn !== false,
    },
    optionIds: req.body?.optionIds,
  });

  if (!outcome.ok) {
    res.status(outcome.status).json({
      ok: false,
      code: 'vote_rejected',
      message: outcome.error,
    });
    return;
  }

  res.json({ ok: true, poll: outcome.poll, isUpdate: outcome.isUpdate });
});

// Participant / Host: Submit Q&A question
pollsQaRouter.post('/:meetingCode/questions', async (req: AuthenticatedRequest, res) => {
  const access = await authorizeMeetingAccess(req, res);
  if (!access) return;

  const { meeting, role } = access;
  const authUser = req.authUser!;

  const outcome = await createQuestionInternal({
    meeting,
    author: {
      userId: authUser.id,
      username: authUser.username,
      displayName: authUser.displayName,
      role,
      consentOptIn: authUser.privacyConsent?.attentionAnalyticsOptIn !== false,
    },
    text: req.body?.text,
    isAnonymous: req.body?.isAnonymous,
  });

  if (!outcome.ok) {
    res.status(outcome.status).json({
      ok: false,
      code: outcome.code,
      message: outcome.error,
    });
    return;
  }

  res.status(201).json({ ok: true, question: outcome.question });
});

// Author: Edit own pending/approved question before it is answered or rejected
pollsQaRouter.patch('/:meetingCode/questions/:questionId', async (req: AuthenticatedRequest, res) => {
  const access = await authorizeMeetingAccess(req, res);
  if (!access) return;

  const { meeting, meetingCode, role } = access;
  const authUser = req.authUser!;
  if (meeting.status === 'ended') {
    res.status(400).json({
      ok: false,
      code: 'meeting_ended',
      message: 'Cannot edit questions after a meeting has ended.',
    });
    return;
  }

  const questionId = String(req.params.questionId ?? '').trim();
  const question = await MeetingQuestionModel.findOne({ meetingCode, questionId });
  if (!question) {
    res.status(404).json({ ok: false, code: 'question_not_found', message: 'Question not found.' });
    return;
  }

  if (question.authorUserId !== authUser.id) {
    res.status(403).json({
      ok: false,
      code: 'forbidden',
      message: 'You can only edit your own questions.',
    });
    return;
  }

  if (question.status === 'answered' || question.status === 'rejected') {
    res.status(409).json({
      ok: false,
      code: 'question_locked',
      message: 'Answered or rejected questions cannot be edited.',
    });
    return;
  }

  const nextText = cleanPlainText(req.body?.text);
  if (nextText.length < 3 || nextText.length > MAX_QUESTION_LEN) {
    res.status(400).json({
      ok: false,
      code: 'invalid_question',
      message: `Questions must be between 3 and ${MAX_QUESTION_LEN} characters.`,
    });
    return;
  }

  const toxicity = await checkQuestionToxicityNonBlocking(nextText);
  question.text = nextText;
  question.moderationFlagged = toxicity.flagged;
  if (toxicity.flagged && role !== 'host') {
    question.status = 'pending';
    question.moderationNote = toxicity.note;
  } else if (role !== 'host' && meeting.settings?.enableQaModeration) {
    question.status = 'pending';
    question.moderationNote = 'Edited question awaiting host approval.';
  } else {
    question.moderationNote = null;
  }
  await question.save();

  broadcastQuestionEventPersonalized(meeting, question, 'qa:question-updated');
  res.json({
    ok: true,
    question: serializeQuestionForViewer(question, { userId: authUser.id, username: authUser.username, role }),
  });
});

// Author or Host: Delete question
pollsQaRouter.delete('/:meetingCode/questions/:questionId', async (req: AuthenticatedRequest, res) => {
  const access = await authorizeMeetingAccess(req, res);
  if (!access) return;

  const { meeting, meetingCode, role } = access;
  const authUser = req.authUser!;
  if (meeting.status === 'ended' && role !== 'host') {
    res.status(400).json({
      ok: false,
      code: 'meeting_ended',
      message: 'Cannot delete questions after a meeting has ended.',
    });
    return;
  }

  const questionId = String(req.params.questionId ?? '').trim();
  const question = await MeetingQuestionModel.findOne({ meetingCode, questionId });
  if (!question) {
    res.status(404).json({ ok: false, code: 'question_not_found', message: 'Question not found.' });
    return;
  }

  if (role !== 'host' && question.authorUserId !== authUser.id) {
    res.status(403).json({
      ok: false,
      code: 'forbidden',
      message: 'Only the host or question author can delete this question.',
    });
    return;
  }

  await MeetingQuestionModel.deleteOne({ meetingCode, questionId });
  broadcastQuestionDeleted(meetingCode, questionId);

  res.json({ ok: true, deleted: true, questionId });
});

// Host: Moderate Q&A question (approve, reject, pin, unpin, answer)
pollsQaRouter.post('/:meetingCode/questions/:questionId/moderate', async (req: AuthenticatedRequest, res) => {
  const access = await authorizeMeetingAccess(req, res, { hostOnly: true });
  if (!access) return;

  const { meeting, meetingCode, role } = access;
  const authUser = req.authUser!;
  const questionId = String(req.params.questionId ?? '').trim();
  const action = String(req.body?.action ?? '').trim();

  if (!['approve', 'reject', 'pin', 'unpin', 'answer'].includes(action)) {
    res.status(400).json({
      ok: false,
      code: 'invalid_action',
      message: 'Valid moderation action is required (approve, reject, pin, unpin, or answer).',
    });
    return;
  }

  const question = await MeetingQuestionModel.findOne({ meetingCode, questionId });
  if (!question) {
    res.status(404).json({ ok: false, code: 'question_not_found', message: 'Question not found.' });
    return;
  }

  let eventName:
    | 'qa:question-approved'
    | 'qa:question-rejected'
    | 'qa:question-pinned'
    | 'qa:question-answered' = 'qa:question-approved';

  if (action === 'approve') {
    question.status = question.answerText ? 'answered' : 'approved';
    question.moderatedByUsername = authUser.username;
    question.moderationNote = null;
    eventName = 'qa:question-approved';
  } else if (action === 'reject') {
    question.status = 'rejected';
    question.isPinned = false;
    question.moderatedByUsername = authUser.username;
    const note = cleanPlainText(req.body?.moderationNote).slice(0, 240);
    if (note) {
      question.moderationNote = note;
    } else if (!question.moderationNote) {
      question.moderationNote = 'Declined by meeting host.';
    }
    eventName = 'qa:question-rejected';
  } else if (action === 'pin' || action === 'unpin') {
    if (question.status === 'rejected') {
      res.status(409).json({
        ok: false,
        code: 'invalid_state',
        message: 'Rejected questions cannot be pinned.',
      });
      return;
    }
    if (action === 'pin' && question.status === 'pending') {
      question.status = 'approved';
      question.moderatedByUsername = authUser.username;
    }
    question.isPinned = action === 'pin';
    eventName = 'qa:question-pinned';
  } else if (action === 'answer') {
    if (question.status === 'rejected') {
      res.status(409).json({
        ok: false,
        code: 'invalid_state',
        message: 'Rejected questions cannot be marked answered.',
      });
      return;
    }
    const cleanAnswer = cleanPlainText(req.body?.answerText).slice(0, MAX_ANSWER_LEN);
    question.status = 'answered';
    question.answerText = cleanAnswer || null;
    question.answeredByUsername = authUser.username;
    question.answeredAt = new Date();
    question.moderatedByUsername = authUser.username;
    question.moderationNote = null;
    eventName = 'qa:question-answered';
  }

  await question.save();
  broadcastQuestionEventPersonalized(meeting, question, eventName);

  res.json({
    ok: true,
    question: serializeQuestionForViewer(question, { userId: authUser.id, username: authUser.username, role }),
  });
});

// Participant / Host: Upvote or remove upvote on approved/answered Q&A question
pollsQaRouter.post('/:meetingCode/questions/:questionId/upvote', async (req: AuthenticatedRequest, res) => {
  const access = await authorizeMeetingAccess(req, res);
  if (!access) return;

  const { meeting, role } = access;
  const authUser = req.authUser!;
  const outcome = await toggleQuestionUpvoteInternal({
    meeting,
    questionId: String(req.params.questionId ?? '').trim(),
    voter: {
      userId: authUser.id,
      username: authUser.username,
      role,
      consentOptIn: authUser.privacyConsent?.attentionAnalyticsOptIn !== false,
    },
  });

  if (!outcome.ok) {
    res.status(outcome.status).json({
      ok: false,
      code: outcome.code,
      message: outcome.error,
    });
    return;
  }

  res.json({ ok: true, question: outcome.question });
});

// Host: Toggle Q&A moderation / anonymous question settings for this meeting
pollsQaRouter.patch('/:meetingCode/qa-settings', async (req: AuthenticatedRequest, res) => {
  const access = await authorizeMeetingAccess(req, res, { hostOnly: true });
  if (!access) return;

  const { meeting, meetingCode } = access;
  if (meeting.status === 'ended') {
    res.status(400).json({
      ok: false,
      code: 'meeting_ended',
      message: 'Cannot change Q&A settings after a meeting has ended.',
    });
    return;
  }

  const enableQaModeration =
    typeof req.body?.qaModerationRequired === 'boolean'
      ? req.body.qaModerationRequired
      : Boolean(meeting.settings?.enableQaModeration);
  const allowAnonymousQa =
    typeof req.body?.anonymousQaEnabled === 'boolean'
      ? req.body.anonymousQaEnabled
      : meeting.settings?.allowAnonymousQa !== false;

  meeting.set('settings.enableQaModeration', enableQaModeration);
  meeting.set('settings.allowAnonymousQa', allowAnonymousQa);
  await meeting.save();

  const payload = {
    qaModerationRequired: enableQaModeration,
    anonymousQaEnabled: allowAnonymousQa,
  };
  broadcastQaSettingsUpdated(meetingCode, payload);

  res.json({ ok: true, meetingCode, ...payload });
});

// Host or invited member: Fetch Meeting-End / Live Polls & Q&A Report
pollsQaRouter.get('/:meetingCode/report', async (req: AuthenticatedRequest, res) => {
  const access = await authorizeMeetingAccess(req, res);
  if (!access) return;

  const { meeting, role } = access;
  const authUser = req.authUser!;

  const report = await buildMeetingPollQaReport(meeting, {
    userId: authUser.id,
    username: authUser.username,
    role,
  });

  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, report });
});
