import mongoose, { Schema, type Document, type Types } from 'mongoose';

export interface IMeetingMessage extends Document {
  meetingId: Types.ObjectId;
  meetingCode: string;
  senderId: Types.ObjectId;
  senderUsername: string;
  senderDisplayName: string;
  senderRole: 'host' | 'participant';
  content: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface SerializedMeetingMessage {
  id: string;
  meetingId: string;
  meetingCode: string;
  senderId: string;
  senderUsername: string;
  senderDisplayName: string;
  senderRole: 'host' | 'participant';
  content: string;
  createdAt: string;
}

const MeetingMessageSchema = new Schema<IMeetingMessage>(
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
      lowercase: true,
      trim: true,
    },
    senderId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    senderUsername: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },
    senderDisplayName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 80,
    },
    senderRole: {
      type: String,
      enum: ['host', 'participant'],
      required: true,
    },
    content: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 1000,
    },
  },
  {
    timestamps: true,
    collection: 'meeting_messages',
  },
);

MeetingMessageSchema.index({ meetingId: 1, createdAt: -1, _id: -1 });

export const MeetingMessageModel =
  mongoose.models.MeetingMessage ||
  mongoose.model<IMeetingMessage>('MeetingMessage', MeetingMessageSchema);

export function serializeMeetingMessage(doc: {
  _id: unknown;
  meetingId: unknown;
  meetingCode: string;
  senderId: unknown;
  senderUsername: string;
  senderDisplayName: string;
  senderRole: 'host' | 'participant';
  content: string;
  createdAt: Date | string;
}): SerializedMeetingMessage {
  return {
    id: String(doc._id),
    meetingId: String(doc.meetingId),
    meetingCode: doc.meetingCode,
    senderId: String(doc.senderId),
    senderUsername: doc.senderUsername,
    senderDisplayName: doc.senderDisplayName,
    senderRole: doc.senderRole,
    content: doc.content,
    createdAt:
      doc.createdAt instanceof Date
        ? doc.createdAt.toISOString()
        : new Date(doc.createdAt).toISOString(),
  };
}
