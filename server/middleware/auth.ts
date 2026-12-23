import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import mongoose from 'mongoose';
import { SessionModel } from '../models/Session.ts';
import { UserModel, type IUser } from '../models/User.ts';

const EPHEMERAL_SIGNING_KEY = crypto.randomBytes(32).toString('hex');
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

function hasConfiguredSigningKey(): boolean {
  const configured = process.env.SESSION_SECRET?.trim();
  return Boolean(configured && configured.length >= 16);
}

function getSigningKey(): string {
  const configured = process.env.SESSION_SECRET?.trim();
  return configured && configured.length >= 16 ? configured : EPHEMERAL_SIGNING_KEY;
}

function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export interface AuthUser {
  id: string;
  username: string;
  displayName: string;
  email: string;
  role: 'host' | 'participant' | 'admin';
  privacyConsent: {
    attentionAnalyticsOptIn: boolean;
    voiceModerationOptIn: boolean;
  };
}

export interface AuthenticatedRequest extends Request {
  authUser?: AuthUser;
  sessionId?: string;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
  return `${salt}:${derived.toString('hex')}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });

  if (expectedBuf.length !== derived.length) return false;
  return crypto.timingSafeEqual(expectedBuf, derived);
}

function signPayload(encodedPayload: string): string {
  return crypto
    .createHmac('sha256', getSigningKey())
    .update(encodedPayload)
    .digest('base64url');
}

export async function createUserSession(user: IUser): Promise<{ token: string; expiresAt: Date }> {
  const sessionId = crypto.randomBytes(24).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

  const payload = Buffer.from(
    JSON.stringify({
      sid: sessionId,
      uid: String(user._id),
      exp: expiresAt.getTime(),
    }),
    'utf8',
  ).toString('base64url');

  const signature = signPayload(payload);
  const token = `${payload}.${signature}`;

  await SessionModel.create({
    sessionId,
    userId: user._id,
    username: user.username,
    tokenHash: hashSessionToken(token),
    expiresAt,
  });

  return {
    token,
    expiresAt,
  };
}

export function extractBearerToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== 'string') return null;
  if (!authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  return token.length > 0 ? token : null;
}

export async function revokeSessionToken(token: string): Promise<void> {
  const parts = token.split('.');
  if (parts.length !== 2) return;
  try {
    const parsed = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as {
      sid?: string;
    };
    if (typeof parsed.sid === 'string' && parsed.sid.length > 0) {
      await SessionModel.deleteOne({ sessionId: parsed.sid });
    }
  } catch {
    // Ignore malformed tokens on logout
  }
}

export function serializePublicUser(user: IUser): AuthUser {
  return {
    id: String(user._id),
    username: user.username,
    displayName: user.displayName,
    email: user.email,
    role: user.role,
    privacyConsent: {
      attentionAnalyticsOptIn: Boolean(user.privacyConsent?.attentionAnalyticsOptIn),
      voiceModerationOptIn: Boolean(user.privacyConsent?.voiceModerationOptIn),
    },
  };
}

export type TokenVerificationResult =
  | { ok: true; user: AuthUser; sessionId: string }
  | { ok: false; status: number; error: string; message: string };

export async function verifyBearerToken(token: string | null | undefined): Promise<TokenVerificationResult> {
  if (mongoose.connection.readyState !== 1) {
    return {
      ok: false,
      status: 503,
      error: 'Database unavailable',
      message: 'MongoDB connection is not active.',
    };
  }

  if (typeof token !== 'string' || token.trim().length === 0) {
    return {
      ok: false,
      status: 401,
      error: 'Authentication required',
      message: 'Missing Bearer session token.',
    };
  }

  const cleanToken = token.startsWith('Bearer ') ? token.slice(7).trim() : token.trim();
  const parts = cleanToken.split('.');
  if (parts.length !== 2) {
    return {
      ok: false,
      status: 401,
      error: 'Invalid session token',
      message: 'Malformed Bearer session token.',
    };
  }

  const [payloadB64, providedSig] = parts;
  const expectedSig = signPayload(payloadB64);

  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  const hmacMatches =
    providedBuf.length === expectedBuf.length &&
    crypto.timingSafeEqual(providedBuf, expectedBuf);

  if (hasConfiguredSigningKey() && !hmacMatches) {
    return {
      ok: false,
      status: 401,
      error: 'Invalid session signature',
      message: 'Session token signature verification failed.',
    };
  }

  let parsed: { sid?: string; uid?: string; exp?: number };
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return {
      ok: false,
      status: 401,
      error: 'Malformed session payload',
      message: 'Unable to parse session token.',
    };
  }

  if (
    typeof parsed.sid !== 'string' ||
    typeof parsed.uid !== 'string' ||
    typeof parsed.exp !== 'number' ||
    parsed.exp <= Date.now()
  ) {
    return {
      ok: false,
      status: 401,
      error: 'Session expired',
      message: 'Session has expired.',
    };
  }

  const sessionDoc = await SessionModel.findOne({
    sessionId: parsed.sid,
    expiresAt: { $gt: new Date() },
  }).lean();

  if (!sessionDoc) {
    return {
      ok: false,
      status: 401,
      error: 'Session is no longer active',
      message: 'Session was revoked or expired.',
    };
  }

  if (!hmacMatches) {
    const providedHash = hashSessionToken(cleanToken);
    const storedHash = typeof sessionDoc.tokenHash === 'string' ? sessionDoc.tokenHash : '';
    const providedHashBuf = Buffer.from(providedHash, 'utf8');
    const storedHashBuf = Buffer.from(storedHash, 'utf8');
    const hashMatches =
      storedHashBuf.length > 0 &&
      providedHashBuf.length === storedHashBuf.length &&
      crypto.timingSafeEqual(providedHashBuf, storedHashBuf);

    if (!hashMatches) {
      return {
        ok: false,
        status: 401,
        error: 'Invalid session signature',
        message: 'Session token signature verification failed.',
      };
    }
  }

  const user = await UserModel.findById(sessionDoc.userId);
  if (!user) {
    return {
      ok: false,
      status: 401,
      error: 'Account not found',
      message: 'Authenticated user account does not exist.',
    };
  }

  return {
    ok: true,
    user: serializePublicUser(user),
    sessionId: parsed.sid,
  };
}

export async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const token = extractBearerToken(req);
  const result = await verifyBearerToken(token);

  if (!result.ok) {
    res.status(result.status).json({
      error: result.error,
      message: result.message,
    });
    return;
  }

  req.authUser = result.user;
  req.sessionId = result.sessionId;
  next();
}
