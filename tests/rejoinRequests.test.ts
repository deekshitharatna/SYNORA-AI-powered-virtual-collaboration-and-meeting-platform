import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { io as ioClient, type Socket } from 'socket.io-client';

const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';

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

function connectSocket(token: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = ioClient(BASE_URL, {
      path: '/socket.io',
      transports: ['polling', 'websocket'],
      auth: { token },
      timeout: 8000,
    });
    const timer = setTimeout(() => {
      s.disconnect();
      reject(new Error('Socket connection timed out'));
    }, 8000);
    s.once('connect', () => {
      clearTimeout(timer);
      resolve(s);
    });
    s.once('connect_error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function emitAck(socket: Socket, event: string, payload: unknown): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    socket.emit(event, payload, (res: Record<string, unknown>) => resolve(res));
  });
}

function waitForSocketEvent<T = Record<string, unknown>>(
  socket: Socket,
  event: string,
  predicate?: (data: T) => boolean,
  timeoutMs = 10_000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for socket event: ${event}`));
    }, timeoutMs);
    const handler = (data: T) => {
      if (predicate && !predicate(data)) return;
      clearTimeout(timer);
      socket.off(event, handler);
      resolve(data);
    };
    socket.on(event, handler);
  });
}

describe('Phase 4.5 Stabilization: MongoDB Rejoin Requests, Global Host Notifications & Approval/Rejection Workflow', () => {
  it('persists rejoin requests in MongoDB, notifies host on Dashboard and in-meeting, enforces reject/re-request/approve, auth guards, duplicate & race handling, and ended-meeting checks', async () => {
    const stamp = Date.now();
    let hostToken = '';
    let partToken = '';
    let otherHostToken = '';
    let outsiderToken = '';
    let meetingCode = '';
    let hostDashboardSock: Socket | null = null;
    let hostInRoomSock: Socket | null = null;
    let partSock: Socket | null = null;

    try {
      // Register host, participant, another host, and an uninvited outsider
      const hostUsername = `rjhost_${stamp}`;
      const hostReg = await apiJson('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          displayName: 'Rejoin Host',
          username: hostUsername,
          email: `rjhost_${stamp}@example.com`,
          password: 'StrongPassword!45',
        }),
      });
      assert.equal(hostReg.status, 201);
      hostToken = String(hostReg.body.token);

      const partUsername = `rjpart_${stamp}`;
      const partReg = await apiJson('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          displayName: 'Rejoin Participant',
          username: partUsername,
          email: `rjpart_${stamp}@example.com`,
          password: 'StrongPassword!45',
        }),
      });
      assert.equal(partReg.status, 201);
      partToken = String(partReg.body.token);

      const otherHostReg = await apiJson('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          displayName: 'Other Host',
          username: `rjother_${stamp}`,
          email: `rjother_${stamp}@example.com`,
          password: 'StrongPassword!45',
        }),
      });
      assert.equal(otherHostReg.status, 201);
      otherHostToken = String(otherHostReg.body.token);

      const outsiderReg = await apiJson('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          displayName: 'Outsider',
          username: `rjout_${stamp}`,
          email: `rjout_${stamp}@example.com`,
          password: 'StrongPassword!45',
        }),
      });
      assert.equal(outsiderReg.status, 201);
      outsiderToken = String(outsiderReg.body.token);

      // Host creates meeting with threshold=2 & autoRemovalEnabled=true
      const created = await apiJson('/api/meetings', {
        method: 'POST',
        token: hostToken,
        body: JSON.stringify({
          title: `Rejoin Persistence ${stamp}`,
          settings: {
            enableToxicityDetection: true,
            enableChatToxicity: true,
            autoModerationEnabled: true,
            autoRemovalEnabled: true,
            moderationViolationThreshold: 2,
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

      // Join lobby
      assert.equal(
        (await apiJson(`/api/meetings/${meetingCode}/join`, { method: 'POST', token: hostToken })).status,
        200,
      );
      assert.equal(
        (await apiJson(`/api/meetings/${meetingCode}/join`, { method: 'POST', token: partToken })).status,
        200,
      );

      // Host connects a Dashboard socket (never calls meeting:join) AND an in-meeting socket
      hostDashboardSock = await connectSocket(hostToken);
      hostInRoomSock = await connectSocket(hostToken);
      partSock = await connectSocket(partToken);

      assert.equal(
        (await emitAck(hostInRoomSock, 'meeting:join', { meetingCode, audioEnabled: false, videoEnabled: false })).ok,
        true,
      );
      assert.equal(
        (await emitAck(partSock, 'meeting:join', { meetingCode, audioEnabled: false, videoEnabled: false })).ok,
        true,
      );

      // Participant gets auto-removed after 2 confirmed violations
      const warn1 = waitForSocketEvent(partSock, 'moderation:warning');
      await emitAck(partSock, 'chat:send', {
        meetingCode,
        content: 'You are a completely useless idiot, shut up!',
      });
      await warn1;

      const revokedEv = waitForSocketEvent(partSock, 'meeting:revoked');
      await emitAck(partSock, 'chat:send', {
        meetingCode,
        content: 'Fuck off you stupid piece of shit loser!',
      });
      await revokedEv;

      // Outsider cannot request re-entry for a meeting they aren't in
      const outsiderReentry = await apiJson(`/api/moderation/${meetingCode}/request-reentry`, {
        method: 'POST',
        token: outsiderToken,
        body: JSON.stringify({ note: 'Let me in' }),
      });
      assert.equal(outsiderReentry.status, 403);

      // Participant submits re-entry request -> persisted in MongoDB & delivered globally to host
      const dashReqPromise = waitForSocketEvent(
        hostDashboardSock,
        'moderation:reentry-requested',
        (d) => (d.request as Record<string, unknown> | undefined)?.meetingCode === meetingCode,
      );
      const roomReqPromise = waitForSocketEvent(
        hostInRoomSock,
        'moderation:reentry-requested',
        (d) => (d.request as Record<string, unknown> | undefined)?.meetingCode === meetingCode,
      );
      const dashAlertPromise = waitForSocketEvent(
        hostDashboardSock,
        'moderation:host-alert',
        (d) => d.meetingCode === meetingCode && d.type === 'reentry_requested',
      );

      const submitRes = await apiJson(`/api/moderation/${meetingCode}/request-reentry`, {
        method: 'POST',
        token: partToken,
        body: JSON.stringify({ note: 'Apologies, please allow me back in.' }),
      });
      assert.equal(submitRes.status, 200);
      assert.equal(submitRes.body.alreadyPending, false);
      const firstRequest = submitRes.body.request as Record<string, unknown>;
      assert.ok(firstRequest.requestId);
      assert.equal(firstRequest.status, 'pending');
      assert.equal(firstRequest.participantUsername, partUsername);
      assert.equal(firstRequest.violationCount, 2);
      assert.equal(firstRequest.violationThreshold, 2);
      assert.equal(firstRequest.message, 'Apologies, please allow me back in.');

      const [dashReqEv, roomReqEv, dashAlertEv] = await Promise.all([
        dashReqPromise,
        roomReqPromise,
        dashAlertPromise,
      ]);
      assert.equal(
        (dashReqEv.request as Record<string, unknown>).requestId,
        firstRequest.requestId,
      );
      assert.equal(
        (roomReqEv.request as Record<string, unknown>).requestId,
        firstRequest.requestId,
      );
      assert.equal(dashAlertEv.targetUsername, partUsername);

      // Duplicate pending submission updates note without creating a second pending record
      const dupRes = await apiJson(`/api/moderation/${meetingCode}/request-reentry`, {
        method: 'POST',
        token: partToken,
        body: JSON.stringify({ note: 'Updated explanation note.' }),
      });
      assert.equal(dupRes.status, 200);
      assert.equal(dupRes.body.alreadyPending, true);
      assert.equal((dupRes.body.request as Record<string, unknown>).requestId, firstRequest.requestId);

      // Host fetches persisted requests via global & meeting-scoped REST endpoints
      const hostListGlobal = await apiJson('/api/moderation/host/rejoin-requests?status=pending', {
        token: hostToken,
      });
      assert.equal(hostListGlobal.status, 200);
      const globalReqs = hostListGlobal.body.requests as Array<Record<string, unknown>>;
      const matchingGlobal = globalReqs.filter((r) => r.meetingCode === meetingCode);
      assert.equal(matchingGlobal.length, 1);
      assert.equal(matchingGlobal[0].message, 'Updated explanation note.');

      const hostListMeeting = await apiJson(
        `/api/moderation/${meetingCode}/host/rejoin-requests?status=pending`,
        { token: hostToken },
      );
      assert.equal(hostListMeeting.status, 200);
      assert.equal((hostListMeeting.body.requests as unknown[]).length, 1);

      // Unauthorized users cannot list/approve/reject another host's requests
      assert.equal(
        (await apiJson(`/api/moderation/${meetingCode}/host/rejoin-requests`, { token: partToken })).status,
        403,
      );
      assert.equal(
        (
          await apiJson(`/api/moderation/host/rejoin-requests/${firstRequest.requestId}/approve`, {
            method: 'POST',
            token: partToken,
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await apiJson(`/api/moderation/host/rejoin-requests/${firstRequest.requestId}/reject`, {
            method: 'POST',
            token: otherHostToken,
          })
        ).status,
        403,
      );

      // Host REJECTS first request -> participant receives moderation:reentry-rejected & stays blocked
      const rejectedSockPromise = waitForSocketEvent(
        partSock,
        'moderation:reentry-rejected',
        (d) => d.meetingCode === meetingCode,
      );
      const dashResolvedRejectPromise = waitForSocketEvent(
        hostDashboardSock,
        'moderation:reentry-resolved',
        (d) => (d.request as Record<string, unknown> | undefined)?.requestId === firstRequest.requestId,
      );
      const rejectRes = await apiJson(
        `/api/moderation/host/rejoin-requests/${firstRequest.requestId}/reject`,
        { method: 'POST', token: hostToken },
      );
      assert.equal(rejectRes.status, 200);
      assert.equal((rejectRes.body.request as Record<string, unknown>).status, 'rejected');

      await Promise.all([rejectedSockPromise, dashResolvedRejectPromise]);

      // Verify removal-status reflects 'rejected' & direct join still blocked (REST 403 + Socket ok=false)
      const statusAfterReject = await apiJson(`/api/moderation/${meetingCode}/removal-status`, {
        token: partToken,
      });
      assert.equal(statusAfterReject.status, 200);
      assert.equal(
        (statusAfterReject.body.removalStatus as Record<string, unknown>).rejoinStatus,
        'rejected',
      );
      assert.equal(
        (await apiJson(`/api/meetings/${meetingCode}/join`, { method: 'POST', token: partToken })).status,
        403,
      );
      assert.equal(
        (await emitAck(partSock, 'meeting:join', { meetingCode, audioEnabled: false, videoEnabled: false })).ok,
        false,
      );

      // Participant submits a NEW re-entry request after rejection
      const submitSecond = await apiJson(`/api/moderation/${meetingCode}/request-reentry`, {
        method: 'POST',
        token: partToken,
        body: JSON.stringify({ note: 'Second request after reflection.' }),
      });
      assert.equal(submitSecond.status, 200);
      assert.equal(submitSecond.body.alreadyPending, false);
      const secondRequestId = String((submitSecond.body.request as Record<string, unknown>).requestId);
      assert.notEqual(secondRequestId, firstRequest.requestId);

      // Concurrent approve race on secondRequestId: exactly 1 succeeds (200), second returns 409
      const approvedSockPromise = waitForSocketEvent(
        partSock,
        'moderation:reentry-approved',
        (d) => d.meetingCode === meetingCode,
      );
      const [rA, rB] = await Promise.all([
        apiJson(`/api/moderation/host/rejoin-requests/${secondRequestId}/approve`, {
          method: 'POST',
          token: hostToken,
        }),
        apiJson(`/api/moderation/host/rejoin-requests/${secondRequestId}/approve`, {
          method: 'POST',
          token: hostToken,
        }),
      ]);
      const statuses = [rA.status, rB.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 409]);

      const approvedSockEv = await approvedSockPromise;
      assert.equal(approvedSockEv.requestId, secondRequestId);

      // Participant can now rejoin cleanly
      const joinAfterApprove = await apiJson(`/api/meetings/${meetingCode}/join`, {
        method: 'POST',
        token: partToken,
      });
      assert.equal(joinAfterApprove.status, 200);

      // Host pending queue is now empty for this meeting
      const pendingEndCheck = await apiJson(
        `/api/moderation/${meetingCode}/host/rejoin-requests?status=pending`,
        { token: hostToken },
      );
      assert.equal(pendingEndCheck.status, 200);
      assert.equal((pendingEndCheck.body.requests as unknown[]).length, 0);

      // End meeting -> requests/approvals cannot proceed on ended meetings
      assert.equal(
        (await apiJson(`/api/meetings/${meetingCode}/end`, { method: 'POST', token: hostToken })).status,
        200,
      );
      const endedReentry = await apiJson(`/api/moderation/${meetingCode}/request-reentry`, {
        method: 'POST',
        token: partToken,
        body: JSON.stringify({ note: 'After end' }),
      });
      assert.equal(endedReentry.status, 400);
    } finally {
      hostDashboardSock?.disconnect();
      hostInRoomSock?.disconnect();
      partSock?.disconnect();
      if (meetingCode && hostToken) {
        await fetch(`${BASE_URL}/api/meetings/${meetingCode}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${hostToken}` },
        }).catch(() => {});
      }
    }
  });

  it('persists approved rejoin clearance across fresh session restore (browser-refresh equivalent) and restores Socket.IO room + chat access', async () => {
    const stamp = Date.now() + 1;
    let hostToken = '';
    let partToken = '';
    let meetingCode = '';
    let hostSock: Socket | null = null;
    let partSockBefore: Socket | null = null;
    let partSockAfterRefresh: Socket | null = null;

    try {
      const hostReg = await apiJson('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          displayName: 'Refresh Host',
          username: `rfhost_${stamp}`,
          email: `rfhost_${stamp}@example.com`,
          password: 'StrongPassword!45',
        }),
      });
      assert.equal(hostReg.status, 201);
      hostToken = String(hostReg.body.token);

      const partUsername = `rfpart_${stamp}`;
      const partReg = await apiJson('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          displayName: 'Refresh Part',
          username: partUsername,
          email: `rfpart_${stamp}@example.com`,
          password: 'StrongPassword!45',
        }),
      });
      assert.equal(partReg.status, 201);
      partToken = String(partReg.body.token);

      const created = await apiJson('/api/meetings', {
        method: 'POST',
        token: hostToken,
        body: JSON.stringify({
          title: `Refresh Rejoin E2E ${stamp}`,
          settings: {
            enableToxicityDetection: true,
            enableChatToxicity: true,
            autoModerationEnabled: true,
            autoRemovalEnabled: true,
            moderationViolationThreshold: 2,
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

      assert.equal(
        (await apiJson(`/api/meetings/${meetingCode}/join`, { method: 'POST', token: hostToken })).status,
        200,
      );
      const initialJoin = await apiJson(`/api/meetings/${meetingCode}/join`, {
        method: 'POST',
        token: partToken,
      });
      assert.equal(initialJoin.status, 200);
      const initialVerifiedAt = String(
        (initialJoin.body.lobbyAccess as Record<string, unknown>).verifiedAt,
      );

      hostSock = await connectSocket(hostToken);
      partSockBefore = await connectSocket(partToken);

      assert.equal(
        (await emitAck(hostSock, 'meeting:join', { meetingCode, audioEnabled: false, videoEnabled: false })).ok,
        true,
      );
      assert.equal(
        (await emitAck(partSockBefore, 'meeting:join', { meetingCode, audioEnabled: false, videoEnabled: false })).ok,
        true,
      );

      // Trigger auto-removal
      const w1 = waitForSocketEvent(partSockBefore, 'moderation:warning');
      await emitAck(partSockBefore, 'chat:send', {
        meetingCode,
        content: 'You are a complete idiot, stop talking.',
      });
      await w1;

      const revoked = waitForSocketEvent(partSockBefore, 'meeting:revoked');
      await emitAck(partSockBefore, 'chat:send', {
        meetingCode,
        content: 'Fuck off you stupid piece of shit!',
      });
      await revoked;

      // Disconnect old participant socket to simulate tab close / refresh after removal
      partSockBefore.disconnect();
      partSockBefore = null;

      // Participant requests re-entry and host approves via request endpoint
      const reqRes = await apiJson(`/api/moderation/${meetingCode}/request-reentry`, {
        method: 'POST',
        token: partToken,
        body: JSON.stringify({ note: 'I will keep the chat respectful.' }),
      });
      assert.equal(reqRes.status, 200);
      const requestId = String((reqRes.body.request as Record<string, unknown>).requestId);

      const approveRes = await apiJson(`/api/moderation/host/rejoin-requests/${requestId}/approve`, {
        method: 'POST',
        token: hostToken,
      });
      assert.equal(approveRes.status, 200);
      assert.equal((approveRes.body.request as Record<string, unknown>).status, 'approved');

      // Browser-refresh sequence:
      // 1) /api/auth/me validates persistent session
      const meRes = await apiJson('/api/auth/me', { token: partToken });
      assert.equal(meRes.status, 200);
      assert.equal((meRes.body.user as Record<string, unknown>).username, partUsername);

      // 2) /api/moderation/:code/removal-status reflects cleared restriction ('approved', removed: false)
      const removalRes = await apiJson(`/api/moderation/${meetingCode}/removal-status`, {
        token: partToken,
      });
      assert.equal(removalRes.status, 200);
      const removalStatus = removalRes.body.removalStatus as Record<string, unknown>;
      assert.equal(removalStatus.removed, false);
      assert.equal(removalStatus.rejoinStatus, 'approved');

      // 3) POST /api/meetings/:code/join succeeds with original meetingCode & fresh lobbyAccess.verifiedAt
      const refreshJoin = await apiJson(`/api/meetings/${meetingCode}/join`, {
        method: 'POST',
        token: partToken,
      });
      assert.equal(refreshJoin.status, 200);
      const refreshedMeeting = refreshJoin.body.meeting as Record<string, unknown>;
      const refreshedAccess = refreshJoin.body.lobbyAccess as Record<string, unknown>;
      assert.equal(refreshedMeeting.meetingCode, meetingCode);
      assert.notEqual(String(refreshedAccess.verifiedAt), initialVerifiedAt);

      // 4) Fresh Socket.IO connection rejoins room and delivers chat without restriction
      partSockAfterRefresh = await connectSocket(partToken);
      const rejoinAck = await emitAck(partSockAfterRefresh, 'meeting:join', {
        meetingCode,
        audioEnabled: false,
        videoEnabled: false,
      });
      assert.equal(rejoinAck.ok, true);

      const hostReceivesChat = waitForSocketEvent(
        hostSock,
        'chat:message',
        (d) =>
          d.senderUsername === partUsername &&
          d.content === 'Thank you for letting me rejoin.',
      );
      const chatAck = await emitAck(partSockAfterRefresh, 'chat:send', {
        meetingCode,
        content: 'Thank you for letting me rejoin.',
      });
      assert.equal(chatAck.ok, true);
      await hostReceivesChat;

      // 5) Violation state is reset cleanly (0 violations, warningLevel 0)
      const modStatus = await apiJson(`/api/moderation/${meetingCode}/me`, {
        token: partToken,
      });
      assert.equal(modStatus.status, 200);
      const myState = modStatus.body.state as Record<string, unknown>;
      assert.equal(myState.removed, false);
      assert.equal(myState.activeViolationCount, 0);
      assert.equal(myState.warningLevel, 0);
    } finally {
      hostSock?.disconnect();
      partSockBefore?.disconnect();
      partSockAfterRefresh?.disconnect();
      if (meetingCode && hostToken) {
        await fetch(`${BASE_URL}/api/meetings/${meetingCode}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${hostToken}` },
        }).catch(() => {});
      }
    }
  });
});

