import mongoose, { Schema, type Document } from 'mongoose';

export interface IUser extends Document {
  username: string;
  displayName: string;
  email: string;
  passwordHash: string;
  role: 'host' | 'participant' | 'admin';
  privacyConsent: {
    attentionAnalyticsOptIn: boolean;
    voiceModerationOptIn: boolean;
  };
  createdAt: Date;
  updatedAt: Date;
}

const UserSchema = new Schema<IUser>(
  {
    username: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      minlength: 3,
      maxlength: 32,
      match: /^[a-z0-9_.-]{3,32}$/,
      index: true,
    },
    displayName: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 64,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      match: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
    },
    passwordHash: {
      type: String,
      required: true,
      select: false,
    },
    role: {
      type: String,
      enum: ['host', 'participant', 'admin'],
      default: 'participant',
    },
    privacyConsent: {
      attentionAnalyticsOptIn: { type: Boolean, default: true },
      voiceModerationOptIn: { type: Boolean, default: true },
    },
  },
  {
    timestamps: true,
    collection: 'users',
  },
);

export const UserModel = mongoose.models.User || mongoose.model<IUser>('User', UserSchema);
