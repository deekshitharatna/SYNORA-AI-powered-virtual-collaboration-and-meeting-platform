export type InviteStatus =
  | 'pending'
  | 'accepted'
  | 'declined'
  | 'expired'
  | 'revoked'
  | 'failed';

export type InviteSource = 'manual' | 'bulk_import' | 'team';

export const BULK_INVITE_MAX_FILE_SIZE_BYTES = 2 * 1024 * 1024; // 2 MB
export const BULK_INVITE_MAX_ROWS = 500;
export const BULK_INVITE_MAX_CELL_LENGTH = 200;
export const BULK_INVITE_SUPPORTED_FORMATS = ['csv', 'xlsx'] as const;
export type BulkInviteFormat = (typeof BULK_INVITE_SUPPORTED_FORMATS)[number];

export const USERNAME_REGEX = /^[a-z0-9_.-]{3,32}$/;
export const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface BulkColumnMapping {
  username?: string | null;
  email?: string | null;
  displayName?: string | null;
  department?: string | null;
}

export interface ParsedSheetResult {
  fileName: string;
  format: BulkInviteFormat;
  headers: string[];
  rows: Array<Record<string, string>>;
  totalRows: number;
  truncated: boolean;
  suggestedMapping: BulkColumnMapping;
}

export interface BulkNormalizedRowInput {
  rowNumber: number;
  username?: string;
  email?: string;
  displayName?: string;
  department?: string;
}

export type BulkRowValidationStatus =
  | 'valid'
  | 'invalid'
  | 'duplicate'
  | 'already_invited';

export interface BulkValidatedRow {
  rowNumber: number;
  rawUsername: string;
  rawEmail: string;
  displayName: string;
  department: string;
  resolvedUsername: string | null;
  resolvedDisplayName: string | null;
  matchedBy: 'username' | 'email' | null;
  status: BulkRowValidationStatus;
  existingInviteStatus: InviteStatus | null;
  reason: string | null;
  canInvite: boolean;
}

export interface BulkValidationSummary {
  total: number;
  validCount: number;
  invalidCount: number;
  duplicateCount: number;
  alreadyInvitedCount: number;
  emailLookupMatchedCount: number;
  emailDeliveryConfigured: boolean;
}

export interface BulkValidationResponse {
  rows: BulkValidatedRow[];
  summary: BulkValidationSummary;
  capabilities: InvitationCapabilities;
}

export interface InvitationCapabilities {
  emailDeliveryConfigured: boolean;
  emailDeliveryNotice: string;
  maxFileSizeBytes: number;
  maxRows: number;
  supportedFormats: BulkInviteFormat[];
}

export interface BulkInviteCommitOutcome {
  input: string;
  resolvedUsername: string | null;
  displayName?: string | null;
  status: 'invited' | 'reinvited' | 'already_invited' | 'skipped' | 'failed';
  reason: string;
}

export interface BulkInviteCommitSummary {
  requested: number;
  invited: number;
  reinvited: number;
  alreadyInvited: number;
  skipped: number;
  failed: number;
}

export interface TeamMemberRecord {
  username: string;
  displayName: string;
  role: 'admin' | 'member';
  addedAt: string;
  addedBy: string;
}

export interface TeamRecord {
  id: string;
  name: string;
  department: string;
  description: string;
  ownerUsername: string;
  viewerRole: 'owner' | 'admin' | 'member';
  canManage: boolean;
  memberCount: number;
  members: TeamMemberRecord[];
  createdAt: string;
  updatedAt: string;
}

export function normalizeInviteUsername(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/^@+/, '').toLowerCase();
}

export function normalizeInviteEmail(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase();
}

export function isInvitationExpired(
  inviteStatus: InviteStatus,
  expiresAt?: Date | string | null,
  nowMs = Date.now(),
): boolean {
  if (inviteStatus === 'expired') return true;
  if (inviteStatus !== 'pending' || !expiresAt) return false;
  const t = typeof expiresAt === 'string' ? Date.parse(expiresAt) : expiresAt.getTime();
  return Number.isFinite(t) && t <= nowMs;
}
