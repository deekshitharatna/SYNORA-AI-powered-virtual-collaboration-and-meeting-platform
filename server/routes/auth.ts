import { Router } from 'express';
import mongoose from 'mongoose';
import { UserModel } from '../models/User.ts';
import {
  createUserSession,
  extractBearerToken,
  hashPassword,
  requireAuth,
  revokeSessionToken,
  serializePublicUser,
  verifyPassword,
  type AuthenticatedRequest,
} from '../middleware/auth.ts';
import { syncUserPrivacyConsentAcrossActiveRooms } from '../socket/index.ts';

export const authRouter = Router();
export const usersRouter = Router();

const USERNAME_REGEX = /^[a-z0-9_.-]{3,32}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function ensureDbConnected(res: import('express').Response): boolean {
  if (mongoose.connection.readyState !== 1) {
    res.status(503).json({
      error: 'Database unavailable',
      message: 'MongoDB connection is not active.',
    });
    return false;
  }
  return true;
}

authRouter.get('/check-username', async (req, res) => {
  if (!ensureDbConnected(res)) return;

  const raw = req.query.username;
  if (typeof raw !== 'string') {
    res.status(400).json({ available: false, error: 'Username query parameter is required.' });
    return;
  }

  const normalized = raw.trim().toLowerCase().replace(/^@+/, '');
  if (!USERNAME_REGEX.test(normalized)) {
    res.json({
      username: normalized,
      valid: false,
      available: false,
      reason: 'Use 3–32 lowercase letters, numbers, dots, underscores, or hyphens.',
    });
    return;
  }

  const existing = await UserModel.exists({ username: normalized });
  res.json({
    username: normalized,
    valid: true,
    available: !existing,
    reason: existing ? `Username @${normalized} is already registered.` : null,
  });
});

authRouter.post('/register', async (req, res) => {
  if (!ensureDbConnected(res)) return;

  const { username, displayName, email, password, privacyConsent } = req.body ?? {};

  if (
    typeof username !== 'string' ||
    typeof displayName !== 'string' ||
    typeof email !== 'string' ||
    typeof password !== 'string'
  ) {
    res.status(400).json({
      error: 'Validation failed',
      message: 'Username, display name, email, and password are required.',
    });
    return;
  }

  const cleanUsername = username.trim().toLowerCase().replace(/^@+/, '');
  const cleanDisplayName = displayName.trim();
  const cleanEmail = email.trim().toLowerCase();

  if (!USERNAME_REGEX.test(cleanUsername)) {
    res.status(400).json({
      error: 'Invalid username',
      message: 'Username must be 3–32 characters using letters, numbers, ".", "_", or "-".',
    });
    return;
  }

  if (cleanDisplayName.length < 2 || cleanDisplayName.length > 64) {
    res.status(400).json({
      error: 'Invalid display name',
      message: 'Display name must be between 2 and 64 characters.',
    });
    return;
  }

  if (!EMAIL_REGEX.test(cleanEmail)) {
    res.status(400).json({
      error: 'Invalid email',
      message: 'Please provide a valid email address.',
    });
    return;
  }

  if (password.length < 8 || password.length > 128) {
    res.status(400).json({
      error: 'Invalid password',
      message: 'Password must be between 8 and 128 characters.',
    });
    return;
  }

  const [existingUsername, existingEmail] = await Promise.all([
    UserModel.exists({ username: cleanUsername }),
    UserModel.exists({ email: cleanEmail }),
  ]);

  if (existingUsername) {
    res.status(409).json({
      error: 'Username taken',
      message: `Username @${cleanUsername} is already in use.`,
    });
    return;
  }

  if (existingEmail) {
    res.status(409).json({
      error: 'Email taken',
      message: 'An account with this email address already exists.',
    });
    return;
  }

  const passwordHash = await hashPassword(password);
  const attentionOptIn =
    typeof privacyConsent?.attentionAnalyticsOptIn === 'boolean'
      ? privacyConsent.attentionAnalyticsOptIn
      : true;
  const voiceOptIn =
    typeof privacyConsent?.voiceModerationOptIn === 'boolean'
      ? privacyConsent.voiceModerationOptIn
      : true;

  try {
    const user = await UserModel.create({
      username: cleanUsername,
      displayName: cleanDisplayName,
      email: cleanEmail,
      passwordHash,
      role: 'participant',
      privacyConsent: {
        attentionAnalyticsOptIn: attentionOptIn,
        voiceModerationOptIn: voiceOptIn,
      },
    });

    const session = await createUserSession(user);

    res.status(201).json({
      user: serializePublicUser(user),
      token: session.token,
      expiresAt: session.expiresAt.toISOString(),
    });
  } catch (err) {
    const mongoErr = err as { code?: number; keyPattern?: Record<string, unknown> };
    if (mongoErr?.code === 11000) {
      const isEmailDup = Boolean(mongoErr.keyPattern?.email);
      res.status(409).json({
        error: isEmailDup ? 'Email taken' : 'Username taken',
        message: isEmailDup
          ? 'An account with this email address already exists.'
          : `Username @${cleanUsername} is already in use.`,
      });
      return;
    }
    throw err;
  }
});

authRouter.post('/login', async (req, res) => {
  if (!ensureDbConnected(res)) return;

  const rawIdentifier =
    typeof req.body?.identifier === 'string'
      ? req.body.identifier
      : typeof req.body?.email === 'string'
        ? req.body.email
        : typeof req.body?.username === 'string'
          ? req.body.username
          : undefined;
  const password = req.body?.password;

  if (typeof rawIdentifier !== 'string' || typeof password !== 'string') {
    res.status(400).json({
      error: 'Validation failed',
      message: 'Username/email and password are required.',
    });
    return;
  }

  const cleanIdentifier = rawIdentifier.trim().toLowerCase().replace(/^@+/, '');
  if (!cleanIdentifier || !password) {
    res.status(400).json({
      error: 'Validation failed',
      message: 'Username/email and password cannot be empty.',
    });
    return;
  }

  const user = await UserModel.findOne({
    $or: [{ email: cleanIdentifier }, { username: cleanIdentifier }],
  }).select('+passwordHash');

  if (!user) {
    console.warn(
      `[auth/login] 401 reason=user_not_found lookup=${cleanIdentifier.includes('@') ? 'email_or_username' : 'username_or_email'}`,
    );
    res.status(401).json({
      error: 'Authentication failed',
      message: 'Invalid username/email or password.',
    });
    return;
  }

  if (typeof user.passwordHash !== 'string' || !user.passwordHash.includes(':')) {
    console.warn('[auth/login] 401 reason=missing_or_invalid_password_hash_format');
    res.status(401).json({
      error: 'Authentication failed',
      message: 'Invalid username/email or password.',
    });
    return;
  }

  const valid = await verifyPassword(password, user.passwordHash);
  if (!valid) {
    console.warn(
      `[auth/login] 401 reason=password_mismatch lookup=${cleanIdentifier.includes('@') ? 'email' : 'username'}`,
    );
    res.status(401).json({
      error: 'Authentication failed',
      message: 'Invalid username/email or password.',
    });
    return;
  }

  const session = await createUserSession(user);

  res.json({
    user: serializePublicUser(user),
    token: session.token,
    expiresAt: session.expiresAt.toISOString(),
  });
});

authRouter.post('/logout', requireAuth, async (req: AuthenticatedRequest, res) => {
  const token = extractBearerToken(req);
  if (token) {
    await revokeSessionToken(token);
  }
  res.json({ ok: true, message: 'Signed out successfully.' });
});

authRouter.get('/me', requireAuth, (req: AuthenticatedRequest, res) => {
  res.json({ user: req.authUser });
});

authRouter.patch('/consent', requireAuth, async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;

  const body = req.body as Record<string, unknown> | undefined;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    res.status(400).json({ error: 'Invalid payload', message: 'Expected a JSON object.' });
    return;
  }

  const updateFields: Record<string, boolean> = {};
  if (typeof body.attentionAnalyticsOptIn === 'boolean') {
    updateFields['privacyConsent.attentionAnalyticsOptIn'] = body.attentionAnalyticsOptIn;
  }
  if (typeof body.voiceModerationOptIn === 'boolean') {
    updateFields['privacyConsent.voiceModerationOptIn'] = body.voiceModerationOptIn;
  }

  if (Object.keys(updateFields).length === 0) {
    res.status(400).json({
      error: 'Validation failed',
      message: 'Provide attentionAnalyticsOptIn or voiceModerationOptIn as a boolean.',
    });
    return;
  }

  const updated = await UserModel.findByIdAndUpdate(
    req.authUser!.id,
    { $set: updateFields },
    { new: true },
  );
  if (!updated) {
    res.status(404).json({ error: 'Account not found', message: 'User account not found.' });
    return;
  }

  syncUserPrivacyConsentAcrossActiveRooms(
    req.authUser!.id,
    updated.privacyConsent?.attentionAnalyticsOptIn !== false,
    {
      voiceModerationOptIn: updated.privacyConsent?.voiceModerationOptIn !== false,
    },
  );

  res.json({ user: serializePublicUser(updated) });
});

usersRouter.get('/search', requireAuth, async (req: AuthenticatedRequest, res) => {
  if (!ensureDbConnected(res)) return;

  const raw = req.query.username;
  if (typeof raw !== 'string') {
    res.status(400).json({ error: 'Query parameter "username" is required.' });
    return;
  }

  const normalized = raw.trim().toLowerCase();
  if (normalized.length < 1) {
    res.json({ users: [] });
    return;
  }

  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const users = await UserModel.find({
    username: { $regex: `^${escaped}` },
  })
    .select('username displayName')
    .limit(10)
    .lean();

  res.json({
    users: users.map((u) => ({
      username: u.username,
      displayName: u.displayName,
    })),
  });
});
