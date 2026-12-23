import { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Circle,
  ClipboardCheck,
  Clock,
  Download,
  FileText,
  HelpCircle,
  ListChecks,
  MessageSquareText,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Target,
  Trash2,
  X,
} from 'lucide-react';
import {
  createSummaryActionItem,
  deleteSummaryActionItem,
  editSummaryActionItem,
  fetchMeetingSummary,
  fetchSummaries,
  generateMeetingSummary,
  purgeMeetingTranscript,
  SummaryApiError,
  updateSummaryActionItem,
  type MeetingActionItem,
  type MeetingSummaryListItem,
  type MeetingSummaryRecord,
  type PublicUser,
} from '../services/apiClient';
import {
  downloadSummaryPdf,
  downloadSummaryTxt,
  formatSummaryModeLabel,
} from '../utils/summaryExport';
import { PollsQaReportSection } from './PollsQaReportSection';

interface SummariesDashboardViewProps {
  user: PublicUser;
  token: string;
  initialMeetingCode?: string | null;
  onOpenAttendance?: (meetingCode: string) => void;
}

function formatDateTime(iso: string | null): string {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '—';
  return dt.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function formatSegmentTimestamp(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  return dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function statusLabelForSummary(item: MeetingSummaryListItem): { text: string; tone: string } {
  if (item.status === 'ready') {
    return { text: 'Completed', tone: 'text-[#0284C7]' };
  }
  if (item.status === 'generating') {
    return { text: 'Generating', tone: 'text-amber-700' };
  }
  if (item.status === 'failed') {
    return { text: 'Failed', tone: 'text-rose-600' };
  }
  if (item.status === 'unavailable') {
    return { text: 'Not Available', tone: 'text-[#334155]' };
  }
  if (item.transcriptSegmentCount > 0) {
    return { text: 'Ready to Generate', tone: 'text-amber-700' };
  }
  return { text: 'Not Available', tone: 'text-[#334155]' };
}

export function SummariesDashboardView({
  user,
  token,
  initialMeetingCode = null,
  onOpenAttendance,
}: SummariesDashboardViewProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [listItems, setListItems] = useState<MeetingSummaryListItem[]>([]);
  const [aiConfigured, setAiConfigured] = useState(false);
  const [configuredModel, setConfiguredModel] = useState('gemini-3.5-flash-lite');
  const [loadingList, setLoadingList] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  const [selectedCode, setSelectedCode] = useState<string | null>(
    initialMeetingCode ? initialMeetingCode.trim().toLowerCase() : null,
  );
  const [detail, setDetail] = useState<MeetingSummaryRecord | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [togglingItemId, setTogglingItemId] = useState<string | null>(null);
  const [showTranscript, setShowTranscript] = useState(false);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [addingActionItem, setAddingActionItem] = useState(false);
  const [newItemDesc, setNewItemDesc] = useState('');
  const [newItemAssignee, setNewItemAssignee] = useState('');
  const [newItemDueDate, setNewItemDueDate] = useState('');
  const [savingNewItem, setSavingNewItem] = useState(false);
  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [editItemDesc, setEditItemDesc] = useState('');
  const [editItemAssignee, setEditItemAssignee] = useState('');
  const [editItemDueDate, setEditItemDueDate] = useState('');
  const [savingEditItem, setSavingEditItem] = useState(false);
  const [confirmPurgeTranscript, setConfirmPurgeTranscript] = useState(false);
  const [purgingTranscript, setPurgingTranscript] = useState(false);

  useEffect(() => {
    if (initialMeetingCode) {
      setSelectedCode(initialMeetingCode.trim().toLowerCase());
    }
  }, [initialMeetingCode]);

  const loadList = useCallback(
    async (query: string, signal?: AbortSignal) => {
      setLoadingList(true);
      setListError(null);
      try {
        const res = await fetchSummaries(token, query, signal);
        if (signal?.aborted) return;
        setListItems(res.summaries);
        setAiConfigured(res.aiProviderConfigured);
        setConfiguredModel(res.configuredModel);
        setSelectedCode((prev) => {
          if (prev && res.summaries.some((s) => s.meetingCode === prev)) {
            return prev;
          }
          if (initialMeetingCode) {
            const cleanInit = initialMeetingCode.trim().toLowerCase();
            if (res.summaries.some((s) => s.meetingCode === cleanInit)) {
              return cleanInit;
            }
          }
          return res.summaries[0]?.meetingCode ?? null;
        });
      } catch (err) {
        if (signal?.aborted) return;
        setListError(err instanceof Error ? err.message : 'Unable to load meeting summaries.');
      } finally {
        if (!signal?.aborted) {
          setLoadingList(false);
        }
      }
    },
    [initialMeetingCode, token],
  );

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void loadList(searchQuery, controller.signal);
    }, 180);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [loadList, searchQuery]);

  const loadDetail = useCallback(
    async (code: string, signal?: AbortSignal) => {
      setLoadingDetail(true);
      setDetailError(null);
      try {
        const res = await fetchMeetingSummary(code, token, signal);
        if (signal?.aborted) return;
        setDetail(res.summary);
      } catch (err) {
        if (signal?.aborted) return;
        setDetail(null);
        setDetailError(err instanceof Error ? err.message : 'Unable to load meeting summary.');
      } finally {
        if (!signal?.aborted) {
          setLoadingDetail(false);
        }
      }
    },
    [token],
  );

  useEffect(() => {
    if (!selectedCode) {
      setDetail(null);
      return;
    }
    const controller = new AbortController();
    void loadDetail(selectedCode, controller.signal);
    return () => controller.abort();
  }, [loadDetail, selectedCode]);

  const syncSummaryState = useCallback((updated: MeetingSummaryRecord) => {
    setDetail(updated);
    setListItems((prev) =>
      prev.map((item) =>
        item.meetingCode === updated.meetingCode
          ? {
              ...item,
              status: updated.status,
              summaryMode: updated.summaryMode,
              modelName: updated.modelName,
              overviewPreview: updated.overview.slice(0, 180),
              actionItemCount: updated.actionItems.length,
              completedActionItemCount: updated.actionItems.filter((a) => a.status === 'completed')
                .length,
              transcriptSegmentCount: updated.transcriptSegmentCount,
              generatedAt: updated.generatedAt,
            }
          : item,
      ),
    );
  }, []);

  useEffect(() => {
    if (!selectedCode || detail?.status !== 'generating') return;
    const timer = window.setTimeout(() => {
      void loadDetail(selectedCode);
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [detail?.status, loadDetail, selectedCode]);

  const handleGenerateSummary = async () => {
    if (!selectedCode) return;
    setGenerating(true);
    setDetailError(null);
    setActionSuccess(null);
    try {
      const res = await generateMeetingSummary(selectedCode, token);
      syncSummaryState(res.summary);
      setActionSuccess(
        res.summary.status === 'ready'
          ? `Summary completed via ${formatSummaryModeLabel(res.summary)}.`
          : 'No transcript segments available yet.',
      );
    } catch (err) {
      if (err instanceof SummaryApiError && err.summary) {
        syncSummaryState(err.summary);
      }
      setDetailError(err instanceof Error ? err.message : 'Unable to generate summary.');
    } finally {
      setGenerating(false);
    }
  };

  const handleToggleActionItem = async (
    itemId: string,
    nextStatus: 'pending' | 'completed',
  ) => {
    if (!selectedCode) return;
    setTogglingItemId(itemId);
    setDetailError(null);
    setActionSuccess(null);
    try {
      const res = await updateSummaryActionItem(selectedCode, itemId, nextStatus, token);
      syncSummaryState(res.summary);
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : 'Unable to update action item.');
    } finally {
      setTogglingItemId(null);
    }
  };

  const handleAddActionItem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCode || newItemDesc.trim().length < 2) return;
    setSavingNewItem(true);
    setDetailError(null);
    setActionSuccess(null);
    try {
      const res = await createSummaryActionItem(
        selectedCode,
        {
          description: newItemDesc.trim(),
          assignedTo: newItemAssignee.trim() || null,
          dueDate: newItemDueDate.trim() || null,
        },
        token,
      );
      syncSummaryState(res.summary);
      setNewItemDesc('');
      setNewItemAssignee('');
      setNewItemDueDate('');
      setAddingActionItem(false);
      setActionSuccess('Action item added.');
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : 'Unable to add action item.');
    } finally {
      setSavingNewItem(false);
    }
  };

  const startEditingItem = (item: MeetingActionItem) => {
    setEditingItemId(item.id);
    setEditItemDesc(item.description);
    setEditItemAssignee(item.assignedTo ?? '');
    setEditItemDueDate(item.dueDate ?? '');
    setDetailError(null);
    setActionSuccess(null);
  };

  const handleSaveEditActionItem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCode || !editingItemId || editItemDesc.trim().length < 2) return;
    setSavingEditItem(true);
    setDetailError(null);
    setActionSuccess(null);
    try {
      const res = await editSummaryActionItem(
        selectedCode,
        editingItemId,
        {
          description: editItemDesc.trim(),
          assignedTo: editItemAssignee.trim() || null,
          dueDate: editItemDueDate.trim() || null,
        },
        token,
      );
      syncSummaryState(res.summary);
      setEditingItemId(null);
      setActionSuccess('Action item updated.');
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : 'Unable to edit action item.');
    } finally {
      setSavingEditItem(false);
    }
  };

  const handleDeleteActionItem = async (itemId: string) => {
    if (!selectedCode) return;
    setTogglingItemId(itemId);
    setDetailError(null);
    setActionSuccess(null);
    try {
      const res = await deleteSummaryActionItem(selectedCode, itemId, token);
      syncSummaryState(res.summary);
      if (editingItemId === itemId) setEditingItemId(null);
      setActionSuccess('Action item removed.');
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : 'Unable to delete action item.');
    } finally {
      setTogglingItemId(null);
    }
  };

  const handlePurgeTranscript = async () => {
    if (!selectedCode) return;
    setPurgingTranscript(true);
    setDetailError(null);
    setActionSuccess(null);
    try {
      const res = await purgeMeetingTranscript(selectedCode, token);
      syncSummaryState(res.summary);
      setConfirmPurgeTranscript(false);
      setShowTranscript(false);
      setActionSuccess('Retained transcript segments cleared.');
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : 'Unable to clear transcript.');
    } finally {
      setPurgingTranscript(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Header Banner */}
      <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-5 sm:p-6 shadow-[0_1px_2px_rgba(15,23,42,0.03)] flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="min-w-0">
          <h2 className="font-display text-xl sm:text-2xl font-bold tracking-tight text-[#0F172A]">
            Meeting Summaries &amp; Key Points
          </h2>
          <p className="mt-1 text-sm text-[#334155]">
            Structured post-meeting and live summaries, tracked action items, and consent-gated transcripts for @{user.username}.
          </p>
          <div className="mt-2 text-xs text-[#334155]">
            {aiConfigured
              ? `Gemini AI summarization configured (${configuredModel}).`
              : 'GEMINI_API_KEY is not configured in the server environment; AI summary generation requires valid provider credentials.'}
          </div>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          <div className="relative flex-1 sm:flex-initial">
            <Search className="w-4 h-4 text-[#334155] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search title or code..."
              aria-label="Search meeting summaries by title or code"
              data-summaries-search-input
              className="w-full sm:w-64 pl-9 pr-3 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-sm text-[#0F172A] placeholder:text-[#334155]/70 focus:outline-none focus:bg-[#FFFFFF] focus:border-[#0284C7]"
            />
          </div>
          <button
            type="button"
            onClick={() => void loadList(searchQuery)}
            disabled={loadingList}
            aria-label="Refresh summaries"
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-xs font-semibold text-[#0F172A] cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingList ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">Refresh</span>
          </button>
        </div>
      </section>

      {listError && (
        <div
          role="alert"
          className="rounded-2xl border border-rose-200 bg-rose-50 px-5 py-3.5 flex items-center gap-2.5 text-sm text-rose-800"
        >
          <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
          <span>{listError}</span>
        </div>
      )}

      {/* Master-Detail Workspace */}
      <div className="grid grid-cols-1 lg:grid-cols-[320px_minmax(0,1fr)] gap-5 items-start">
        {/* Left List */}
        <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
          <div className="px-4 py-3 border-b border-[#E2E8F0] bg-[#F0F9FF] flex items-center justify-between">
            <h3 className="font-display text-sm font-semibold text-[#0F172A] tabular-nums">
              Accessible Meetings ({listItems.length})
            </h3>
          </div>

          <div className="max-h-[640px] overflow-y-auto synora-scroll divide-y divide-[#E2E8F0]">
            {loadingList ? (
              <div className="p-6 text-center text-xs text-[#334155]">Loading meetings…</div>
            ) : listItems.length === 0 ? (
              <div className="p-8 text-center space-y-2">
                <FileText className="w-8 h-8 text-[#0284C7]/60 mx-auto" />
                <div className="text-sm font-semibold text-[#0F172A]">No meetings found</div>
                <p className="text-xs text-[#334155]">
                  {searchQuery.trim()
                    ? 'No accessible meeting matched your search.'
                    : 'Create or join a meeting to capture transcripts and generate summaries.'}
                </p>
              </div>
            ) : (
              listItems.map((item) => {
                const isSelected = item.meetingCode === selectedCode;
                const badge = statusLabelForSummary(item);
                return (
                  <button
                    key={item.meetingCode}
                    type="button"
                    data-summary-list-item={item.meetingCode}
                    onClick={() => {
                      setSelectedCode(item.meetingCode);
                      setShowTranscript(false);
                    }}
                    className={`w-full text-left px-4 py-3.5 transition-colors cursor-pointer ${
                      isSelected ? 'bg-[#F0F9FF]' : 'hover:bg-[#FFFFFF]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="font-semibold text-sm text-[#0F172A] truncate">
                        {item.meetingTitle}
                      </div>
                      <span className="text-[10.5px] uppercase font-semibold text-[#334155] shrink-0">
                        {item.meetingStatus}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2 text-xs">
                      <span className="font-mono text-[#334155]">{item.meetingCode}</span>
                      <span className={`font-semibold ${badge.tone}`}>{badge.text}</span>
                    </div>
                    <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-[#334155] tabular-nums">
                      <span>{item.transcriptSegmentCount} segments</span>
                      <span>
                        {item.completedActionItemCount}/{item.actionItemCount} tasks
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </section>

        {/* Right Detail */}
        <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.03)] min-h-[440px]">
          {!selectedCode ? (
            <div className="p-12 text-center space-y-2">
              <FileText className="w-10 h-10 text-[#0284C7]/50 mx-auto" />
              <h3 className="font-display text-base font-semibold text-[#0F172A]">
                Select a meeting
              </h3>
              <p className="text-sm text-[#334155]">
                Choose a meeting from the list to view or generate its structured summary.
              </p>
            </div>
          ) : loadingDetail ? (
            <div className="p-12 text-center text-sm text-[#334155]">
              Loading summary for <span className="font-mono">{selectedCode}</span>…
            </div>
          ) : detailError && !detail ? (
            <div className="p-8 text-center space-y-3">
              <p className="text-sm text-rose-700">{detailError}</p>
              <button
                type="button"
                onClick={() => void loadDetail(selectedCode)}
                className="px-4 py-2 rounded-xl border border-[#E2E8F0] bg-[#F0F9FF] text-xs font-semibold text-[#0F172A] cursor-pointer"
              >
                Retry
              </button>
            </div>
          ) : detail ? (
            <div className="divide-y divide-[#E2E8F0]">
              {/* Summary Header */}
              <div className="p-5 sm:p-6 bg-gradient-to-r from-[#F0F9FF] to-[#FFFFFF] space-y-4">
                <div className="flex flex-col xl:flex-row xl:items-start justify-between gap-4">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2 text-xs text-[#334155]">
                      <span className="font-mono font-semibold text-[#0284C7] uppercase">
                        {detail.meetingCode}
                      </span>
                      <span>·</span>
                      <span className="capitalize">{detail.meetingStatus}</span>
                      <span>·</span>
                      <span>Host @{detail.hostUsername}</span>
                    </div>
                    <h3 className="mt-1 font-display text-xl font-bold text-[#0F172A]">
                      {detail.meetingTitle}
                    </h3>
                    <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[#334155] tabular-nums">
                      <span className="inline-flex items-center gap-1">
                        <Clock className="w-3.5 h-3.5 text-[#0284C7]" />
                        {detail.generatedAt
                          ? `Generated ${formatDateTime(detail.generatedAt)}`
                          : `Created ${formatDateTime(detail.createdAt)}`}
                      </span>
                      <span>Mode: {formatSummaryModeLabel(detail)}</span>
                      <span>{detail.transcriptSegmentCount} transcript segments</span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      data-dashboard-generate-summary
                      disabled={generating || detail.status === 'generating'}
                      onClick={() => void handleGenerateSummary()}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-50 text-white text-xs font-semibold cursor-pointer transition-colors"
                    >
                      <Sparkles className="w-3.5 h-3.5" />
                      <span>
                        {generating || detail.status === 'generating'
                          ? 'Generating…'
                          : detail.status === 'ready'
                            ? 'Regenerate Summary'
                            : detail.status === 'failed'
                              ? 'Retry Summary'
                              : 'Generate Summary'}
                      </span>
                    </button>
                    <button
                      type="button"
                      data-export-txt-btn
                      onClick={() => downloadSummaryTxt(detail)}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-xs font-semibold text-[#0F172A] cursor-pointer"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Download .txt</span>
                    </button>
                    <button
                      type="button"
                      data-export-pdf-btn
                      onClick={() => downloadSummaryPdf(detail)}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-xs font-semibold text-[#0F172A] cursor-pointer"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Download .pdf</span>
                    </button>
                    {onOpenAttendance && (
                      <button
                        type="button"
                        data-summary-open-attendance
                        onClick={() => onOpenAttendance(detail.meetingCode)}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-xs font-semibold text-[#0F172A] cursor-pointer"
                      >
                        <ClipboardCheck className="w-3.5 h-3.5 text-[#0284C7]" />
                        <span>Attendance</span>
                      </button>
                    )}
                  </div>
                </div>

                {detailError && (
                  <div
                    role="alert"
                    className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-800 flex items-center gap-2"
                  >
                    <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />
                    <span>{detailError}</span>
                  </div>
                )}

                {actionSuccess && (
                  <div
                    role="status"
                    className="rounded-xl border border-[#38BDF8]/55 bg-[#F0F9FF] px-3.5 py-2.5 text-xs text-[#0F172A] flex items-center justify-between gap-2"
                  >
                    <span className="inline-flex items-center gap-2">
                      <CheckCircle2 className="w-4 h-4 shrink-0 text-[#0284C7]" />
                      {actionSuccess}
                    </span>
                    <button
                      type="button"
                      onClick={() => setActionSuccess(null)}
                      aria-label="Dismiss message"
                      className="text-[#334155] hover:text-[#0F172A] cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}

                {detail.transcriptRetentionNote && (
                  <div className="rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-950">
                    {detail.transcriptRetentionNote}
                  </div>
                )}

                {detail.aiFallbackReason && (
                  <div className="rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-950">
                    {detail.aiFallbackReason}
                  </div>
                )}
              </div>

              {/* Body */}
              {detail.status !== 'ready' ? (
                <div className="p-8 text-center space-y-3">
                  <div
                    className={`w-11 h-11 rounded-2xl border flex items-center justify-center mx-auto ${
                      detail.status === 'failed'
                        ? 'bg-rose-50 border-rose-200 text-rose-600'
                        : 'bg-[#F0F9FF] border-[#E2E8F0] text-[#0284C7]'
                    }`}
                  >
                    {detail.status === 'failed' ? (
                      <AlertCircle className="w-5 h-5" />
                    ) : detail.status === 'generating' || generating ? (
                      <RefreshCw className="w-5 h-5 animate-spin" />
                    ) : (
                      <Sparkles className="w-5 h-5" />
                    )}
                  </div>
                  <h4 className="font-display text-base font-semibold text-[#0F172A]">
                    {detail.status === 'generating' || generating
                      ? 'Generating Summary…'
                      : detail.status === 'failed'
                        ? 'Summary Generation Failed'
                        : detail.status === 'unavailable'
                          ? 'Not Available — No Transcript'
                          : detail.transcriptSegmentCount > 0
                            ? 'Ready to Generate'
                            : 'Not Available'}
                  </h4>
                  <p className="text-sm text-[#334155] max-w-lg mx-auto">
                    {detail.errorMessage ||
                      (detail.status === 'generating' || generating
                        ? 'Analyzing the chronological meeting transcript with Gemini AI. This usually takes a few seconds.'
                        : detail.transcriptSegmentCount > 0
                          ? `${detail.transcriptSegmentCount} transcript segment(s) are ready. Click Generate Summary above to create the structured report.`
                          : 'Enable meeting transcription inside the live room and grant participant consent to capture spoken dialogue before generating a summary.')}
                  </p>
                  {detail.status === 'failed' && (
                    <button
                      type="button"
                      disabled={generating}
                      onClick={() => void handleGenerateSummary()}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white text-xs font-semibold cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>Retry Generation</span>
                    </button>
                  )}
                </div>
              ) : (
                <div className="p-5 sm:p-6 space-y-6">
                  {/* 1. Meeting Overview */}
                  <section className="space-y-1.5">
                    <h4 className="font-display text-sm font-semibold text-[#0F172A]">
                      1. Meeting Overview
                    </h4>
                    <p className="text-sm text-[#0F172A] leading-relaxed bg-[#FFFFFF] border border-[#E2E8F0] rounded-xl p-3.5">
                      {detail.overview}
                    </p>
                  </section>

                  {/* 2 & 3. Topics & Important Points */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <section className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] p-4 space-y-2">
                      <h4 className="font-display text-sm font-semibold text-[#0F172A] inline-flex items-center gap-1.5">
                        <MessageSquareText className="w-4 h-4 text-[#0284C7]" />
                        <span>2. Main Topics Discussed</span>
                      </h4>
                      {detail.topicsDiscussed.length === 0 ? (
                        <p className="text-xs text-[#334155]">No topics identified.</p>
                      ) : (
                        <ul className="space-y-1.5 text-sm text-[#0F172A] list-disc pl-5">
                          {detail.topicsDiscussed.map((topic, idx) => (
                            <li key={idx}>{topic}</li>
                          ))}
                        </ul>
                      )}
                    </section>

                    <section className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] p-4 space-y-2">
                      <h4 className="font-display text-sm font-semibold text-[#0F172A] inline-flex items-center gap-1.5">
                        <Target className="w-4 h-4 text-[#0284C7]" />
                        <span>3. Important Points</span>
                      </h4>
                      {detail.importantPoints.length === 0 ? (
                        <p className="text-xs text-[#334155]">No key highlights recorded.</p>
                      ) : (
                        <ul className="space-y-1.5 text-sm text-[#0F172A] list-disc pl-5">
                          {detail.importantPoints.map((pt, idx) => (
                            <li key={idx}>{pt}</li>
                          ))}
                        </ul>
                      )}
                    </section>
                  </div>

                  {/* 4. Decisions Made */}
                  <section className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] p-4 space-y-2">
                    <h4 className="font-display text-sm font-semibold text-[#0F172A]">
                      4. Decisions Made
                    </h4>
                    {detail.decisionsMade.length === 0 ? (
                      <p className="text-xs text-[#334155]">No explicit decisions recorded.</p>
                    ) : (
                      <ul className="space-y-1.5 text-sm text-[#0F172A] list-disc pl-5">
                        {detail.decisionsMade.map((decision, idx) => (
                          <li key={idx}>{decision}</li>
                        ))}
                      </ul>
                    )}
                  </section>

                  {/* 5. Action Items */}
                  <section className="space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h4 className="font-display text-sm font-semibold text-[#0F172A] inline-flex items-center gap-1.5">
                        <ListChecks className="w-4 h-4 text-[#0284C7]" />
                        <span>5. Action Items ({detail.actionItems.length})</span>
                      </h4>
                      <div className="flex items-center gap-3">
                        <span className="text-xs text-[#334155] tabular-nums">
                          {detail.actionItems.filter((a) => a.status === 'completed').length} completed
                        </span>
                        <button
                          type="button"
                          data-add-action-item-toggle
                          onClick={() => {
                            setAddingActionItem((prev) => !prev);
                            setEditingItemId(null);
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[#38BDF8]/55 bg-[#F0F9FF] hover:bg-[#E0F2FE] text-xs font-semibold text-[#0F172A] cursor-pointer"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>Add Task</span>
                        </button>
                      </div>
                    </div>

                    {addingActionItem && (
                      <form
                        onSubmit={(e) => void handleAddActionItem(e)}
                        className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] p-3.5 space-y-2.5"
                      >
                        <input
                          type="text"
                          required
                          minLength={2}
                          maxLength={480}
                          value={newItemDesc}
                          onChange={(e) => setNewItemDesc(e.target.value)}
                          placeholder="Task description..."
                          data-new-action-item-desc
                          className="w-full px-3 py-2 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] text-xs text-[#0F172A] focus:outline-none focus:border-[#0284C7]"
                        />
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <input
                            type="text"
                            maxLength={120}
                            value={newItemAssignee}
                            onChange={(e) => setNewItemAssignee(e.target.value)}
                            placeholder="Assignee (optional)"
                            className="px-3 py-1.5 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] text-xs text-[#0F172A] focus:outline-none focus:border-[#0284C7]"
                          />
                          <input
                            type="text"
                            maxLength={120}
                            value={newItemDueDate}
                            onChange={(e) => setNewItemDueDate(e.target.value)}
                            placeholder="Due date (optional)"
                            className="px-3 py-1.5 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] text-xs text-[#0F172A] focus:outline-none focus:border-[#0284C7]"
                          />
                        </div>
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setAddingActionItem(false)}
                            className="px-3 py-1.5 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] text-xs font-medium text-[#334155] cursor-pointer"
                          >
                            Cancel
                          </button>
                          <button
                            type="submit"
                            disabled={savingNewItem || newItemDesc.trim().length < 2}
                            data-save-new-action-item
                            className="px-3 py-1.5 rounded-lg bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-50 text-white text-xs font-semibold cursor-pointer"
                          >
                            {savingNewItem ? 'Saving…' : 'Save Task'}
                          </button>
                        </div>
                      </form>
                    )}

                    {detail.actionItems.length === 0 ? (
                      <div className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] px-4 py-3 text-xs text-[#334155]">
                        No explicit action items were mentioned in this transcript.
                      </div>
                    ) : (
                      <div className="border border-[#E2E8F0] rounded-xl divide-y divide-[#E2E8F0] overflow-hidden">
                        {detail.actionItems.map((item) => {
                          const completed = item.status === 'completed';
                          const isEditing = editingItemId === item.id;
                          return (
                            <div
                              key={item.id}
                              data-action-item-row={item.id}
                              className="px-4 py-3 bg-[#FFFFFF] hover:bg-[#F0F9FF] transition-colors"
                            >
                              {isEditing ? (
                                <form
                                  onSubmit={(e) => void handleSaveEditActionItem(e)}
                                  className="space-y-2.5"
                                >
                                  <input
                                    type="text"
                                    required
                                    minLength={2}
                                    maxLength={480}
                                    value={editItemDesc}
                                    onChange={(e) => setEditItemDesc(e.target.value)}
                                    data-edit-action-item-desc
                                    className="w-full px-3 py-1.5 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] text-xs text-[#0F172A] focus:outline-none focus:border-[#0284C7]"
                                  />
                                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                    <input
                                      type="text"
                                      maxLength={120}
                                      value={editItemAssignee}
                                      onChange={(e) => setEditItemAssignee(e.target.value)}
                                      placeholder="Assignee (leave blank for Unassigned)"
                                      className="px-3 py-1.5 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] text-xs text-[#0F172A] focus:outline-none focus:border-[#0284C7]"
                                    />
                                    <input
                                      type="text"
                                      maxLength={120}
                                      value={editItemDueDate}
                                      onChange={(e) => setEditItemDueDate(e.target.value)}
                                      placeholder="Due date (leave blank if none)"
                                      className="px-3 py-1.5 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] text-xs text-[#0F172A] focus:outline-none focus:border-[#0284C7]"
                                    />
                                  </div>
                                  <div className="flex items-center justify-end gap-2">
                                    <button
                                      type="button"
                                      onClick={() => setEditingItemId(null)}
                                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] text-xs text-[#334155] cursor-pointer"
                                    >
                                      <X className="w-3 h-3" />
                                      <span>Cancel</span>
                                    </button>
                                    <button
                                      type="submit"
                                      disabled={savingEditItem || editItemDesc.trim().length < 2}
                                      data-save-edit-action-item
                                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-50 text-white text-xs font-semibold cursor-pointer"
                                    >
                                      <Check className="w-3 h-3" />
                                      <span>{savingEditItem ? 'Saving…' : 'Save'}</span>
                                    </button>
                                  </div>
                                </form>
                              ) : (
                                <div className="flex items-start justify-between gap-3">
                                  <button
                                    type="button"
                                    disabled={togglingItemId === item.id}
                                    data-toggle-action-item={item.id}
                                    onClick={() =>
                                      void handleToggleActionItem(
                                        item.id,
                                        completed ? 'pending' : 'completed',
                                      )
                                    }
                                    className="flex items-start gap-3 text-left min-w-0 flex-1 cursor-pointer disabled:opacity-50"
                                  >
                                    {completed ? (
                                      <CheckCircle2 className="w-4 h-4 text-[#0284C7] shrink-0 mt-0.5" />
                                    ) : (
                                      <Circle className="w-4 h-4 text-[#334155] shrink-0 mt-0.5" />
                                    )}
                                    <div className="min-w-0">
                                      <div
                                        className={`text-sm font-medium ${
                                          completed ? 'line-through text-[#334155]' : 'text-[#0F172A]'
                                        }`}
                                      >
                                        {item.description}
                                      </div>
                                      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-[#334155]">
                                        <span>
                                          Assignee:{' '}
                                          <strong className="font-medium text-[#0F172A]">
                                            {item.assignedTo ?? 'Unassigned'}
                                          </strong>
                                        </span>
                                        <span>·</span>
                                        <span>
                                          Due:{' '}
                                          <strong className="font-medium text-[#0F172A]">
                                            {item.dueDate ?? 'No deadline mentioned'}
                                          </strong>
                                        </span>
                                        <span>·</span>
                                        <span className="font-mono text-[11px] text-[#334155]">
                                          {item.meetingCode || detail.meetingCode}
                                        </span>
                                        <span>·</span>
                                        <span className="text-[11px] text-[#334155]">
                                          Added {formatDateTime(item.createdAt)}
                                        </span>
                                      </div>
                                    </div>
                                  </button>
                                  <div className="flex items-center gap-1.5 shrink-0">
                                    <span
                                      className={`text-xs font-semibold capitalize mr-1 ${
                                        completed ? 'text-[#0284C7]' : 'text-amber-700'
                                      }`}
                                    >
                                      {item.status}
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() => startEditingItem(item)}
                                      aria-label="Edit action item"
                                      title="Edit action item"
                                      className="p-1.5 rounded-lg text-[#334155] hover:text-[#0F172A] hover:bg-[#F0F9FF] cursor-pointer"
                                    >
                                      <Pencil className="w-3.5 h-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      disabled={togglingItemId === item.id}
                                      onClick={() => void handleDeleteActionItem(item.id)}
                                      aria-label="Delete action item"
                                      title="Delete action item"
                                      className="p-1.5 rounded-lg text-[#334155] hover:text-rose-700 hover:bg-rose-50 cursor-pointer disabled:opacity-50"
                                    >
                                      <Trash2 className="w-3.5 h-3.5" />
                                    </button>
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>

                  {/* 6. Unresolved Questions & 7. Conclusion */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <section className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] p-4 space-y-2">
                      <h4 className="font-display text-sm font-semibold text-[#0F172A] inline-flex items-center gap-1.5">
                        <HelpCircle className="w-4 h-4 text-[#0284C7]" />
                        <span>6. Unresolved Questions</span>
                      </h4>
                      {detail.unresolvedQuestions.length === 0 ? (
                        <p className="text-xs text-[#334155]">No unresolved questions recorded.</p>
                      ) : (
                        <ul className="space-y-1.5 text-sm text-[#0F172A] list-disc pl-5">
                          {detail.unresolvedQuestions.map((q, idx) => (
                            <li key={idx}>{q}</li>
                          ))}
                        </ul>
                      )}
                    </section>

                    <section className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] p-4 space-y-2">
                      <h4 className="font-display text-sm font-semibold text-[#0F172A]">
                        7. Conclusion
                      </h4>
                      <p className="text-sm text-[#0F172A] leading-relaxed">
                        {detail.conclusion}
                      </p>
                    </section>
                  </div>
                </div>
              )}

              {/* Optional Retained Transcript Viewer */}
              {detail.transcriptSegments.length > 0 && (
                <div className="p-5 sm:p-6 bg-[#FFFFFF] space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h4 className="font-display text-sm font-semibold text-[#0F172A]">
                      Transcript Segments ({detail.transcriptSegments.length})
                    </h4>
                    <div className="flex items-center gap-3">
                      {detail.viewerRole === 'host' && (
                        confirmPurgeTranscript ? (
                          <div className="inline-flex items-center gap-1.5 text-xs">
                            <span className="text-rose-700 font-medium">Delete transcript?</span>
                            <button
                              type="button"
                              disabled={purgingTranscript}
                              onClick={() => void handlePurgeTranscript()}
                              className="px-2 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-semibold cursor-pointer disabled:opacity-50"
                            >
                              {purgingTranscript ? 'Clearing…' : 'Confirm'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmPurgeTranscript(false)}
                              className="px-2 py-1 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] text-[#334155] cursor-pointer"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmPurgeTranscript(true)}
                            data-purge-transcript-btn
                            className="inline-flex items-center gap-1 text-xs font-semibold text-rose-700 hover:text-rose-800 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>Clear Transcript</span>
                          </button>
                        )
                      )}
                      <button
                        type="button"
                        onClick={() => setShowTranscript((prev) => !prev)}
                        className="text-xs font-semibold text-[#0284C7] hover:text-[#0369A1] cursor-pointer"
                      >
                        {showTranscript ? 'Hide Transcript' : 'Show Transcript'}
                      </button>
                    </div>
                  </div>

                  {showTranscript && (
                    <div className="max-h-72 overflow-y-auto synora-scroll space-y-2 border border-[#E2E8F0] rounded-xl bg-[#FFFFFF] p-3">
                      {detail.transcriptSegments.map((seg) => (
                        <div
                          key={seg.segmentId}
                          className="pb-2 border-b last:border-b-0 border-[#E2E8F0] text-xs"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-semibold text-[#0F172A]">
                              {seg.speakerDisplayName}{' '}
                              <span className="font-mono font-normal text-[#334155]">
                                @{seg.speakerUsername}
                              </span>
                            </span>
                            <span className="font-mono text-[#334155] tabular-nums">
                              {formatSegmentTimestamp(seg.timestampIso)}
                            </span>
                          </div>
                          <p className="mt-0.5 text-[#0F172A] leading-relaxed">{seg.text}</p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className="p-5 sm:p-6 border-t border-[#E2E8F0] bg-[#FFFFFF]">
                <PollsQaReportSection token={token} meetingCode={detail.meetingCode} />
              </div>
            </div>
          ) : null}
        </section>
      </div>
    </div>
  );
}
