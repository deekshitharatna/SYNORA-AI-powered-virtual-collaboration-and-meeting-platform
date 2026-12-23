import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  Info,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  downloadInvitationTemplate,
  fetchInvitationCapabilities,
  parseBulkInviteSpreadsheet,
  parseDraftBulkInviteSpreadsheet,
  sendBulkMeetingInvitations,
  validateBulkInviteRows,
  validateDraftBulkInviteRows,
  type BulkInviteCommitOutcome,
  type BulkInviteCommitSummary,
  type BulkNormalizedRowInput,
  type BulkValidationResponse,
  type InvitationCapabilities,
  type MeetingRecord,
  type ParsedSheetResult,
} from '../services/apiClient';
import type { BulkColumnMapping } from '../../shared/invitationTypes';

interface BulkInviteModalProps {
  mode?: 'meeting' | 'draft';
  meetings: MeetingRecord[];
  initialMeetingCode?: string;
  draftExistingUsernames?: string[];
  token: string;
  onMeetingUpdated?: (meeting: MeetingRecord) => void;
  onDraftSelected?: (usernames: string[]) => void;
  onClose: () => void;
}

type ModalStep = 'upload' | 'map' | 'preview' | 'result';
type PreviewFilter = 'all' | 'valid' | 'invalid' | 'duplicate' | 'already_invited';

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      resolve(result);
    };
    reader.onerror = () => reject(new Error('Failed to read the selected file.'));
    reader.readAsDataURL(file);
  });
}

export function BulkInviteModal({
  mode = 'meeting',
  meetings,
  initialMeetingCode,
  draftExistingUsernames = [],
  token,
  onMeetingUpdated,
  onDraftSelected,
  onClose,
}: BulkInviteModalProps) {
  const isDraftMode = mode === 'draft';
  const openHostedMeetings = useMemo(
    () => meetings.filter((m) => m.viewerRole === 'host' && m.status !== 'ended'),
    [meetings],
  );

  const [selectedCode, setSelectedCode] = useState(
    initialMeetingCode && openHostedMeetings.some((m) => m.meetingCode === initialMeetingCode)
      ? initialMeetingCode
      : openHostedMeetings[0]?.meetingCode ?? '',
  );
  const [step, setStep] = useState<ModalStep>('upload');
  const [capabilities, setCapabilities] = useState<InvitationCapabilities | null>(null);
  const [parsed, setParsed] = useState<ParsedSheetResult | null>(null);
  const [mapping, setMapping] = useState<BulkColumnMapping>({});
  const [draftRows, setDraftRows] = useState<BulkNormalizedRowInput[]>([]);
  const [validation, setValidation] = useState<BulkValidationResponse | null>(null);
  const [selectedRowNumbers, setSelectedRowNumbers] = useState<Set<number>>(new Set());
  const [previewFilter, setPreviewFilter] = useState<PreviewFilter>('all');
  const [expiresInHours, setExpiresInHours] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [commitResult, setCommitResult] = useState<{
    summary: BulkInviteCommitSummary;
    outcomes: BulkInviteCommitOutcome[];
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let active = true;
    void fetchInvitationCapabilities(token)
      .then((cap) => {
        if (active) setCapabilities(cap);
      })
      .catch(() => {
        // Non-blocking
      });
    return () => {
      active = false;
    };
  }, [token]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleFileSelected = async (file: File) => {
    if (!isDraftMode && !selectedCode) {
      setError('Select an open meeting before uploading a spreadsheet.');
      return;
    }
    const lower = file.name.toLowerCase();
    if (!lower.endsWith('.csv') && !lower.endsWith('.xlsx')) {
      setError('Unsupported file format. Please upload a .csv or .xlsx file.');
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      setError('File exceeds the 2 MB limit. Split large lists into smaller batches.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const base64Content = await fileToBase64(file);
      const res = isDraftMode
        ? await parseDraftBulkInviteSpreadsheet(
            {
              fileName: file.name,
              mimeType: file.type || undefined,
              base64Content,
            },
            token,
          )
        : await parseBulkInviteSpreadsheet(
            selectedCode,
            {
              fileName: file.name,
              mimeType: file.type || undefined,
              base64Content,
            },
            token,
          );
      setParsed(res);
      setCapabilities(res.capabilities);
      setMapping(res.suggestedMapping);
      setStep('map');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to parse uploaded file.');
    } finally {
      setBusy(false);
    }
  };

  const handleBuildAndValidate = async (rowsOverride?: BulkNormalizedRowInput[]) => {
    if (!isDraftMode && !selectedCode) return;
    let nextRows: BulkNormalizedRowInput[] = [];

    if (rowsOverride) {
      nextRows = rowsOverride;
    } else if (parsed) {
      if (!mapping.username && !mapping.email) {
        setError('Map at least a Username column or an Email column before validating.');
        return;
      }
      nextRows = parsed.rows.map((row, idx) => ({
        rowNumber: idx + 1,
        username: mapping.username ? row[mapping.username] ?? '' : '',
        email: mapping.email ? row[mapping.email] ?? '' : '',
        displayName: mapping.displayName ? row[mapping.displayName] ?? '' : '',
        department: mapping.department ? row[mapping.department] ?? '' : '',
      }));
    }

    if (nextRows.length === 0) {
      setError('No rows remain to validate.');
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const res = isDraftMode
        ? await validateDraftBulkInviteRows(nextRows, draftExistingUsernames, token)
        : await validateBulkInviteRows(selectedCode, nextRows, token);
      setDraftRows(nextRows);
      setValidation(res);
      setSelectedRowNumbers(
        new Set(res.rows.filter((r) => r.canInvite && r.resolvedUsername).map((r) => r.rowNumber)),
      );
      setCapabilities(res.capabilities);
      setStep('preview');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Validation failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleEditDraftField = (
    rowNumber: number,
    field: 'username' | 'email',
    value: string,
  ) => {
    setDraftRows((prev) =>
      prev.map((row) => (row.rowNumber === rowNumber ? { ...row, [field]: value } : row)),
    );
  };

  const handleRemoveDraftRow = (rowNumber: number) => {
    const filtered = draftRows.filter((r) => r.rowNumber !== rowNumber);
    setDraftRows(filtered);
    setSelectedRowNumbers((prev) => {
      const next = new Set(prev);
      next.delete(rowNumber);
      return next;
    });
    if (validation) {
      const remaining = validation.rows.filter((r) => r.rowNumber !== rowNumber);
      setValidation({
        ...validation,
        rows: remaining,
        summary: {
          ...validation.summary,
          total: remaining.length,
          validCount: remaining.filter((r) => r.status === 'valid').length,
          invalidCount: remaining.filter((r) => r.status === 'invalid').length,
          duplicateCount: remaining.filter((r) => r.status === 'duplicate').length,
          alreadyInvitedCount: remaining.filter((r) => r.status === 'already_invited').length,
        },
      });
    }
  };

  const invitableRows = useMemo(
    () => (validation ? validation.rows.filter((r) => r.canInvite && r.resolvedUsername) : []),
    [validation],
  );

  const selectedInvitableRows = useMemo(
    () => invitableRows.filter((r) => selectedRowNumbers.has(r.rowNumber)),
    [invitableRows, selectedRowNumbers],
  );

  const toggleRowSelection = (rowNumber: number) => {
    setSelectedRowNumbers((prev) => {
      const next = new Set(prev);
      if (next.has(rowNumber)) next.delete(rowNumber);
      else next.add(rowNumber);
      return next;
    });
  };

  const toggleSelectAllValid = () => {
    if (selectedInvitableRows.length === invitableRows.length) {
      setSelectedRowNumbers(new Set());
    } else {
      setSelectedRowNumbers(new Set(invitableRows.map((r) => r.rowNumber)));
    }
  };

  const handleCommitBulk = async () => {
    if (!validation) return;
    if (selectedInvitableRows.length === 0) {
      setError('Select at least one valid participant to continue.');
      return;
    }

    if (isDraftMode) {
      const usernames = Array.from(
        new Set(
          selectedInvitableRows
            .map((r) => r.resolvedUsername)
            .filter((u): u is string => Boolean(u)),
        ),
      );
      onDraftSelected?.(usernames);
      onClose();
      return;
    }

    if (!selectedCode) return;
    setBusy(true);
    setError(null);
    try {
      const parsedExpiry = Number(expiresInHours);
      const res = await sendBulkMeetingInvitations(
        selectedCode,
        {
          entries: selectedInvitableRows.map((r) => ({
            username: r.resolvedUsername ?? undefined,
            email: r.rawEmail || undefined,
          })),
          ...(Number.isFinite(parsedExpiry) && parsedExpiry >= 1 && parsedExpiry <= 720
            ? { expiresInHours: parsedExpiry }
            : {}),
        },
        token,
      );
      onMeetingUpdated?.(res.meeting);
      setCommitResult({ summary: res.summary, outcomes: res.outcomes });
      setStep('result');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to send bulk invitations.');
    } finally {
      setBusy(false);
    }
  };

  const visibleValidationRows = useMemo(() => {
    if (!validation) return [];
    if (previewFilter === 'all') return validation.rows;
    return validation.rows.filter((r) => r.status === previewFilter);
  }, [validation, previewFilter]);

  const handleTemplateDownload = async (format: 'csv' | 'xlsx') => {
    setError(null);
    try {
      await downloadInvitationTemplate(format, token);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to download sample template.');
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-[#0F172A]/25 backdrop-blur-[2px] flex items-center justify-center p-3 sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-labelledby="bulk-invite-title"
    >
      <div className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl shadow-xl w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 sm:px-6 py-4 border-b border-[#E2E8F0] flex items-center justify-between gap-4 bg-[#F0F9FF]">
          <div className="min-w-0">
            <h3 id="bulk-invite-title" className="font-display text-lg font-bold text-[#0F172A]">
              Bulk Invite Import
            </h3>
            <p className="text-xs text-[#334155] mt-0.5">
              Upload a CSV or Excel (.xlsx) list to validate and invite registered SYNORA users. Files are processed in memory and not stored.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close bulk invite modal"
            className="p-2 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[#334155] hover:text-[#0F172A] cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 sm:p-6 space-y-5">
          {/* Honest Email Delivery Banner */}
          {capabilities && !capabilities.emailDeliveryConfigured && (
            <div className="rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-3 text-xs text-amber-900 flex items-start gap-2.5">
              <Info className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <span>{capabilities.emailDeliveryNotice}</span>
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-800 flex items-start gap-2.5"
            >
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {/* Meeting Selector (hidden in draft Create Meeting mode) */}
          {!isDraftMode && step !== 'result' && (
            <div className="flex flex-col sm:flex-row sm:items-end gap-3">
              <label className="flex-1 min-w-0 block">
                <span className="block text-xs font-medium text-[#334155] mb-1">Target Meeting</span>
                <select
                  value={selectedCode}
                  onChange={(e) => setSelectedCode(e.target.value)}
                  disabled={openHostedMeetings.length === 0 || step !== 'upload'}
                  className="w-full rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] px-3.5 py-2.5 text-sm text-[#0F172A] focus:outline-none focus:border-[#0284C7]"
                >
                  {openHostedMeetings.length === 0 ? (
                    <option value="">No open hosted meetings available</option>
                  ) : (
                    openHostedMeetings.map((m) => (
                      <option key={m.meetingCode} value={m.meetingCode}>
                        {m.title} ({m.meetingCode})
                      </option>
                    ))
                  )}
                </select>
              </label>

              {step === 'preview' && (
                <label className="sm:w-52 block">
                  <span className="block text-xs font-medium text-[#334155] mb-1">
                    Expire After (Hours, optional)
                  </span>
                  <input
                    type="number"
                    min={1}
                    max={720}
                    value={expiresInHours}
                    onChange={(e) => setExpiresInHours(e.target.value)}
                    placeholder="No expiry"
                    className="w-full rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] px-3.5 py-2.5 text-sm font-mono tabular-nums text-[#0F172A] focus:outline-none focus:border-[#0284C7]"
                  />
                </label>
              )}
            </div>
          )}

          {isDraftMode && step === 'upload' && (
            <div className="rounded-xl border border-[#E2E8F0] bg-[#F0F9FF] px-4 py-2.5 text-xs text-[#334155]">
              Selected valid participants will be added to your <strong className="text-[#0F172A]">Create Hosted Meeting</strong> invite list and saved when you click <strong className="text-[#0F172A]">Create Meeting</strong>.
            </div>
          )}

          {/* Step 1: Upload */}
          {step === 'upload' && (
            <div className="space-y-4">
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragActive(true);
                }}
                onDragLeave={() => setDragActive(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragActive(false);
                  const dropped = e.dataTransfer.files?.[0];
                  if (dropped) void handleFileSelected(dropped);
                }}
                className={`rounded-2xl border-2 border-dashed p-8 sm:p-10 text-center transition-colors ${
                  dragActive
                    ? 'border-[#0284C7] bg-[#F0F9FF]'
                    : 'border-[#E2E8F0] bg-[#FFFFFF] hover:border-[#0284C7]/60'
                }`}
              >
                <div className="w-12 h-12 rounded-2xl bg-[#F0F9FF] border border-[#E2E8F0] text-[#0284C7] flex items-center justify-center mx-auto">
                  <FileSpreadsheet className="w-6 h-6" />
                </div>
                <h4 className="mt-4 font-display text-base font-semibold text-[#0F172A]">
                  Drop a CSV or Excel (.xlsx) file here
                </h4>
                <p className="mt-1 text-xs text-[#334155]">
                  Up to 500 rows and 2 MB per upload. Expected columns: username and/or email.
                </p>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".csv,.xlsx"
                  className="hidden"
                  onChange={(e) => {
                    const selected = e.target.files?.[0];
                    if (selected) void handleFileSelected(selected);
                    e.target.value = '';
                  }}
                />
                <button
                  type="button"
                  disabled={busy || (!isDraftMode && !selectedCode)}
                  onClick={() => fileInputRef.current?.click()}
                  className="mt-5 inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-50 text-white text-sm font-semibold cursor-pointer transition-colors"
                >
                  <Upload className="w-4 h-4" />
                  <span>{busy ? 'Parsing file...' : 'Choose Spreadsheet'}</span>
                </button>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <span className="text-xs text-[#334155]">Need a starting format?</span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleTemplateDownload('csv')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[#0F172A] text-xs font-medium cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5 text-[#0284C7]" />
                    <span>Sample CSV</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleTemplateDownload('xlsx')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[#0F172A] text-xs font-medium cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5 text-[#0284C7]" />
                    <span>Sample XLSX</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Step 2: Column Mapping */}
          {step === 'map' && parsed && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#334155] pb-2 border-b border-[#E2E8F0]">
                <span>
                  Loaded <span className="font-mono font-semibold text-[#0F172A]">{parsed.fileName}</span>{' '}
                  ({parsed.totalRows} data rows{parsed.truncated ? ', capped at 500' : ''})
                </span>
                <span className="uppercase font-mono text-[#0284C7]">{parsed.format}</span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {(
                  [
                    { key: 'username', label: 'Username Column', hint: 'Matches registered @username' },
                    { key: 'email', label: 'Email Column', hint: 'Matches registered account email' },
                    { key: 'displayName', label: 'Display Name (optional)', hint: 'Reference only' },
                    { key: 'department', label: 'Department / Team (optional)', hint: 'Reference only' },
                  ] as const
                ).map((field) => (
                  <label key={field.key} className="block">
                    <span className="block text-xs font-medium text-[#0F172A] mb-1">
                      {field.label}
                    </span>
                    <select
                      value={mapping[field.key] ?? ''}
                      onChange={(e) =>
                        setMapping((prev) => ({
                          ...prev,
                          [field.key]: e.target.value || null,
                        }))
                      }
                      className="w-full rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] px-3 py-2 text-sm text-[#0F172A] focus:outline-none focus:border-[#0284C7]"
                    >
                      <option value="">Not mapped</option>
                      {parsed.headers.map((h) => (
                        <option key={h} value={h}>
                          {h}
                        </option>
                      ))}
                    </select>
                    <span className="block text-[11px] text-[#334155] mt-1">{field.hint}</span>
                  </label>
                ))}
              </div>

              <div className="border border-[#E2E8F0] rounded-xl overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="bg-[#F0F9FF] border-b border-[#E2E8F0] text-[#334155]">
                      {parsed.headers.map((h) => (
                        <th key={h} className="px-3 py-2 font-medium whitespace-nowrap">
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E2E8F0]">
                    {parsed.rows.slice(0, 5).map((row, idx) => (
                      <tr key={idx}>
                        {parsed.headers.map((h) => (
                          <td key={h} className="px-3 py-2 font-mono text-[#0F172A] whitespace-nowrap">
                            {row[h] || '—'}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Step 3: Validation Preview */}
          {step === 'preview' && validation && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="rounded-xl border border-[#E2E8F0] bg-[#F0F9FF] px-3.5 py-2.5">
                  <div className="text-[11px] text-[#334155]">Valid</div>
                  <div className="font-display text-xl font-bold tabular-nums text-[#0284C7]">
                    {validation.summary.validCount}
                  </div>
                </div>
                <div className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] px-3.5 py-2.5">
                  <div className="text-[11px] text-[#334155]">Invalid</div>
                  <div className="font-display text-xl font-bold tabular-nums text-rose-600">
                    {validation.summary.invalidCount}
                  </div>
                </div>
                <div className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] px-3.5 py-2.5">
                  <div className="text-[11px] text-[#334155]">Duplicates</div>
                  <div className="font-display text-xl font-bold tabular-nums text-amber-700">
                    {validation.summary.duplicateCount}
                  </div>
                </div>
                <div className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] px-3.5 py-2.5">
                  <div className="text-[11px] text-[#334155]">Already Invited</div>
                  <div className="font-display text-xl font-bold tabular-nums text-[#334155]">
                    {validation.summary.alreadyInvitedCount}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="inline-flex items-center gap-1 border border-[#E2E8F0] rounded-xl p-1 bg-[#F0F9FF]">
                  {(
                    [
                      { key: 'all', label: `All (${validation.rows.length})` },
                      { key: 'valid', label: `Valid (${validation.summary.validCount})` },
                      { key: 'invalid', label: `Invalid (${validation.summary.invalidCount})` },
                      { key: 'duplicate', label: `Duplicate (${validation.summary.duplicateCount})` },
                      { key: 'already_invited', label: `Existing (${validation.summary.alreadyInvitedCount})` },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.key}
                      type="button"
                      onClick={() => setPreviewFilter(tab.key)}
                      className={`px-2.5 py-1 rounded-lg text-xs font-medium cursor-pointer transition-colors ${
                        previewFilter === tab.key
                          ? 'bg-[#FFFFFF] text-[#0F172A] border border-[#E2E8F0]'
                          : 'text-[#334155] hover:text-[#0F172A]'
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleBuildAndValidate(draftRows)}
                  className="text-xs font-semibold text-[#0284C7] hover:text-[#0369A1] hover:underline cursor-pointer disabled:opacity-50"
                >
                  Re-validate edits
                </button>
              </div>

              <div className="border border-[#E2E8F0] rounded-xl overflow-x-auto max-h-80">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-[#F0F9FF] border-b border-[#E2E8F0] text-[#334155]">
                    <tr>
                      <th className="px-3 py-2 font-medium w-10">
                        <input
                          type="checkbox"
                          checked={
                            invitableRows.length > 0 &&
                            selectedInvitableRows.length === invitableRows.length
                          }
                          disabled={invitableRows.length === 0}
                          onChange={toggleSelectAllValid}
                          aria-label="Select all valid participants"
                          className="accent-[#0284C7] cursor-pointer"
                        />
                      </th>
                      <th className="px-3 py-2 font-medium w-12">Row</th>
                      <th className="px-3 py-2 font-medium">Username</th>
                      <th className="px-3 py-2 font-medium">Email</th>
                      <th className="px-3 py-2 font-medium">Status</th>
                      <th className="px-3 py-2 font-medium">Details</th>
                      <th className="px-3 py-2 font-medium w-12 text-right">Remove</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E2E8F0]">
                    {visibleValidationRows.map((row) => {
                      const draft = draftRows.find((d) => d.rowNumber === row.rowNumber);
                      const isSelectable = row.canInvite && Boolean(row.resolvedUsername);
                      return (
                        <tr key={row.rowNumber} className="hover:bg-[#FFFFFF]">
                          <td className="px-3 py-2">
                            <input
                              type="checkbox"
                              disabled={!isSelectable}
                              checked={isSelectable && selectedRowNumbers.has(row.rowNumber)}
                              onChange={() => toggleRowSelection(row.rowNumber)}
                              aria-label={`Select row ${row.rowNumber}`}
                              className="accent-[#0284C7] cursor-pointer disabled:opacity-40"
                            />
                          </td>
                          <td className="px-3 py-2 font-mono tabular-nums text-[#334155]">
                            {row.rowNumber}
                          </td>
                          <td className="px-3 py-2">
                            {row.status === 'invalid' ? (
                              <input
                                type="text"
                                value={draft?.username ?? row.rawUsername}
                                onChange={(e) =>
                                  handleEditDraftField(row.rowNumber, 'username', e.target.value)
                                }
                                aria-label={`Edit username for row ${row.rowNumber}`}
                                className="w-36 px-2 py-1 rounded-lg border border-rose-200 bg-rose-50/40 font-mono text-xs text-[#0F172A]"
                              />
                            ) : (
                              <span className="font-mono text-[#0F172A]">
                                {row.resolvedUsername ? `@${row.resolvedUsername}` : row.rawUsername || '—'}
                              </span>
                            )}
                          </td>
                          <td className="px-3 py-2">
                            {row.status === 'invalid' ? (
                              <input
                                type="text"
                                value={draft?.email ?? row.rawEmail}
                                onChange={(e) =>
                                  handleEditDraftField(row.rowNumber, 'email', e.target.value)
                                }
                                aria-label={`Edit email for row ${row.rowNumber}`}
                                className="w-44 px-2 py-1 rounded-lg border border-rose-200 bg-rose-50/40 font-mono text-xs text-[#0F172A]"
                              />
                            ) : (
                              <span className="font-mono text-[#334155]">{row.rawEmail || '—'}</span>
                            )}
                          </td>
                          <td
                            className={`px-3 py-2 font-semibold capitalize whitespace-nowrap ${
                              row.status === 'valid'
                                ? 'text-[#0284C7]'
                                : row.status === 'invalid'
                                  ? 'text-rose-600'
                                  : row.status === 'duplicate'
                                    ? 'text-amber-700'
                                    : 'text-[#334155]'
                            }`}
                          >
                            {row.status.replace('_', ' ')}
                          </td>
                          <td className="px-3 py-2 text-[#334155]">
                            {row.reason || (row.resolvedDisplayName ? row.resolvedDisplayName : 'Ready to invite')}
                          </td>
                          <td className="px-3 py-2 text-right">
                            <button
                              type="button"
                              onClick={() => handleRemoveDraftRow(row.rowNumber)}
                              aria-label={`Remove row ${row.rowNumber}`}
                              className="p-1 rounded-md text-[#334155] hover:text-rose-600 hover:bg-rose-50 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Step 4: Result Summary */}
          {step === 'result' && commitResult && (
            <div className="space-y-4">
              <div className="rounded-xl border border-[#38BDF8]/55 bg-[#F0F9FF] px-4 py-3.5 flex items-center gap-3">
                <CheckCircle2 className="w-5 h-5 text-[#0284C7] shrink-0" />
                <div className="text-sm text-[#0F172A]">
                  Batch processed:{' '}
                  <span className="font-semibold tabular-nums">
                    {commitResult.summary.invited + commitResult.summary.reinvited}
                  </span>{' '}
                  invited,{' '}
                  <span className="font-semibold tabular-nums">{commitResult.summary.alreadyInvited}</span>{' '}
                  already invited,{' '}
                  <span className="font-semibold tabular-nums">{commitResult.summary.failed}</span> failed.
                </div>
              </div>

              <div className="border border-[#E2E8F0] rounded-xl overflow-x-auto max-h-80">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-[#F0F9FF] border-b border-[#E2E8F0] text-[#334155]">
                    <tr>
                      <th className="px-3 py-2 font-medium">Entry</th>
                      <th className="px-3 py-2 font-medium">Outcome</th>
                      <th className="px-3 py-2 font-medium">Reason</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E2E8F0]">
                    {commitResult.outcomes.map((o, idx) => (
                      <tr key={idx}>
                        <td className="px-3 py-2 font-mono text-[#0F172A]">{o.input}</td>
                        <td
                          className={`px-3 py-2 font-semibold capitalize ${
                            o.status === 'invited' || o.status === 'reinvited'
                              ? 'text-[#0284C7]'
                              : o.status === 'failed'
                                ? 'text-rose-600'
                                : 'text-[#334155]'
                          }`}
                        >
                          {o.status.replace('_', ' ')}
                        </td>
                        <td className="px-3 py-2 text-[#334155]">{o.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 sm:px-6 py-3.5 border-t border-[#E2E8F0] bg-[#FFFFFF] flex flex-wrap items-center justify-between gap-3">
          <div>
            {step === 'map' && (
              <button
                type="button"
                onClick={() => setStep('upload')}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-[#334155] hover:text-[#0F172A] cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>Choose another file</span>
              </button>
            )}
            {step === 'preview' && (
              <button
                type="button"
                onClick={() => setStep('map')}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-[#334155] hover:text-[#0F172A] cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>Adjust column mapping</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-xs font-semibold text-[#0F172A] cursor-pointer"
            >
              {step === 'result' ? 'Done' : 'Cancel'}
            </button>
            {step === 'map' && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleBuildAndValidate()}
                className="px-4 py-2 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-50 text-white text-xs font-semibold cursor-pointer"
              >
                {busy ? 'Validating...' : 'Validate Rows'}
              </button>
            )}
            {step === 'preview' && validation && (
              <button
                type="button"
                disabled={busy || selectedInvitableRows.length === 0}
                onClick={() => void handleCommitBulk()}
                className="px-4 py-2 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-50 text-white text-xs font-semibold cursor-pointer tabular-nums"
              >
                {busy
                  ? 'Sending...'
                  : isDraftMode
                    ? `Add ${selectedInvitableRows.length} Selected Participant${selectedInvitableRows.length === 1 ? '' : 's'}`
                    : `Send ${selectedInvitableRows.length} Selected Invitation${selectedInvitableRows.length === 1 ? '' : 's'}`}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
