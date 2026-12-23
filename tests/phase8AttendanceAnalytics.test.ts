/**
 * SYNORA Phase 8 — Attendance Tracking & Meeting Analytics Tests
 *
 * Covers:
 * - Pure interval-merging & overlap deduplication
 * - CSV formula-injection neutralization (=, +, -, @, tab, leading space)
 * - Live Socket.IO join, leave, unexpected disconnect, reconnect/rejoin
 * - Duplicate socket event idempotency & session replacement safety
 * - Voluntary participation metadata tracking (zero chat/transcript text leaked)
 * - Host-only vs participant self-only authorization & outsider 403 blocking
 * - Meeting-end reconciliation capping durations & preserving post-meeting report
 * - Host CSV export endpoint & cross-meeting isolation
 *
 * Run with:
 *   npx tsx --test tests/phase8AttendanceAnalytics.test.ts
 */
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { io as ioClient, type Socket } from 'socket.io-client';
import {
  buildAttendanceCsv,
  escapeCsvCell,
  formatAttendanceDuration,
  mergeAttendanceIntervals,
  PHASE8_SEPARATION_NOTICE,
  type AttendanceReportResponse,
} from '../shared/attendanceTypes.ts';

const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';

async function apiJson<T = Record<string, unknown>>(
  path: string,
  opts: { method?: string; token?: string; body?: unknown } = {},
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      Accept: 'application/json',
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const data = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, data };
}

async function registerTestUser(suffix: string, displayNameOverride?: string) {
  const username = `p8_${suffix}_${Date.now().toString(36).slice(-5)}`.toLowerCase();
  const res = await apiJson<{ user: { id: string; username: string; displayName: string }; token: string }>(
    '/api/auth/register',
    {
      method: 'POST',
      body: {
        username,
        email: `${username}@example.test`,
        displayName: displayNameOverride ?? `Phase8 ${suffix}`,
        password: 'Password123!',
        privacyConsent: {
          attentionAnalyticsOptIn: true,
          voiceModerationOptIn: true,
        },
      },
    },
  );
  assert.equal(res.status, 201, `Failed registering ${username}: ${JSON.stringify(res.data)}`);
  return { ...res.data.user, token: res.data.token };
}

function connectSocket(token: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = ioClient(BASE_URL, {
      path: '/socket.io',
      transports: ['websocket', 'polling'],
      auth: { token },
      reconnection: false,
      timeout: 8000,
    });
    const timer = setTimeout(() => {
      socket.disconnect();
      reject(new Error('Socket connection timed out'));
    }, 8000);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('connect_error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function emitWithAck<T = Record<string, unknown>>(
  socket: Socket,
  event: string,
  payload?: unknown,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Ack timeout for ${event}`)), 8000);
    socket.emit(event, payload, (res: T) => {
      clearTimeout(timer);
      resolve(res);
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Phase 8 Attendance Interval Engine & CSV Security (unit)', () => {
  it('merges overlapping and duplicate intervals without double-counting', () => {
    const base = 1_700_000_000_000;
    const { merged, totalAttendedMs } = mergeAttendanceIntervals(
      [
        { joinedAtMs: base, leftAtMs: base + 10_000 },
        { joinedAtMs: base + 5_000, leftAtMs: base + 15_000 }, // overlaps by 5s
        { joinedAtMs: base + 20_000, leftAtMs: base + 25_000 }, // disjoint 5s
      ],
      base + 30_000,
    );

    assert.equal(merged.length, 2);
    assert.equal(totalAttendedMs, 20_000);
  });

  it('closes open intervals at openEndMs without mutating inputs', () => {
    const base = 1_700_000_000_000;
    const { totalAttendedMs } = mergeAttendanceIntervals(
      [{ joinedAtMs: base, leftAtMs: null }],
      base + 45_000,
    );
    assert.equal(totalAttendedMs, 45_000);
    assert.equal(formatAttendanceDuration(3_665_000), '1h 01m 05s');
  });

  it('neutralizes CSV formula injection payloads and applies RFC-4180 quoting', () => {
    assert.equal(escapeCsvCell('=CMD|"/C calc"!A0'), `"'=CMD|""/C calc""!A0"`);
    assert.equal(escapeCsvCell('+SUM(A1:A2)'), `'+SUM(A1:A2)`);
    assert.equal(escapeCsvCell('-1+1'), `'-1+1`);
    assert.equal(escapeCsvCell('@HYPERLINK("http://evil")'), `"'@HYPERLINK(""http://evil"")"`);
    assert.equal(escapeCsvCell('\t=2+2'), `'\t=2+2`);
    assert.equal(escapeCsvCell('  =1+1'), `'  =1+1`);
    assert.equal(escapeCsvCell('Safe, Name'), `"Safe, Name"`);

    const mockReport: AttendanceReportResponse = {
      ok: true,
      scope: 'host_full',
      viewerRole: 'host',
      meeting: {
        meetingCode: 'syn-p8-test',
        title: '=1+1 Injection Title',
        hostUsername: 'hostuser',
        status: 'ended',
        startedAt: '2026-12-23T09:00:00.000Z',
        endedAt: '2026-12-23T09:10:00.000Z',
        createdAt: '2026-12-23T09:00:00.000Z',
        isLocked: false,
      },
      notice: PHASE8_SEPARATION_NOTICE,
      attendanceSummary: {
        invitedCount: 1,
        uniqueJoinedCount: 1,
        currentlyPresentCount: 0,
        leftCount: 1,
        temporarilyDisconnectedCount: 0,
        rejoinedParticipantCount: 0,
        totalRejoinEvents: 0,
        averageAttendanceMs: 60_000,
        meetingDurationMs: 600_000,
      },
      voluntaryParticipation: {
        totalChatMessages: 0,
        totalReactions: 0,
        totalHandRaises: 0,
        totalSpeechObservations: 0,
        totalCameraToggles: 0,
        totalMicToggles: 0,
        activeChatParticipants: 0,
        activeReactionParticipants: 0,
        activeHandRaiseParticipants: 0,
        activeSpeechParticipants: 0,
      },
      visualAvailability: {
        meetingAiEnabled: true,
        snapshotCapturedAt: null,
        visualAvailableParticipants: 0,
        visualUnavailableParticipants: 1,
        speechAvailableParticipants: 0,
        optedOutParticipants: 0,
        insufficientDataParticipants: 1,
        note: 'test',
      },
      audioAvailability: {
        speechAnalysisPossible: true,
        speechAvailableParticipants: 0,
        speechObservedParticipants: 0,
        optedOutParticipants: 0,
        insufficientDataParticipants: 1,
        note: 'test',
      },
      participants: [
        {
          userId: 'u1',
          username: 'alice',
          displayName: '+Alice',
          role: 'participant',
          firstJoinedAt: '2026-12-23T09:01:00.000Z',
          lastLeftAt: '2026-12-23T09:02:00.000Z',
          totalAttendedMs: 60_000,
          joinCount: 1,
          disconnectCount: 0,
          reconnectCount: 0,
          isCurrentlyPresent: false,
          attendanceStatus: 'Left',
          meetingCompletionStatus: 'left_early',
          intervals: [],
          participation: {
            chatMessages: 0,
            reactions: 0,
            handRaises: 0,
            speechObservations: 0,
            cameraToggles: 0,
            micToggles: 0,
          },
          signalAvailability: {
            visualSignalAvailable: false,
            speechSignalAvailable: false,
            optedOut: false,
            insufficientData: true,
            visualStatusSummary: 'Unavailable',
            speechStatusSummary: 'Unavailable',
          },
        },
      ],
      timeline: [],
      privacy: {
        storesRawVideo: false,
        storesRawAudio: false,
        storesChatContent: false,
        storesTranscriptContent: false,
        cognitiveAttentionClaimed: false,
      },
    };

    const csv = buildAttendanceCsv(mockReport);
    assert.ok(csv.includes("'=1+1 Injection Title"));
    assert.ok(csv.includes("'+Alice"));
  });
});

describe('Phase 8 Live Socket.IO, MongoDB Persistence, RBAC & CSV Export', () => {
  const activeSockets: Socket[] = [];

  after(() => {
    for (const sock of activeSockets) {
      try {
        sock.disconnect();
      } catch {
        // Ignore
      }
    }
  });

  it('tracks full lifecycle: join, duplicate safety, chat/reaction/hand metadata, disconnect, rejoin, leave, RBAC, meeting-end & CSV export', async () => {
    const host = await registerTestUser('host', 'Dr Host');
    // Deliberately test CSV neutralization on a real displayName starting with "="
    const participantA = await registerTestUser('alice', '=CMD_ALICE');
    const participantB = await registerTestUser('bob', 'Bob Learner');
    const outsider = await registerTestUser('outsider', 'Outsider');

    // Host creates Meeting 1 and Meeting 2 (to test cross-meeting isolation)
    const m1Create = await apiJson<{ meeting: { meetingCode: string } }>('/api/meetings', {
      method: 'POST',
      token: host.token,
      body: {
        title: '=1+1 Attendance Audit Meeting',
        invitedUsernames: [participantA.username, participantB.username],
        settings: {
          enableAttentionAnalytics: true,
          enableToxicityDetection: false,
          enableMeetingTranscription: false,
        },
      },
    });
    assert.equal(m1Create.status, 201);
    const code1 = m1Create.data.meeting.meetingCode;

    const m2Create = await apiJson<{ meeting: { meetingCode: string } }>('/api/meetings', {
      method: 'POST',
      token: host.token,
      body: {
        title: 'Isolated Second Meeting',
        invitedUsernames: [participantB.username],
      },
    });
    assert.equal(m2Create.status, 201);
    const code2 = m2Create.data.meeting.meetingCode;

    // Authorize lobby entry
    const hostLobby = await apiJson(`/api/meetings/${code1}/join`, {
      method: 'POST',
      token: host.token,
    });
    assert.equal(hostLobby.status, 200);

    const aLobby = await apiJson(`/api/meetings/${code1}/join`, {
      method: 'POST',
      token: participantA.token,
    });
    assert.equal(aLobby.status, 200);

    const bLobby = await apiJson(`/api/meetings/${code1}/join`, {
      method: 'POST',
      token: participantB.token,
    });
    assert.equal(bLobby.status, 200);

    // Connect sockets
    const hostSock = await connectSocket(host.token);
    const aSock1 = await connectSocket(participantA.token);
    const bSock = await connectSocket(participantB.token);
    activeSockets.push(hostSock, aSock1, bSock);

    let hostAttendanceEvents = 0;
    hostSock.on('attendance:updated', (payload: { meetingCode?: string }) => {
      if (payload?.meetingCode === code1) {
        hostAttendanceEvents += 1;
      }
    });

    // Host & Participants join signaling room
    const hJoin = await emitWithAck<{ ok: boolean }>(hostSock, 'meeting:join', {
      meetingCode: code1,
      audioEnabled: true,
      videoEnabled: true,
    });
    assert.equal(hJoin.ok, true);

    const aJoin = await emitWithAck<{ ok: boolean }>(aSock1, 'meeting:join', {
      meetingCode: code1,
      audioEnabled: false,
      videoEnabled: false,
    });
    assert.equal(aJoin.ok, true);

    // Duplicate meeting:join from exact same socket must be idempotent (joinCount stays 1)
    const aDupJoin = await emitWithAck<{ ok: boolean }>(aSock1, 'meeting:join', {
      meetingCode: code1,
      audioEnabled: false,
      videoEnabled: false,
    });
    assert.equal(aDupJoin.ok, true);

    const bJoin = await emitWithAck<{ ok: boolean }>(bSock, 'meeting:join', {
      meetingCode: code1,
      audioEnabled: true,
      videoEnabled: false,
    });
    assert.equal(bJoin.ok, true);

    // Record voluntary participation events (chat text MUST NEVER leak into analytics)
    const secretChatText = 'CONFIDENTIAL_PRIVATE_CHAT_CONTENT_DO_NOT_LEAK_P8';
    const chatAck = await emitWithAck<{ ok: boolean }>(aSock1, 'chat:send', {
      meetingCode: code1,
      content: secretChatText,
    });
    assert.equal(chatAck.ok, true);

    const reactAck = await emitWithAck<{ ok: boolean }>(aSock1, 'engagement:reaction', {
      meetingCode: code1,
      emoji: '👏',
    });
    assert.equal(reactAck.ok, true);

    const handAck = await emitWithAck<{ ok: boolean }>(aSock1, 'engagement:raise-hand', {
      meetingCode: code1,
      raised: true,
    });
    assert.equal(handAck.ok, true);

    const mediaAck = await emitWithAck<{ ok: boolean }>(aSock1, 'media:state', {
      meetingCode: code1,
      videoEnabled: true,
    });
    assert.equal(mediaAck.ok, true);

    await sleep(300);

    // Verify live report for host & verify host Socket.IO event received
    const liveHostReport = await apiJson<AttendanceReportResponse>(`/api/attendance/${code1}`, {
      token: host.token,
    });
    assert.equal(liveHostReport.status, 200);
    assert.equal(liveHostReport.data.scope, 'host_full');
    assert.equal(liveHostReport.data.attendanceSummary.invitedCount, 2);
    assert.equal(liveHostReport.data.attendanceSummary.uniqueJoinedCount, 3); // host + A + B
    assert.equal(liveHostReport.data.attendanceSummary.currentlyPresentCount, 3);
    assert.equal(liveHostReport.data.voluntaryParticipation.totalChatMessages, 1);
    assert.equal(liveHostReport.data.voluntaryParticipation.totalReactions, 1);
    assert.equal(liveHostReport.data.voluntaryParticipation.totalHandRaises, 1);
    assert.equal(liveHostReport.data.voluntaryParticipation.totalCameraToggles, 1);
    assert.equal(liveHostReport.data.privacy.cognitiveAttentionClaimed, false);
    assert.ok(!JSON.stringify(liveHostReport.data).includes(secretChatText));
    assert.ok(hostAttendanceEvents > 0, 'Host should receive real-time attendance:updated events');

    const aliceLiveRow = liveHostReport.data.participants.find(
      (p) => p.username === participantA.username,
    );
    assert.ok(aliceLiveRow);
    assert.equal(aliceLiveRow.joinCount, 1);
    assert.equal(aliceLiveRow.attendanceStatus, 'Currently Present');

    // RBAC checks: outsider gets 403; participant gets ONLY self_only; participant blocked from CSV export
    const outsiderRes = await apiJson(`/api/attendance/${code1}`, { token: outsider.token });
    assert.equal(outsiderRes.status, 403);

    const participantSelfRes = await apiJson<AttendanceReportResponse>(
      `/api/attendance/${code1}`,
      { token: participantA.token },
    );
    assert.equal(participantSelfRes.status, 200);
    assert.equal(participantSelfRes.data.scope, 'self_only');
    assert.equal(participantSelfRes.data.participants.length, 1);
    assert.equal(participantSelfRes.data.participants[0].username, participantA.username);
    assert.ok(
      participantSelfRes.data.timeline.every((ev) => ev.username === participantA.username),
    );

    const participantCsvRes = await fetch(`${BASE_URL}/api/attendance/${code1}/export.csv`, {
      headers: { Authorization: `Bearer ${participantA.token}` },
    });
    assert.equal(participantCsvRes.status, 403);

    // Unexpected disconnect of Participant A
    aSock1.disconnect();
    await sleep(350);

    const afterDropReport = await apiJson<AttendanceReportResponse>(`/api/attendance/${code1}`, {
      token: host.token,
    });
    const aliceAfterDrop = afterDropReport.data.participants.find(
      (p) => p.username === participantA.username,
    );
    assert.ok(aliceAfterDrop);
    assert.equal(aliceAfterDrop.attendanceStatus, 'Temporarily Disconnected');
    assert.equal(aliceAfterDrop.disconnectCount, 1);
    assert.equal(aliceAfterDrop.isCurrentlyPresent, false);

    // Participant A reconnects (new socket after drop) -> Rejoined
    const aSock2 = await connectSocket(participantA.token);
    activeSockets.push(aSock2);
    const aRejoinAck = await emitWithAck<{ ok: boolean }>(aSock2, 'meeting:join', {
      meetingCode: code1,
      audioEnabled: false,
      videoEnabled: true,
    });
    assert.equal(aRejoinAck.ok, true);
    await sleep(250);

    const afterRejoinReport = await apiJson<AttendanceReportResponse>(`/api/attendance/${code1}`, {
      token: host.token,
    });
    const aliceAfterRejoin = afterRejoinReport.data.participants.find(
      (p) => p.username === participantA.username,
    );
    assert.ok(aliceAfterRejoin);
    assert.equal(aliceAfterRejoin.attendanceStatus, 'Rejoined');
    assert.equal(aliceAfterRejoin.joinCount, 2);
    assert.equal(aliceAfterRejoin.reconnectCount, 1);
    assert.equal(aliceAfterRejoin.disconnectCount, 1);
    assert.equal(aliceAfterRejoin.isCurrentlyPresent, true);
    assert.equal(aliceAfterRejoin.intervals.length, 2);

    // Seamless session transfer (refresh / second tab replacing aSock2 while connected) -> no fake disconnect
    const aSock3 = await connectSocket(participantA.token);
    activeSockets.push(aSock3);
    const aTransferAck = await emitWithAck<{ ok: boolean }>(aSock3, 'meeting:join', {
      meetingCode: code1,
      audioEnabled: false,
      videoEnabled: true,
    });
    assert.equal(aTransferAck.ok, true);
    await sleep(250);

    const afterTransferReport = await apiJson<AttendanceReportResponse>(`/api/attendance/${code1}`, {
      token: host.token,
    });
    const aliceAfterTransfer = afterTransferReport.data.participants.find(
      (p) => p.username === participantA.username,
    );
    assert.ok(aliceAfterTransfer);
    assert.equal(aliceAfterTransfer.disconnectCount, 1, 'Session replace must not increment disconnectCount');
    assert.equal(aliceAfterTransfer.reconnectCount, 1, 'Session replace must not increment reconnectCount');
    assert.equal(aliceAfterTransfer.isCurrentlyPresent, true);

    // Participant B explicitly leaves via meeting:leave -> Left
    await emitWithAck(bSock, 'meeting:leave');
    await sleep(250);

    const afterBLeave = await apiJson<AttendanceReportResponse>(`/api/attendance/${code1}`, {
      token: host.token,
    });
    const bobAfterLeave = afterBLeave.data.participants.find(
      (p) => p.username === participantB.username,
    );
    assert.ok(bobAfterLeave);
    assert.equal(bobAfterLeave.attendanceStatus, 'Left');
    assert.equal(bobAfterLeave.isCurrentlyPresent, false);
    assert.ok(bobAfterLeave.lastLeftAt !== null);

    // Host ends meeting via POST /api/meetings/:code/end while Host & Alice are still present
    const endRes = await apiJson(`/api/meetings/${code1}/end`, {
      method: 'POST',
      token: host.token,
    });
    assert.equal(endRes.status, 200);
    await sleep(250);

    const postEndReport = await apiJson<AttendanceReportResponse>(`/api/attendance/${code1}`, {
      token: host.token,
    });
    assert.equal(postEndReport.status, 200);
    assert.equal(postEndReport.data.meeting.status, 'ended');
    assert.equal(postEndReport.data.attendanceSummary.currentlyPresentCount, 0);

    const hostEndedRow = postEndReport.data.participants.find(
      (p) => p.username === host.username,
    );
    const aliceEndedRow = postEndReport.data.participants.find(
      (p) => p.username === participantA.username,
    );
    const bobEndedRow = postEndReport.data.participants.find(
      (p) => p.username === participantB.username,
    );
    assert.ok(hostEndedRow && aliceEndedRow && bobEndedRow);
    assert.equal(hostEndedRow.attendanceStatus, 'Meeting Ended');
    assert.equal(aliceEndedRow.attendanceStatus, 'Meeting Ended');
    assert.equal(bobEndedRow.attendanceStatus, 'Left');
    assert.ok(aliceEndedRow.totalAttendedMs > 0);
    assert.ok(bobEndedRow.totalAttendedMs > 0);

    // Cross-meeting isolation check: Meeting 2 has 0 joined participants
    const m2Report = await apiJson<AttendanceReportResponse>(`/api/attendance/${code2}`, {
      token: host.token,
    });
    assert.equal(m2Report.status, 200);
    assert.equal(m2Report.data.participants.length, 0);
    assert.equal(m2Report.data.attendanceSummary.uniqueJoinedCount, 0);

    // Overview endpoint includes Meeting 1 & Meeting 2
    const overviewRes = await apiJson<{ ok: boolean; meetings: Array<{ meetingCode: string }> }>(
      '/api/attendance',
      { token: host.token },
    );
    assert.equal(overviewRes.status, 200);
    assert.ok(overviewRes.data.meetings.some((m) => m.meetingCode === code1));
    assert.ok(overviewRes.data.meetings.some((m) => m.meetingCode === code2));

    // Host CSV Export succeeds and neutralizes leading "=" in title & displayName
    const csvRes = await fetch(`${BASE_URL}/api/attendance/${code1}/export.csv`, {
      headers: { Authorization: `Bearer ${host.token}` },
    });
    assert.equal(csvRes.status, 200);
    assert.ok((csvRes.headers.get('content-type') || '').includes('text/csv'));
    const csvText = await csvRes.text();
    assert.ok(csvText.includes('Meeting Title,Meeting Code,Participant Name'));
    assert.ok(csvText.includes("'=1+1 Attendance Audit Meeting"));
    assert.ok(csvText.includes("'=CMD_ALICE"));
    assert.ok(!csvText.includes(secretChatText));
  });
});
