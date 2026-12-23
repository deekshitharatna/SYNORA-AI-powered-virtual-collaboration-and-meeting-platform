import mongoose, { Schema, type Document } from 'mongoose';
import type { QuestionStatus } from '../../shared/pollQaTypes.ts';

export interface IMeetingQuestion extends Document {
  questionId: string;
  meetingId: mongoose.Types.ObjectId;
  meetingCode: string;
  authorUserId: string;
  authorUsername: string;
  authorDisplayName: string;
  isAnonymous: boolean;
  text: string;
  status: QuestionStatus;
  isPinned: boolean;
  upvoterIds: string[];
  answerText: string | null;
  answeredByUsername: string | null;
  answeredAt: Date | null;
  moderatedByUsername: string | null;
  moderationFlagged: boolean;
  moderationNote: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const MeetingQuestionSchema = new Schema<IMeetingQuestion>(
  {
    questionId: { type: String, required: true, unique: true, trim: true, index: true },
    meetingId: { type: Schema.Types.ObjectId, ref: 'Meeting', required: true, index: true },
    meetingCode: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      index: true,
    },
    authorUserId: { type: String, required: true, trim: true, index: true },
    authorUsername: { type: String, required: true, trim: true, lowercase: true },
    authorDisplayName: { type: String, required: true, trim: true },
    isAnonymous: { type: Boolean, default: false },
    text: { type: String, required: true, trim: true, minlength: 3, maxlength: 500 },
    status: {
      type: String,
      enum: ['pending', 'approved', 'rejected', 'answered'],
      default: 'approved',
      index: true,
    },
    isPinned: { type: Boolean, default: false },
    upvoterIds: { type: [String], default: [] },
    answerText: { type: String, trim: true, default: null, maxlength: 800 },
    answeredByUsername: { type: String, trim: true, lowercase: true, default: null },
    answeredAt: { type: Date, default: null },
    moderatedByUsername: { type: String, trim: true, lowercase: true, default: null },
    moderationFlagged: { type: Boolean, default: false },
    moderationNote: { type: String, trim: true, default: null, maxlength: 240 },
  },
  {
    timestamps: true,
    collection: 'meeting_questions',
  },
);

MeetingQuestionSchema.index({ meetingCode: 1, createdAt: -1 });
MeetingQuestionSchema.index({ meetingCode: 1, status: 1 });

export const MeetingQuestionModel =
  (mongoose.models.MeetingQuestion as mongoose.Model<IMeetingQuestion> | undefined) ||
  mongoose.model<IMeetingQuestion>('MeetingQuestion', MeetingQuestionSchema);
