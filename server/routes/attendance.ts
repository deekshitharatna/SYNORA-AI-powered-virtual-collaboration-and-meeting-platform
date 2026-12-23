import { Router } from 'express';
import mongoose from 'mongoose';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.ts';
import { MeetingModel, type IMeeting } from '../models/Meeting.ts';
import {
  buildAttendanceCsv,
  buildAttendanceOverviewList,
  buildAttendanceReport,
} from '../services/attendanceService.ts';
import { buildLiveSignalSnapshotForMeeting } from '../services/engagementSnapshot.ts';
import { getActiveRoomParticipants } from '../socket/index.ts';

export const attendanceRouter = Router();

const MEETING_CODE_REGEX = /^[a-z0-9-]{3,40}$/;

attendanceRouter.use(requireAuth);

function ensureDbReady(res: import('express').Response): boolean {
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

// List attendance overview across the caller's hosted and invited meetings
attendanceRouter.get('/', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbReady(res)) return;
  const authUser = req.authUser!;

  const rawQuery = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';

  const meetings = await MeetingModel.find({
    $or: [
      { hostUsername: authUser.username },
      {
        invitedParticipants: {
          $elemMatch: {
            username: authUser.username,
            inviteStatus: { $ne: 'revoked' },
          },
        },
      },
    ],
  })
    .sort({ updatedAt: -1, createdAt: -1 })
    .limit(100)
    .lean<IMeeting[]>();

  const filtered = rawQuery
    ? meetings.filter(
        (m) =>
          m.title.toLowerCase().includes(rawQuery) ||
          m.meetingCode.toLowerCase().includes(rawQuery) ||
          m.hostUsername.toLowerCase().includes(rawQuery),
      )
    : meetings;

  const items = await buildAttendanceOverviewList({
    meetings: filtered,
    viewerUserId: authUser.id,
    viewerUsername: authUser.username,
  });

  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    meetings: items,
  });
});

// Get attendance & meeting analytics report (full for host, strictly self-only for invited participant)
attendanceRouter.get('/:meetingCode', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbReady(res)) return;
  const authUser = req.authUser!;
  const meetingCode = String(req.params.meetingCode ?? '').trim().toLowerCase();

  if (!MEETING_CODE_REGEX.test(meetingCode)) {
    res.status(400).json({
      ok: false,
      code: 'invalid_meeting_code',
      message: 'Valid meeting code is required.',
    });
    return;
  }

  const meeting = await MeetingModel.findOne({ meetingCode }).lean<IMeeting | null>();
  if (!meeting) {
    res.status(404).json({
      ok: false,
      code: 'meeting_not_found',
      message: 'Meeting not found.',
    });
    return;
  }

  const isHost = meeting.hostUsername === authUser.username;
  const isAuthorizedParticipant = meeting.invitedParticipants.some(
    (p) => p.username === authUser.username && p.inviteStatus !== 'revoked',
  );

  if (!isHost && !isAuthorizedParticipant) {
    res.status(403).json({
      ok: false,
      code: 'forbidden',
      message: 'You are not authorized to view attendance or analytics for this meeting.',
    });
    return;
  }

  const liveSnapshot =
    meeting.status === 'active'
      ? await buildLiveSignalSnapshotForMeeting({
          meeting,
          activeParticipants: getActiveRoomParticipants(meetingCode),
        }).catch(() => null)
      : null;

  const report = await buildAttendanceReport({
    meeting,
    viewerUserId: authUser.id,
    viewerUsername: authUser.username,
    viewerRole: isHost ? 'host' : 'participant',
    liveSnapshot,
  });

  res.setHeader('Cache-Control', 'no-store');
  res.json(report);
});

// Host-only CSV attendance export (formula-injection protected, excludes chat/transcript/AI raw content)
attendanceRouter.get('/:meetingCode/export.csv', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbReady(res)) return;
  const authUser = req.authUser!;
  const meetingCode = String(req.params.meetingCode ?? '').trim().toLowerCase();

  if (!MEETING_CODE_REGEX.test(meetingCode)) {
    res.status(400).json({
      ok: false,
      code: 'invalid_meeting_code',
      message: 'Valid meeting code is required.',
    });
    return;
  }

  const meeting = await MeetingModel.findOne({ meetingCode }).lean<IMeeting | null>();
  if (!meeting) {
    res.status(404).json({
      ok: false,
      code: 'meeting_not_found',
      message: 'Meeting not found.',
    });
    return;
  }

  if (meeting.hostUsername !== authUser.username) {
    res.status(403).json({
      ok: false,
      code: 'host_only',
      message: 'Only the meeting host can export attendance CSV reports.',
    });
    return;
  }

  const liveSnapshot =
    meeting.status === 'active'
      ? await buildLiveSignalSnapshotForMeeting({
          meeting,
          activeParticipants: getActiveRoomParticipants(meetingCode),
        }).catch(() => null)
      : null;

  const report = await buildAttendanceReport({
    meeting,
    viewerUserId: authUser.id,
    viewerUsername: authUser.username,
    viewerRole: 'host',
    liveSnapshot,
  });

  const csvContent = buildAttendanceCsv(report);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="synora-attendance-${meetingCode}.csv"`,
  );
  res.setHeader('Cache-Control', 'no-store');
  res.send(csvContent);
});
