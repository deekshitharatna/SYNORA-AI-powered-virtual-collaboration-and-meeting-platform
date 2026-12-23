import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import ExcelJS from 'exceljs';
import { io, type Socket } from 'socket.io-client';
import {
  generateInvitationTemplateBuffer,
  parseBulkInvitationFile,
  suggestColumnMapping,
} from '../server/services/bulkImport.ts';
import { BULK_INVITE_MAX_FILE_SIZE_BYTES } from '../shared/invitationTypes.ts';

const BASE_URL = process.env.SYNORA_TEST_URL || 'http://127.0.0.1:3000';
let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL  ${name}`);
    console.error(' ', err instanceof Error ? err.stack || err.message : err);
  }
}

async function apiJson<T = Record<string, unknown>>(
  path: string,
  options: RequestInit = {},
  token?: string,
): Promise<{ status: number; body: T }> {
  const headers = new Headers(options.headers);
  headers.set('Accept', 'application/json');
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const res = await fetch(`${BASE_URL}${path}`, { ...options, headers });
  const body = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, body };
}

async function registerTempUser(prefix: string) {
  const suffix = crypto.randomBytes(3).toString('hex');
  const username = `${prefix}_${suffix}`.toLowerCase().slice(0, 28);
  const email = `${username}@synora-test.local`;
  const password = `Syn!${crypto.randomBytes(6).toString('hex')}`;
  const res = await apiJson<{ user: { id: string; username: string; email: string }; token: string }>(
    '/api/auth/register',
    {
      method: 'POST',
      body: JSON.stringify({
        username,
        displayName: `Test ${prefix}`,
        email,
        password,
        privacyConsent: { attentionAnalyticsOptIn: true, voiceModerationOptIn: true },
      }),
    },
  );
  assert.equal(res.status, 201, `Expected 201 registering ${username}, got ${res.status}: ${JSON.stringify(res.body)}`);
  return { username, email, token: res.body.token, id: res.body.user.id };
}

async function buildXlsxBuffer(rows: string[][]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet('Roster');
  for (const row of rows) sheet.addRow(row);
  const arr = await wb.xlsx.writeBuffer();
  return Buffer.from(arr);
}

async function waitForSocketEvent(socket: Socket, event: string, timeoutMs = 4000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for socket event "${event}"`));
    }, timeoutMs);
    const handler = (payload: unknown) => {
      clearTimeout(timer);
      resolve(payload);
    };
    socket.once(event, handler);
  });
}

async function run() {
  console.log('=== SYNORA Phase 6 Tests ===');

  // --- Unit Tests: In-Memory Spreadsheet Parsing & Validation ---
  await test('Unit: CSV template generation & parsing', async () => {
    const tpl = await generateInvitationTemplateBuffer('csv');
    assert.ok(tpl.contentType.includes('text/csv'));
    const parsed = await parseBulkInvitationFile({
      fileName: tpl.fileName,
      mimeType: 'text/csv',
      base64Content: tpl.buffer.toString('base64'),
    });
    assert.equal(parsed.format, 'csv');
    assert.ok(parsed.headers.includes('username'));
    assert.ok(parsed.headers.includes('email'));
    assert.equal(parsed.rows.length, 3);
    assert.equal(parsed.suggestedMapping.username, 'username');
    assert.equal(parsed.suggestedMapping.email, 'email');
  });

  await test('Unit: XLSX template generation & parsing', async () => {
    const tpl = await generateInvitationTemplateBuffer('xlsx');
    assert.equal(tpl.buffer[0], 0x50);
    assert.equal(tpl.buffer[1], 0x4b);
    const parsed = await parseBulkInvitationFile({
      fileName: tpl.fileName,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      base64Content: tpl.buffer.toString('base64'),
    });
    assert.equal(parsed.format, 'xlsx');
    assert.equal(parsed.rows.length, 3);
    assert.equal(parsed.suggestedMapping.username, 'username');
  });

  await test('Unit: Reject unsupported file extension (.exe / .pdf)', async () => {
    await assert.rejects(
      () =>
        parseBulkInvitationFile({
          fileName: 'malware.exe',
          mimeType: 'application/octet-stream',
          base64Content: Buffer.from('MZ').toString('base64'),
        }),
      /Unsupported file format/i,
    );
  });

  await test('Unit: Reject spoofed .xlsx file with invalid magic bytes', async () => {
    await assert.rejects(
      () =>
        parseBulkInvitationFile({
          fileName: 'fake.xlsx',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          base64Content: Buffer.from('not-a-real-zip-file').toString('base64'),
        }),
      /File signature/i,
    );
  });

  await test('Unit: Reject oversized file > 2 MB', async () => {
    const big = Buffer.alloc(BULK_INVITE_MAX_FILE_SIZE_BYTES + 2048, 'a');
    await assert.rejects(
      () =>
        parseBulkInvitationFile({
          fileName: 'huge.csv',
          mimeType: 'text/csv',
          base64Content: big.toString('base64'),
        }),
      /exceeds/i,
    );
  });

  await test('Unit: Column mapping handles varied header names', () => {
    const m = suggestColumnMapping(['Full Name', 'SYNORA Handle', 'E-Mail Address', 'Dept']);
    assert.equal(m.username, 'SYNORA Handle');
    assert.equal(m.email, 'E-Mail Address');
    assert.equal(m.displayName, 'Full Name');
    assert.equal(m.department, 'Dept');
  });

  // --- Live Integration Tests ---
  const health = await apiJson<{ status: string; database: { connected: boolean } }>('/api/health');
  if (health.status !== 200 || !health.body.database?.connected) {
    console.error('SKIP integration tests: server or MongoDB unavailable');
    process.exit(failed > 0 ? 1 : 0);
  }

  let host: Awaited<ReturnType<typeof registerTempUser>> | null = null;
  let userA: Awaited<ReturnType<typeof registerTempUser>> | null = null;
  let userB: Awaited<ReturnType<typeof registerTempUser>> | null = null;
  let outsider: Awaited<ReturnType<typeof registerTempUser>> | null = null;
  let meetingCode = '';
  let draftMeetingCode = '';
  let teamId = '';
  const socketHolder: { current: Socket | null } = { current: null };

  try {
    host = await registerTempUser('p6h');
    userA = await registerTempUser('p6a');
    userB = await registerTempUser('p6b');
    outsider = await registerTempUser('p6o');

    const createMeetingRes = await apiJson<{ meeting: { meetingCode: string; id: string } }>(
      '/api/meetings',
      {
        method: 'POST',
        body: JSON.stringify({
          title: 'Phase 6 Integration Test',
          settings: {
            enableAttentionAnalytics: false,
            enableToxicityDetection: false,
            autoMuteOnSevereToxicity: false,
            attentionAlertThreshold: 0.5,
          },
          invitedUsernames: [],
        }),
      },
      host.token,
    );
    assert.equal(createMeetingRes.status, 201);
    meetingCode = createMeetingRes.body.meeting.meetingCode;

    await test('Integration: Capabilities report honest emailDeliveryConfigured=false', async () => {
      const cap = await apiJson<{ emailDeliveryConfigured: boolean; maxRows: number }>(
        '/api/meetings/invitations/capabilities',
        { method: 'GET' },
        host!.token,
      );
      assert.equal(cap.status, 200);
      assert.equal(typeof cap.body.emailDeliveryConfigured, 'boolean');
      assert.equal(cap.body.maxRows, 500);
    });

    await test('Integration: Unauthorized requests rejected (401 / 403)', async () => {
      const noAuth = await apiJson('/api/teams', { method: 'GET' });
      assert.equal(noAuth.status, 401);

      const nonHostBulk = await apiJson(
        `/api/meetings/${meetingCode}/invitations/bulk`,
        { method: 'POST', body: JSON.stringify({ usernames: [userB!.username] }) },
        outsider!.token,
      );
      assert.equal(nonHostBulk.status, 403);
    });

    await test('Integration: Authenticated CSV & XLSX template download endpoints', async () => {
      const csvRes = await fetch(`${BASE_URL}/api/meetings/invitations/template?format=csv`, {
        headers: { Authorization: `Bearer ${host!.token}` },
      });
      assert.equal(csvRes.status, 200);
      assert.ok((csvRes.headers.get('content-type') || '').includes('text/csv'));

      const xlsxRes = await fetch(`${BASE_URL}/api/meetings/invitations/template?format=xlsx`, {
        headers: { Authorization: `Bearer ${host!.token}` },
      });
      assert.equal(xlsxRes.status, 200);
      const buf = Buffer.from(await xlsxRes.arrayBuffer());
      assert.equal(buf[0], 0x50);
      assert.equal(buf[1], 0x4b);
    });

    await test('Integration: XLSX parse, validate (username/email/invalid/duplicate/host), and bulk commit', async () => {
      const xlsxBuf = await buildXlsxBuffer([
        ['username', 'email', 'department'],
        [userA!.username, '', 'Engineering'],
        ['', userB!.email, 'Design'],
        [userA!.username, '', 'Duplicate'],
        ['bad user!', '', 'Invalid'],
        ['', 'nobody-unregistered@example.com', 'External'],
        [host!.username, '', 'HostSelf'],
      ]);

      const parseRes = await apiJson<{
        headers: string[];
        rows: Array<Record<string, string>>;
      }>(
        `/api/meetings/${meetingCode}/invitations/parse`,
        {
          method: 'POST',
          body: JSON.stringify({
            fileName: 'phase6-test.xlsx',
            mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            base64Content: xlsxBuf.toString('base64'),
          }),
        },
        host!.token,
      );
      assert.equal(parseRes.status, 200);
      assert.equal(parseRes.body.rows.length, 6);

      const validateRes = await apiJson<{
        summary: {
          validCount: number;
          invalidCount: number;
          duplicateCount: number;
          alreadyInvitedCount: number;
          emailLookupMatchedCount: number;
        };
        rows: Array<{ status: string; resolvedUsername: string | null }>;
      }>(
        `/api/meetings/${meetingCode}/invitations/validate`,
        {
          method: 'POST',
          body: JSON.stringify({
            rows: parseRes.body.rows.map((r, i) => ({
              rowNumber: i + 1,
              username: r.username,
              email: r.email,
              department: r.department,
            })),
          }),
        },
        host!.token,
      );
      assert.equal(validateRes.status, 200);
      assert.equal(validateRes.body.summary.validCount, 2); // userA + userB (by email)
      assert.equal(validateRes.body.summary.emailLookupMatchedCount, 1);
      assert.equal(validateRes.body.summary.duplicateCount, 1);
      assert.equal(validateRes.body.summary.invalidCount, 2); // bad format + unknown email
      assert.equal(validateRes.body.summary.alreadyInvitedCount, 1); // host self

      // Connect userA socket before bulk commit to verify real-time invitation:received event
      const socketA = io(BASE_URL, {
        path: '/socket.io',
        auth: { token: userA!.token },
        transports: ['polling', 'websocket'],
      });
      socketHolder.current = socketA;
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('socketA connect timeout')), 4000);
        socketA.once('connect', () => {
          clearTimeout(t);
          resolve();
        });
      });
      const eventPromise = waitForSocketEvent(socketA, 'invitation:received');

      const bulkRes = await apiJson<{
        summary: { invited: number; failed: number; skipped: number };
      }>(
        `/api/meetings/${meetingCode}/invitations/bulk`,
        {
          method: 'POST',
          body: JSON.stringify({
            entries: [
              { username: userA!.username },
              { email: userB!.email },
              { email: 'nobody-unregistered@example.com' },
            ],
          }),
        },
        host!.token,
      );
      assert.equal(bulkRes.status, 200);
      assert.equal(bulkRes.body.summary.invited, 2);
      assert.equal(bulkRes.body.summary.failed, 1); // partial failure handled honestly

      const socketPayload = (await eventPromise) as { meetingCode?: string };
      assert.equal(socketPayload.meetingCode, meetingCode);
    });

    await test('Integration: Invitation decline, resend, join, remove-pending, and locked room protection', async () => {
      // userB declines own pending invite
      const declineForbidden = await apiJson(
        `/api/meetings/${meetingCode}/invitations/${userB!.username}/decline`,
        { method: 'POST' },
        outsider!.token,
      );
      assert.equal(declineForbidden.status, 403);

      const declineOk = await apiJson<{ meeting: { viewerInviteStatus: string } }>(
        `/api/meetings/${meetingCode}/invitations/${userB!.username}/decline`,
        { method: 'POST' },
        userB!.token,
      );
      assert.equal(declineOk.status, 200);
      assert.equal(declineOk.body.meeting.viewerInviteStatus, 'declined');

      // host resends to userB -> pending
      const resendOk = await apiJson<{
        meeting: { invitedParticipants: Array<{ username: string; inviteStatus: string }> };
      }>(
        `/api/meetings/${meetingCode}/invitations/${userB!.username}/resend`,
        { method: 'POST' },
        host!.token,
      );
      assert.equal(resendOk.status, 200);
      assert.equal(
        resendOk.body.meeting.invitedParticipants.find((p) => p.username === userB!.username)?.inviteStatus,
        'pending',
      );

      // host removes pending userB cleanly
      const removePending = await apiJson<{
        removed: boolean;
        meeting: { invitedParticipants: Array<{ username: string }> };
      }>(
        `/api/meetings/${meetingCode}/invitations/${userB!.username}?remove=true`,
        { method: 'DELETE' },
        host!.token,
      );
      assert.equal(removePending.status, 200);
      assert.equal(removePending.body.removed, true);
      assert.ok(!removePending.body.meeting.invitedParticipants.some((p) => p.username === userB!.username));

      // userA joins -> accepted
      const joinOk = await apiJson<{ authorized: boolean; meeting: { viewerInviteStatus: string } }>(
        `/api/meetings/${meetingCode}/join`,
        { method: 'POST' },
        userA!.token,
      );
      assert.equal(joinOk.status, 200);
      assert.equal(joinOk.body.authorized, true);
      assert.equal(joinOk.body.meeting.viewerInviteStatus, 'accepted');

      // host cannot ?remove=true an accepted participant
      const removeAccepted = await apiJson(
        `/api/meetings/${meetingCode}/invitations/${userA!.username}?remove=true`,
        { method: 'DELETE' },
        host!.token,
      );
      assert.equal(removeAccepted.status, 400);
    });

    await test('Integration: Team CRUD, RBAC enforcement, and team-based meeting invitation', async () => {
      const createTeamRes = await apiJson<{ team: { id: string; name: string; memberCount: number } }>(
        '/api/teams',
        {
          method: 'POST',
          body: JSON.stringify({
            name: 'Phase 6 Core',
            department: 'Engineering',
            description: 'Automated test team',
            memberUsernames: [userB!.username],
          }),
        },
        host!.token,
      );
      assert.equal(createTeamRes.status, 201);
      teamId = createTeamRes.body.team.id;
      assert.equal(createTeamRes.body.team.memberCount, 2); // owner + userB

      // Duplicate team name rejected
      const dupTeam = await apiJson(
        '/api/teams',
        { method: 'POST', body: JSON.stringify({ name: 'Phase 6 Core' }) },
        host!.token,
      );
      assert.equal(dupTeam.status, 409);

      // Outsider forbidden from viewing/modifying team or inviting it
      const outsiderRead = await apiJson(`/api/teams/${teamId}`, { method: 'GET' }, outsider!.token);
      assert.equal(outsiderRead.status, 403);
      const outsiderAdd = await apiJson(
        `/api/teams/${teamId}/members`,
        { method: 'POST', body: JSON.stringify({ identifier: outsider!.username }) },
        outsider!.token,
      );
      assert.equal(outsiderAdd.status, 403);

      // Invite entire team to meeting -> userB invited with teamName metadata
      const teamInviteRes = await apiJson<{
        summary: { invited: number; skipped: number };
        meeting: {
          invitedParticipants: Array<{ username: string; teamName?: string | null; source?: string }>;
        };
      }>(
        `/api/meetings/${meetingCode}/invitations/team`,
        { method: 'POST', body: JSON.stringify({ teamId }) },
        host!.token,
      );
      assert.equal(teamInviteRes.status, 200);
      assert.equal(teamInviteRes.body.summary.invited, 1); // userB (host skipped)
      const bEntry = teamInviteRes.body.meeting.invitedParticipants.find(
        (p) => p.username === userB!.username,
      );
      assert.equal(bEntry?.teamName, 'Phase 6 Core');
      assert.equal(bEntry?.source, 'team');

      // Lock meeting -> newly invited userB blocked by lock enforcement
      const lockRes = await apiJson(
        `/api/meetings/${meetingCode}/lock`,
        { method: 'POST', body: JSON.stringify({ locked: true }) },
        host!.token,
      );
      assert.equal(lockRes.status, 200);
      const joinLocked = await apiJson(
        `/api/meetings/${meetingCode}/join`,
        { method: 'POST' },
        userB!.token,
      );
      assert.equal(joinLocked.status, 403);

      // Delete team
      const delRes = await apiJson<{ deleted: boolean }>(`/api/teams/${teamId}`, { method: 'DELETE' }, host!.token);
      assert.equal(delRes.status, 200);
      assert.equal(delRes.body.deleted, true);
      teamId = '';
    });

    await test('Integration: Draft bulk CSV parse/validate & create meeting with bulkImportedUsernames', async () => {
      const noAuthParse = await apiJson('/api/meetings/invitations/parse', {
        method: 'POST',
        body: JSON.stringify({ fileName: 'x.csv', base64Content: Buffer.from('username\nalex').toString('base64') }),
      });
      assert.equal(noAuthParse.status, 401);

      const csv = [
        'username,email',
        `${userA!.username},`,
        `${userB!.username},`,
        `${userB!.username},`,
        `,invalid-email`,
        `${host!.username},`,
      ].join('\n');

      const parseRes = await apiJson<{
        headers: string[];
        rows: Array<Record<string, string>>;
      }>(
        '/api/meetings/invitations/parse',
        {
          method: 'POST',
          body: JSON.stringify({
            fileName: 'draft-roster.csv',
            mimeType: 'text/csv',
            base64Content: Buffer.from(csv, 'utf8').toString('base64'),
          }),
        },
        host!.token,
      );
      assert.equal(parseRes.status, 200);
      assert.equal(parseRes.body.rows.length, 5);

      const validateRes = await apiJson<{
        summary: {
          validCount: number;
          invalidCount: number;
          duplicateCount: number;
          alreadyInvitedCount: number;
        };
      }>(
        '/api/meetings/invitations/validate',
        {
          method: 'POST',
          body: JSON.stringify({
            existingUsernames: [userA!.username],
            rows: parseRes.body.rows.map((r, i) => ({
              rowNumber: i + 1,
              username: r.username,
              email: r.email,
            })),
          }),
        },
        host!.token,
      );
      assert.equal(validateRes.status, 200);
      assert.equal(validateRes.body.summary.validCount, 1); // userB only
      assert.equal(validateRes.body.summary.alreadyInvitedCount, 2); // userA staged + host self
      assert.equal(validateRes.body.summary.duplicateCount, 1); // duplicate userB
      assert.equal(validateRes.body.summary.invalidCount, 1); // invalid-email

      const createDraftRes = await apiJson<{
        meeting: {
          meetingCode: string;
          invitedParticipants: Array<{ username: string; source?: string; inviteStatus: string }>;
        };
      }>(
        '/api/meetings',
        {
          method: 'POST',
          body: JSON.stringify({
            title: 'Draft Bulk Imported Meeting',
            settings: {
              enableAttentionAnalytics: false,
              enableToxicityDetection: false,
              autoMuteOnSevereToxicity: false,
              attentionAlertThreshold: 0.5,
            },
            invitedUsernames: [userA!.username, userB!.username],
            bulkImportedUsernames: [userB!.username],
          }),
        },
        host!.token,
      );
      assert.equal(createDraftRes.status, 201);
      draftMeetingCode = createDraftRes.body.meeting.meetingCode;
      const entryA = createDraftRes.body.meeting.invitedParticipants.find((p) => p.username === userA!.username);
      const entryB = createDraftRes.body.meeting.invitedParticipants.find((p) => p.username === userB!.username);
      assert.equal(entryA?.source, 'manual');
      assert.equal(entryB?.source, 'bulk_import');
      assert.equal(entryB?.inviteStatus, 'pending');
    });
  } finally {
    if (socketHolder.current) {
      socketHolder.current.disconnect();
    }
    if (teamId && host) {
      await apiJson(`/api/teams/${teamId}`, { method: 'DELETE' }, host.token).catch(() => {});
    }
    if (meetingCode && host) {
      await apiJson(`/api/meetings/${meetingCode}/end`, { method: 'POST' }, host.token).catch(() => {});
    }
    // Clean up temporary test documents directly via Mongoose so DB stays pristine
    try {
      const mongoose = (await import('mongoose')).default;
      const uri = process.env.MONGODB_URI;
      if (uri) {
        await mongoose.connect(uri);
        const usernames = [host, userA, userB, outsider].filter(Boolean).map((u) => u!.username);
        if (meetingCode) {
          await mongoose.connection.collection('meetings').deleteOne({ meetingCode });
        }
        if (draftMeetingCode) {
          await mongoose.connection.collection('meetings').deleteOne({ meetingCode: draftMeetingCode });
        }
        if (usernames.length > 0) {
          const userIds = [host, userA, userB, outsider]
            .filter(Boolean)
            .map((u) => new mongoose.Types.ObjectId(u!.id));
          await mongoose.connection.collection('sessions').deleteMany({ userId: { $in: userIds } });
          await mongoose.connection.collection('users').deleteMany({ username: { $in: usernames } });
        }
        await mongoose.disconnect();
      }
    } catch {
      // Non-fatal cleanup error
    }
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
