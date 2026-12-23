import mongoose, { Schema, type Document, type Types } from 'mongoose';

export interface ITranscriptSegmentRecord {
  segmentId: string;
  speakerUsername: string;
  speakerDisplayName: string;
  text: string;
  language: string | null;
  confidence: number;
  durationSeconds: number;
  timestampIso: string;
}

export interface IMeetingActionItem {
  id: string;
  description: string;
  assignedTo: string | null;
  dueDate: string | null;
  status: 'pending' | 'completed';
  meetingCode?: string;
  createdAt: Date;
  updatedAt: Date;
}

export type SummaryGenerationStatus = 'idle' | 'generating' | 'ready' | 'failed' | 'unavailable';
export type SummaryMode = 'none' | 'ai_gemini' | 'extractive_fallback';

export interface IMeetingSummary extends Document {
  meetingId: Types.ObjectId;
  meetingCode: string;
  meetingTitle: string;
  hostUsername: string;
  retainTranscript: boolean;
  transcriptionEnabledEver: boolean;
  status: SummaryGenerationStatus;
  summaryMode: SummaryMode;
  modelName: string | null;
  aiFallbackReason: string | null;
  overview: string;
  topicsDiscussed: string[];
  importantPoints: string[];
  decisionsMade: string[];
  actionItems: IMeetingActionItem[];
  unresolvedQuestions: string[];
  conclusion: string;
  transcriptSegments: ITranscriptSegmentRecord[];
  transcriptSegmentCount: number;
  transcriptLengthChars: number;
  lastTrigger: 'manual_api' | 'meeting_end' | null;
  errorMessage: string | null;
  generatedAt: Date | null;
  generatedBy: string | null;
  lastTranscriptAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const TranscriptSegmentSchema = new Schema<ITranscriptSegmentRecord>(
  {
    segmentId: { type: String, required: true, trim: true, maxlength: 100 },
    speakerUsername: { type: String, required: true, lowercase: true, trim: true },
    speakerDisplayName: { type: String, required: true, trim: true, maxlength: 120 },
    text: { type: String, required: true, trim: true, maxlength: 2000 },
    language: { type: String, default: null },
    confidence: { type: Number, default: 0, min: 0, max: 1 },
    durationSeconds: { type: Number, default: 0, min: 0, max: 60 },
    timestampIso: { type: String, required: true },
  },
  { _id: false },
);

const MeetingActionItemSchema = new Schema<IMeetingActionItem>(
  {
    id: { type: String, required: true, trim: true, maxlength: 80 },
    description: { type: String, required: true, trim: true, maxlength: 500 },
    assignedTo: { type: String, default: null, trim: true, maxlength: 120 },
    dueDate: { type: String, default: null, trim: true, maxlength: 120 },
    status: {
      type: String,
      enum: ['pending', 'completed'],
      default: 'pending',
    },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

const MeetingSummarySchema = new Schema<IMeetingSummary>(
  {
    meetingId: {
      type: Schema.Types.ObjectId,
      ref: 'Meeting',
      required: true,
      unique: true,
      index: true,
    },
    meetingCode: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    meetingTitle: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    hostUsername: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    retainTranscript: {
      type: Boolean,
      default: true,
    },
    transcriptionEnabledEver: {
      type: Boolean,
      default: false,
    },
    status: {
      type: String,
      enum: ['idle', 'generating', 'ready', 'failed', 'unavailable'],
      default: 'idle',
      index: true,
    },
    summaryMode: {
      type: String,
      enum: ['none', 'ai_gemini', 'extractive_fallback'],
      default: 'none',
    },
    modelName: {
      type: String,
      default: null,
    },
    aiFallbackReason: {
      type: String,
      default: null,
    },
    overview: {
      type: String,
      default: '',
    },
    topicsDiscussed: {
      type: [String],
      default: [],
    },
    importantPoints: {
      type: [String],
      default: [],
    },
    decisionsMade: {
      type: [String],
      default: [],
    },
    actionItems: {
      type: [MeetingActionItemSchema],
      default: [],
    },
    unresolvedQuestions: {
      type: [String],
      default: [],
    },
    conclusion: {
      type: String,
      default: '',
    },
    transcriptSegments: {
      type: [TranscriptSegmentSchema],
      default: [],
    },
    transcriptSegmentCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    transcriptLengthChars: {
      type: Number,
      default: 0,
      min: 0,
    },
    lastTrigger: {
      type: String,
      enum: ['manual_api', 'meeting_end', null],
      default: null,
    },
    errorMessage: {
      type: String,
      default: null,
    },
    generatedAt: {
      type: Date,
      default: null,
    },
    generatedBy: {
      type: String,
      default: null,
    },
    lastTranscriptAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
    collection: 'meeting_summaries',
  },
);

export const MeetingSummaryModel =
  mongoose.models.MeetingSummary ||
  mongoose.model<IMeetingSummary>('MeetingSummary', MeetingSummarySchema);
