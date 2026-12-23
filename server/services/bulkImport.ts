import ExcelJS from 'exceljs';
import Papa from 'papaparse';
import {
  BULK_INVITE_MAX_CELL_LENGTH,
  BULK_INVITE_MAX_FILE_SIZE_BYTES,
  BULK_INVITE_MAX_ROWS,
  EMAIL_REGEX,
  USERNAME_REGEX,
  isInvitationExpired,
  normalizeInviteEmail,
  normalizeInviteUsername,
  type BulkColumnMapping,
  type BulkInviteFormat,
  type BulkNormalizedRowInput,
  type BulkValidatedRow,
  type BulkValidationResponse,
  type InvitationCapabilities,
  type InviteStatus,
  type ParsedSheetResult,
} from '../../shared/invitationTypes.ts';
import type { IMeeting } from '../models/Meeting.ts';
import { UserModel } from '../models/User.ts';

const XLSX_MAGIC_BYTES = [0x50, 0x4b, 0x03, 0x04];
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_MIME_TYPES: Record<BulkInviteFormat, Set<string>> = {
  csv: new Set([
    'text/csv',
    'application/csv',
    'text/plain',
    'application/vnd.ms-excel',
    '',
  ]),
  xlsx: new Set([
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/octet-stream',
    '',
  ]),
};

export class BulkImportError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(message: string, statusCode = 400, code = 'invalid_import') {
    super(message);
    this.name = 'BulkImportError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function isEmailDeliveryConfigured(): boolean {
  return Boolean(
    process.env.SMTP_HOST?.trim() &&
      process.env.SMTP_USER?.trim() &&
      process.env.SMTP_PASS?.trim(),
  );
}

export function getInvitationCapabilities(): InvitationCapabilities {
  const configured = isEmailDeliveryConfigured();
  return {
    emailDeliveryConfigured: configured,
    emailDeliveryNotice: configured
      ? 'Outbound email invitations are enabled via configured SMTP.'
      : 'Email delivery is not configured in this environment. Email addresses matching existing SYNORA accounts are resolved to their @username and invited in-app; external emails are not sent.',
    maxFileSizeBytes: BULK_INVITE_MAX_FILE_SIZE_BYTES,
    maxRows: BULK_INVITE_MAX_ROWS,
    supportedFormats: ['csv', 'xlsx'],
  };
}

function sanitizeCellValue(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  let text = '';
  if (typeof raw === 'string') {
    text = raw;
  } else if (typeof raw === 'number' || typeof raw === 'boolean') {
    text = String(raw);
  } else if (raw instanceof Date) {
    text = raw.toISOString();
  } else if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.text === 'string') {
      text = obj.text;
    } else if (Array.isArray(obj.richText)) {
      text = obj.richText
        .map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text: unknown }).text) : ''))
        .join('');
    } else if (obj.result !== undefined && obj.result !== null) {
      text = String(obj.result);
    }
  }
  const cleaned = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  return cleaned.length > BULK_INVITE_MAX_CELL_LENGTH
    ? cleaned.slice(0, BULK_INVITE_MAX_CELL_LENGTH)
    : cleaned;
}

function neutralizeCsvFormula(value: string): string {
  const trimmed = value.trimStart();
  if (/^[=+\-@\t\r]/.test(trimmed)) {
    return `'${value}`;
  }
  return value;
}

function detectFileFormat(fileName: string, mimeType?: string): BulkInviteFormat {
  const cleanName = pathBaseName(fileName).toLowerCase();
  const cleanMime = String(mimeType || '').trim().toLowerCase().split(';')[0];

  if (cleanName.endsWith('.csv')) {
    if (!ALLOWED_MIME_TYPES.csv.has(cleanMime)) {
      throw new BulkImportError(
        `Unsupported MIME type "${cleanMime}" for CSV file.`,
        400,
        'unsupported_mime_type',
      );
    }
    return 'csv';
  }
  if (cleanName.endsWith('.xlsx')) {
    if (!ALLOWED_MIME_TYPES.xlsx.has(cleanMime)) {
      throw new BulkImportError(
        `Unsupported MIME type "${cleanMime}" for XLSX file.`,
        400,
        'unsupported_mime_type',
      );
    }
    return 'xlsx';
  }
  throw new BulkImportError(
    'Unsupported file format. Upload a .csv or .xlsx spreadsheet.',
    400,
    'unsupported_format',
  );
}

function pathBaseName(fileName: string): string {
  const cleaned = String(fileName || '').replace(/\\/g, '/').trim();
  const parts = cleaned.split('/');
  return (parts[parts.length - 1] || 'upload').slice(0, 120);
}

function validateXlsxMagicBytes(buffer: Buffer): void {
  if (buffer.length < 4) {
    throw new BulkImportError('The uploaded XLSX file is empty or corrupted.', 400, 'invalid_xlsx');
  }
  for (let i = 0; i < XLSX_MAGIC_BYTES.length; i += 1) {
    if (buffer[i] !== XLSX_MAGIC_BYTES[i]) {
      throw new BulkImportError(
        'File signature does not match a valid .xlsx Excel workbook.',
        400,
        'invalid_xlsx_signature',
      );
    }
  }
}

export function suggestColumnMapping(headers: string[]): BulkColumnMapping {
  const findHeader = (patterns: RegExp[]): string | null => {
    for (const pattern of patterns) {
      const match = headers.find((h) => pattern.test(h.trim().toLowerCase()));
      if (match) return match;
    }
    return null;
  };

  return {
    username: findHeader([
      /^username$/,
      /^user[_\s-]?name$/,
      /^synora[_\s-]?username$/,
      /^handle$/,
      /^@?user$/,
      /username/,
      /\bhandle\b/,
    ]),
    email: findHeader([
      /^email$/,
      /^e-?mail[_\s-]?address$/,
      /^mail$/,
      /email/,
    ]),
    displayName: findHeader([
      /^display[_\s-]?name$/,
      /^full[_\s-]?name$/,
      /^name$/,
      /^participant[_\s-]?name$/,
    ]),
    department: findHeader([
      /^department$/,
      /^dept$/,
      /^team$/,
      /^group$/,
      /^unit$/,
    ]),
  };
}

function normalizeHeaders(rawHeaders: string[]): string[] {
  const seen = new Map<string, number>();
  const out: string[] = [];
  for (let i = 0; i < rawHeaders.length; i += 1) {
    const base = sanitizeCellValue(rawHeaders[i]) || `Column ${i + 1}`;
    const safeBase = FORBIDDEN_KEYS.has(base.toLowerCase()) ? `Column ${i + 1}` : base;
    const count = (seen.get(safeBase.toLowerCase()) ?? 0) + 1;
    seen.set(safeBase.toLowerCase(), count);
    out.push(count === 1 ? safeBase : `${safeBase} (${count})`);
  }
  return out;
}

export async function parseBulkInvitationFile(params: {
  fileName: string;
  mimeType?: string;
  base64Content: string;
}): Promise<ParsedSheetResult> {
  const fileName = pathBaseName(params.fileName);
  const format = detectFileFormat(fileName, params.mimeType);

  if (typeof params.base64Content !== 'string' || !params.base64Content.trim()) {
    throw new BulkImportError('Spreadsheet file content is required.', 400, 'empty_file');
  }

  // Strip optional data URL prefix safely
  const rawBase64 = params.base64Content.includes(',')
    ? params.base64Content.slice(params.base64Content.indexOf(',') + 1)
    : params.base64Content;

  const estimatedBytes = Math.floor((rawBase64.replace(/\s+/g, '').length * 3) / 4);
  if (estimatedBytes > BULK_INVITE_MAX_FILE_SIZE_BYTES + 1024) {
    throw new BulkImportError(
      `File exceeds the ${Math.round(BULK_INVITE_MAX_FILE_SIZE_BYTES / (1024 * 1024))} MB upload limit.`,
      413,
      'file_too_large',
    );
  }

  const buffer = Buffer.from(rawBase64, 'base64');
  if (buffer.length === 0) {
    throw new BulkImportError('Uploaded file is empty.', 400, 'empty_file');
  }
  if (buffer.length > BULK_INVITE_MAX_FILE_SIZE_BYTES) {
    throw new BulkImportError(
      `File exceeds the ${Math.round(BULK_INVITE_MAX_FILE_SIZE_BYTES / (1024 * 1024))} MB upload limit.`,
      413,
      'file_too_large',
    );
  }

  if (format === 'csv') {
    const csvText = buffer.toString('utf8').replace(/^\uFEFF/, '');
    if (csvText.includes('\u0000')) {
      throw new BulkImportError('Invalid binary content detected in CSV file.', 400, 'invalid_csv');
    }
    const parsed = Papa.parse<string[]>(csvText, {
      header: false,
      skipEmptyLines: 'greedy',
      dynamicTyping: false,
    });

    if (parsed.errors.length > 0 && parsed.data.length === 0) {
      throw new BulkImportError(
        `Unable to parse CSV file: ${parsed.errors[0].message}`,
        400,
        'csv_parse_error',
      );
    }

    const matrix = (parsed.data || []).filter(
      (row) => Array.isArray(row) && row.some((cell) => sanitizeCellValue(cell).length > 0),
    );
    if (matrix.length === 0) {
      throw new BulkImportError('The uploaded CSV file contains no rows.', 400, 'empty_sheet');
    }

    const headers = normalizeHeaders(matrix[0].map((c) => sanitizeCellValue(c)));
    if (headers.length === 0 || headers.length > 40) {
      throw new BulkImportError(
        'Spreadsheet must contain between 1 and 40 columns.',
        400,
        'invalid_column_count',
      );
    }

    const dataRows = matrix.slice(1);
    const truncated = dataRows.length > BULK_INVITE_MAX_ROWS;
    const bounded = dataRows.slice(0, BULK_INVITE_MAX_ROWS);

    const rows: Array<Record<string, string>> = bounded.map((cells) => {
      const record: Record<string, string> = Object.create(null) as Record<string, string>;
      for (let colIdx = 0; colIdx < headers.length; colIdx += 1) {
        record[headers[colIdx]] = sanitizeCellValue(cells[colIdx]);
      }
      return { ...record };
    });

    return {
      fileName,
      format,
      headers,
      rows,
      totalRows: dataRows.length,
      truncated,
      suggestedMapping: suggestColumnMapping(headers),
    };
  }

  // XLSX parsing strictly in memory via ExcelJS
  validateXlsxMagicBytes(buffer);
  const workbook = new ExcelJS.Workbook();
  try {
    // Load via Buffer safely (exceljs types expect its Buffer interface across node versions)
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  } catch {
    throw new BulkImportError(
      'Unable to parse .xlsx workbook. Ensure the file is a valid Excel spreadsheet.',
      400,
      'xlsx_parse_error',
    );
  }

  const sheet = workbook.worksheets[0];
  if (!sheet || sheet.rowCount === 0) {
    throw new BulkImportError('The uploaded Excel workbook has no worksheets or rows.', 400, 'empty_sheet');
  }

  const rawRows: string[][] = [];
  const maxColCount = Math.min(Math.max(sheet.columnCount || 0, 1), 40);
  const scanLimit = Math.min(sheet.rowCount, BULK_INVITE_MAX_ROWS + 100);

  for (let r = 1; r <= scanLimit; r += 1) {
    const row = sheet.getRow(r);
    const cells: string[] = [];
    let hasContent = false;
    for (let c = 1; c <= maxColCount; c += 1) {
      const val = sanitizeCellValue(row.getCell(c).value);
      if (val) hasContent = true;
      cells.push(val);
    }
    if (hasContent) {
      rawRows.push(cells);
    }
  }

  if (rawRows.length === 0) {
    throw new BulkImportError('The first worksheet contains no non-empty rows.', 400, 'empty_sheet');
  }

  // Trim trailing completely empty columns from header row
  let activeColCount = rawRows[0].length;
  while (activeColCount > 1 && !rawRows[0][activeColCount - 1]) {
    const anyValueInCol = rawRows.some((r) => Boolean(r[activeColCount - 1]));
    if (anyValueInCol) break;
    activeColCount -= 1;
  }

  const headers = normalizeHeaders(rawRows[0].slice(0, activeColCount));
  const dataRows = rawRows.slice(1);
  const truncated = dataRows.length > BULK_INVITE_MAX_ROWS || sheet.rowCount > scanLimit;
  const bounded = dataRows.slice(0, BULK_INVITE_MAX_ROWS);

  const rows: Array<Record<string, string>> = bounded.map((cells) => {
    const record: Record<string, string> = Object.create(null) as Record<string, string>;
    for (let colIdx = 0; colIdx < headers.length; colIdx += 1) {
      record[headers[colIdx]] = sanitizeCellValue(cells[colIdx]);
    }
    return { ...record };
  });

  return {
    fileName,
    format,
    headers,
    rows,
    totalRows: Math.max(dataRows.length, sheet.rowCount - 1 > 0 ? dataRows.length : 0),
    truncated,
    suggestedMapping: suggestColumnMapping(headers),
  };
}

export async function validateBulkInvitationRows(params: {
  meeting?: IMeeting;
  hostUsername?: string;
  existingUsernames?: string[];
  rows: BulkNormalizedRowInput[];
}): Promise<BulkValidationResponse> {
  const hostUsername = (params.meeting?.hostUsername ?? params.hostUsername ?? '').toLowerCase();
  const capabilities = getInvitationCapabilities();
  const boundedRows = params.rows.slice(0, BULK_INVITE_MAX_ROWS);

  const candidateUsernames = new Set<string>();
  const candidateEmails = new Set<string>();

  for (const row of boundedRows) {
    const u = normalizeInviteUsername(row.username);
    const e = normalizeInviteEmail(row.email);
    if (u && USERNAME_REGEX.test(u)) candidateUsernames.add(u);
    if (e && EMAIL_REGEX.test(e)) candidateEmails.add(e);
  }

  const [usersByUsername, usersByEmail] = await Promise.all([
    candidateUsernames.size > 0
      ? UserModel.find({ username: { $in: Array.from(candidateUsernames) } })
          .select('username displayName email')
          .lean()
      : Promise.resolve([]),
    candidateEmails.size > 0
      ? UserModel.find({ email: { $in: Array.from(candidateEmails) } })
          .select('username displayName email')
          .lean()
      : Promise.resolve([]),
  ]);

  const userByUsernameMap = new Map(
    usersByUsername.map((u) => [u.username.toLowerCase(), u]),
  );
  const userByEmailMap = new Map(
    usersByEmail.map((u) => [u.email.toLowerCase(), u]),
  );

  const existingInviteMap = new Map<string, InviteStatus>();
  if (params.meeting) {
    for (const p of params.meeting.invitedParticipants) {
      const effectiveStatus: InviteStatus = isInvitationExpired(p.inviteStatus, p.expiresAt)
        ? 'expired'
        : p.inviteStatus;
      existingInviteMap.set(p.username.toLowerCase(), effectiveStatus);
    }
  } else if (Array.isArray(params.existingUsernames)) {
    for (const uname of params.existingUsernames) {
      const clean = normalizeInviteUsername(uname);
      if (clean) existingInviteMap.set(clean, 'pending');
    }
  }

  const seenResolved = new Set<string>();
  const seenRawInput = new Set<string>();
  const validated: BulkValidatedRow[] = [];

  let validCount = 0;
  let invalidCount = 0;
  let duplicateCount = 0;
  let alreadyInvitedCount = 0;
  let emailLookupMatchedCount = 0;

  for (let i = 0; i < boundedRows.length; i += 1) {
    const row = boundedRows[i];
    const rowNumber = Number.isInteger(row.rowNumber) && row.rowNumber > 0 ? row.rowNumber : i + 1;
    const rawUsername = normalizeInviteUsername(row.username);
    const rawEmail = normalizeInviteEmail(row.email);
    const displayName = sanitizeCellValue(row.displayName);
    const department = sanitizeCellValue(row.department);

    const makeRow = (
      status: BulkValidatedRow['status'],
      reason: string | null,
      extra: Partial<BulkValidatedRow> = {},
    ): BulkValidatedRow => ({
      rowNumber,
      rawUsername,
      rawEmail,
      displayName,
      department,
      resolvedUsername: null,
      resolvedDisplayName: null,
      matchedBy: null,
      status,
      existingInviteStatus: null,
      reason,
      canInvite: status === 'valid',
      ...extra,
    });

    if (!rawUsername && !rawEmail) {
      invalidCount += 1;
      validated.push(makeRow('invalid', 'Missing both username and email.'));
      continue;
    }

    if (rawUsername && !USERNAME_REGEX.test(rawUsername)) {
      invalidCount += 1;
      validated.push(
        makeRow('invalid', `Invalid username format "@${rawUsername}". Use 3-32 letters, numbers, "_", ".", or "-".`),
      );
      continue;
    }

    if (rawEmail && !EMAIL_REGEX.test(rawEmail)) {
      invalidCount += 1;
      validated.push(makeRow('invalid', `Invalid email format "${rawEmail}".`));
      continue;
    }

    const rawKey = rawUsername ? `u:${rawUsername}` : `e:${rawEmail}`;
    if (seenRawInput.has(rawKey)) {
      duplicateCount += 1;
      validated.push(makeRow('duplicate', 'Duplicate entry in this upload.'));
      continue;
    }
    seenRawInput.add(rawKey);

    let matchedUser: { username: string; displayName: string; email: string } | undefined;
    let matchedBy: 'username' | 'email' | null = null;

    if (rawUsername && userByUsernameMap.has(rawUsername)) {
      matchedUser = userByUsernameMap.get(rawUsername);
      matchedBy = 'username';
    } else if (rawEmail && userByEmailMap.has(rawEmail)) {
      matchedUser = userByEmailMap.get(rawEmail);
      matchedBy = 'email';
    }

    if (!matchedUser) {
      invalidCount += 1;
      const reason = rawEmail && !rawUsername
        ? capabilities.emailDeliveryConfigured
          ? `No registered SYNORA account found for "${rawEmail}". External email auto-account creation is disabled.`
          : `No registered SYNORA account matches "${rawEmail}". Email delivery is not configured in this environment.`
        : `No registered SYNORA account found for "@${rawUsername}".`;
      validated.push(makeRow('invalid', reason));
      continue;
    }

    const resolvedUsername = matchedUser.username.toLowerCase();
    if (seenResolved.has(resolvedUsername)) {
      duplicateCount += 1;
      validated.push(
        makeRow('duplicate', `Duplicate of @${resolvedUsername} in this upload.`, {
          resolvedUsername,
          resolvedDisplayName: matchedUser.displayName,
          matchedBy,
        }),
      );
      continue;
    }
    seenResolved.add(resolvedUsername);

    if (hostUsername && resolvedUsername === hostUsername) {
      alreadyInvitedCount += 1;
      validated.push(
        makeRow('already_invited', `@${resolvedUsername} is already the host of this meeting.`, {
          resolvedUsername,
          resolvedDisplayName: matchedUser.displayName,
          matchedBy,
          existingInviteStatus: null,
        }),
      );
      continue;
    }

    const existingStatus = existingInviteMap.get(resolvedUsername) ?? null;
    if (existingStatus && (existingStatus === 'pending' || existingStatus === 'accepted')) {
      alreadyInvitedCount += 1;
      validated.push(
        makeRow(
          'already_invited',
          existingStatus === 'accepted'
            ? `@${resolvedUsername} has already joined this meeting.`
            : `@${resolvedUsername} already has a pending invitation.`,
          {
            resolvedUsername,
            resolvedDisplayName: matchedUser.displayName,
            matchedBy,
            existingInviteStatus: existingStatus,
          },
        ),
      );
      continue;
    }

    if (matchedBy === 'email') emailLookupMatchedCount += 1;
    validCount += 1;
    validated.push(
      makeRow(
        'valid',
        existingStatus === 'revoked'
          ? `Previously revoked — will re-invite @${resolvedUsername}.`
          : existingStatus === 'declined' || existingStatus === 'expired'
            ? `Previously ${existingStatus} — will send a fresh invitation.`
            : matchedBy === 'email'
              ? `Matched registered account @${resolvedUsername} by email.`
              : null,
        {
          resolvedUsername,
          resolvedDisplayName: matchedUser.displayName,
          matchedBy,
          existingInviteStatus: existingStatus,
          canInvite: true,
        },
      ),
    );
  }

  return {
    rows: validated,
    summary: {
      total: validated.length,
      validCount,
      invalidCount,
      duplicateCount,
      alreadyInvitedCount,
      emailLookupMatchedCount,
      emailDeliveryConfigured: capabilities.emailDeliveryConfigured,
    },
    capabilities,
  };
}

const SAMPLE_ROWS = [
  { username: 'alex.chen', email: 'alex.chen@example.com', displayName: 'Alex Chen', department: 'Engineering' },
  { username: 'maya.patel', email: 'maya.patel@example.com', displayName: 'Maya Patel', department: 'Product' },
  { username: 'jordan.lee', email: 'jordan.lee@example.com', displayName: 'Jordan Lee', department: 'Design' },
];

export async function generateInvitationTemplateBuffer(format: BulkInviteFormat): Promise<{
  buffer: Buffer;
  contentType: string;
  fileName: string;
}> {
  if (format === 'csv') {
    const csv = Papa.unparse(
      SAMPLE_ROWS.map((row) => ({
        username: neutralizeCsvFormula(row.username),
        email: neutralizeCsvFormula(row.email),
        displayName: neutralizeCsvFormula(row.displayName),
        department: neutralizeCsvFormula(row.department),
      })),
    );
    return {
      buffer: Buffer.from(csv, 'utf8'),
      contentType: 'text/csv; charset=utf-8',
      fileName: 'synora-bulk-invite-template.csv',
    };
  }

  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'SYNORA';
  workbook.created = new Date();
  const sheet = workbook.addWorksheet('Invitations');
  sheet.columns = [
    { header: 'username', key: 'username', width: 22 },
    { header: 'email', key: 'email', width: 28 },
    { header: 'displayName', key: 'displayName', width: 22 },
    { header: 'department', key: 'department', width: 18 },
  ];
  sheet.getRow(1).font = { bold: true };
  for (const row of SAMPLE_ROWS) {
    sheet.addRow(row);
  }

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return {
    buffer: Buffer.from(arrayBuffer),
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    fileName: 'synora-bulk-invite-template.xlsx',
  };
}
