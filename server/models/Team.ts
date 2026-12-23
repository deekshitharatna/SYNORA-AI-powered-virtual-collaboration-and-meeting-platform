import mongoose, { Schema, type Document, type Types } from 'mongoose';

export interface ITeamMember {
  userId: Types.ObjectId;
  username: string;
  displayName: string;
  role: 'admin' | 'member';
  addedAt: Date;
  addedBy: string;
}

export interface ITeam extends Document {
  name: string;
  nameNormalized: string;
  department: string;
  description: string;
  ownerId: Types.ObjectId;
  ownerUsername: string;
  members: ITeamMember[];
  createdAt: Date;
  updatedAt: Date;
}

const TeamMemberSchema = new Schema<ITeamMember>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    username: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },
    displayName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 64,
    },
    role: {
      type: String,
      enum: ['admin', 'member'],
      default: 'member',
    },
    addedAt: { type: Date, default: Date.now },
    addedBy: { type: String, required: true, lowercase: true, trim: true },
  },
  { _id: false },
);

const TeamSchema = new Schema<ITeam>(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 80,
    },
    nameNormalized: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },
    department: {
      type: String,
      trim: true,
      maxlength: 80,
      default: '',
    },
    description: {
      type: String,
      trim: true,
      maxlength: 300,
      default: '',
    },
    ownerId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    ownerUsername: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },
    members: {
      type: [TeamMemberSchema],
      default: [],
    },
  },
  {
    timestamps: true,
    collection: 'teams',
  },
);

TeamSchema.index({ ownerId: 1, nameNormalized: 1 }, { unique: true });
TeamSchema.index({ 'members.username': 1 });
TeamSchema.index({ department: 1 });

export const TeamModel = mongoose.models.Team || mongoose.model<ITeam>('Team', TeamSchema);
