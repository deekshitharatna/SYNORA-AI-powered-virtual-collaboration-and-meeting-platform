import mongoose, { Schema, type Document, type Types } from 'mongoose';

export type RejoinRequestStatus = 'pending' | 'approved' | 'rejected';

export interface IRejoinRequest extends Document {
  requestId: string;
  meetingId: Types.ObjectId;
  meetingCode: string;
  meetingTitle: string;
  hostId: Types.ObjectId;
  hostUsername: string;
  userId: Types.ObjectId;
  participantUsername: string;
  participantDisplayName: string;
  removalReason: string;
  removalSource?: 'chat' | 'speech' | null;
  violationCount: number;
  violationThreshold: number;
  rollingWindowMinutes: number;
  message: string | null;
  status: RejoinRequestStatus;
  requestedAt: Date;
  reviewedAt: Date | null;
  reviewedByUsername: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const RejoinRequestSchema = new Schema<IRejoinRequest>(
  {
    requestId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      index: true,
    },
    meetingId: {
      type: Schema.Types.ObjectId,
      ref: 'Meeting',
      required: true,
      index: true,
    },
    meetingCode: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    meetingTitle: {
      type: String,
      required: true,
      trim: true,
      maxlength: 140,
    },
    hostId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    hostUsername: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    participantUsername: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    participantDisplayName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    removalReason: {
      type: String,
      required: true,
      trim: true,
      maxlength: 500,
    },
    removalSource: {
      type: String,
      enum: ['chat', 'speech', null],
      default: null,
    },
    violationCount: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
    violationThreshold: {
      type: Number,
      required: true,
      default: 3,
      min: 1,
    },
    rollingWindowMinutes: {
      type: Number,
      required: true,
      default: 10,
      min: 1,
    },
    message: {
      type: String,
      default: null,
      trim: true,
      maxlength: 240,
    },
    status: {
      type: String,
      enum: ['pending', 'approved', 'rejected'],
      default: 'pending',
      index: true,
    },
    requestedAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
    reviewedAt: {
      type: Date,
      default: null,
    },
    reviewedByUsername: {
      type: String,
      lowercase: true,
      trim: true,
      default: null,
    },
  },
  {
    timestamps: true,
    collection: 'rejoin_requests',
  },
);

// Prevent duplicate pending rejoin requests for the same participant and meeting
RejoinRequestSchema.index(
  { meetingCode: 1, participantUsername: 1 },
  {
    unique: true,
    partialFilterExpression: { status: 'pending' },
  },
);

RejoinRequestSchema.index({ hostUsername: 1, status: 1, requestedAt: -1 });
RejoinRequestSchema.index({ meetingCode: 1, participantUsername: 1, requestedAt: -1 });

export const RejoinRequestModel =
  mongoose.models.RejoinRequest ||
  mongoose.model<IRejoinRequest>('RejoinRequest', RejoinRequestSchema);
