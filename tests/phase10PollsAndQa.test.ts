/**
 * SYNORA Phase 10 — Live Polls, Q&A & Voting System Automated Tests
 *
 * Covers:
 * - Unit tests for poll draft validation, duplicate option rejection, percentage calculations,
 *   anonymous voter privacy, after_close result withholding, and Q&A moderation visibility
 * - Live API, MongoDB & Socket.IO multi-user tests against TEST_BASE_URL (default http://127.0.0.1:3000)
 *
 * Run with:
 *   npx tsx --test tests/phase10PollsAndQa.test.ts
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import mongoose from 'mongoose';
import { io as ioClient, type Socket } from 'socket.io-client';
import {
  computeOptionPercentages,
  serializePollForViewer,
  serializeQuestionForViewer,
  validatePollDraftInput,
} from '../server/services/pollQaService.ts';
import type { IMeetingPoll } from '../server/models/MeetingPoll.ts';
import type { IMeetingQuestion } from '../server/models/MeetingQuestion.ts';

const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';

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

function connectSocket(token: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = ioClient(BASE_URL, {
      path: '/socket.io',
      transports: ['websocket', 'polling'],
      auth: { token },
    });
    const timer = setTimeout(() => {
      socket.disconnect();
      reject(new Error('Socket connection timed out'));
    }, 8000);
    socket.on('system:connected', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.on('connect_error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function emitAck<T = Record<string, any>>(
  socket: Socket,
  event: string,
  payload: unknown,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Ack timeout for ${event}`)), 7000);
    socket.emit(event, payload, (res: T) => {
      clearTimeout(timer);
      resolve(res);
    });
  });
}

function waitForEvent<T = Record<string, any>>(
  socket: Socket,
  event: string,
  predicate?: (data: T) => boolean,
  timeoutMs = 7000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for socket event: ${event}`));
    }, timeoutMs);
    const handler = (data: T) => {
      if (!predicate || predicate(data)) {
        clearTimeout(timer);
        socket.off(event, handler);
        resolve(data);
      }
    };
    socket.on(event, handler);
  });
}

describe('Phase 10 Polls & Q&A Validation and Privacy Unit Tests', () => {
  it('validates poll input rules (min 2 options, duplicate rejection, duration range)', () => {
    const tooFew = validatePollDraftInput({
      title: 'Pick one',
      options: ['Only one'],
    });
    assert.equal(tooFew.ok, false);

    const dupOpt = validatePollDraftInput({
      title: 'Pick framework',
      options: ['React', 'react '],
    });
    assert.equal(dupOpt.ok, false);

    const badDuration = validatePollDraftInput({
      title: 'Quick vote',
      options: ['Yes', 'No'],
      durationSeconds: 5,
    });
    assert.equal(badDuration.ok, false);

    const valid = validatePollDraftInput({
      title: 'Next sprint focus?',
      description: 'Vote for top priority',
      options: ['Polls UI', 'Performance'],
      allowMultipleChoice: true,
      isAnonymous: true,
      allowVoteChange: true,
      resultsVisibility: 'after_close',
      durationSeconds: 120,
      launchImmediately: true,
    });
    assert.equal(valid.ok, true);
    if (valid.ok) {
      assert.equal(valid.data.options.length, 2);
      assert.equal(valid.data.allowMultipleChoice, true);
      assert.equal(valid.data.resultsVisibility, 'after_close');
      assert.equal(valid.data.durationSeconds, 120);
    }
  });

  it('computes percentages cleanly even with zero votes', () => {
    assert.deepEqual(computeOptionPercentages([0, 0], 0), [0, 0]);
    assert.deepEqual(computeOptionPercentages([3, 1], 4), [75, 25]);
  });

  it('enforces anonymous voter privacy and after_close result hiding', () => {
    const fakePoll = {
      pollId: 'p1',
      meetingId: new mongoose.Types.ObjectId(),
      meetingCode: 'syn-unit-1',
      title: 'Secret vote',
      description: '',
      options: [
        { optionId: 'o1', text: 'Option A' },
        { optionId: 'o2', text: 'Option B' },
      ],
      allowMultipleChoice: false,
      isAnonymous: true,
      allowVoteChange: false,
      resultsVisibility: 'after_close',
      durationSeconds: null,
      status: 'active',
      createdByUsername: 'hostuser',
      startedAt: new Date(),
      pausedAt: null,
      closesAt: null,
      closedAt: null,
      eligibleVotersSnapshot: 4,
      votes: [
        {
          userId: 'u-p1',
          username: 'alice',
          displayName: 'Alice',
          optionIds: ['o1'],
          votedAt: new Date(),
          updatedAt: new Date(),
        },
      ],
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as IMeetingPoll;

    const participantView = serializePollForViewer(
      fakePoll,
      { userId: 'u-p2', username: 'bob', role: 'participant' },
      4,
    );
    assert.equal(participantView.resultsVisibleToViewer, false);
    assert.equal(participantView.options[0].voteCount, null);
    assert.equal(participantView.options[0].percentage, null);
    assert.equal(participantView.options[0].voters, undefined);

    const hostView = serializePollForViewer(
      fakePoll,
      { userId: 'u-host', username: 'hostuser', role: 'host' },
      4,
    );
    assert.equal(hostView.resultsVisibleToViewer, true);
    assert.equal(hostView.options[0].voteCount, 1);
    // Anonymous poll MUST NOT reveal voters even to the host
    assert.equal(hostView.options[0].voters, undefined);
  });

  it('hides anonymous question author and hides others pending/rejected questions', () => {
    const pendingQ = {
      questionId: 'q1',
      meetingId: new mongoose.Types.ObjectId(),
      meetingCode: 'syn-unit-1',
      authorUserId: 'u-alice',
      authorUsername: 'alice',
      authorDisplayName: 'Alice',
      isAnonymous: true,
      text: 'Will this be recorded?',
      status: 'pending',
      isPinned: false,
      upvoterIds: [],
      answerText: null,
      answeredByUsername: null,
      answeredAt: null,
      moderatedByUsername: null,
      moderationFlagged: false,
      moderationNote: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as IMeetingQuestion;

    assert.equal(
      serializeQuestionForViewer(pendingQ, { userId: 'u-bob', username: 'bob', role: 'participant' }),
      null,
    );

    const hostView = serializeQuestionForViewer(pendingQ, {
      userId: 'u-host',
      username: 'hostuser',
      role: 'host',
    });
    assert.ok(hostView);
    assert.equal(hostView?.authorUsername, null);
    assert.equal(hostView?.authorDisplayName, 'Anonymous Participant');
  });
});

describe('Phase 10 Polls & Q&A End-to-End Integration Tests', () => {
  it('supports full poll lifecycle, privacy rules, Q&A moderation/upvotes, security isolation, and meeting-end reports', async () => {
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const hostCreds = {
      displayName: 'Host User',
      username: `p10host${suffix}`,
      email: `p10host${suffix}@example.test`,
      password: `Synora!${suffix}`,
    };
    const p1Creds = {
      displayName: 'Alice Voter',
      username: `p10alice${suffix}`,
      email: `p10alice${suffix}@example.test`,
      password: `Synora!${suffix}`,
    };
    const p2Creds = {
      displayName: 'Bob Voter',
      username: `p10bob${suffix}`,
      email: `p10bob${suffix}@example.test`,
      password: `Synora!${suffix}`,
    };
    const outsiderCreds = {
      displayName: 'Eve Outsider',
      username: `p10out${suffix}`,
      email: `p10out${suffix}@example.test`,
      password: `Synora!${suffix}`,
    };

    const [hostReg, p1Reg, p2Reg, outReg] = await Promise.all([
      apiJson('/api/auth/register', { method: 'POST', body: hostCreds }),
      apiJson('/api/auth/register', { method: 'POST', body: p1Creds }),
      apiJson('/api/auth/register', { method: 'POST', body: p2Creds }),
      apiJson('/api/auth/register', { method: 'POST', body: outsiderCreds }),
    ]);
    assert.equal(hostReg.status, 201);
    assert.equal(p1Reg.status, 201);
    assert.equal(p2Reg.status, 201);
    assert.equal(outReg.status, 201);

    const hostToken = hostReg.data.token as string;
    const p1Token = p1Reg.data.token as string;
    const p2Token = p2Reg.data.token as string;
    const outToken = outReg.data.token as string;

    const meetingCreate = await apiJson('/api/meetings', {
      method: 'POST',
      token: hostToken,
      body: { title: `Phase 10 Meeting ${suffix}` },
    });
    assert.equal(meetingCreate.status, 201);
    const meetingCode = meetingCreate.data.meeting.meetingCode as string;

    // Create second meeting to verify strict cross-meeting isolation
    const otherMeetingCreate = await apiJson('/api/meetings', {
      method: 'POST',
      token: hostToken,
      body: { title: `Other Meeting ${suffix}` },
    });
    assert.equal(otherMeetingCreate.status, 201);
    const otherCode = otherMeetingCreate.data.meeting.meetingCode as string;

    let hostSock: Socket | null = null;
    let p1Sock: Socket | null = null;
    let p2Sock: Socket | null = null;

    try {
      // Invite Alice and Bob
      const invBulk = await apiJson(`/api/meetings/${encodeURIComponent(meetingCode)}/invitations/bulk`, {
        method: 'POST',
        token: hostToken,
        body: { usernames: [p1Creds.username, p2Creds.username] },
      });
      assert.equal(invBulk.status, 200);

      // Outsider blocked from Polls & Q&A state & report
      const outState = await apiJson(`/api/polls-qa/${encodeURIComponent(meetingCode)}/state`, {
        token: outToken,
      });
      assert.equal(outState.status, 403);

      // Participant blocked from host-only poll creation
      const p1CreatePoll = await apiJson(`/api/polls-qa/${encodeURIComponent(meetingCode)}/polls`, {
        method: 'POST',
        token: p1Token,
        body: { title: 'Unauthorized Poll', options: ['A', 'B'] },
      });
      assert.equal(p1CreatePoll.status, 403);

      // Host and Alice authorize lobby join (mirrors SYNORA lobby join flow)
      const hostLobby = await apiJson(`/api/meetings/${encodeURIComponent(meetingCode)}/join`, {
        method: 'POST',
        token: hostToken,
      });
      assert.equal(hostLobby.status, 200);

      const p1Lobby = await apiJson(`/api/meetings/${encodeURIComponent(meetingCode)}/join`, {
        method: 'POST',
        token: p1Token,
      });
      assert.equal(p1Lobby.status, 200);

      // Connect Host and Alice sockets (Bob stays disconnected first to test late joiner sync)
      hostSock = await connectSocket(hostToken);
      p1Sock = await connectSocket(p1Token);

      const hostJoinAck = await emitAck(hostSock, 'meeting:join', { meetingCode });
      const p1JoinAck = await emitAck(p1Sock, 'meeting:join', { meetingCode });
      assert.equal(hostJoinAck.ok, true);
      assert.equal(p1JoinAck.ok, true);

      // 1. Host creates a DRAFT poll, then launches it and receives live socket sync on Alice's socket
      const draftRes = await apiJson(`/api/polls-qa/${encodeURIComponent(meetingCode)}/polls`, {
        method: 'POST',
        token: hostToken,
        body: {
          title: 'Choose Architecture Demo',
          options: ['WebRTC Mesh', 'SFU Roadmap'],
          allowMultipleChoice: false,
          isAnonymous: false,
          allowVoteChange: true,
          resultsVisibility: 'live',
          launchImmediately: false,
        },
      });
      assert.equal(draftRes.status, 201);
      const pollId = draftRes.data.poll.pollId as string;
      assert.equal(draftRes.data.poll.status, 'draft');

      // Draft polls must NOT appear to participants
      const p1DraftCheck = await apiJson(`/api/polls-qa/${encodeURIComponent(meetingCode)}/state`, {
        token: p1Token,
      });
      assert.equal(p1DraftCheck.data.polls.length, 0);

      // Launch poll & await poll:started on Alice's socket
      const startedWait = waitForEvent(
        p1Sock,
        'poll:started',
        (ev) => ev.poll?.pollId === pollId,
      );
      const startRes = await apiJson(
        `/api/polls-qa/${encodeURIComponent(meetingCode)}/polls/${pollId}/start`,
        { method: 'POST', token: hostToken },
      );
      assert.equal(startRes.status, 200);
      assert.equal(startRes.data.poll.status, 'active');

      const startedEvent = await startedWait;
      assert.equal(startedEvent.poll.status, 'active');

      // 2. Alice votes via REST & updates her vote; Bob joins late and fetches active poll via state
      const opt1 = startRes.data.poll.options[0].optionId as string;
      const opt2 = startRes.data.poll.options[1].optionId as string;

      const hostResultWait = waitForEvent(
        hostSock,
        'poll:results-updated',
        (ev) => ev.poll?.pollId === pollId && ev.poll?.totalVotersCount === 1,
      );
      const p1Vote = await apiJson(
        `/api/polls-qa/${encodeURIComponent(meetingCode)}/polls/${pollId}/vote`,
        { method: 'POST', token: p1Token, body: { optionIds: [opt1] } },
      );
      assert.equal(p1Vote.status, 200);
      assert.equal(p1Vote.data.poll.hasVoted, true);
      const hostResEvent = await hostResultWait;
      // Named poll shows Alice to Host!
      assert.equal(hostResEvent.poll.options[0].voters[0].username, p1Creds.username);

      // Update vote (allowVoteChange: true)
      const p1UpdateVote = await apiJson(
        `/api/polls-qa/${encodeURIComponent(meetingCode)}/polls/${pollId}/vote`,
        { method: 'POST', token: p1Token, body: { optionIds: [opt2] } },
      );
      assert.equal(p1UpdateVote.status, 200);
      assert.equal(p1UpdateVote.data.isUpdate, true);
      assert.equal(p1UpdateVote.data.poll.options[0].voteCount, 0);
      assert.equal(p1UpdateVote.data.poll.options[1].voteCount, 1);

      // Bob joins late -> authorizes lobby, fetches active state AND votes via Socket.IO
      const p2Lobby = await apiJson(`/api/meetings/${encodeURIComponent(meetingCode)}/join`, {
        method: 'POST',
        token: p2Token,
      });
      assert.equal(p2Lobby.status, 200);

      p2Sock = await connectSocket(p2Token);
      const p2JoinAck = await emitAck(p2Sock, 'meeting:join', { meetingCode });
      assert.equal(p2JoinAck.ok, true);

      const p2LateState = await apiJson(`/api/polls-qa/${encodeURIComponent(meetingCode)}/state`, {
        token: p2Token,
      });
      assert.equal(p2LateState.status, 200);
      assert.equal(p2LateState.data.polls.length, 1);
      assert.equal(p2LateState.data.polls[0].pollId, pollId);

      const p2SocketVote = await emitAck(p2Sock, 'poll:vote', {
        meetingCode,
        pollId,
        optionIds: [opt1],
      });
      assert.equal(p2SocketVote.ok, true);
      assert.equal(p2SocketVote.poll.totalVotersCount, 2);

      // Cross-meeting poll vote rejected
      const crossVote = await apiJson(
        `/api/polls-qa/${encodeURIComponent(otherCode)}/polls/${pollId}/vote`,
        { method: 'POST', token: hostToken, body: { optionIds: [opt1] } },
      );
      assert.equal(crossVote.status, 404);

      // Pause blocks voting -> Reopen resumes -> Close ends poll
      const pauseRes = await apiJson(
        `/api/polls-qa/${encodeURIComponent(meetingCode)}/polls/${pollId}/pause`,
        { method: 'POST', token: hostToken },
      );
      assert.equal(pauseRes.status, 200);
      assert.equal(pauseRes.data.poll.status, 'paused');

      const voteWhilePaused = await apiJson(
        `/api/polls-qa/${encodeURIComponent(meetingCode)}/polls/${pollId}/vote`,
        { method: 'POST', token: p2Token, body: { optionIds: [opt2] } },
      );
      assert.equal(voteWhilePaused.status, 409);

      const closeRes = await apiJson(
        `/api/polls-qa/${encodeURIComponent(meetingCode)}/polls/${pollId}/close`,
        { method: 'POST', token: hostToken },
      );
      assert.equal(closeRes.status, 200);
      assert.equal(closeRes.data.poll.status, 'closed');

      const reopenRes = await apiJson(
        `/api/polls-qa/${encodeURIComponent(meetingCode)}/polls/${pollId}/reopen`,
        { method: 'POST', token: hostToken },
      );
      assert.equal(reopenRes.status, 200);
      assert.equal(reopenRes.data.poll.status, 'active');

      // 3. Anonymous multiple-choice poll + after_close privacy + duplicate vote blocked
      const anonPollCreate = await apiJson(
        `/api/polls-qa/${encodeURIComponent(meetingCode)}/polls`,
        {
          method: 'POST',
          token: hostToken,
          body: {
            title: 'Feedback Areas (Anonymous)',
            options: ['Audio Quality', 'Screen Share', 'Polls Speed'],
            allowMultipleChoice: true,
            isAnonymous: true,
            allowVoteChange: false,
            resultsVisibility: 'after_close',
            launchImmediately: true,
          },
        },
      );
      assert.equal(anonPollCreate.status, 201);
      const anonPollId = anonPollCreate.data.poll.pollId as string;
      const aOpt1 = anonPollCreate.data.poll.options[0].optionId as string;
      const aOpt2 = anonPollCreate.data.poll.options[1].optionId as string;

      const aliceAnonVote = await apiJson(
        `/api/polls-qa/${encodeURIComponent(meetingCode)}/polls/${anonPollId}/vote`,
        { method: 'POST', token: p1Token, body: { optionIds: [aOpt1, aOpt2] } },
      );
      assert.equal(aliceAnonVote.status, 200);
      // Results hidden from Alice until poll closes!
      assert.equal(aliceAnonVote.data.poll.resultsVisibleToViewer, false);
      assert.equal(aliceAnonVote.data.poll.options[0].voteCount, null);

      // Duplicate vote attempt blocked (409)
      const aliceDupVote = await apiJson(
        `/api/polls-qa/${encodeURIComponent(meetingCode)}/polls/${anonPollId}/vote`,
        { method: 'POST', token: p1Token, body: { optionIds: [aOpt2] } },
      );
      assert.equal(aliceDupVote.status, 409);

      // Host sees tallies immediately, WITHOUT voter names
      const hostStateMid = await apiJson(
        `/api/polls-qa/${encodeURIComponent(meetingCode)}/state`,
        { token: hostToken },
      );
      const hostAnonPoll = hostStateMid.data.polls.find((p: any) => p.pollId === anonPollId);
      assert.equal(hostAnonPoll.resultsVisibleToViewer, true);
      assert.equal(hostAnonPoll.totalVotersCount, 1);
      assert.equal(hostAnonPoll.totalVotesSubmitted, 2);
      assert.equal(hostAnonPoll.options[0].voters, undefined);

      // 4. Q&A Lifecycle: submit -> upvote -> moderation queue -> approve/reject/pin/answer
      const qSubmitWait = waitForEvent(
        hostSock,
        'qa:question-submitted',
        (ev) => ev.question?.text === 'Can we share slides after this call?',
      );
      const q1Res = await apiJson(`/api/polls-qa/${encodeURIComponent(meetingCode)}/questions`, {
        method: 'POST',
        token: p1Token,
        body: { text: 'Can we share slides after this call?', isAnonymous: true },
      });
      assert.equal(q1Res.status, 201);
      assert.equal(q1Res.data.question.authorUsername, null);
      assert.equal(q1Res.data.question.authorDisplayName, 'Anonymous Participant');
      const q1Id = q1Res.data.question.questionId as string;
      await qSubmitWait;

      // Bob upvotes via Socket.IO
      const bobUpvote = await emitAck(p2Sock, 'qa:upvote', {
        meetingCode,
        questionId: q1Id,
      });
      assert.equal(bobUpvote.ok, true);
      assert.equal(bobUpvote.question.upvoteCount, 1);

      // Host pins and answers Q1
      const pinRes = await apiJson(
        `/api/polls-qa/${encodeURIComponent(meetingCode)}/questions/${q1Id}/moderate`,
        { method: 'POST', token: hostToken, body: { action: 'pin' } },
      );
      assert.equal(pinRes.status, 200);
      assert.equal(pinRes.data.question.isPinned, true);

      const answerRes = await apiJson(
        `/api/polls-qa/${encodeURIComponent(meetingCode)}/questions/${q1Id}/moderate`,
        {
          method: 'POST',
          token: hostToken,
          body: { action: 'answer', answerText: 'Yes, uploaded in workspace right after.' },
        },
      );
      assert.equal(answerRes.status, 200);
      assert.equal(answerRes.data.question.status, 'answered');

      // Enable Q&A Pre-moderation -> Bob's question stays pending until approved
      const modSettingsRes = await apiJson(
        `/api/polls-qa/${encodeURIComponent(meetingCode)}/qa-settings`,
        { method: 'PATCH', token: hostToken, body: { qaModerationRequired: true } },
      );
      assert.equal(modSettingsRes.status, 200);
      assert.equal(modSettingsRes.data.qaModerationRequired, true);

      const q2Res = await apiJson(`/api/polls-qa/${encodeURIComponent(meetingCode)}/questions`, {
        method: 'POST',
        token: p2Token,
        body: { text: 'What is the Q3 release target?', isAnonymous: false },
      });
      assert.equal(q2Res.status, 201);
      assert.equal(q2Res.data.question.status, 'pending');
      const q2Id = q2Res.data.question.questionId as string;

      // Alice CANNOT see Bob's pending question yet
      const p1MidQa = await apiJson(`/api/polls-qa/${encodeURIComponent(meetingCode)}/state`, {
        token: p1Token,
      });
      assert.equal(p1MidQa.data.questions.some((q: any) => q.questionId === q2Id), false);

      // Upvoting a pending question is rejected
      const upvotePending = await apiJson(
        `/api/polls-qa/${encodeURIComponent(meetingCode)}/questions/${q2Id}/upvote`,
        { method: 'POST', token: p1Token },
      );
      assert.equal(upvotePending.status, 409);

      // Non-host cannot moderate Q&A
      const p1ModAttempt = await apiJson(
        `/api/polls-qa/${encodeURIComponent(meetingCode)}/questions/${q2Id}/moderate`,
        { method: 'POST', token: p1Token, body: { action: 'approve' } },
      );
      assert.equal(p1ModAttempt.status, 403);

      // Host approves Q2 -> now Alice sees it and can upvote
      const approveRes = await apiJson(
        `/api/polls-qa/${encodeURIComponent(meetingCode)}/questions/${q2Id}/moderate`,
        { method: 'POST', token: hostToken, body: { action: 'approve' } },
      );
      assert.equal(approveRes.status, 200);
      assert.equal(approveRes.data.question.status, 'approved');

      // 5. Verify live chat & engagement dashboard still work cleanly + poll_response recorded
      const chatAck = await emitAck(p1Sock, 'chat:send', {
        meetingCode,
        content: 'Quick regression test message in Phase 10',
      });
      assert.equal(chatAck.ok, true);

      const hostDash = await apiJson(
        `/api/engagement/${encodeURIComponent(meetingCode)}/host-dashboard`,
        { token: hostToken },
      );
      assert.equal(hostDash.status, 200);
      const aliceCard = hostDash.data.participants.find(
        (c: any) => c.username === p1Creds.username,
      );
      assert.ok(aliceCard);
      assert.equal(aliceCard.signalAvailability.polls, 'available');

      // 6. End Meeting -> automatically closes active polls cleanly and preserves Meeting-End Report
      const endRes = await apiJson(`/api/meetings/${encodeURIComponent(meetingCode)}/end`, {
        method: 'POST',
        token: hostToken,
      });
      assert.equal(endRes.status, 200);

      // Report accessible & shows closed polls, votes, and Q&A summary
      const reportRes = await apiJson(
        `/api/polls-qa/${encodeURIComponent(meetingCode)}/report`,
        { token: hostToken },
      );
      assert.equal(reportRes.status, 200);
      const report = reportRes.data.report;
      assert.equal(report.meetingStatus, 'ended');
      assert.equal(report.summaryStats.totalPolls, 2);
      assert.equal(report.summaryStats.closedPolls, 2);
      assert.equal(report.summaryStats.totalPollVotesSubmitted, 4); // 2 selections in poll1 + 2 in poll2
      assert.equal(report.summaryStats.answeredQuestions, 1);
      assert.equal(report.summaryStats.unansweredQuestions, 1);
      assert.equal(report.summaryStats.totalQuestionUpvotes, 1);

      // Attendance report remains clean without duplicate entries
      const attRes = await apiJson(`/api/attendance/${encodeURIComponent(meetingCode)}`, {
        token: hostToken,
      });
      assert.equal(attRes.status, 200);
      assert.equal(attRes.data.attendanceSummary.uniqueJoinedCount >= 3, true);
    } finally {
      hostSock?.disconnect();
      p1Sock?.disconnect();
      p2Sock?.disconnect();
      await apiJson(`/api/meetings/${encodeURIComponent(meetingCode)}/end`, {
        method: 'POST',
        token: hostToken,
      }).catch(() => {});
      await apiJson(`/api/meetings/${encodeURIComponent(otherCode)}/end`, {
        method: 'POST',
        token: hostToken,
      }).catch(() => {});
    }
  });
});
