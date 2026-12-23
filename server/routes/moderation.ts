import { Router } from 'express';
import mongoose from 'mongoose';
import { getModerationSourceLabel } from '../../shared/moderationEngine.ts';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.ts';
import { MeetingModel, type IInvitedParticipant } from '../models/Meeting.ts';
import {
  getMeetingModerationPolicy,
  getModerationSocketBridge,
} from '../services/moderationActions.ts';
import {
  dismissParticipantViolations,
  getHostModerationSummary,
  getParticipantModerationSnapshot,
  getParticipantRemovalStatus,
  markParticipantReentryRejected,
  markParticipantRejoinAllowed,
  submitModerationAppeal,
  submitReentryRequest,
} from '../services/moderationStore.ts';
import {
  createOrUpdatePendingRejoinRequest,
  findLatestRejoinRequestForParticipant,
  findRejoinRequestById,
  listHostRejoinRequests,
  resolvePendingRejoinRequestById,
  resolvePendingRejoinRequestsForParticipant,
} from '../services/rejoinRequestStore.ts';

export const moderationRouter = Router();

const MEETING_CODE_REGEX = /^[a-z0-9-]{3,40}$/;
const REQUEST_ID_REGEX = /^[a-zA-Z0-9-]{16,64}$/;

moderationRouter.use(requireAuth);

// Host-only: list rejoin requests across all hosted meetings (persisted in MongoDB)
moderationRouter.get('/host/rejoin-requests', async (req: AuthenticatedRequest, res) => {
  if (mongoose.connection.readyState !== 1) {
    res.status(503).json({ ok: false, error: 'Database unavailable.' });
    return;
  }
  const authUser = req.authUser!;
  const rawStatus = typeof req.query.status === 'string' ? req.query.status.trim().toLowerCase() : 'pending';
  const status =
    rawStatus === 'pending' || rawStatus === 'approved' || rawStatus === 'rejected' || rawStatus === 'all'
      ? rawStatus
      : 'pending';

  const requests = await listHostRejoinRequests({
    hostUsername: authUser.username,
    status,
  });

  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, requests });
});

// Host-only: approve a pending rejoin request atomically and restore participant access
moderationRouter.post('/host/rejoin-requests/:requestId/approve', async (req: AuthenticatedRequest, res) => {
  if (mongoose.connection.readyState !== 1) {
    res.status(503).json({ ok: false, error: 'Database unavailable.' });
    return;
  }
  const authUser = req.authUser!;
  const requestId = typeof req.params.requestId === 'string' ? req.params.requestId.trim() : '';
  if (!REQUEST_ID_REGEX.test(requestId)) {
    res.status(400).json({ ok: false, error: 'Valid requestId is required.' });
    return;
  }

  const existing = await findRejoinRequestById(requestId);
  if (!existing) {
    res.status(404).json({ ok: false, error: 'Rejoin request not found.' });
    return;
  }
  if (existing.hostUsername !== authUser.username) {
    res.status(403).json({ ok: false, error: 'Forbidden: only the meeting host can approve rejoin requests.' });
    return;
  }

  const meeting = await MeetingModel.findOne({ meetingCode: existing.meetingCode });
  if (!meeting) {
    res.status(404).json({ ok: false, error: 'Meeting not found.' });
    return;
  }
  if (meeting.hostUsername !== authUser.username) {
    res.status(403).json({ ok: false, error: 'Forbidden: host privileges required.' });
    return;
  }
  if (meeting.status === 'ended') {
    res.status(400).json({ ok: false, error: 'Cannot approve rejoin for an ended meeting.' });
    return;
  }

  const resolved = await resolvePendingRejoinRequestById({
    requestId,
    hostUsername: authUser.username,
    resolution: 'approved',
  });
  if (!resolved.ok) {
    if (resolved.code === 'forbidden') {
      res.status(403).json({ ok: false, error: 'Forbidden: host privileges required.' });
      return;
    }
    if (resolved.code === 'already_resolved') {
      res.status(409).json({
        ok: false,
        error: `This rejoin request was already ${resolved.existingStatus ?? 'resolved'}.`,
      });
      return;
    }
    res.status(404).json({ ok: false, error: 'Rejoin request not found.' });
    return;
  }

  const targetUsername = resolved.record.participantUsername;
  const invite = meeting.invitedParticipants.find(
    (p: IInvitedParticipant) => p.username === targetUsername,
  );
  if (invite) {
    invite.inviteStatus = 'pending';
    invite.invitedAt = new Date();
    invite.joinedAt = undefined;
  } else {
    meeting.invitedParticipants.push({
      username: targetUsername,
      userId: existing.userId,
      inviteStatus: 'pending',
      invitedAt: new Date(),
    });
  }
  await meeting.save();

  markParticipantRejoinAllowed(meeting.meetingCode, targetUsername);

  const policy = getMeetingModerationPolicy(meeting);
  const summary = getHostModerationSummary(meeting.meetingCode, policy);
  const bridge = getModerationSocketBridge();

  bridge?.emitToUserGlobal(targetUsername, 'moderation:reentry-approved', {
    requestId: resolved.record.requestId,
    meetingCode: meeting.meetingCode,
    meetingTitle: meeting.title,
    approvedAt: resolved.record.reviewedAt ?? new Date().toISOString(),
  });
  bridge?.emitToUserGlobal(meeting.hostUsername, 'moderation:reentry-resolved', {
    request: resolved.record,
  });
  bridge?.emitToUserGlobal(meeting.hostUsername, 'moderation:host-summary', summary);

  res.json({ ok: true, request: resolved.record, summary });
});

// Host-only: reject a pending rejoin request while keeping removal restriction active
moderationRouter.post('/host/rejoin-requests/:requestId/reject', async (req: AuthenticatedRequest, res) => {
  if (mongoose.connection.readyState !== 1) {
    res.status(503).json({ ok: false, error: 'Database unavailable.' });
    return;
  }
  const authUser = req.authUser!;
  const requestId = typeof req.params.requestId === 'string' ? req.params.requestId.trim() : '';
  if (!REQUEST_ID_REGEX.test(requestId)) {
    res.status(400).json({ ok: false, error: 'Valid requestId is required.' });
    return;
  }

  const resolved = await resolvePendingRejoinRequestById({
    requestId,
    hostUsername: authUser.username,
    resolution: 'rejected',
  });
  if (!resolved.ok) {
    if (resolved.code === 'forbidden') {
      res.status(403).json({ ok: false, error: 'Forbidden: only the meeting host can reject rejoin requests.' });
      return;
    }
    if (resolved.code === 'already_resolved') {
      res.status(409).json({
        ok: false,
        error: `This rejoin request was already ${resolved.existingStatus ?? 'resolved'}.`,
      });
      return;
    }
    res.status(404).json({ ok: false, error: 'Rejoin request not found.' });
    return;
  }

  const meeting = await MeetingModel.findOne({ meetingCode: resolved.record.meetingCode });
  markParticipantReentryRejected(resolved.record.meetingCode, resolved.record.participantUsername);

  const policy = meeting ? getMeetingModerationPolicy(meeting) : undefined;
  const summary = getHostModerationSummary(resolved.record.meetingCode, policy);
  const bridge = getModerationSocketBridge();

  bridge?.emitToUserGlobal(resolved.record.participantUsername, 'moderation:reentry-rejected', {
    requestId: resolved.record.requestId,
    meetingCode: resolved.record.meetingCode,
    meetingTitle: resolved.record.meetingTitle,
    rejectedAt: resolved.record.reviewedAt ?? new Date().toISOString(),
  });
  bridge?.emitToUserGlobal(resolved.record.hostUsername, 'moderation:reentry-resolved', {
    request: resolved.record,
  });
  bridge?.emitToUserGlobal(resolved.record.hostUsername, 'moderation:host-summary', summary);

  res.json({ ok: true, request: resolved.record, summary });
});

async function loadAuthorizedMeeting(
  codeRaw: unknown,
  username: string,
  res: import('express').Response,
  options: { requireHost?: boolean; allowRevokedForAppeal?: boolean } = {},
) {
  if (mongoose.connection.readyState !== 1) {
    res.status(503).json({ ok: false, error: 'Database unavailable.' });
    return null;
  }
  const code = typeof codeRaw === 'string' ? codeRaw.trim().toLowerCase() : '';
  if (!MEETING_CODE_REGEX.test(code)) {
    res.status(400).json({ ok: false, error: 'Valid meeting code is required.' });
    return null;
  }
  const meeting = await MeetingModel.findOne({ meetingCode: code });
  if (!meeting) {
    res.status(404).json({ ok: false, error: 'Meeting not found.' });
    return null;
  }
  const isHost = meeting.hostUsername === username;
  if (options.requireHost && !isHost) {
    res.status(403).json({ ok: false, error: 'Forbidden: host privileges required.' });
    return null;
  }
  const inviteEntry = meeting.invitedParticipants.find(
    (p: IInvitedParticipant) => p.username === username,
  );
  const isMember =
    isHost ||
    (inviteEntry && (options.allowRevokedForAppeal || inviteEntry.inviteStatus !== 'revoked'));
  if (!isMember) {
    res.status(403).json({ ok: false, error: 'Forbidden: not authorized for this meeting.' });
    return null;
  }
  return { meeting, isHost };
}

// Participant's private moderation state + meeting policy disclosure
moderationRouter.get('/:code/me', async (req: AuthenticatedRequest, res) => {
  const authUser = req.authUser!;
  const loaded = await loadAuthorizedMeeting(req.params.code, authUser.username, res, {
    allowRevokedForAppeal: true,
  });
  if (!loaded) return;
  const { meeting } = loaded;
  const policy = getMeetingModerationPolicy(meeting);
  const snapshot = getParticipantModerationSnapshot(
    meeting.meetingCode,
    authUser.id,
    authUser.username,
    policy,
  );

  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    meetingCode: meeting.meetingCode,
    enableToxicityDetection: meeting.settings?.enableToxicityDetection !== false,
    enableChatToxicity: meeting.settings?.enableChatToxicity !== false,
    enableSpokenToxicity: meeting.settings?.enableSpokenToxicity !== false,
    policy,
    consentOptIn: authUser.privacyConsent?.voiceModerationOptIn !== false,
    state: snapshot,
  });
});

// Host-only: full meeting moderation summary, warnings, appeals, and policy
moderationRouter.get('/:code/host', async (req: AuthenticatedRequest, res) => {
  const authUser = req.authUser!;
  const loaded = await loadAuthorizedMeeting(req.params.code, authUser.username, res, {
    requireHost: true,
  });
  if (!loaded) return;
  const { meeting } = loaded;
  const policy = getMeetingModerationPolicy(meeting);
  const summary = getHostModerationSummary(meeting.meetingCode, policy);

  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    enableToxicityDetection: meeting.settings?.enableToxicityDetection !== false,
    enableChatToxicity: meeting.settings?.enableChatToxicity !== false,
    enableSpokenToxicity: meeting.settings?.enableSpokenToxicity !== false,
    summary,
  });
});

// Host-only: list persisted rejoin requests for a specific meeting
moderationRouter.get('/:code/host/rejoin-requests', async (req: AuthenticatedRequest, res) => {
  const authUser = req.authUser!;
  const loaded = await loadAuthorizedMeeting(req.params.code, authUser.username, res, {
    requireHost: true,
  });
  if (!loaded) return;
  const { meeting } = loaded;
  const rawStatus = typeof req.query.status === 'string' ? req.query.status.trim().toLowerCase() : 'pending';
  const status =
    rawStatus === 'pending' || rawStatus === 'approved' || rawStatus === 'rejected' || rawStatus === 'all'
      ? rawStatus
      : 'pending';

  const requests = await listHostRejoinRequests({
    hostUsername: authUser.username,
    meetingCode: meeting.meetingCode,
    status,
  });

  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, meetingCode: meeting.meetingCode, requests });
});

// Participant: submit a private review/appeal note for a warning or removal
moderationRouter.post('/:code/appeal', async (req: AuthenticatedRequest, res) => {
  const authUser = req.authUser!;
  const loaded = await loadAuthorizedMeeting(req.params.code, authUser.username, res, {
    allowRevokedForAppeal: true,
  });
  if (!loaded) return;
  const { meeting } = loaded;

  if (meeting.status === 'ended') {
    res.status(400).json({ ok: false, error: 'Cannot appeal moderation in an ended meeting.' });
    return;
  }

  const rawNote = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
  const eventId = typeof req.body?.eventId === 'string' ? req.body.eventId.trim() : undefined;
  if (rawNote.length > 240) {
    res.status(400).json({ ok: false, error: 'Appeal note must be 240 characters or fewer.' });
    return;
  }

  const result = submitModerationAppeal(meeting.meetingCode, authUser.id, rawNote, eventId);
  if (!result.ok || !result.event) {
    res.status(404).json({ ok: false, error: 'No eligible moderation event found to appeal.' });
    return;
  }

  const policy = getMeetingModerationPolicy(meeting);
  const bridge = getModerationSocketBridge();
  bridge?.emitToHostInMeeting(meeting.meetingCode, meeting.hostUsername, 'moderation:host-alert', {
    meetingCode: meeting.meetingCode,
    type: 'appeal_submitted',
    targetUsername: authUser.username,
    targetDisplayName: authUser.displayName,
    source: result.event.source,
    categories: result.event.categoryLabels,
    severity: result.event.severity,
    eventId: result.event.eventId,
    message: `@${authUser.username} requested a review of an automated moderation flag.`,
    appealNote: result.event.appealNote,
    timestamp: result.event.appealRequestedAt,
  });
  bridge?.emitToHostInMeeting(
    meeting.meetingCode,
    meeting.hostUsername,
    'moderation:host-summary',
    getHostModerationSummary(meeting.meetingCode, policy),
  );

  res.json({ ok: true, event: result.event });
});

// Participant: private removal status for their own account only (never leaks others' data)
moderationRouter.get('/:code/removal-status', async (req: AuthenticatedRequest, res) => {
  const authUser = req.authUser!;
  const loaded = await loadAuthorizedMeeting(req.params.code, authUser.username, res, {
    allowRevokedForAppeal: true,
  });
  if (!loaded) return;
  const { meeting, isHost } = loaded;
  if (isHost) {
    res.status(400).json({ ok: false, error: 'Hosts cannot be removed from their own meeting.' });
    return;
  }

  const invite = meeting.invitedParticipants.find(
    (p: IInvitedParticipant) => p.username === authUser.username,
  );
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
    isRevokedInDb: invite?.inviteStatus === 'revoked',
    policy,
    persistedRequest: latestRequest,
  });

  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, removalStatus });
});

// Participant: request host approval to re-enter a meeting after removal
moderationRouter.post('/:code/request-reentry', async (req: AuthenticatedRequest, res) => {
  const authUser = req.authUser!;
  const loaded = await loadAuthorizedMeeting(req.params.code, authUser.username, res, {
    allowRevokedForAppeal: true,
  });
  if (!loaded) return;
  const { meeting, isHost } = loaded;

  if (isHost) {
    res.status(400).json({ ok: false, error: 'Hosts already have access to this meeting.' });
    return;
  }
  if (meeting.status === 'ended') {
    res.status(400).json({ ok: false, error: 'Cannot request re-entry for an ended meeting.' });
    return;
  }

  const invite = meeting.invitedParticipants.find(
    (p: IInvitedParticipant) => p.username === authUser.username,
  );
  if (!invite || invite.inviteStatus !== 'revoked') {
    res.status(400).json({ ok: false, error: 'Your access is not currently restricted.' });
    return;
  }

  const rawNote = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
  if (rawNote.length > 240) {
    res.status(400).json({ ok: false, error: 'Re-entry note must be 240 characters or fewer.' });
    return;
  }

  const policy = getMeetingModerationPolicy(meeting);
  const previousRequest = await findLatestRejoinRequestForParticipant(
    meeting.meetingCode,
    authUser.username,
  );
  const baselineStatus = getParticipantRemovalStatus({
    meetingCode: meeting.meetingCode,
    meetingTitle: meeting.title,
    meetingStatus: meeting.status,
    userId: authUser.id,
    username: authUser.username,
    isRevokedInDb: true,
    policy,
    persistedRequest: previousRequest,
  });

  const persisted = await createOrUpdatePendingRejoinRequest({
    meeting,
    userId: authUser.id,
    participantUsername: authUser.username,
    participantDisplayName: authUser.displayName,
    removalReason: baselineStatus.removalReason,
    removalSource: baselineStatus.removalSource ?? null,
    violationCount: baselineStatus.activeViolationCount,
    violationThreshold: baselineStatus.violationThreshold,
    rollingWindowMinutes: baselineStatus.rollingWindowMinutes,
    message: rawNote,
  });

  const reqResult = submitReentryRequest({
    meetingCode: meeting.meetingCode,
    userId: authUser.id,
    username: authUser.username,
    displayName: authUser.displayName,
    note: rawNote,
  });

  const removalStatus = getParticipantRemovalStatus({
    meetingCode: meeting.meetingCode,
    meetingTitle: meeting.title,
    meetingStatus: meeting.status,
    userId: authUser.id,
    username: authUser.username,
    isRevokedInDb: true,
    policy,
    persistedRequest: persisted.record,
  });

  const alreadyPending = persisted.alreadyPending || reqResult.alreadyPending;
  const bridge = getModerationSocketBridge();

  // Deliver globally to all active host sessions (Dashboard, Meetings page, Lobby, AND in-meeting)
  bridge?.emitToUserGlobal(meeting.hostUsername, 'moderation:reentry-requested', {
    request: persisted.record,
    alreadyPending,
  });
  if (!alreadyPending) {
    const alertSource = removalStatus.removalSource ?? 'chat';
    const alertSourceLabel = removalStatus.removalSource
      ? getModerationSourceLabel(removalStatus.removalSource)
      : null;
    bridge?.emitToUserGlobal(meeting.hostUsername, 'moderation:host-alert', {
      meetingCode: meeting.meetingCode,
      type: 'reentry_requested',
      targetUsername: authUser.username,
      targetDisplayName: authUser.displayName,
      source: alertSource,
      ...(alertSourceLabel ? { sourceLabel: alertSourceLabel } : {}),
      categories: [],
      severity: 'mild',
      eventId: `reentry-${persisted.record.requestId}`,
      message: `@${authUser.username} requested host approval to re-enter "${meeting.title}" (${meeting.meetingCode})${alertSourceLabel ? ` — removed via ${alertSourceLabel}` : ''}.`,
      appealNote: persisted.record.message,
      timestamp: persisted.record.requestedAt,
    });
  }
  bridge?.emitToUserGlobal(
    meeting.hostUsername,
    'moderation:host-summary',
    getHostModerationSummary(meeting.meetingCode, policy),
  );

  res.json({
    ok: true,
    alreadyPending,
    request: persisted.record,
    removalStatus,
  });
});

// Host-only override: dismiss one event or reset all active violations for a participant
moderationRouter.post('/:code/host/dismiss', async (req: AuthenticatedRequest, res) => {
  const authUser = req.authUser!;
  const loaded = await loadAuthorizedMeeting(req.params.code, authUser.username, res, {
    requireHost: true,
  });
  if (!loaded) return;
  const { meeting } = loaded;

  const targetUsername =
    typeof req.body?.username === 'string' ? req.body.username.trim().toLowerCase() : '';
  const eventId = typeof req.body?.eventId === 'string' ? req.body.eventId.trim() : undefined;
  if (!targetUsername || targetUsername.length < 2 || targetUsername.length > 64) {
    res.status(400).json({ ok: false, error: 'Valid target username is required.' });
    return;
  }

  const policy = getMeetingModerationPolicy(meeting);
  const result = dismissParticipantViolations(meeting.meetingCode, targetUsername, eventId, policy);
  if (!result.ok || !result.snapshot) {
    res.status(404).json({ ok: false, error: 'No moderation record found for that participant.' });
    return;
  }

  const bridge = getModerationSocketBridge();
  bridge?.emitToUserInMeeting(
    meeting.meetingCode,
    targetUsername,
    'moderation:state-updated',
    result.snapshot,
  );
  const summary = getHostModerationSummary(meeting.meetingCode, policy);
  bridge?.emitToHostInMeeting(
    meeting.meetingCode,
    meeting.hostUsername,
    'moderation:host-summary',
    summary,
  );

  res.json({ ok: true, updatedCount: result.updatedCount, state: result.snapshot, summary });
});

// Host-only override: allow a removed participant to rejoin and reset their violation status
moderationRouter.post('/:code/host/allow-rejoin', async (req: AuthenticatedRequest, res) => {
  const authUser = req.authUser!;
  const loaded = await loadAuthorizedMeeting(req.params.code, authUser.username, res, {
    requireHost: true,
  });
  if (!loaded) return;
  const { meeting } = loaded;

  if (meeting.status === 'ended') {
    res.status(400).json({ ok: false, error: 'Cannot restore access for an ended meeting.' });
    return;
  }

  const targetUsername =
    typeof req.body?.username === 'string' ? req.body.username.trim().toLowerCase() : '';
  if (!targetUsername || targetUsername.length < 2 || targetUsername.length > 64) {
    res.status(400).json({ ok: false, error: 'Valid target username is required.' });
    return;
  }

  const invite = meeting.invitedParticipants.find(
    (p: IInvitedParticipant) => p.username === targetUsername,
  );
  if (!invite) {
    res.status(404).json({ ok: false, error: `@${targetUsername} is not on the meeting list.` });
    return;
  }

  invite.inviteStatus = 'pending';
  invite.invitedAt = new Date();
  invite.joinedAt = undefined;
  await meeting.save();

  markParticipantRejoinAllowed(meeting.meetingCode, targetUsername);
  const resolvedRequests = await resolvePendingRejoinRequestsForParticipant({
    meetingCode: meeting.meetingCode,
    participantUsername: targetUsername,
    hostUsername: meeting.hostUsername,
    resolution: 'approved',
  });

  const policy = getMeetingModerationPolicy(meeting);
  const summary = getHostModerationSummary(meeting.meetingCode, policy);
  const bridge = getModerationSocketBridge();
  bridge?.emitToUserGlobal(
    meeting.hostUsername,
    'moderation:host-summary',
    summary,
  );
  for (const resolvedReq of resolvedRequests) {
    bridge?.emitToUserGlobal(meeting.hostUsername, 'moderation:reentry-resolved', {
      request: resolvedReq,
    });
  }
  bridge?.emitToUserGlobal(targetUsername, 'moderation:reentry-approved', {
    meetingCode: meeting.meetingCode,
    meetingTitle: meeting.title,
    approvedAt: new Date().toISOString(),
  });

  res.json({ ok: true, allowedUsername: targetUsername, summary });
});
