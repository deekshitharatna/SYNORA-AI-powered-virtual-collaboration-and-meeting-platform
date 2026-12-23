import mongoose from 'mongoose';

export interface UriDiagnostics {
  exists: boolean;
  length: number;
  hasWrappingQuotes: boolean;
  hasOuterWhitespace: boolean;
  hasInternalNewlines: boolean;
  hasEnvKeyPrefix: boolean;
  scheme: 'mongodb+srv://' | 'mongodb://' | 'invalid_or_missing';
  hasAngleBracketPlaceholder: boolean;
  atSymbolCount: number;
  credentialsEncodedBySanitizer: boolean;
}

export interface DatabaseStatus {
  configured: boolean;
  connected: boolean;
  readyState: number;
  stateLabel: 'disconnected' | 'connected' | 'connecting' | 'disconnecting' | 'not_configured';
  databaseName: string | null;
  error: string | null;
  diagnostics: UriDiagnostics;
}

const READY_STATE_LABELS: Record<number, DatabaseStatus['stateLabel']> = {
  0: 'disconnected',
  1: 'connected',
  2: 'connecting',
  3: 'disconnecting',
};

let lastConnectionError: string | null = null;
let listenersAttached = false;

function sanitizeErrorMessage(err: unknown): string {
  const rawMessage = err instanceof Error ? err.message : 'Unable to connect to MongoDB';
  // Redact any connection string, credentials, or SRV hostnames from error messages
  return rawMessage
    .replace(/mongodb(\+srv)?:\/\/[^\s'"]+/gi, '[REDACTED_URI]')
    .replace(/\/\/[^/\s@]+@/g, '//[REDACTED_CREDENTIALS]@');
}

function encodeUserInfoPart(rawPart: string): { value: string; modified: boolean } {
  const hasRawIllegal = /[:/?#[\]@\s]/.test(rawPart);
  if (!hasRawIllegal) {
    if (!rawPart.includes('%')) {
      return { value: rawPart, modified: false };
    }
    try {
      decodeURIComponent(rawPart);
      return { value: rawPart, modified: false };
    } catch {
      return { value: encodeURIComponent(rawPart), modified: true };
    }
  }
  return { value: encodeURIComponent(rawPart), modified: true };
}

function inspectAndNormalizeMongoUri(rawEnvValue: string | undefined): {
  normalizedUri: string | null;
  preValidationError: string | null;
  diagnostics: UriDiagnostics;
} {
  if (typeof rawEnvValue !== 'string' || rawEnvValue.trim().length === 0) {
    return {
      normalizedUri: null,
      preValidationError: null,
      diagnostics: {
        exists: false,
        length: 0,
        hasWrappingQuotes: false,
        hasOuterWhitespace: false,
        hasInternalNewlines: false,
        hasEnvKeyPrefix: false,
        scheme: 'invalid_or_missing',
        hasAngleBracketPlaceholder: false,
        atSymbolCount: 0,
        credentialsEncodedBySanitizer: false,
      },
    };
  }

  const hasOuterWhitespace = rawEnvValue !== rawEnvValue.trim();
  const hasInternalNewlines = /[\r\n]/.test(rawEnvValue.trim());
  let cleaned = rawEnvValue.replace(/[\r\n]+/g, '').trim();

  const hasEnvKeyPrefix = /^MONGODB_URI\s*=/i.test(cleaned);
  if (hasEnvKeyPrefix) {
    cleaned = cleaned.replace(/^MONGODB_URI\s*=\s*/i, '').trim();
  }

  const hasWrappingQuotes =
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"));
  if (hasWrappingQuotes && cleaned.length >= 2) {
    cleaned = cleaned.slice(1, -1).trim();
  }

  const scheme: UriDiagnostics['scheme'] = cleaned.startsWith('mongodb+srv://')
    ? 'mongodb+srv://'
    : cleaned.startsWith('mongodb://')
      ? 'mongodb://'
      : 'invalid_or_missing';

  const hasAngleBracketPlaceholder = /<[^>]+>/.test(cleaned);
  const atSymbolCount = (cleaned.match(/@/g) || []).length;

  let credentialsEncodedBySanitizer = false;

  if (scheme !== 'invalid_or_missing') {
    const afterScheme = cleaned.slice(scheme.length);
    const slashIdx = afterScheme.indexOf('/');
    const queryIdx = afterScheme.indexOf('?');
    let authorityEnd = afterScheme.length;
    if (slashIdx !== -1) authorityEnd = Math.min(authorityEnd, slashIdx);
    if (queryIdx !== -1) authorityEnd = Math.min(authorityEnd, queryIdx);

    const authority = afterScheme.slice(0, authorityEnd);
    const rest = afterScheme.slice(authorityEnd);
    const lastAtInAuthority = authority.lastIndexOf('@');

    if (lastAtInAuthority !== -1) {
      const userInfo = authority.slice(0, lastAtInAuthority);
      const hosts = authority.slice(lastAtInAuthority + 1);
      const firstColon = userInfo.indexOf(':');

      if (firstColon !== -1) {
        const rawUser = userInfo.slice(0, firstColon);
        const rawPass = userInfo.slice(firstColon + 1);
        const encUser = encodeUserInfoPart(rawUser);
        const encPass = encodeUserInfoPart(rawPass);
        credentialsEncodedBySanitizer = encUser.modified || encPass.modified;
        cleaned = `${scheme}${encUser.value}:${encPass.value}@${hosts}${rest}`;
      } else {
        const encUser = encodeUserInfoPart(userInfo);
        credentialsEncodedBySanitizer = encUser.modified;
        cleaned = `${scheme}${encUser.value}@${hosts}${rest}`;
      }
    }
  }

  const diagnostics: UriDiagnostics = {
    exists: true,
    length: rawEnvValue.length,
    hasWrappingQuotes,
    hasOuterWhitespace,
    hasInternalNewlines,
    hasEnvKeyPrefix,
    scheme,
    hasAngleBracketPlaceholder,
    atSymbolCount,
    credentialsEncodedBySanitizer,
  };

  if (scheme === 'invalid_or_missing') {
    return {
      normalizedUri: null,
      preValidationError:
        'MONGODB_URI must start with "mongodb://" or "mongodb+srv://" (after stripping whitespace/quotes)',
      diagnostics,
    };
  }

  if (hasAngleBracketPlaceholder) {
    return {
      normalizedUri: null,
      preValidationError:
        'MONGODB_URI still contains an unexpanded placeholder such as <password> or <username>',
      diagnostics,
    };
  }

  return {
    normalizedUri: cleaned,
    preValidationError: null,
    diagnostics,
  };
}

function attachConnectionListeners() {
  if (listenersAttached) return;
  listenersAttached = true;

  mongoose.connection.on('error', (err) => {
    lastConnectionError = sanitizeErrorMessage(err);
  });

  mongoose.connection.on('connected', () => {
    lastConnectionError = null;
  });
}

export async function connectMongoDB(): Promise<DatabaseStatus> {
  attachConnectionListeners();

  const { normalizedUri, preValidationError } = inspectAndNormalizeMongoUri(
    process.env.MONGODB_URI,
  );

  if (!normalizedUri) {
    lastConnectionError = preValidationError;
    return getDatabaseStatus();
  }

  if (mongoose.connection.readyState === 1) {
    return getDatabaseStatus();
  }

  try {
    lastConnectionError = null;
    await mongoose.connect(normalizedUri, {
      serverSelectionTimeoutMS: 6000,
    });
  } catch (err) {
    lastConnectionError = sanitizeErrorMessage(err);
  }

  return getDatabaseStatus();
}

export function getDatabaseStatus(): DatabaseStatus {
  const { diagnostics, preValidationError } = inspectAndNormalizeMongoUri(process.env.MONGODB_URI);

  if (!diagnostics.exists) {
    return {
      configured: false,
      connected: false,
      readyState: 0,
      stateLabel: 'not_configured',
      databaseName: null,
      error: null,
      diagnostics,
    };
  }

  const state = mongoose.connection.readyState;
  return {
    configured: true,
    connected: state === 1,
    readyState: state,
    stateLabel: READY_STATE_LABELS[state] ?? 'disconnected',
    databaseName: state === 1 ? mongoose.connection.name : null,
    error: state === 1 ? null : (lastConnectionError ?? preValidationError),
    diagnostics,
  };
}
