import mongoose, { Schema, type Document } from 'mongoose';
import type { PollResultsVisibility, PollStatus } from '../../shared/pollQaTypes.ts';

export interface IPollOptionRecord {
  optionId: string;
  text: string;
}

export interface IPollVoteRecord {
  userId: string;
  username: string;
  displayName: string;
  optionIds: string[];
  votedAt: Date;
  updatedAt: Date;
}

export interface IMeetingPoll extends Document {
  pollId: string;
  meetingId: mongoose.Types.ObjectId;
  meetingCode: string;
  title: string;
  description: string;
  options: IPollOptionRecord[];
  allowMultipleChoice: boolean;
  isAnonymous: boolean;
  allowVoteChange: boolean;
  resultsVisibility: PollResultsVisibility;
  durationSeconds: number | null;
  status: PollStatus;
  createdByUserId: string;
  createdByUsername: string;
  startedAt: Date | null;
  pausedAt: Date | null;
  closesAt: Date | null;
  closedAt: Date | null;
  eligibleVotersSnapshot: number;
  votes: IPollVoteRecord[];
  createdAt: Date;
  updatedAt: Date;
}

const PollOptionSchema = new Schema<IPollOptionRecord>(
  {
    optionId: { type: String, required: true, trim: true },
    text: { type: String, required: true, trim: true, maxlength: 160 },
  },
  { _id: false },
);

const PollVoteSchema = new Schema<IPollVoteRecord>(
  {
    userId: { type: String, required: true, trim: true },
    username: { type: String, required: true, trim: true, lowercase: true },
    displayName: { type: String, required: true, trim: true },
    optionIds: { type: [String], required: true, default: [] },
    votedAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

const MeetingPollSchema = new Schema<IMeetingPoll>(
  {
    pollId: { type: String, required: true, unique: true, trim: true, index: true },
    meetingId: { type: Schema.Types.ObjectId, ref: 'Meeting', required: true, index: true },
    meetingCode: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      index: true,
    },
    title: { type: String, required: true, trim: true, minlength: 2, maxlength: 200 },
    description: { type: String, trim: true, default: '', maxlength: 500 },
    options: { type: [PollOptionSchema], required: true },
    allowMultipleChoice: { type: Boolean, default: false },
    isAnonymous: { type: Boolean, default: true },
    allowVoteChange: { type: Boolean, default: false },
    resultsVisibility: {
      type: String,
      enum: ['live', 'after_close'],
      default: 'live',
    },
    durationSeconds: { type: Number, default: null, min: 15, max: 3600 },
    status: {
      type: String,
      enum: ['draft', 'active', 'paused', 'closed'],
      default: 'draft',
      index: true,
    },
    createdByUserId: { type: String, required: true, trim: true },
    createdByUsername: { type: String, required: true, trim: true, lowercase: true },
    startedAt: { type: Date, default: null },
    pausedAt: { type: Date, default: null },
    closesAt: { type: Date, default: null },
    closedAt: { type: Date, default: null },
    eligibleVotersSnapshot: { type: Number, default: 0, min: 0 },
    votes: { type: [PollVoteSchema], default: [] },
  },
  {
    timestamps: true,
    collection: 'meeting_polls',
  },
);

MeetingPollSchema.index({ meetingCode: 1, createdAt: -1 });
MeetingPollSchema.index({ meetingCode: 1, status: 1 });

export const MeetingPollModel =
  (mongoose.models.MeetingPoll as mongoose.Model<IMeetingPoll> | undefined) ||
  mongoose.model<IMeetingPoll>('MeetingPoll', MeetingPollSchema);
