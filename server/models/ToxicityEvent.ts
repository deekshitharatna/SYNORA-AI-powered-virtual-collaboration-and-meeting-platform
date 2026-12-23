import mongoose, { Schema, type Document, type Types } from 'mongoose';

export interface IToxicityEvent extends Document {
  meetingId: Types.ObjectId;
  participantUsername: string;
  channel: 'chat' | 'voice_transcript';
  content: string;
  toxicityScore: number;
  labels: string[];
  severity: 'safe' | 'mild' | 'moderate' | 'severe';
  moderationAction: 'none' | 'flagged_for_host' | 'warning_issued' | 'participant_muted';
  reviewedByHost: boolean;
  detectedAt: Date;
}

const ToxicityEventSchema = new Schema<IToxicityEvent>(
  {
    meetingId: { type: Schema.Types.ObjectId, ref: 'Meeting', required: true, index: true },
    participantUsername: { type: String, required: true, lowercase: true, index: true },
    channel: {
      type: String,
      enum: ['chat', 'voice_transcript'],
      required: true,
    },
    content: { type: String, required: true, maxlength: 2000 },
    toxicityScore: { type: Number, required: true, min: 0, max: 1 },
    labels: { type: [String], default: [] },
    severity: {
      type: String,
      enum: ['safe', 'mild', 'moderate', 'severe'],
      required: true,
    },
    moderationAction: {
      type: String,
      enum: ['none', 'flagged_for_host', 'warning_issued', 'participant_muted'],
      default: 'none',
    },
    reviewedByHost: { type: Boolean, default: false },
    detectedAt: { type: Date, default: Date.now, index: true },
  },
  {
    timestamps: false,
    collection: 'toxicity_events',
  },
);

ToxicityEventSchema.index({ meetingId: 1, detectedAt: -1 });

export const ToxicityEventModel =
  mongoose.models.ToxicityEvent ||
  mongoose.model<IToxicityEvent>('ToxicityEvent', ToxicityEventSchema);
