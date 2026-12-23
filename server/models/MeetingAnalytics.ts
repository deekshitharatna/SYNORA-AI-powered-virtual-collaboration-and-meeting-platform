import mongoose, { Schema, type Document } from 'mongoose';
import type { ParticipationEventKind } from '../../shared/attendanceTypes.ts';

export interface IParticipantAnalyticsBucket {
  userId: string;
  username: string;
  displayName: string;
  role: 'host' | 'participant';
  chatMessages: number;
  reactions: number;
  handRaises: number;
  speechObservations: number;
  cameraToggles: number;
  micToggles: number;
  visualSignalAvailable: boolean;
  speechSignalAvailable: boolean;
  optedOut: boolean;
  insufficientData: boolean;
  visualStatusSummary: string;
  speechStatusSummary: string;
}

export interface IAnalyticsTimelineEvent {
  eventId: string;
  timestamp: Date;
  userId: string;
  username: string;
  displayName: string;
  role: 'host' | 'participant';
  kind: ParticipationEventKind;
}

export interface IMeetingSignalSnapshot {
  capturedAt?: Date | null;
  meetingAiEnabled: boolean;
  visualAvailableParticipants: number;
  visualUnavailableParticipants: number;
  speechAvailableParticipants: number;
  optedOutParticipants: number;
  insufficientDataParticipants: number;
}

export interface IMeetingAnalytics extends Document {
  meetingId: mongoose.Types.ObjectId;
  meetingCode: string;
  totals: {
    chatMessages: number;
    reactions: number;
    handRaises: number;
    speechObservations: number;
    cameraToggles: number;
    micToggles: number;
  };
  participantStats: IParticipantAnalyticsBucket[];
  signalSnapshot?: IMeetingSignalSnapshot | null;
  timeline: IAnalyticsTimelineEvent[];
  createdAt: Date;
  updatedAt: Date;
}

const ParticipantAnalyticsBucketSchema = new Schema<IParticipantAnalyticsBucket>(
  {
    userId: { type: String, required: true, trim: true },
    username: { type: String, required: true, trim: true, lowercase: true },
    displayName: { type: String, required: true, trim: true },
    role: { type: String, enum: ['host', 'participant'], required: true, default: 'participant' },
    chatMessages: { type: Number, default: 0, min: 0 },
    reactions: { type: Number, default: 0, min: 0 },
    handRaises: { type: Number, default: 0, min: 0 },
    speechObservations: { type: Number, default: 0, min: 0 },
    cameraToggles: { type: Number, default: 0, min: 0 },
    micToggles: { type: Number, default: 0, min: 0 },
    visualSignalAvailable: { type: Boolean, default: false },
    speechSignalAvailable: { type: Boolean, default: false },
    optedOut: { type: Boolean, default: false },
    insufficientData: { type: Boolean, default: true },
    visualStatusSummary: { type: String, default: 'Insufficient data' },
    speechStatusSummary: { type: String, default: 'Insufficient data' },
  },
  { _id: false },
);

const AnalyticsTimelineEventSchema = new Schema<IAnalyticsTimelineEvent>(
  {
    eventId: { type: String, required: true, trim: true },
    timestamp: { type: Date, required: true },
    userId: { type: String, required: true, trim: true },
    username: { type: String, required: true, trim: true, lowercase: true },
    displayName: { type: String, required: true, trim: true },
    role: { type: String, enum: ['host', 'participant'], required: true, default: 'participant' },
    kind: {
      type: String,
      enum: [
        'joined',
        'left',
        'disconnected',
        'reconnected',
        'chat_sent',
        'reaction_submitted',
        'hand_raised',
        'hand_lowered',
        'speech_observed',
        'camera_enabled',
        'camera_disabled',
        'mic_muted',
        'mic_unmuted',
      ],
      required: true,
    },
  },
  { _id: false },
);

const MeetingSignalSnapshotSchema = new Schema<IMeetingSignalSnapshot>(
  {
    capturedAt: { type: Date, default: null },
    meetingAiEnabled: { type: Boolean, default: true },
    visualAvailableParticipants: { type: Number, default: 0, min: 0 },
    visualUnavailableParticipants: { type: Number, default: 0, min: 0 },
    speechAvailableParticipants: { type: Number, default: 0, min: 0 },
    optedOutParticipants: { type: Number, default: 0, min: 0 },
    insufficientDataParticipants: { type: Number, default: 0, min: 0 },
  },
  { _id: false },
);

const MeetingAnalyticsSchema = new Schema<IMeetingAnalytics>(
  {
    meetingId: {
      type: Schema.Types.ObjectId,
      ref: 'Meeting',
      required: true,
      unique: true,
    },
    meetingCode: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      unique: true,
    },
    totals: {
      chatMessages: { type: Number, default: 0, min: 0 },
      reactions: { type: Number, default: 0, min: 0 },
      handRaises: { type: Number, default: 0, min: 0 },
      speechObservations: { type: Number, default: 0, min: 0 },
      cameraToggles: { type: Number, default: 0, min: 0 },
      micToggles: { type: Number, default: 0, min: 0 },
    },
    participantStats: {
      type: [ParticipantAnalyticsBucketSchema],
      default: [],
    },
    signalSnapshot: {
      type: MeetingSignalSnapshotSchema,
      default: null,
    },
    timeline: {
      type: [AnalyticsTimelineEventSchema],
      default: [],
    },
  },
  { timestamps: true },
);

export const MeetingAnalyticsModel =
  (mongoose.models.MeetingAnalytics as mongoose.Model<IMeetingAnalytics> | undefined) ||
  mongoose.model<IMeetingAnalytics>('MeetingAnalytics', MeetingAnalyticsSchema);
