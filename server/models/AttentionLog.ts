import mongoose, { Schema, type Document, type Types } from 'mongoose';

export interface IAttentionLog extends Document {
  meetingId: Types.ObjectId;
  participantUsername: string;
  timestamp: Date;
  faceDetected: boolean;
  headPose: {
    yaw: number;
    pitch: number;
    roll: number;
  };
  eyeGaze: {
    horizontalRatio: number;
    verticalRatio: number;
    blinkRate: number;
  };
  focusScore: number;
  focusState: 'focused' | 'distracted' | 'away' | 'insufficient_visibility';
  modelConfidence: number;
}

const AttentionLogSchema = new Schema<IAttentionLog>(
  {
    meetingId: { type: Schema.Types.ObjectId, ref: 'Meeting', required: true, index: true },
    participantUsername: { type: String, required: true, lowercase: true, index: true },
    timestamp: { type: Date, default: Date.now, index: true },
    faceDetected: { type: Boolean, required: true },
    headPose: {
      yaw: { type: Number, default: 0 },
      pitch: { type: Number, default: 0 },
      roll: { type: Number, default: 0 },
    },
    eyeGaze: {
      horizontalRatio: { type: Number, default: 0.5 },
      verticalRatio: { type: Number, default: 0.5 },
      blinkRate: { type: Number, default: 0 },
    },
    focusScore: { type: Number, required: true, min: 0, max: 1 },
    focusState: {
      type: String,
      enum: ['focused', 'distracted', 'away', 'insufficient_visibility'],
      required: true,
    },
    modelConfidence: { type: Number, required: true, min: 0, max: 1 },
  },
  {
    timestamps: false,
    collection: 'attention_logs',
  },
);

AttentionLogSchema.index({ meetingId: 1, participantUsername: 1, timestamp: -1 });

export const AttentionLogModel =
  mongoose.models.AttentionLog || mongoose.model<IAttentionLog>('AttentionLog', AttentionLogSchema);
