import crypto from 'node:crypto';
import { Router } from 'express';
import mongoose from 'mongoose';
import { MeetingModel, type IInvitedParticipant, type IMeeting } from '../models/Meeting.ts';
import { MeetingMessageModel, serializeMeetingMessage } from '../models/MeetingMessage.ts';
import { MeetingSummaryModel } from '../models/MeetingSummary.ts';
import { TeamModel, type ITeamMember } from '../models/Team.ts';
import { UserModel } from '../models/User.ts';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.ts';
import {
  broadcastToMeeting,
  emitToUserGlobal,
  evictParticipantFromMeetingRoom,
  finalizeMeetingRoomAndAttendance,
  isParticipantInRoom,
  notifyHostEngagementUpdated,
  notifyLockStateChanged,
  setMeetingAiEnabledCache,
} from '../socket/index.ts';
import { getMeetingModerationPolicy, getModerationSocketBridge } from '../services/moderationActions.ts';
import {
  getHostModerationSummary,
  getParticipantRemovalStatus,
  markParticipantRejoinAllowed,
} from '../services/moderationStore.ts';
import {
  findLatestRejoinRequestForParticipant,
  resolvePendingRejoinRequestsForParticipant,
} from '../services/rejoinRequestStore.ts';
import { clearEphemeralTranscript, getEphemeralSegments } from '../services/meetingSummarizer.ts';
import {
  BulkImportError,
  generateInvitationTemplateBuffer,
  getInvitationCapabilities,
  parseBulkInvitationFile,
  validateBulkInvitationRows,
} from '../services/bulkImport.ts';
import {
  BULK_INVITE_MAX_ROWS,
  EMAIL_REGEX,
  USERNAME_REGEX,
  isInvitationExpired,
  normalizeInviteEmail,
  normalizeInviteUsername,
  type BulkInviteCommitOutcome,
  type BulkInviteFormat,
  type BulkNormalizedRowInput,
} from '../../shared/invitationTypes.ts';
import { executeMeetingSummaryGeneration } from './summaries.ts';

export const meetingsRouter = Router();

const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const MEETING_CODE_REGEX = /^[a-z0-9-]{3,40}$/;

function generateSegment(length: number): string {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return out;
}

async function generateUniqueMeetingCode(): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const code = `syn-${generateSegment(3)}-${generateSegment(4)}`;
    const exists = await MeetingModel.exists({ meetingCode: code });
    if (!exists) return code;
  }
  throw new Error('Unable to generate unique meeting code');
}

function serializeInvitedParticipant(p: IInvitedParticipant) {
  const effectiveStatus = isInvitationExpired(p.inviteStatus, p.expiresAt)
    ? 'expired'
    : p.inviteStatus;
  return {
    username: p.username,
    inviteStatus: effectiveStatus,
    invitedAt: p.invitedAt,
    joinedAt: p.joinedAt ?? null,
    expiresAt: p.expiresAt ?? null,
    lastResentAt: p.lastResentAt ?? null,
    teamId: p.teamId ? String(p.teamId) : null,
    teamName: p.teamName ?? null,
    source: p.source ?? 'manual',
  };
}

function serializeMeetingForUser(meeting: IMeeting, viewerUsername: string) {
  const isHost = meeting.hostUsername === viewerUsername;
  const inviteEntry = meeting.invitedParticipants.find((p) => p.username === viewerUsername);
  const viewerInviteStatus = isHost
    ? ('host' as const)
    : inviteEntry
      ? isInvitationExpired(inviteEntry.inviteStatus, inviteEntry.expiresAt)
        ? ('expired' as const)
        : inviteEntry.inviteStatus
      : ('none' as const);

  return {
    id: String(meeting._id),
    meetingCode: meeting.meetingCode,
    title: meeting.title,
    hostUsername: meeting.hostUsername,
    status: meeting.status,
    isLocked: Boolean(meeting.isLocked),
    accessPolicy: meeting.accessPolicy,
    viewerRole: isHost ? ('host' as const) : ('participant' as const),
    viewerInviteStatus,
    settings: {
      enableAttentionAnalytics: meeting.settings.enableAttentionAnalytics,
      enableToxicityDetection: meeting.settings.enableToxicityDetection,
      enableChatToxicity: meeting.settings.enableChatToxicity !== false,
      enableSpokenToxicity: meeting.settings.enableSpokenToxicity !== false,
      autoMuteOnSevereToxicity: meeting.settings.autoMuteOnSevereToxicity,
      attentionAlertThreshold: meeting.settings.attentionAlertThreshold,
      autoModerationEnabled: meeting.settings.autoModerationEnabled !== false,
      autoRemovalEnabled: meeting.settings.autoRemovalEnabled !== false,
      moderationViolationThreshold: meeting.settings.moderationViolationThreshold ?? 3,
      moderationWindowMinutes: meeting.settings.moderationWindowMinutes ?? 10,
      moderationMinConfidence: meeting.settings.moderationMinConfidence ?? 0.65,
      severeThreatPolicy: meeting.settings.severeThreatPolicy ?? 'host_review',
      enableMeetingTranscription: Boolean(meeting.settings.enableMeetingTranscription),
      retainMeetingTranscript: meeting.settings.retainMeetingTranscript !== false,
    },
    invitedParticipants: isHost
      ? meeting.invitedParticipants.map((p) => serializeInvitedParticipant(p))
      : inviteEntry?.inviteStatus === 'revoked'
        ? []
        : meeting.invitedParticipants
            .filter((p) => p.inviteStatus !== 'revoked')
            .map((p) => serializeInvitedParticipant(p)),
    scheduledAt: meeting.scheduledAt ?? null,
    startedAt: meeting.startedAt ?? null,
    endedAt: meeting.endedAt ?? null,
    createdAt: meeting.createdAt,
  };
}

function ensureDbConnected(res: import('express').Response): boolean {
  if (mongoose.connection.readyState !== 1) {
    res.status(503).json({ error: 'MongoDB connection is not active.' });
    return false;
  }
  return true;
}

meetingsRouter.use(requireAuth);

// List meetings where authenticated user is Host or non-revoked Invited Participant
meetingsRouter.get('/', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;
  const authUser = req.authUser!;

  const meetings = await MeetingModel.find({
    $or: [
      { hostId: new mongoose.Types.ObjectId(authUser.id) },
      {
        invitedParticipants: {
          $elemMatch: {
            username: authUser.username,
          },
        },
      },
    ],
  }).sort({ createdAt: -1 });

  res.json({
    meetings: meetings.map((m) => serializeMeetingForUser(m, authUser.username)),
  });
});

// Host creates a meeting with unique code, settings, and optional username invitations
meetingsRouter.post('/', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;
  const authUser = req.authUser!;
  const { title, scheduledAt, settings, invitedUsernames, bulkImportedUsernames } = req.body ?? {};

  if (typeof title !== 'string' || title.trim().length < 2 || title.trim().length > 120) {
    res.status(400).json({
      error: 'Invalid title',
      message: 'Meeting title must be between 2 and 120 characters.',
    });
    return;
  }

  let parsedScheduledAt: Date | undefined;
  if (typeof scheduledAt === 'string' && scheduledAt.trim().length > 0) {
    const dt = new Date(scheduledAt);
    if (Number.isNaN(dt.getTime())) {
      res.status(400).json({ error: 'Invalid scheduledAt date.' });
      return;
    }
    parsedScheduledAt = dt;
  }

  const thresholdRaw = Number(settings?.attentionAlertThreshold ?? 0.45);
  const attentionAlertThreshold =
    Number.isFinite(thresholdRaw) && thresholdRaw >= 0 && thresholdRaw <= 1
      ? thresholdRaw
      : 0.45;

  let moderationViolationThreshold = 3;
  if (settings?.moderationViolationThreshold !== undefined) {
    const vt = Math.round(Number(settings.moderationViolationThreshold));
    if (!Number.isFinite(vt) || vt < 2 || vt > 10) {
      res.status(400).json({ error: 'moderationViolationThreshold must be between 2 and 10.' });
      return;
    }
    moderationViolationThreshold = vt;
  }

  let moderationWindowMinutes = 10;
  if (settings?.moderationWindowMinutes !== undefined) {
    const wm = Math.round(Number(settings.moderationWindowMinutes));
    if (!Number.isFinite(wm) || wm < 1 || wm > 60) {
      res.status(400).json({ error: 'moderationWindowMinutes must be between 1 and 60.' });
      return;
    }
    moderationWindowMinutes = wm;
  }

  let moderationMinConfidence = 0.65;
  if (settings?.moderationMinConfidence !== undefined) {
    const mc = Number(settings.moderationMinConfidence);
    if (!Number.isFinite(mc) || mc < 0.4 || mc > 0.95) {
      res.status(400).json({ error: 'moderationMinConfidence must be between 0.4 and 0.95.' });
      return;
    }
    moderationMinConfidence = Number(mc.toFixed(2));
  }

  let severeThreatPolicy: 'host_review' | 'final_warning' | 'immediate_remove' = 'host_review';
  if (settings?.severeThreatPolicy !== undefined) {
    const stp = settings.severeThreatPolicy;
    if (stp !== 'host_review' && stp !== 'final_warning' && stp !== 'immediate_remove') {
      res.status(400).json({ error: 'Invalid severeThreatPolicy value.' });
      return;
    }
    severeThreatPolicy = stp;
  }

  const cleanSettings = {
    enableAttentionAnalytics:
      typeof settings?.enableAttentionAnalytics === 'boolean'
        ? settings.enableAttentionAnalytics
        : true,
    enableToxicityDetection:
      typeof settings?.enableToxicityDetection === 'boolean'
        ? settings.enableToxicityDetection
        : true,
    enableChatToxicity:
      typeof settings?.enableChatToxicity === 'boolean'
        ? settings.enableChatToxicity
        : true,
    enableSpokenToxicity:
      typeof settings?.enableSpokenToxicity === 'boolean'
        ? settings.enableSpokenToxicity
        : true,
    autoMuteOnSevereToxicity:
      typeof settings?.autoMuteOnSevereToxicity === 'boolean'
        ? settings.autoMuteOnSevereToxicity
        : false,
    attentionAlertThreshold,
    autoModerationEnabled:
      typeof settings?.autoModerationEnabled === 'boolean'
        ? settings.autoModerationEnabled
        : true,
    autoRemovalEnabled:
      typeof settings?.autoRemovalEnabled === 'boolean'
        ? settings.autoRemovalEnabled
        : true,
    moderationViolationThreshold,
    moderationWindowMinutes,
    moderationMinConfidence,
    severeThreatPolicy,
    enableMeetingTranscription:
      typeof settings?.enableMeetingTranscription === 'boolean'
        ? settings.enableMeetingTranscription
        : false,
    retainMeetingTranscript:
      typeof settings?.retainMeetingTranscript === 'boolean'
        ? settings.retainMeetingTranscript
        : true,
  };

  const uniqueInviteUsernames: string[] = [];
  if (Array.isArray(invitedUsernames)) {
    for (const item of invitedUsernames) {
      if (typeof item !== 'string') {
        res.status(400).json({ error: 'Invited usernames must be strings.' });
        return;
      }
      const clean = item.trim().toLowerCase();
      if (clean && clean !== authUser.username && !uniqueInviteUsernames.includes(clean)) {
        uniqueInviteUsernames.push(clean);
      }
    }
  }

  const invitedParticipants = [];
  if (uniqueInviteUsernames.length > 0) {
    const foundUsers = await UserModel.find({
      username: { $in: uniqueInviteUsernames },
    })
      .select('_id username')
      .lean();

    const foundMap = new Map(foundUsers.map((u) => [u.username, u._id]));
    const missing = uniqueInviteUsernames.filter((u) => !foundMap.has(u));
    if (missing.length > 0) {
      res.status(400).json({
        error: 'Unregistered invitees',
        message: `No registered SYNORA user found for: ${missing.map((u) => `@${u}`).join(', ')}`,
      });
      return;
    }

    const bulkSet = new Set(
      Array.isArray(bulkImportedUsernames)
        ? bulkImportedUsernames
            .filter((u): u is string => typeof u === 'string')
            .map((u) => u.trim().toLowerCase())
        : [],
    );

    for (const uname of uniqueInviteUsernames) {
      invitedParticipants.push({
        username: uname,
        userId: foundMap.get(uname),
        inviteStatus: 'pending' as const,
        invitedAt: new Date(),
        source: bulkSet.has(uname) ? ('bulk_import' as const) : ('manual' as const),
      });
    }
  }

  const meetingCode = await generateUniqueMeetingCode();
  const meeting = await MeetingModel.create({
    meetingCode,
    title: title.trim(),
    hostId: new mongoose.Types.ObjectId(authUser.id),
    hostUsername: authUser.username,
    status: 'scheduled',
    accessPolicy: 'username_invite_only',
    invitedParticipants,
    settings: cleanSettings,
    scheduledAt: parsedScheduledAt,
  });

  for (const invitee of invitedParticipants) {
    emitToUserGlobal(invitee.username, 'invitation:received', {
      meetingCode: meeting.meetingCode,
      meetingTitle: meeting.title,
      hostUsername: meeting.hostUsername,
      inviteStatus: 'pending',
      updatedAt: new Date().toISOString(),
    });
  }

  res.status(201).json({
    meeting: serializeMeetingForUser(meeting, authUser.username),
  });
});

// Phase 6: invitation import capabilities & downloadable CSV/XLSX sample templates
meetingsRouter.get('/invitations/capabilities', (_req: AuthenticatedRequest, res) => {
  res.json(getInvitationCapabilities());
});

meetingsRouter.get('/invitations/template', async (req: AuthenticatedRequest, res) => {
  const rawFormat = typeof req.query.format === 'string' ? req.query.format.trim().toLowerCase() : 'csv';
  if (rawFormat !== 'csv' && rawFormat !== 'xlsx') {
    res.status(400).json({ error: 'Format must be "csv" or "xlsx".' });
    return;
  }
  const format: BulkInviteFormat = rawFormat === 'xlsx' ? 'xlsx' : 'csv';
  const tpl = await generateInvitationTemplateBuffer(format);
  res.setHeader('Content-Type', tpl.contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${tpl.fileName}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(tpl.buffer);
});

// Phase 6: draft parse & validate endpoints for Create Hosted Meeting (before a meetingCode exists)
meetingsRouter.post('/invitations/parse', async (req: AuthenticatedRequest, res) => {
  const body = (req.body ?? {}) as {
    fileName?: unknown;
    mimeType?: unknown;
    base64Content?: unknown;
  };
  if (typeof body.fileName !== 'string' || typeof body.base64Content !== 'string') {
    res.status(400).json({ error: 'fileName and base64Content are required.' });
    return;
  }

  try {
    const parsed = await parseBulkInvitationFile({
      fileName: body.fileName,
      mimeType: typeof body.mimeType === 'string' ? body.mimeType : undefined,
      base64Content: body.base64Content,
    });
    res.json({
      ...parsed,
      capabilities: getInvitationCapabilities(),
    });
  } catch (err) {
    if (err instanceof BulkImportError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    res.status(400).json({ error: 'Failed to parse spreadsheet file.' });
  }
});

meetingsRouter.post('/invitations/validate', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;
  const authUser = req.authUser!;
  const body = (req.body ?? {}) as { rows?: unknown; existingUsernames?: unknown };

  if (!Array.isArray(body.rows) || body.rows.length === 0) {
    res.status(400).json({ error: 'Provide at least one row to validate.' });
    return;
  }
  if (body.rows.length > BULK_INVITE_MAX_ROWS) {
    res.status(400).json({ error: `A single batch cannot exceed ${BULK_INVITE_MAX_ROWS} rows.` });
    return;
  }

  const rows: BulkNormalizedRowInput[] = body.rows.map((item, idx) => {
    const r = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    return {
      rowNumber: typeof r.rowNumber === 'number' && Number.isFinite(r.rowNumber) ? r.rowNumber : idx + 1,
      username: typeof r.username === 'string' ? r.username : undefined,
      email: typeof r.email === 'string' ? r.email : undefined,
      displayName: typeof r.displayName === 'string' ? r.displayName : undefined,
      department: typeof r.department === 'string' ? r.department : undefined,
    };
  });

  const existingUsernames = Array.isArray(body.existingUsernames)
    ? body.existingUsernames.filter((u): u is string => typeof u === 'string').slice(0, BULK_INVITE_MAX_ROWS)
    : [];

  const result = await validateBulkInvitationRows({
    hostUsername: authUser.username,
    existingUsernames,
    rows,
  });
  res.json(result);
});

// Get meeting details for host or authorized non-revoked participant
meetingsRouter.get('/:code', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;
  const authUser = req.authUser!;
  const code = String(req.params.code || '').trim().toLowerCase();

  const meeting = await MeetingModel.findOne({ meetingCode: code });
  if (!meeting) {
    res.status(404).json({ error: 'Meeting not found.' });
    return;
  }

  const isHost = meeting.hostUsername === authUser.username;
  const invitee = meeting.invitedParticipants.find(
    (p: IInvitedParticipant) => p.username === authUser.username && p.inviteStatus !== 'revoked',
  );

  if (!isHost && !invitee) {
    res.status(403).json({
      error: 'Access denied',
      message: `Username @${authUser.username} is not invited to this meeting.`,
    });
    return;
  }

  res.json({
    meeting: serializeMeetingForUser(meeting, authUser.username),
  });
});

// Host-only: update meeting title, status, or AI settings
meetingsRouter.patch('/:code/settings', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;
  const authUser = req.authUser!;
  const code = String(req.params.code || '').trim().toLowerCase();

  const meeting = await MeetingModel.findOne({ meetingCode: code });
  if (!meeting) {
    res.status(404).json({ error: 'Meeting not found.' });
    return;
  }

  if (meeting.hostUsername !== authUser.username) {
    res.status(403).json({
      error: 'Forbidden',
      message: 'Only the meeting host can modify settings.',
    });
    return;
  }

  const { title, status, settings, isLocked } = req.body ?? {};
  const prevLocked = Boolean(meeting.isLocked);

  if (isLocked !== undefined) {
    if (typeof isLocked !== 'boolean') {
      res.status(400).json({ error: 'isLocked must be a boolean.' });
      return;
    }
    if (status === 'ended' || (status === undefined && meeting.status === 'ended')) {
      res.status(400).json({ error: 'Cannot change lock state of an ended meeting.' });
      return;
    }
    meeting.isLocked = isLocked;
  }

  if (title !== undefined) {
    if (typeof title !== 'string' || title.trim().length < 2 || title.trim().length > 120) {
      res.status(400).json({ error: 'Title must be 2–120 characters.' });
      return;
    }
    meeting.title = title.trim();
  }

  if (status !== undefined) {
    if (status !== 'scheduled' && status !== 'active' && status !== 'ended') {
      res.status(400).json({ error: 'Invalid meeting status.' });
      return;
    }
    meeting.status = status;
    if (status === 'active' && !meeting.startedAt) {
      meeting.startedAt = new Date();
    }
    if (status === 'ended') {
      meeting.endedAt = meeting.endedAt ?? new Date();
    }
  }

  let attentionChanged = false;
  if (settings && typeof settings === 'object') {
    if (typeof settings.enableAttentionAnalytics === 'boolean') {
      attentionChanged =
        meeting.settings.enableAttentionAnalytics !== settings.enableAttentionAnalytics;
      meeting.settings.enableAttentionAnalytics = settings.enableAttentionAnalytics;
    }
    if (typeof settings.enableToxicityDetection === 'boolean') {
      meeting.settings.enableToxicityDetection = settings.enableToxicityDetection;
    }
    if (typeof settings.enableChatToxicity === 'boolean') {
      meeting.settings.enableChatToxicity = settings.enableChatToxicity;
    }
    if (typeof settings.enableSpokenToxicity === 'boolean') {
      meeting.settings.enableSpokenToxicity = settings.enableSpokenToxicity;
    }
    if (typeof settings.autoMuteOnSevereToxicity === 'boolean') {
      meeting.settings.autoMuteOnSevereToxicity = settings.autoMuteOnSevereToxicity;
    }
    if (settings.attentionAlertThreshold !== undefined) {
      const threshold = Number(settings.attentionAlertThreshold);
      if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
        res.status(400).json({ error: 'attentionAlertThreshold must be between 0 and 1.' });
        return;
      }
      meeting.settings.attentionAlertThreshold = threshold;
    }
    if (typeof settings.autoModerationEnabled === 'boolean') {
      meeting.settings.autoModerationEnabled = settings.autoModerationEnabled;
    }
    if (typeof settings.autoRemovalEnabled === 'boolean') {
      meeting.settings.autoRemovalEnabled = settings.autoRemovalEnabled;
    }
    if (settings.moderationViolationThreshold !== undefined) {
      const vt = Math.round(Number(settings.moderationViolationThreshold));
      if (!Number.isFinite(vt) || vt < 2 || vt > 10) {
        res.status(400).json({ error: 'moderationViolationThreshold must be between 2 and 10.' });
        return;
      }
      meeting.settings.moderationViolationThreshold = vt;
    }
    if (settings.moderationWindowMinutes !== undefined) {
      const wm = Math.round(Number(settings.moderationWindowMinutes));
      if (!Number.isFinite(wm) || wm < 1 || wm > 60) {
        res.status(400).json({ error: 'moderationWindowMinutes must be between 1 and 60.' });
        return;
      }
      meeting.settings.moderationWindowMinutes = wm;
    }
    if (settings.moderationMinConfidence !== undefined) {
      const mc = Number(settings.moderationMinConfidence);
      if (!Number.isFinite(mc) || mc < 0.4 || mc > 0.95) {
        res.status(400).json({ error: 'moderationMinConfidence must be between 0.4 and 0.95.' });
        return;
      }
      meeting.settings.moderationMinConfidence = Number(mc.toFixed(2));
    }
    if (settings.severeThreatPolicy !== undefined) {
      const stp = settings.severeThreatPolicy;
      if (stp !== 'host_review' && stp !== 'final_warning' && stp !== 'immediate_remove') {
        res.status(400).json({ error: 'Invalid severeThreatPolicy value.' });
        return;
      }
      meeting.settings.severeThreatPolicy = stp;
    }
    if (typeof settings.enableMeetingTranscription === 'boolean') {
      meeting.settings.enableMeetingTranscription = settings.enableMeetingTranscription;
    }
    if (typeof settings.retainMeetingTranscript === 'boolean') {
      meeting.settings.retainMeetingTranscript = settings.retainMeetingTranscript;
    }
  }

  await meeting.save();

  const transcriptionChanged =
    settings &&
    typeof settings === 'object' &&
    (typeof settings.enableMeetingTranscription === 'boolean' ||
      typeof settings.retainMeetingTranscript === 'boolean');

  if (transcriptionChanged) {
    const enabled = Boolean(meeting.settings.enableMeetingTranscription);
    const retain = meeting.settings.retainMeetingTranscript !== false;
    const summaryUpdate: Record<string, unknown> = {
      meetingCode: meeting.meetingCode,
      meetingTitle: meeting.title,
      hostUsername: meeting.hostUsername,
      retainTranscript: retain,
    };
    if (enabled) {
      summaryUpdate.transcriptionEnabledEver = true;
    }
    if (!retain) {
      // Respect host transcript-retention policy immediately by clearing saved raw segments
      summaryUpdate.transcriptSegments = [];
    } else {
      clearEphemeralTranscript(meeting.meetingCode);
    }
    await MeetingSummaryModel.findOneAndUpdate(
      { meetingId: meeting._id },
      { $set: summaryUpdate },
      { upsert: true, setDefaultsOnInsert: true },
    );
  }

  if (Boolean(meeting.isLocked) !== prevLocked && meeting.status !== 'ended') {
    notifyLockStateChanged(meeting.meetingCode, Boolean(meeting.isLocked));
  }
  if (meeting.status === 'ended') {
    const ephemeralSnapshot = getEphemeralSegments(meeting.meetingCode);
    await finalizeMeetingRoomAndAttendance(meeting);
    void executeMeetingSummaryGeneration({
      meeting,
      triggeredBy: authUser.username,
      triggerSource: 'meeting_end',
      snapshotSegments: ephemeralSnapshot.length > 0 ? ephemeralSnapshot : undefined,
    }).catch((err) => {
      console.error(
        `[SYNORA Summary] Meeting-end trigger failed for ${meeting.meetingCode}:`,
        err instanceof Error ? err.message : err,
      );
    });
  } else if (settings && typeof settings === 'object') {
    broadcastToMeeting(meeting.meetingCode, 'moderation:policy-updated', {
      meetingCode: meeting.meetingCode,
      enableToxicityDetection: meeting.settings.enableToxicityDetection !== false,
      enableChatToxicity: meeting.settings.enableChatToxicity !== false,
      enableSpokenToxicity: meeting.settings.enableSpokenToxicity !== false,
      policy: getMeetingModerationPolicy(meeting),
    });
    if (transcriptionChanged) {
      broadcastToMeeting(meeting.meetingCode, 'transcription:policy-updated', {
        meetingCode: meeting.meetingCode,
        enableMeetingTranscription: Boolean(meeting.settings.enableMeetingTranscription),
        retainMeetingTranscript: meeting.settings.retainMeetingTranscript !== false,
        updatedBy: authUser.username,
        updatedAt: new Date().toISOString(),
      });
    }
    if (attentionChanged) {
      const aiEnabled = meeting.settings.enableAttentionAnalytics !== false;
      setMeetingAiEnabledCache(meeting.meetingCode, aiEnabled);
      broadcastToMeeting(meeting.meetingCode, 'engagement:policy-updated', {
        meetingCode: meeting.meetingCode,
        enableAttentionAnalytics: aiEnabled,
        updatedBy: authUser.username,
        updatedAt: new Date().toISOString(),
      });
      notifyHostEngagementUpdated(meeting.meetingCode, 'policy_updated');
    }
  }
  res.json({
    meeting: serializeMeetingForUser(meeting, authUser.username),
  });
});

// Host-only: lock or unlock meeting
meetingsRouter.post('/:code/lock', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;
  const authUser = req.authUser!;
  const code = String(req.params.code || '').trim().toLowerCase();

  if (!MEETING_CODE_REGEX.test(code)) {
    res.status(400).json({ error: 'Valid meeting code is required.' });
    return;
  }

  if (typeof req.body?.locked !== 'boolean') {
    res.status(400).json({ error: 'Boolean locked field is required.' });
    return;
  }

  const meeting = await MeetingModel.findOne({ meetingCode: code });
  if (!meeting) {
    res.status(404).json({ error: 'Meeting not found.' });
    return;
  }

  if (meeting.hostUsername !== authUser.username) {
    res.status(403).json({
      error: 'Forbidden',
      message: 'Only the meeting host can lock or unlock the meeting.',
    });
    return;
  }

  if (meeting.status === 'ended') {
    res.status(400).json({ error: 'Cannot lock or unlock an ended meeting.' });
    return;
  }

  meeting.isLocked = req.body.locked;
  await meeting.save();
  notifyLockStateChanged(meeting.meetingCode, Boolean(meeting.isLocked));

  res.json({
    ok: true,
    isLocked: Boolean(meeting.isLocked),
    meeting: serializeMeetingForUser(meeting, authUser.username),
  });
});

// Host-only: end meeting for everyone
meetingsRouter.post('/:code/end', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;
  const authUser = req.authUser!;
  const code = String(req.params.code || '').trim().toLowerCase();

  if (!MEETING_CODE_REGEX.test(code)) {
    res.status(400).json({ error: 'Valid meeting code is required.' });
    return;
  }

  const meeting = await MeetingModel.findOne({ meetingCode: code });
  if (!meeting) {
    res.status(404).json({ error: 'Meeting not found.' });
    return;
  }

  if (meeting.hostUsername !== authUser.username) {
    res.status(403).json({
      error: 'Forbidden',
      message: 'Only the meeting host can end the meeting for everyone.',
    });
    return;
  }

  const ephemeralSnapshot = getEphemeralSegments(meeting.meetingCode);
  meeting.status = 'ended';
  meeting.endedAt = meeting.endedAt ?? new Date();
  await meeting.save();

  await finalizeMeetingRoomAndAttendance(
    meeting,
    'The host has ended this meeting for everyone.',
  );

  void executeMeetingSummaryGeneration({
    meeting,
    triggeredBy: authUser.username,
    triggerSource: 'meeting_end',
    snapshotSegments: ephemeralSnapshot.length > 0 ? ephemeralSnapshot : undefined,
  }).catch((err) => {
    console.error(
      `[SYNORA Summary] Meeting-end trigger failed for ${meeting.meetingCode}:`,
      err instanceof Error ? err.message : err,
    );
  });

  res.json({
    ok: true,
    status: 'ended',
    meeting: serializeMeetingForUser(meeting, authUser.username),
  });
});

// Host-only: remove a participant from the active meeting
meetingsRouter.post('/:code/remove-participant', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;
  const authUser = req.authUser!;
  const code = String(req.params.code || '').trim().toLowerCase();
  const rawUsername = typeof req.body?.username === 'string' ? req.body.username : '';
  const targetUsername = rawUsername.trim().toLowerCase();

  if (!MEETING_CODE_REGEX.test(code)) {
    res.status(400).json({ error: 'Valid meeting code is required.' });
    return;
  }

  if (targetUsername.length < 2 || targetUsername.length > 64) {
    res.status(400).json({ error: 'Valid target username is required.' });
    return;
  }

  const meeting = await MeetingModel.findOne({ meetingCode: code });
  if (!meeting) {
    res.status(404).json({ error: 'Meeting not found.' });
    return;
  }

  if (meeting.hostUsername !== authUser.username) {
    res.status(403).json({
      error: 'Forbidden',
      message: 'Only the meeting host can remove participants.',
    });
    return;
  }

  if (meeting.status === 'ended') {
    res.status(400).json({ error: 'Cannot remove participants from an ended meeting.' });
    return;
  }

  if (targetUsername === authUser.username) {
    res.status(400).json({ error: 'Host cannot be removed from the meeting.' });
    return;
  }

  const entry = meeting.invitedParticipants.find(
    (p: IInvitedParticipant) => p.username === targetUsername,
  );
  const currentlyInRoom = isParticipantInRoom(meeting.meetingCode, targetUsername);

  if (!entry && !currentlyInRoom) {
    res.status(404).json({ error: `@${targetUsername} is not a participant in this meeting.` });
    return;
  }

  if (entry) {
    entry.inviteStatus = 'revoked';
  } else {
    const targetUser = await UserModel.findOne({ username: targetUsername }).select('_id');
    meeting.invitedParticipants.push({
      username: targetUsername,
      userId: targetUser?._id,
      inviteStatus: 'revoked',
      invitedAt: new Date(),
    });
  }
  await meeting.save();

  evictParticipantFromMeetingRoom(
    meeting.meetingCode,
    targetUsername,
    'You have been removed from the meeting by the host.',
  );

  res.json({
    ok: true,
    removedUsername: targetUsername,
    meeting: serializeMeetingForUser(meeting, authUser.username),
  });
});

// Host-only: invite a registered user by username (or restore a revoked invite)
meetingsRouter.post('/:code/invitations', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;
  const authUser = req.authUser!;
  const code = String(req.params.code || '').trim().toLowerCase();
  const { username } = req.body ?? {};

  if (typeof username !== 'string' || username.trim().length < 3) {
    res.status(400).json({ error: 'Valid username is required.' });
    return;
  }

  const targetUsername = username.trim().toLowerCase();
  const meeting = await MeetingModel.findOne({ meetingCode: code });
  if (!meeting) {
    res.status(404).json({ error: 'Meeting not found.' });
    return;
  }

  if (meeting.hostUsername !== authUser.username) {
    res.status(403).json({
      error: 'Forbidden',
      message: 'Only the meeting host can invite participants.',
    });
    return;
  }

  if (targetUsername === authUser.username) {
    res.status(400).json({
      error: 'Invalid invitation',
      message: 'You are already the host of this meeting.',
    });
    return;
  }

  const targetUser = await UserModel.findOne({ username: targetUsername }).select('_id username');
  if (!targetUser) {
    res.status(404).json({
      error: 'User not found',
      message: `No registered SYNORA account found for @${targetUsername}.`,
    });
    return;
  }

  const existing = meeting.invitedParticipants.find(
    (p: IInvitedParticipant) => p.username === targetUsername,
  );
  let isReinviteFromRevoked = false;
  let isNewInvite = false;
  if (existing) {
    if (
      existing.inviteStatus === 'revoked' ||
      existing.inviteStatus === 'declined' ||
      isInvitationExpired(existing.inviteStatus, existing.expiresAt)
    ) {
      isReinviteFromRevoked = existing.inviteStatus === 'revoked';
      existing.inviteStatus = 'pending';
      existing.invitedAt = new Date();
      existing.lastResentAt = new Date();
      existing.joinedAt = undefined;
      existing.expiresAt = undefined;
      if (isReinviteFromRevoked) {
        markParticipantRejoinAllowed(meeting.meetingCode, targetUsername);
        const resolvedRequests = await resolvePendingRejoinRequestsForParticipant({
          meetingCode: meeting.meetingCode,
          participantUsername: targetUsername,
          hostUsername: meeting.hostUsername,
          resolution: 'approved',
        });
        const bridge = getModerationSocketBridge();
        bridge?.emitToUserGlobal(targetUsername, 'moderation:reentry-approved', {
          meetingCode: meeting.meetingCode,
          meetingTitle: meeting.title,
          approvedAt: new Date().toISOString(),
        });
        for (const resolvedReq of resolvedRequests) {
          bridge?.emitToUserGlobal(meeting.hostUsername, 'moderation:reentry-resolved', {
            request: resolvedReq,
          });
        }
        bridge?.emitToUserGlobal(
          meeting.hostUsername,
          'moderation:host-summary',
          getHostModerationSummary(meeting.meetingCode, getMeetingModerationPolicy(meeting)),
        );
      }
    } else {
      res.status(409).json({
        error: 'Already invited',
        message: `@${targetUsername} is already on the invitation list.`,
      });
      return;
    }
  } else {
    isNewInvite = true;
    meeting.invitedParticipants.push({
      username: targetUsername,
      userId: targetUser._id,
      inviteStatus: 'pending',
      invitedAt: new Date(),
      source: 'manual',
    });
  }

  await meeting.save();

  emitToUserGlobal(
    targetUsername,
    isNewInvite ? 'invitation:received' : 'invitation:updated',
    {
      meetingCode: meeting.meetingCode,
      meetingTitle: meeting.title,
      hostUsername: meeting.hostUsername,
      inviteStatus: 'pending',
      updatedAt: new Date().toISOString(),
    },
  );
  emitToUserGlobal(meeting.hostUsername, 'meeting:roster-updated', {
    meetingCode: meeting.meetingCode,
    username: targetUsername,
    inviteStatus: 'pending',
  });

  res.json({
    meeting: serializeMeetingForUser(meeting, authUser.username),
  });
});

// Phase 6 Host-only: parse an uploaded CSV or XLSX file strictly in memory for column mapping & preview
meetingsRouter.post('/:code/invitations/parse', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;
  const authUser = req.authUser!;
  const code = String(req.params.code || '').trim().toLowerCase();

  const meeting = await MeetingModel.findOne({ meetingCode: code }).select('meetingCode hostUsername status');
  if (!meeting) {
    res.status(404).json({ error: 'Meeting not found.' });
    return;
  }
  if (meeting.hostUsername !== authUser.username) {
    res.status(403).json({
      error: 'Forbidden',
      message: 'Only the meeting host can import invitations for this meeting.',
    });
    return;
  }

  const body = (req.body ?? {}) as {
    fileName?: unknown;
    mimeType?: unknown;
    base64Content?: unknown;
  };
  if (typeof body.fileName !== 'string' || typeof body.base64Content !== 'string') {
    res.status(400).json({ error: 'fileName and base64Content are required.' });
    return;
  }

  try {
    const parsed = await parseBulkInvitationFile({
      fileName: body.fileName,
      mimeType: typeof body.mimeType === 'string' ? body.mimeType : undefined,
      base64Content: body.base64Content,
    });
    res.json({
      ...parsed,
      capabilities: getInvitationCapabilities(),
    });
  } catch (err) {
    if (err instanceof BulkImportError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    res.status(400).json({ error: 'Failed to parse spreadsheet file.' });
  }
});

// Phase 6 Host-only: validate mapped rows against registered UserModel accounts & current meeting roster
meetingsRouter.post('/:code/invitations/validate', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;
  const authUser = req.authUser!;
  const code = String(req.params.code || '').trim().toLowerCase();

  const meeting = await MeetingModel.findOne({ meetingCode: code });
  if (!meeting) {
    res.status(404).json({ error: 'Meeting not found.' });
    return;
  }
  if (meeting.hostUsername !== authUser.username) {
    res.status(403).json({
      error: 'Forbidden',
      message: 'Only the meeting host can validate invitations for this meeting.',
    });
    return;
  }

  const body = (req.body ?? {}) as { rows?: unknown };
  if (!Array.isArray(body.rows) || body.rows.length === 0) {
    res.status(400).json({ error: 'Provide at least one row to validate.' });
    return;
  }
  if (body.rows.length > BULK_INVITE_MAX_ROWS) {
    res.status(400).json({ error: `A single batch cannot exceed ${BULK_INVITE_MAX_ROWS} rows.` });
    return;
  }

  const rows: BulkNormalizedRowInput[] = body.rows.map((item, idx) => {
    const r = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    return {
      rowNumber: typeof r.rowNumber === 'number' && Number.isFinite(r.rowNumber) ? r.rowNumber : idx + 1,
      username: typeof r.username === 'string' ? r.username : undefined,
      email: typeof r.email === 'string' ? r.email : undefined,
      displayName: typeof r.displayName === 'string' ? r.displayName : undefined,
      department: typeof r.department === 'string' ? r.department : undefined,
    };
  });

  const result = await validateBulkInvitationRows({ meeting, rows });
  res.json(result);
});

// Helper shared by bulk import & team invite endpoints
async function commitBatchInvitations(params: {
  meeting: IMeeting;
  entries: Array<{ username?: string; email?: string }>;
  source: 'bulk_import' | 'team';
  teamId?: mongoose.Types.ObjectId;
  teamName?: string;
  expiresAt?: Date;
}) {
  const { meeting, entries, source, teamId, teamName, expiresAt } = params;
  const capabilities = getInvitationCapabilities();
  const bounded = entries.slice(0, BULK_INVITE_MAX_ROWS);

  const outcomes: BulkInviteCommitOutcome[] = [];
  const seenResolved = new Set<string>();
  const invitedUsers: Array<{ username: string; event: 'invitation:received' | 'invitation:updated' }> = [];
  let invited = 0;
  let reinvited = 0;
  let alreadyInvited = 0;
  let skipped = 0;
  let failed = 0;

  const candidateUsernames = new Set<string>();
  const candidateEmails = new Set<string>();
  for (const item of bounded) {
    const u = normalizeInviteUsername(item.username);
    const e = normalizeInviteEmail(item.email);
    if (u && USERNAME_REGEX.test(u)) candidateUsernames.add(u);
    if (e && EMAIL_REGEX.test(e)) candidateEmails.add(e);
  }

  const [usersByUsername, usersByEmail] = await Promise.all([
    candidateUsernames.size > 0
      ? UserModel.find({ username: { $in: Array.from(candidateUsernames) } })
          .select('_id username displayName email')
          .lean()
      : Promise.resolve([]),
    candidateEmails.size > 0
      ? UserModel.find({ email: { $in: Array.from(candidateEmails) } })
          .select('_id username displayName email')
          .lean()
      : Promise.resolve([]),
  ]);

  const userByU = new Map(usersByUsername.map((u) => [u.username.toLowerCase(), u]));
  const userByE = new Map(usersByEmail.map((u) => [u.email.toLowerCase(), u]));

  for (const item of bounded) {
    const rawUsername = normalizeInviteUsername(item.username);
    const rawEmail = normalizeInviteEmail(item.email);
    const label = rawUsername ? `@${rawUsername}` : rawEmail || '(empty)';

    if (!rawUsername && !rawEmail) {
      failed += 1;
      outcomes.push({ input: label, resolvedUsername: null, status: 'failed', reason: 'Missing username and email.' });
      continue;
    }
    if (rawUsername && !USERNAME_REGEX.test(rawUsername)) {
      failed += 1;
      outcomes.push({ input: label, resolvedUsername: null, status: 'failed', reason: 'Invalid username format.' });
      continue;
    }
    if (rawEmail && !EMAIL_REGEX.test(rawEmail)) {
      failed += 1;
      outcomes.push({ input: label, resolvedUsername: null, status: 'failed', reason: 'Invalid email format.' });
      continue;
    }

    const matchedUser =
      (rawUsername && userByU.get(rawUsername)) || (rawEmail && userByE.get(rawEmail)) || null;
    if (!matchedUser) {
      failed += 1;
      const reason = rawEmail && !rawUsername && !capabilities.emailDeliveryConfigured
        ? `No registered account for "${rawEmail}". Email delivery is not configured.`
        : `No registered SYNORA account found for ${label}.`;
      outcomes.push({ input: label, resolvedUsername: null, status: 'failed', reason });
      continue;
    }

    const targetUsername = matchedUser.username.toLowerCase();
    if (seenResolved.has(targetUsername)) {
      skipped += 1;
      outcomes.push({
        input: label,
        resolvedUsername: targetUsername,
        displayName: matchedUser.displayName,
        status: 'skipped',
        reason: `Duplicate entry for @${targetUsername} in batch.`,
      });
      continue;
    }
    seenResolved.add(targetUsername);

    if (targetUsername === meeting.hostUsername.toLowerCase()) {
      skipped += 1;
      outcomes.push({
        input: label,
        resolvedUsername: targetUsername,
        displayName: matchedUser.displayName,
        status: 'skipped',
        reason: `@${targetUsername} is the host of this meeting.`,
      });
      continue;
    }

    const existing = meeting.invitedParticipants.find((p) => p.username === targetUsername);
    if (existing) {
      const effectiveStatus = isInvitationExpired(existing.inviteStatus, existing.expiresAt)
        ? 'expired'
        : existing.inviteStatus;

      if (effectiveStatus === 'pending' || effectiveStatus === 'accepted') {
        alreadyInvited += 1;
        outcomes.push({
          input: label,
          resolvedUsername: targetUsername,
          displayName: matchedUser.displayName,
          status: 'already_invited',
          reason: effectiveStatus === 'accepted'
            ? `@${targetUsername} has already joined.`
            : `@${targetUsername} already has a pending invitation.`,
        });
        continue;
      }

      const wasRevoked = existing.inviteStatus === 'revoked';
      existing.inviteStatus = 'pending';
      existing.invitedAt = new Date();
      existing.lastResentAt = new Date();
      existing.joinedAt = undefined;
      existing.expiresAt = expiresAt;
      existing.source = source;
      if (teamId) existing.teamId = teamId;
      if (teamName) existing.teamName = teamName;
      if (rawEmail) existing.emailLookup = rawEmail;

      if (wasRevoked) {
        markParticipantRejoinAllowed(meeting.meetingCode, targetUsername);
        const resolvedRequests = await resolvePendingRejoinRequestsForParticipant({
          meetingCode: meeting.meetingCode,
          participantUsername: targetUsername,
          hostUsername: meeting.hostUsername,
          resolution: 'approved',
        });
        const bridge = getModerationSocketBridge();
        bridge?.emitToUserGlobal(targetUsername, 'moderation:reentry-approved', {
          meetingCode: meeting.meetingCode,
          meetingTitle: meeting.title,
          approvedAt: new Date().toISOString(),
        });
        for (const resolvedReq of resolvedRequests) {
          bridge?.emitToUserGlobal(meeting.hostUsername, 'moderation:reentry-resolved', {
            request: resolvedReq,
          });
        }
      }

      reinvited += 1;
      invitedUsers.push({ username: targetUsername, event: 'invitation:updated' });
      outcomes.push({
        input: label,
        resolvedUsername: targetUsername,
        displayName: matchedUser.displayName,
        status: 'reinvited',
        reason: wasRevoked
          ? `Re-invited previously revoked participant @${targetUsername}.`
          : `Sent fresh invitation to @${targetUsername}.`,
      });
      continue;
    }

    meeting.invitedParticipants.push({
      username: targetUsername,
      userId: matchedUser._id as mongoose.Types.ObjectId,
      inviteStatus: 'pending',
      invitedAt: new Date(),
      expiresAt,
      source,
      teamId,
      teamName,
      emailLookup: rawEmail || undefined,
    });
    invited += 1;
    invitedUsers.push({ username: targetUsername, event: 'invitation:received' });
    outcomes.push({
      input: label,
      resolvedUsername: targetUsername,
      displayName: matchedUser.displayName,
      status: 'invited',
      reason: rawEmail && !rawUsername
        ? `Matched @${targetUsername} by email and invited in-app.`
        : `Invited @${targetUsername}.`,
    });
  }

  if (invited > 0 || reinvited > 0) {
    await meeting.save();
    for (const notify of invitedUsers) {
      emitToUserGlobal(notify.username, notify.event, {
        meetingCode: meeting.meetingCode,
        meetingTitle: meeting.title,
        hostUsername: meeting.hostUsername,
        inviteStatus: 'pending',
        teamName: teamName ?? null,
        updatedAt: new Date().toISOString(),
      });
    }
    emitToUserGlobal(meeting.hostUsername, 'meeting:roster-updated', {
      meetingCode: meeting.meetingCode,
      invitedCount: invited + reinvited,
    });
  }

  return {
    outcomes,
    summary: {
      requested: bounded.length,
      invited,
      reinvited,
      alreadyInvited,
      skipped,
      failed,
    },
    capabilities,
  };
}

// Phase 6 Host-only: bulk invite validated users (partial-batch safe, never fakes email delivery)
meetingsRouter.post('/:code/invitations/bulk', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;
  const authUser = req.authUser!;
  const code = String(req.params.code || '').trim().toLowerCase();

  const meeting = await MeetingModel.findOne({ meetingCode: code });
  if (!meeting) {
    res.status(404).json({ error: 'Meeting not found.' });
    return;
  }
  if (meeting.hostUsername !== authUser.username) {
    res.status(403).json({
      error: 'Forbidden',
      message: 'Only the meeting host can send bulk invitations.',
    });
    return;
  }
  if (meeting.status === 'ended') {
    res.status(400).json({ error: 'Cannot send invitations to an ended meeting.' });
    return;
  }

  const body = (req.body ?? {}) as {
    entries?: unknown;
    usernames?: unknown;
    teamId?: unknown;
    expiresInHours?: unknown;
  };

  let entries: Array<{ username?: string; email?: string }> = [];
  if (Array.isArray(body.entries)) {
    entries = body.entries.map((item) => {
      const r = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      return {
        username: typeof r.username === 'string' ? r.username : undefined,
        email: typeof r.email === 'string' ? r.email : undefined,
      };
    });
  } else if (Array.isArray(body.usernames)) {
    entries = body.usernames
      .filter((u): u is string => typeof u === 'string')
      .map((username) => ({ username }));
  }

  if (entries.length === 0) {
    res.status(400).json({ error: 'Provide at least one username or email to invite.' });
    return;
  }
  if (entries.length > BULK_INVITE_MAX_ROWS) {
    res.status(400).json({ error: `Batch size cannot exceed ${BULK_INVITE_MAX_ROWS} entries.` });
    return;
  }

  let teamId: mongoose.Types.ObjectId | undefined;
  let teamName: string | undefined;
  if (typeof body.teamId === 'string' && mongoose.Types.ObjectId.isValid(body.teamId)) {
    const team = await TeamModel.findById(body.teamId).select('_id name ownerUsername members');
    if (team && (team.ownerUsername === authUser.username || team.members.some((m: ITeamMember) => m.username === authUser.username))) {
      teamId = team._id as mongoose.Types.ObjectId;
      teamName = team.name;
    }
  }

  const expiresInHours =
    typeof body.expiresInHours === 'number' && Number.isFinite(body.expiresInHours) && body.expiresInHours >= 1 && body.expiresInHours <= 720
      ? body.expiresInHours
      : undefined;
  const expiresAt = expiresInHours ? new Date(Date.now() + expiresInHours * 3600_000) : undefined;

  const result = await commitBatchInvitations({
    meeting,
    entries,
    source: 'bulk_import',
    teamId,
    teamName,
    expiresAt,
  });

  res.json({
    ...result,
    meeting: serializeMeetingForUser(meeting, authUser.username),
  });
});

// Phase 6 Host-only: invite all members of an authorized team/department to a meeting
meetingsRouter.post('/:code/invitations/team', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;
  const authUser = req.authUser!;
  const code = String(req.params.code || '').trim().toLowerCase();

  const meeting = await MeetingModel.findOne({ meetingCode: code });
  if (!meeting) {
    res.status(404).json({ error: 'Meeting not found.' });
    return;
  }
  if (meeting.hostUsername !== authUser.username) {
    res.status(403).json({
      error: 'Forbidden',
      message: 'Only the meeting host can invite a team.',
    });
    return;
  }
  if (meeting.status === 'ended') {
    res.status(400).json({ error: 'Cannot send invitations to an ended meeting.' });
    return;
  }

  const body = (req.body ?? {}) as { teamId?: unknown; expiresInHours?: unknown };
  const rawTeamId = typeof body.teamId === 'string' ? body.teamId.trim() : '';
  if (!mongoose.Types.ObjectId.isValid(rawTeamId)) {
    res.status(400).json({ error: 'A valid teamId is required.' });
    return;
  }

  const team = await TeamModel.findById(rawTeamId);
  if (!team) {
    res.status(404).json({ error: 'Team not found.' });
    return;
  }

  const authorized =
    authUser.role === 'admin' ||
    team.ownerUsername === authUser.username ||
    team.members.some((m: ITeamMember) => m.username === authUser.username);
  if (!authorized) {
    res.status(403).json({
      error: 'Forbidden',
      message: 'You are not authorized to invite members from this team.',
    });
    return;
  }

  const expiresInHours =
    typeof body.expiresInHours === 'number' && Number.isFinite(body.expiresInHours) && body.expiresInHours >= 1 && body.expiresInHours <= 720
      ? body.expiresInHours
      : undefined;
  const expiresAt = expiresInHours ? new Date(Date.now() + expiresInHours * 3600_000) : undefined;

  const result = await commitBatchInvitations({
    meeting,
    entries: team.members.map((m: ITeamMember) => ({ username: m.username })),
    source: 'team',
    teamId: team._id as mongoose.Types.ObjectId,
    teamName: team.name,
    expiresAt,
  });

  res.json({
    ...result,
    team: {
      id: String(team._id),
      name: team.name,
      department: team.department,
      memberCount: team.members.length,
    },
    meeting: serializeMeetingForUser(meeting, authUser.username),
  });
});

// Phase 6 Host-only: resend a pending, expired, or declined invitation in-app
meetingsRouter.post('/:code/invitations/:username/resend', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;
  const authUser = req.authUser!;
  const code = String(req.params.code || '').trim().toLowerCase();
  const targetUsername = normalizeInviteUsername(req.params.username);

  const meeting = await MeetingModel.findOne({ meetingCode: code });
  if (!meeting) {
    res.status(404).json({ error: 'Meeting not found.' });
    return;
  }
  if (meeting.hostUsername !== authUser.username) {
    res.status(403).json({
      error: 'Forbidden',
      message: 'Only the meeting host can resend invitations.',
    });
    return;
  }
  if (meeting.status === 'ended') {
    res.status(400).json({ error: 'Cannot resend invitations for an ended meeting.' });
    return;
  }

  const entry = meeting.invitedParticipants.find((p: IInvitedParticipant) => p.username === targetUsername);
  if (!entry) {
    res.status(404).json({ error: `@${targetUsername} is not on the invitation list.` });
    return;
  }
  if (entry.inviteStatus === 'accepted') {
    res.status(400).json({ error: `@${targetUsername} has already joined this meeting.` });
    return;
  }
  if (entry.inviteStatus === 'revoked') {
    res.status(400).json({ error: 'Use Re-invite to restore a revoked participant.' });
    return;
  }

  entry.inviteStatus = 'pending';
  entry.lastResentAt = new Date();
  entry.invitedAt = new Date();
  entry.expiresAt = undefined;
  await meeting.save();

  emitToUserGlobal(targetUsername, 'invitation:updated', {
    meetingCode: meeting.meetingCode,
    meetingTitle: meeting.title,
    hostUsername: meeting.hostUsername,
    inviteStatus: 'pending',
    resent: true,
    updatedAt: entry.lastResentAt.toISOString(),
  });

  res.json({
    meeting: serializeMeetingForUser(meeting, authUser.username),
    resentTo: targetUsername,
    emailDeliveryConfigured: getInvitationCapabilities().emailDeliveryConfigured,
  });
});

// Phase 6 Participant-only: decline own pending invitation
meetingsRouter.post('/:code/invitations/:username/decline', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;
  const authUser = req.authUser!;
  const code = String(req.params.code || '').trim().toLowerCase();
  const targetUsername = normalizeInviteUsername(req.params.username);

  if (targetUsername !== authUser.username) {
    res.status(403).json({
      error: 'Forbidden',
      message: 'You can only decline your own invitation.',
    });
    return;
  }

  const meeting = await MeetingModel.findOne({ meetingCode: code });
  if (!meeting) {
    res.status(404).json({ error: 'Meeting not found.' });
    return;
  }

  const entry = meeting.invitedParticipants.find((p: IInvitedParticipant) => p.username === targetUsername);
  if (!entry) {
    res.status(404).json({ error: 'You are not invited to this meeting.' });
    return;
  }
  if (entry.inviteStatus === 'revoked') {
    res.status(403).json({ error: 'This invitation has been revoked.' });
    return;
  }

  entry.inviteStatus = 'declined';
  await meeting.save();

  emitToUserGlobal(meeting.hostUsername, 'invitation:updated', {
    meetingCode: meeting.meetingCode,
    username: targetUsername,
    inviteStatus: 'declined',
    updatedAt: new Date().toISOString(),
  });
  emitToUserGlobal(meeting.hostUsername, 'meeting:roster-updated', {
    meetingCode: meeting.meetingCode,
    username: targetUsername,
    inviteStatus: 'declined',
  });

  res.json({
    meeting: serializeMeetingForUser(meeting, authUser.username),
  });
});

// Host-only: revoke a username invitation (or ?remove=true to delete a pending/declined/expired invite cleanly)
meetingsRouter.delete('/:code/invitations/:username', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;
  const authUser = req.authUser!;
  const code = String(req.params.code || '').trim().toLowerCase();
  const targetUsername = String(req.params.username || '').trim().toLowerCase();
  const removePending = req.query.remove === 'true';

  const meeting = await MeetingModel.findOne({ meetingCode: code });
  if (!meeting) {
    res.status(404).json({ error: 'Meeting not found.' });
    return;
  }

  if (meeting.hostUsername !== authUser.username) {
    res.status(403).json({
      error: 'Forbidden',
      message: 'Only the meeting host can revoke invitations.',
    });
    return;
  }

  const entryIndex = meeting.invitedParticipants.findIndex(
    (p: IInvitedParticipant) => p.username === targetUsername,
  );
  if (entryIndex === -1) {
    res.status(404).json({ error: `@${targetUsername} is not on the invitation list.` });
    return;
  }

  const entry = meeting.invitedParticipants[entryIndex];
  if (removePending) {
    if (entry.inviteStatus === 'accepted') {
      res.status(400).json({
        error: 'Cannot remove accepted participant',
        message: 'Use Revoke to remove a participant who has already joined this meeting.',
      });
      return;
    }
    meeting.invitedParticipants.splice(entryIndex, 1);
    await meeting.save();
    emitToUserGlobal(targetUsername, 'invitation:removed', {
      meetingCode: meeting.meetingCode,
      updatedAt: new Date().toISOString(),
    });
    emitToUserGlobal(meeting.hostUsername, 'meeting:roster-updated', {
      meetingCode: meeting.meetingCode,
      username: targetUsername,
      removed: true,
    });
    res.json({
      meeting: serializeMeetingForUser(meeting, authUser.username),
      removed: true,
    });
    return;
  }

  entry.inviteStatus = 'revoked';
  await meeting.save();

  evictParticipantFromMeetingRoom(meeting.meetingCode, targetUsername);
  emitToUserGlobal(targetUsername, 'invitation:updated', {
    meetingCode: meeting.meetingCode,
    inviteStatus: 'revoked',
    updatedAt: new Date().toISOString(),
  });

  res.json({
    meeting: serializeMeetingForUser(meeting, authUser.username),
  });
});

// Participant & Host verification: enter meeting lobby
meetingsRouter.post('/:code/join', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;
  const authUser = req.authUser!;
  const code = String(req.params.code || '').trim().toLowerCase();

  if (!code) {
    res.status(400).json({ error: 'Meeting code is required.' });
    return;
  }

  const meeting = await MeetingModel.findOne({ meetingCode: code });
  if (!meeting) {
    res.status(404).json({
      error: 'Meeting not found',
      message: `No meeting exists with code "${code}".`,
    });
    return;
  }

  if (meeting.status === 'ended') {
    res.status(403).json({
      error: 'Meeting ended',
      message: 'This meeting has already been ended by the host.',
    });
    return;
  }

  const isHost = meeting.hostUsername === authUser.username;

  if (isHost) {
    if (meeting.status === 'scheduled') {
      meeting.status = 'active';
      meeting.startedAt = meeting.startedAt ?? new Date();
      await meeting.save();
    }

    res.json({
      authorized: true,
      role: 'host',
      meeting: serializeMeetingForUser(meeting, authUser.username),
      lobbyAccess: {
        verifiedUsername: authUser.username,
        verifiedAt: new Date().toISOString(),
        reservedModules: ['WebRTC Media Streams (Phase 3)', 'AI Attention & Toxicity (Phase 3–4)'],
      },
    });
    return;
  }

  const invitee = meeting.invitedParticipants.find(
    (p: IInvitedParticipant) => p.username === authUser.username,
  );
  if (!invitee) {
    res.status(403).json({
      error: 'Unauthorized participant',
      message: `Access denied: @${authUser.username} is not on the host's invitation list for ${meeting.meetingCode}.`,
    });
    return;
  }

  if (invitee.inviteStatus === 'revoked') {
    const policy = getMeetingModerationPolicy(meeting);
    const latestRequest = await findLatestRejoinRequestForParticipant(
      meeting.meetingCode,
      authUser.username,
    );
    const removalStatus = getParticipantRemovalStatus({
      meetingCode: meeting.meetingCode,
      meetingTitle: meeting.title,
      meetingStatus: meeting.status,
      userId: authUser.id,
      username: authUser.username,
      isRevokedInDb: true,
      policy,
      persistedRequest: latestRequest,
    });
    res.status(403).json({
      error: removalStatus.removedByAutoModeration
        ? 'Removed by moderation'
        : 'Invitation revoked',
      code: removalStatus.removedByAutoModeration ? 'removed_moderation' : 'invitation_revoked',
      message: removalStatus.removedByAutoModeration
        ? 'You were removed from this meeting due to repeated violations of the communication policy.'
        : `Access denied: your invitation for ${meeting.meetingCode} was revoked by the host.`,
      removalStatus,
    });
    return;
  }

  if (isInvitationExpired(invitee.inviteStatus, invitee.expiresAt)) {
    if (invitee.inviteStatus !== 'expired') {
      invitee.inviteStatus = 'expired';
      await meeting.save();
    }
    res.status(403).json({
      error: 'Invitation expired',
      message: `Your invitation to ${meeting.meetingCode} has expired. Ask the host to resend it.`,
    });
    return;
  }

  if (meeting.isLocked && !isParticipantInRoom(meeting.meetingCode, authUser.username)) {
    res.status(403).json({
      error: 'Meeting locked',
      message: 'This meeting is locked by the host. New participants cannot join.',
    });
    return;
  }

  invitee.inviteStatus = 'accepted';
  invitee.joinedAt = new Date();
  await meeting.save();

  emitToUserGlobal(meeting.hostUsername, 'invitation:updated', {
    meetingCode: meeting.meetingCode,
    username: authUser.username,
    inviteStatus: 'accepted',
    updatedAt: invitee.joinedAt.toISOString(),
  });
  emitToUserGlobal(meeting.hostUsername, 'meeting:roster-updated', {
    meetingCode: meeting.meetingCode,
    username: authUser.username,
    inviteStatus: 'accepted',
  });

  res.json({
    authorized: true,
    role: 'participant',
    meeting: serializeMeetingForUser(meeting, authUser.username),
    lobbyAccess: {
      verifiedUsername: authUser.username,
      verifiedAt: new Date().toISOString(),
      reservedModules: ['WebRTC Media Streams (Phase 3)', 'AI Attention & Toxicity (Phase 3–4)'],
    },
  });
});

// Load recent chat message history for an authorized meeting participant or host
meetingsRouter.get('/:code/messages', async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;
  const authUser = req.authUser!;
  const rawCode = typeof req.params.code === 'string' ? req.params.code : '';
  const code = rawCode.trim().toLowerCase();

  if (!code || !/^[a-z0-9-]{3,40}$/.test(code)) {
    res.status(400).json({ error: 'Valid meeting code is required.' });
    return;
  }

  const meeting = await MeetingModel.findOne({ meetingCode: code });
  if (!meeting) {
    res.status(404).json({ error: 'Meeting not found.' });
    return;
  }

  if (meeting.status === 'ended') {
    res.status(403).json({
      error: 'Meeting ended',
      message: 'This meeting has already been ended by the host.',
    });
    return;
  }

  const isHost = meeting.hostUsername === authUser.username;
  if (!isHost) {
    const invitee = meeting.invitedParticipants.find(
      (p: IInvitedParticipant) => p.username === authUser.username,
    );
    if (!invitee || invitee.inviteStatus !== 'accepted') {
      res.status(403).json({
        error: 'Unauthorized participant',
        message: 'Only authorized meeting participants can view chat messages.',
      });
      return;
    }
  } else if (meeting.status !== 'active') {
    res.status(403).json({
      error: 'Lobby required',
      message: 'Please enter the meeting before loading chat messages.',
    });
    return;
  }

  const rawLimit = typeof req.query.limit === 'string' ? Number.parseInt(req.query.limit, 10) : 100;
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 100;

  const docs = await MeetingMessageModel.find({ meetingId: meeting._id })
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit)
    .lean();

  res.setHeader('Cache-Control', 'no-store');
  res.json({
    meetingCode: meeting.meetingCode,
    messages: docs.reverse().map((doc) => serializeMeetingMessage(doc)),
  });
});
