import mongoose, { Schema, type Document } from 'mongoose';
import type {
  AttendanceEndReason,
  AttendanceStatus,
  MeetingCompletionStatus,
} from '../../shared/attendanceTypes.ts';

export interface IAttendanceInterval {
  joinedAt: Date;
  leftAt?: Date | null;
  endReason?: AttendanceEndReason | null;
  socketId?: string | null;
}

export interface IMeetingAttendance extends Document {
  meetingId: mongoose.Types.ObjectId;
  meetingCode: string;
  userId: mongoose.Types.ObjectId;
  username: string;
  displayName: string;
  role: 'host' | 'participant';
  firstJoinedAt?: Date | null;
  lastLeftAt?: Date | null;
  totalAttendedMs: number;
  joinCount: number;
  disconnectCount: number;
  reconnectCount: number;
  isCurrentlyPresent: boolean;
  attendanceStatus: AttendanceStatus;
  meetingCompletionStatus: MeetingCompletionStatus;
  intervals: IAttendanceInterval[];
  createdAt: Date;
  updatedAt: Date;
}

const AttendanceIntervalSchema = new Schema<IAttendanceInterval>(
  {
    joinedAt: { type: Date, required: true },
    leftAt: { type: Date, default: null },
    endReason: {
      type: String,
      enum: ['left', 'disconnected', 'evicted', 'replaced', 'meeting_ended', null],
      default: null,
    },
    socketId: { type: String, trim: true, default: null },
  },
  { _id: false },
);

const MeetingAttendanceSchema = new Schema<IMeetingAttendance>(
  {
    meetingId: {
      type: Schema.Types.ObjectId,
      ref: 'Meeting',
      required: true,
      index: true,
    },
    meetingCode: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      index: true,
    },
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    username: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
    },
    displayName: {
      type: String,
      required: true,
      trim: true,
    },
    role: {
      type: String,
      enum: ['host', 'participant'],
      required: true,
      default: 'participant',
    },
    firstJoinedAt: { type: Date, default: null },
    lastLeftAt: { type: Date, default: null },
    totalAttendedMs: { type: Number, default: 0, min: 0 },
    joinCount: { type: Number, default: 0, min: 0 },
    disconnectCount: { type: Number, default: 0, min: 0 },
    reconnectCount: { type: Number, default: 0, min: 0 },
    isCurrentlyPresent: { type: Boolean, default: false },
    attendanceStatus: {
      type: String,
      enum: [
        'Joined',
        'Currently Present',
        'Temporarily Disconnected',
        'Rejoined',
        'Left',
        'Meeting Ended',
      ],
      default: 'Joined',
    },
    meetingCompletionStatus: {
      type: String,
      enum: ['ongoing', 'left_early', 'present_until_end', 'disconnected_at_end'],
      default: 'ongoing',
    },
    intervals: {
      type: [AttendanceIntervalSchema],
      default: [],
    },
  },
  { timestamps: true },
);

MeetingAttendanceSchema.index({ meetingId: 1, userId: 1 }, { unique: true });
MeetingAttendanceSchema.index({ meetingCode: 1, username: 1 });
MeetingAttendanceSchema.index({ userId: 1, firstJoinedAt: -1 });

export const MeetingAttendanceModel =
  (mongoose.models.MeetingAttendance as mongoose.Model<IMeetingAttendance> | undefined) ||
  mongoose.model<IMeetingAttendance>('MeetingAttendance', MeetingAttendanceSchema);
