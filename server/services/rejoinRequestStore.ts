import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import type { IMeeting } from '../models/Meeting.ts';
import {
  RejoinRequestModel,
  type IRejoinRequest,
  type RejoinRequestStatus,
} from '../models/RejoinRequest.ts';

export interface RejoinRequestRecord {
  requestId: string;
  meetingCode: string;
  meetingTitle: string;
  hostUsername: string;
  participantUsername: string;
  participantDisplayName: string;
  removalReason: string;
  removalSource?: 'chat' | 'speech' | null;
  violationCount: number;
  violationThreshold: number;
  rollingWindowMinutes: number;
  message: string | null;
  status: RejoinRequestStatus;
  requestedAt: string;
  reviewedAt: string | null;
  reviewedByUsername: string | null;
}

export function serializeRejoinRequest(
  doc: Pick<
    IRejoinRequest,
    | 'requestId'
    | 'meetingCode'
    | 'meetingTitle'
    | 'hostUsername'
    | 'participantUsername'
    | 'participantDisplayName'
    | 'removalReason'
    | 'removalSource'
    | 'violationCount'
    | 'violationThreshold'
    | 'rollingWindowMinutes'
    | 'message'
    | 'status'
    | 'requestedAt'
    | 'reviewedAt'
    | 'reviewedByUsername'
  >,
): RejoinRequestRecord {
  return {
    requestId: doc.requestId,
    meetingCode: doc.meetingCode,
    meetingTitle: doc.meetingTitle,
    hostUsername: doc.hostUsername,
    participantUsername: doc.participantUsername,
    participantDisplayName: doc.participantDisplayName,
    removalReason: doc.removalReason,
    removalSource: doc.removalSource ?? null,
    violationCount: doc.violationCount,
    violationThreshold: doc.violationThreshold,
    rollingWindowMinutes: doc.rollingWindowMinutes,
    message: doc.message ?? null,
    status: doc.status,
    requestedAt:
      doc.requestedAt instanceof Date
        ? doc.requestedAt.toISOString()
        : new Date(doc.requestedAt).toISOString(),
    reviewedAt:
      doc.reviewedAt instanceof Date
        ? doc.reviewedAt.toISOString()
        : doc.reviewedAt
          ? new Date(doc.reviewedAt).toISOString()
          : null,
    reviewedByUsername: doc.reviewedByUsername ?? null,
  };
}

function isDbReady(): boolean {
  return mongoose.connection.readyState === 1;
}

export async function createOrUpdatePendingRejoinRequest(params: {
  meeting: IMeeting;
  userId: string;
  participantUsername: string;
  participantDisplayName: string;
  removalReason: string;
  removalSource?: 'chat' | 'speech' | null;
  violationCount: number;
  violationThreshold: number;
  rollingWindowMinutes: number;
  message: string;
}): Promise<{ record: RejoinRequestRecord; alreadyPending: boolean }> {
  const code = params.meeting.meetingCode.trim().toLowerCase();
  const participantUsername = params.participantUsername.trim().toLowerCase();
  const cleanMessage = params.message.trim().slice(0, 240) || null;
  const now = new Date();

  if (!isDbReady()) {
    throw new Error('MongoDB connection is not active.');
  }

  // Check for an existing pending request first to prevent duplicates
  const existingPending = await RejoinRequestModel.findOne({
    meetingCode: code,
    participantUsername,
    status: 'pending',
  });

  if (existingPending) {
    if (cleanMessage) {
      existingPending.message = cleanMessage;
    }
    existingPending.participantDisplayName = params.participantDisplayName.trim() || participantUsername;
    existingPending.removalReason = params.removalReason;
    if (params.removalSource !== undefined) {
      existingPending.removalSource = params.removalSource ?? null;
    }
    existingPending.violationCount = Math.max(0, params.violationCount);
    existingPending.violationThreshold = Math.max(1, params.violationThreshold);
    existingPending.rollingWindowMinutes = Math.max(1, params.rollingWindowMinutes);
    await existingPending.save();
    return { record: serializeRejoinRequest(existingPending), alreadyPending: true };
  }

  try {
    const created = await RejoinRequestModel.create({
      requestId: randomUUID(),
      meetingId: params.meeting._id,
      meetingCode: code,
      meetingTitle: params.meeting.title,
      hostId: params.meeting.hostId,
      hostUsername: params.meeting.hostUsername.trim().toLowerCase(),
      userId: new mongoose.Types.ObjectId(params.userId),
      participantUsername,
      participantDisplayName: params.participantDisplayName.trim() || participantUsername,
      removalReason: params.removalReason,
      removalSource: params.removalSource ?? null,
      violationCount: Math.max(0, params.violationCount),
      violationThreshold: Math.max(1, params.violationThreshold),
      rollingWindowMinutes: Math.max(1, params.rollingWindowMinutes),
      message: cleanMessage,
      status: 'pending',
      requestedAt: now,
      reviewedAt: null,
      reviewedByUsername: null,
    });
    return { record: serializeRejoinRequest(created), alreadyPending: false };
  } catch (err) {
    // Handle concurrent unique-partial-index collision cleanly without creating duplicates
    const mongoErr = err as { code?: number } | null;
    if (mongoErr?.code === 11000) {
      const raceWinner = await RejoinRequestModel.findOne({
        meetingCode: code,
        participantUsername,
        status: 'pending',
      });
      if (raceWinner) {
        if (cleanMessage) {
          raceWinner.message = cleanMessage;
          await raceWinner.save();
        }
        return { record: serializeRejoinRequest(raceWinner), alreadyPending: true };
      }
    }
    throw err;
  }
}

export async function listHostRejoinRequests(params: {
  hostUsername: string;
  meetingCode?: string;
  status?: 'pending' | 'approved' | 'rejected' | 'all';
}): Promise<RejoinRequestRecord[]> {
  if (!isDbReady()) return [];
  const hostUsername = params.hostUsername.trim().toLowerCase();
  const filter: Record<string, unknown> = { hostUsername };
  if (params.meetingCode) {
    filter.meetingCode = params.meetingCode.trim().toLowerCase();
  }
  const statusFilter = params.status ?? 'pending';
  if (statusFilter !== 'all') {
    filter.status = statusFilter;
  }

  const docs = await RejoinRequestModel.find(filter)
    .sort({ requestedAt: -1 })
    .limit(100)
    .lean();

  return docs.map((d) => serializeRejoinRequest(d));
}

export async function findLatestRejoinRequestForParticipant(
  meetingCode: string,
  participantUsername: string,
): Promise<RejoinRequestRecord | null> {
  if (!isDbReady()) return null;
  const doc = await RejoinRequestModel.findOne({
    meetingCode: meetingCode.trim().toLowerCase(),
    participantUsername: participantUsername.trim().toLowerCase(),
  })
    .sort({ requestedAt: -1 })
    .lean();
  return doc ? serializeRejoinRequest(doc) : null;
}

export async function findRejoinRequestById(requestId: string): Promise<IRejoinRequest | null> {
  if (!isDbReady()) return null;
  return RejoinRequestModel.findOne({ requestId: requestId.trim() });
}

export async function resolvePendingRejoinRequestById(params: {
  requestId: string;
  hostUsername: string;
  resolution: 'approved' | 'rejected';
}): Promise<
  | { ok: true; record: RejoinRequestRecord }
  | { ok: false; code: 'not_found' | 'forbidden' | 'already_resolved'; existingStatus?: RejoinRequestStatus }
> {
  if (!isDbReady()) {
    return { ok: false, code: 'not_found' };
  }
  const requestId = params.requestId.trim();
  const hostUsername = params.hostUsername.trim().toLowerCase();

  const existing = await RejoinRequestModel.findOne({ requestId });
  if (!existing) {
    return { ok: false, code: 'not_found' };
  }
  if (existing.hostUsername !== hostUsername) {
    return { ok: false, code: 'forbidden' };
  }
  if (existing.status !== 'pending') {
    return { ok: false, code: 'already_resolved', existingStatus: existing.status };
  }

  const updated = await RejoinRequestModel.findOneAndUpdate(
    {
      requestId,
      hostUsername,
      status: 'pending',
    },
    {
      $set: {
        status: params.resolution,
        reviewedAt: new Date(),
        reviewedByUsername: hostUsername,
      },
    },
    { new: true },
  );

  if (!updated) {
    return { ok: false, code: 'already_resolved' };
  }

  return { ok: true, record: serializeRejoinRequest(updated) };
}

export async function resolvePendingRejoinRequestsForParticipant(params: {
  meetingCode: string;
  participantUsername: string;
  hostUsername: string;
  resolution: 'approved' | 'rejected';
}): Promise<RejoinRequestRecord[]> {
  if (!isDbReady()) return [];
  const code = params.meetingCode.trim().toLowerCase();
  const participantUsername = params.participantUsername.trim().toLowerCase();
  const hostUsername = params.hostUsername.trim().toLowerCase();

  const pendingDocs = await RejoinRequestModel.find({
    meetingCode: code,
    participantUsername,
    hostUsername,
    status: 'pending',
  });

  if (pendingDocs.length === 0) return [];

  const reviewedAt = new Date();
  const resolved: RejoinRequestRecord[] = [];
  for (const doc of pendingDocs) {
    doc.status = params.resolution;
    doc.reviewedAt = reviewedAt;
    doc.reviewedByUsername = hostUsername;
    await doc.save();
    resolved.push(serializeRejoinRequest(doc));
  }
  return resolved;
}
