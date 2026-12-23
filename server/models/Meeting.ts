import mongoose, { Schema, type Document, type Types } from 'mongoose';

export interface IInvitedParticipant {
  username: string;
  userId?: Types.ObjectId;
  inviteStatus: 'pending' | 'accepted' | 'declined' | 'expired' | 'revoked' | 'failed';
  invitedAt: Date;
  joinedAt?: Date;
  expiresAt?: Date;
  lastResentAt?: Date;
  teamId?: Types.ObjectId;
  teamName?: string;
  source?: 'manual' | 'bulk_import' | 'team';
  emailLookup?: string;
  failureReason?: string;
}

export interface IMeeting extends Document {
  meetingCode: string;
  title: string;
  hostId: Types.ObjectId;
  hostUsername: string;
  status: 'scheduled' | 'active' | 'ended';
  isLocked?: boolean;
  accessPolicy: 'username_invite_only';
  invitedParticipants: IInvitedParticipant[];
  settings: {
    enableAttentionAnalytics: boolean;
    enableToxicityDetection: boolean;
    enableChatToxicity?: boolean;
    enableSpokenToxicity?: boolean;
    autoMuteOnSevereToxicity: boolean;
    attentionAlertThreshold: number;
    autoModerationEnabled?: boolean;
    autoRemovalEnabled?: boolean;
    moderationViolationThreshold?: number;
    moderationWindowMinutes?: number;
    moderationMinConfidence?: number;
    severeThreatPolicy?: 'host_review' | 'final_warning' | 'immediate_remove';
    enableMeetingTranscription?: boolean;
    retainMeetingTranscript?: boolean;
    enableQaModeration?: boolean;
    allowAnonymousQa?: boolean;
  };
  scheduledAt?: Date;
  startedAt?: Date;
  endedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const InvitedParticipantSchema = new Schema<IInvitedParticipant>(
  {
    username: { type: String, required: true, lowercase: true, trim: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User' },
    inviteStatus: {
      type: String,
      enum: ['pending', 'accepted', 'declined', 'expired', 'revoked', 'failed'],
      default: 'pending',
    },
    invitedAt: { type: Date, default: Date.now },
    joinedAt: { type: Date },
    expiresAt: { type: Date },
    lastResentAt: { type: Date },
    teamId: { type: Schema.Types.ObjectId, ref: 'Team' },
    teamName: { type: String, trim: true, maxlength: 80 },
    source: {
      type: String,
      enum: ['manual', 'bulk_import', 'team'],
      default: 'manual',
    },
    emailLookup: { type: String, lowercase: true, trim: true, maxlength: 160 },
    failureReason: { type: String, trim: true, maxlength: 200 },
  },
  { _id: false },
);

const MeetingSchema = new Schema<IMeeting>(
  {
    meetingCode: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 120,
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
    },
    status: {
      type: String,
      enum: ['scheduled', 'active', 'ended'],
      default: 'scheduled',
      index: true,
    },
    isLocked: {
      type: Boolean,
      default: false,
    },
    accessPolicy: {
      type: String,
      enum: ['username_invite_only'],
      default: 'username_invite_only',
    },
    invitedParticipants: {
      type: [InvitedParticipantSchema],
      default: [],
    },
    settings: {
      enableAttentionAnalytics: { type: Boolean, default: true },
      enableToxicityDetection: { type: Boolean, default: true },
      enableChatToxicity: { type: Boolean, default: true },
      enableSpokenToxicity: { type: Boolean, default: true },
      autoMuteOnSevereToxicity: { type: Boolean, default: false },
      attentionAlertThreshold: { type: Number, default: 0.45, min: 0, max: 1 },
      autoModerationEnabled: { type: Boolean, default: true },
      autoRemovalEnabled: { type: Boolean, default: true },
      moderationViolationThreshold: { type: Number, default: 3, min: 2, max: 10 },
      moderationWindowMinutes: { type: Number, default: 10, min: 1, max: 60 },
      moderationMinConfidence: { type: Number, default: 0.65, min: 0.4, max: 0.95 },
      severeThreatPolicy: {
        type: String,
        enum: ['host_review', 'final_warning', 'immediate_remove'],
        default: 'host_review',
      },
      enableMeetingTranscription: { type: Boolean, default: false },
      retainMeetingTranscript: { type: Boolean, default: true },
      enableQaModeration: { type: Boolean, default: false },
      allowAnonymousQa: { type: Boolean, default: true },
    },
    scheduledAt: { type: Date },
    startedAt: { type: Date },
    endedAt: { type: Date },
  },
  {
    timestamps: true,
    collection: 'meetings',
  },
);

MeetingSchema.index({ 'invitedParticipants.username': 1 });
MeetingSchema.index({ 'invitedParticipants.teamId': 1 }, { sparse: true });

export const MeetingModel =
  mongoose.models.Meeting || mongoose.model<IMeeting>('Meeting', MeetingSchema);
