import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Socket } from 'socket.io-client';
import {
  Activity,
  AlertCircle,
  ArrowUpDown,
  CalendarClock,
  Camera,
  CheckCircle2,
  Clock,
  Download,
  FileText,
  Hand,
  Info,
  LayoutGrid,
  List,
  LogOut,
  MessageSquare,
  Mic,
  RefreshCw,
  Search,
  ShieldCheck,
  Smile,
  UserCheck,
  Users,
  WifiOff,
  X,
} from 'lucide-react';
import {
  formatAttendanceDuration,
  type AttendanceStatus,
} from '../../shared/attendanceTypes';
import {
  downloadMeetingAttendanceCsv,
  fetchAttendanceOverview,
  fetchMeetingAttendanceReport,
  type AttendanceOverviewItem,
  type AttendanceReportResponse,
  type ParticipantAttendanceRecord,
  type PublicUser,
} from '../services/apiClient';
import { PollsQaReportSection } from './PollsQaReportSection';

interface AttendanceAnalyticsViewProps {
  user: PublicUser;
  token: string;
  socket?: Socket | null;
  initialMeetingCode?: string | null;
  /** When set, renders a single-meeting modal overlay inside the Live Lobby */
  liveOverlayMeetingCode?: string | null;
  onCloseLiveOverlay?: () => void;
  onOpenSummary?: (meetingCode: string) => void;
}

type StatusFilter = 'all' | AttendanceStatus;
type SortField = 'joined' | 'duration' | 'name';

const STATUS_FILTER_OPTIONS: Array<{ key: StatusFilter; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'Currently Present', label: 'Present' },
  { key: 'Rejoined', label: 'Rejoined' },
  { key: 'Temporarily Disconnected', label: 'Disconnected' },
  { key: 'Left', label: 'Left' },
  { key: 'Meeting Ended', label: 'Meeting Ended' },
];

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

function formatClock(iso: string | null): string {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '—';
  return dt.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function statusTone(status: AttendanceStatus): string {
  switch (status) {
    case 'Currently Present':
      return 'text-[#0284C7]';
    case 'Rejoined':
      return 'text-[#0369A1]';
    case 'Temporarily Disconnected':
      return 'text-amber-700';
    case 'Left':
      return 'text-[#334155]';
    case 'Meeting Ended':
      return 'text-[#0F172A]';
    default:
      return 'text-[#334155]';
  }
}

function statusIcon(status: AttendanceStatus) {
  switch (status) {
    case 'Currently Present':
    case 'Rejoined':
      return <UserCheck className="w-3.5 h-3.5 shrink-0" />;
    case 'Temporarily Disconnected':
      return <WifiOff className="w-3.5 h-3.5 shrink-0" />;
    case 'Left':
      return <LogOut className="w-3.5 h-3.5 shrink-0" />;
    case 'Meeting Ended':
      return <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />;
    default:
      return <Clock className="w-3.5 h-3.5 shrink-0" />;
  }
}

export function AttendanceAnalyticsView({
  token,
  socket = null,
  initialMeetingCode = null,
  liveOverlayMeetingCode = null,
  onCloseLiveOverlay,
  onOpenSummary,
}: AttendanceAnalyticsViewProps) {
  const isLiveOverlay = Boolean(liveOverlayMeetingCode);
  const fixedCode = liveOverlayMeetingCode
    ? liveOverlayMeetingCode.trim().toLowerCase()
    : null;

  const [overviewSearch, setOverviewSearch] = useState('');
  const [overviewItems, setOverviewItems] = useState<AttendanceOverviewItem[]>([]);
  const [loadingList, setLoadingList] = useState(!isLiveOverlay);
  const [listError, setListError] = useState<string | null>(null);

  const [selectedCode, setSelectedCode] = useState<string | null>(
    fixedCode || (initialMeetingCode ? initialMeetingCode.trim().toLowerCase() : null),
  );
  const [report, setReport] = useState<AttendanceReportResponse | null>(null);
  const [loadingReport, setLoadingReport] = useState(false);
  const [refreshingReport, setRefreshingReport] = useState(false);
  const [reportError, setReportError] = useState<string | null>(null);

  const [participantSearch, setParticipantSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [sortBy, setSortBy] = useState<SortField>('joined');
  const [sortAsc, setSortAsc] = useState(true);
  const [viewMode, setViewMode] = useState<'table' | 'grid'>('table');
  const [expandedUserId, setExpandedUserId] = useState<string | null>(null);
  const [exportingCsv, setExportingCsv] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [liveTickMs, setLiveTickMs] = useState(() => Date.now());

  useEffect(() => {
    if (fixedCode) {
      setSelectedCode(fixedCode);
    } else if (initialMeetingCode) {
      setSelectedCode(initialMeetingCode.trim().toLowerCase());
    }
  }, [fixedCode, initialMeetingCode]);

  const loadOverview = useCallback(
    async (query: string, signal?: AbortSignal) => {
      if (isLiveOverlay) return;
      setLoadingList(true);
      setListError(null);
      try {
        const res = await fetchAttendanceOverview(token, query, signal);
        if (signal?.aborted) return;
        setOverviewItems(res.meetings);
        setSelectedCode((prev) => {
          if (prev && res.meetings.some((m) => m.meetingCode === prev)) return prev;
          return res.meetings[0]?.meetingCode ?? null;
        });
      } catch (err) {
        if (signal?.aborted) return;
        setListError(
          err instanceof Error ? err.message : 'Unable to load meeting attendance list.',
        );
      } finally {
        if (!signal?.aborted) setLoadingList(false);
      }
    },
    [isLiveOverlay, token],
  );

  useEffect(() => {
    if (isLiveOverlay) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void loadOverview(overviewSearch, controller.signal);
    }, overviewSearch ? 180 : 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [isLiveOverlay, loadOverview, overviewSearch]);

  const loadReport = useCallback(
    async (code: string, opts?: { silent?: boolean; signal?: AbortSignal }) => {
      const clean = code.trim().toLowerCase();
      if (!clean) return;
      if (opts?.silent) {
        setRefreshingReport(true);
      } else {
        setLoadingReport(true);
      }
      setReportError(null);
      setExportError(null);
      try {
        const res = await fetchMeetingAttendanceReport(clean, token, opts?.signal);
        if (opts?.signal?.aborted) return;
        setReport(res);
        setLiveTickMs(Date.now());
      } catch (err) {
        if (opts?.signal?.aborted) return;
        setReportError(err instanceof Error ? err.message : 'Unable to load attendance report.');
      } finally {
        if (!opts?.signal?.aborted) {
          setLoadingReport(false);
          setRefreshingReport(false);
        }
      }
    },
    [token],
  );

  useEffect(() => {
    if (!selectedCode) {
      setReport(null);
      return;
    }
    const controller = new AbortController();
    void loadReport(selectedCode, { signal: controller.signal });
    return () => controller.abort();
  }, [selectedCode, loadReport]);

  // Real-time Socket.IO attendance updates + clean live duration ticking
  useEffect(() => {
    if (!socket || !selectedCode) return;

    const handleAttendanceUpdated = (payload: { meetingCode?: string }) => {
      const incoming = payload?.meetingCode?.trim().toLowerCase();
      if (incoming && incoming === selectedCode) {
        void loadReport(selectedCode, { silent: true });
        if (!isLiveOverlay) {
          void loadOverview(overviewSearch);
        }
      }
    };

    socket.on('attendance:updated', handleAttendanceUpdated);
    return () => {
      socket.off('attendance:updated', handleAttendanceUpdated);
    };
  }, [isLiveOverlay, loadOverview, loadReport, overviewSearch, selectedCode, socket]);

  // Periodic live refresh & 1s clock tick while viewing an active meeting
  useEffect(() => {
    if (!report || report.meeting.status !== 'active') return;
    const tickTimer = window.setInterval(() => {
      setLiveTickMs(Date.now());
    }, 1000);
    const pollTimer = window.setInterval(() => {
      if (selectedCode) {
        void loadReport(selectedCode, { silent: true });
      }
    }, 15_000);
    return () => {
      window.clearInterval(tickTimer);
      window.clearInterval(pollTimer);
    };
  }, [loadReport, report, selectedCode]);

  const reportFetchedAtMs = useMemo(() => Date.now(), [report]);

  const getDisplayDurationMs = useCallback(
    (rec: ParticipantAttendanceRecord): number => {
      if (!report || report.meeting.status !== 'active' || !rec.isCurrentlyPresent) {
        return rec.totalAttendedMs;
      }
      const delta = Math.max(0, liveTickMs - reportFetchedAtMs);
      return rec.totalAttendedMs + delta;
    },
    [liveTickMs, report, reportFetchedAtMs],
  );

  const filteredParticipants = useMemo(() => {
    if (!report) return [];
    const q = participantSearch.trim().toLowerCase();
    const list = report.participants.filter((p) => {
      if (statusFilter !== 'all' && p.attendanceStatus !== statusFilter) return false;
      if (q) {
        return (
          p.displayName.toLowerCase().includes(q) ||
          p.username.toLowerCase().includes(q) ||
          p.role.toLowerCase().includes(q)
        );
      }
      return true;
    });

    list.sort((a, b) => {
      let cmp = 0;
      if (sortBy === 'duration') {
        cmp = getDisplayDurationMs(a) - getDisplayDurationMs(b);
      } else if (sortBy === 'name') {
        cmp = a.displayName.localeCompare(b.displayName);
      } else {
        const at = a.firstJoinedAt ? Date.parse(a.firstJoinedAt) : 0;
        const bt = b.firstJoinedAt ? Date.parse(b.firstJoinedAt) : 0;
        cmp = at - bt;
      }
      return sortAsc ? cmp : -cmp;
    });

    return list;
  }, [getDisplayDurationMs, participantSearch, report, sortAsc, sortBy, statusFilter]);

  const handleToggleSort = (field: SortField) => {
    if (sortBy === field) {
      setSortAsc((prev) => !prev);
    } else {
      setSortBy(field);
      setSortAsc(field !== 'duration');
    }
  };

  const handleExportCsv = async () => {
    if (!selectedCode) return;
    setExportingCsv(true);
    setExportError(null);
    try {
      await downloadMeetingAttendanceCsv(selectedCode, token);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Unable to export CSV.');
    } finally {
      setExportingCsv(false);
    }
  };

  const reportContent = (
    <div className="space-y-5">
      {!report && loadingReport ? (
        <div className="p-12 text-center text-sm text-[#334155]">
          Loading attendance &amp; meeting analytics…
        </div>
      ) : reportError && !report ? (
        <div className="p-8 text-center space-y-3">
          <AlertCircle className="w-6 h-6 text-rose-600 mx-auto" />
          <p className="text-sm text-rose-800">{reportError}</p>
          {selectedCode && (
            <button
              type="button"
              onClick={() => void loadReport(selectedCode)}
              className="px-4 py-2 rounded-xl border border-[#E2E8F0] bg-[#F0F9FF] text-xs font-semibold text-[#0F172A] cursor-pointer"
            >
              Retry
            </button>
          )}
        </div>
      ) : !report ? (
        <div className="p-12 text-center space-y-2">
          <Users className="w-8 h-8 text-[#0284C7] mx-auto" />
          <h3 className="font-display text-base font-semibold text-[#0F172A]">
            Select a meeting to inspect attendance
          </h3>
          <p className="text-sm text-[#334155]">
            Choose a meeting from the sidebar list to review attendance records, duration intervals, and participation analytics.
          </p>
        </div>
      ) : (
        <>
          {/* Report Header */}
          <div className="bg-gradient-to-r from-[#F0F9FF] to-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-5 space-y-4">
            <div className="flex flex-col xl:flex-row xl:items-start justify-between gap-4">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2 text-xs text-[#334155]">
                  <span className="font-mono font-semibold text-[#0284C7] uppercase">
                    {report.meeting.meetingCode}
                  </span>
                  <span>·</span>
                  <span className="capitalize font-medium">{report.meeting.status}</span>
                  <span>·</span>
                  <span>Host @{report.meeting.hostUsername}</span>
                  {report.scope === 'self_only' && (
                    <>
                      <span>·</span>
                      <span className="font-medium text-[#0F172A]">Personal Attendance View</span>
                    </>
                  )}
                </div>
                <h3 className="mt-1 font-display text-xl font-bold text-[#0F172A] truncate">
                  {report.meeting.title}
                </h3>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[#334155] tabular-nums">
                  <span className="inline-flex items-center gap-1">
                    <CalendarClock className="w-3.5 h-3.5 text-[#0284C7]" />
                    Started {formatDateTime(report.meeting.startedAt || report.meeting.createdAt)}
                  </span>
                  {report.meeting.endedAt && (
                    <span>Ended {formatDateTime(report.meeting.endedAt)}</span>
                  )}
                  <span className="font-mono">
                    Session duration: {formatAttendanceDuration(report.attendanceSummary.meetingDurationMs)}
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => selectedCode && void loadReport(selectedCode, { silent: true })}
                  disabled={refreshingReport}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-xs font-semibold text-[#0F172A] cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${refreshingReport ? 'animate-spin' : ''}`} />
                  <span>Refresh</span>
                </button>

                {onOpenSummary && !isLiveOverlay && (
                  <button
                    type="button"
                    onClick={() => onOpenSummary(report.meeting.meetingCode)}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-xs font-semibold text-[#0F172A] cursor-pointer"
                  >
                    <FileText className="w-3.5 h-3.5 text-[#0284C7]" />
                    <span>View Summary</span>
                  </button>
                )}

                {report.viewerRole === 'host' && (
                  <button
                    type="button"
                    data-export-attendance-csv
                    disabled={exportingCsv}
                    onClick={() => void handleExportCsv()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-60 text-white text-xs font-semibold cursor-pointer transition-colors"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>{exportingCsv ? 'Exporting…' : 'Export CSV'}</span>
                  </button>
                )}

                {isLiveOverlay && onCloseLiveOverlay && (
                  <button
                    type="button"
                    onClick={onCloseLiveOverlay}
                    aria-label="Close live attendance panel"
                    className="p-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[#334155] cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>
            </div>

            {exportError && (
              <div
                role="alert"
                className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs text-rose-800 flex items-center gap-2"
              >
                <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
                <span>{exportError}</span>
              </div>
            )}

            {/* Explicit Separation Disclaimer */}
            <div
              data-phase8-separation-notice
              className="rounded-xl border border-[#E2E8F0] bg-[#F0F9FF] px-3.5 py-2.5 text-xs text-[#334155] flex items-start gap-2.5"
            >
              <ShieldCheck className="w-4 h-4 text-[#0284C7] shrink-0 mt-0.5" />
              <span>{report.notice}</span>
            </div>
          </div>

          {/* Section 1: Attendance Summary KPIs */}
          <section aria-label="Attendance summary" className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
            <div className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-4">
              <div className="text-xs text-[#334155] font-medium">
                {report.scope === 'host_full' ? 'Invited' : 'Your Invite'}
              </div>
              <div className="mt-1.5 font-display text-2xl font-bold text-[#0F172A] tabular-nums">
                {report.attendanceSummary.invitedCount}
              </div>
            </div>
            <div className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-4">
              <div className="text-xs text-[#334155] font-medium">Unique Joined</div>
              <div
                data-attendance-unique-joined
                className="mt-1.5 font-display text-2xl font-bold text-[#0F172A] tabular-nums"
              >
                {report.attendanceSummary.uniqueJoinedCount}
              </div>
            </div>
            <div className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-4">
              <div className="text-xs text-[#334155] font-medium">Currently Present</div>
              <div
                data-attendance-currently-present
                className="mt-1.5 font-display text-2xl font-bold text-[#0284C7] tabular-nums"
              >
                {report.attendanceSummary.currentlyPresentCount}
              </div>
            </div>
            <div className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-4">
              <div className="text-xs text-[#334155] font-medium">Rejoined Users</div>
              <div className="mt-1.5 font-display text-2xl font-bold text-[#0F172A] tabular-nums">
                {report.attendanceSummary.rejoinedParticipantCount}
              </div>
              <div className="text-[11px] text-[#334155] tabular-nums">
                {report.attendanceSummary.totalRejoinEvents} rejoin events
              </div>
            </div>
            <div className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-4">
              <div className="text-xs text-[#334155] font-medium">Left / Disconnected</div>
              <div className="mt-1.5 font-display text-2xl font-bold text-[#0F172A] tabular-nums">
                {report.attendanceSummary.leftCount + report.attendanceSummary.temporarilyDisconnectedCount}
              </div>
              <div className="text-[11px] text-[#334155] tabular-nums">
                {report.attendanceSummary.leftCount} left · {report.attendanceSummary.temporarilyDisconnectedCount} dropped
              </div>
            </div>
            <div className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-4">
              <div className="text-xs text-[#334155] font-medium">Avg Attendance</div>
              <div className="mt-1.5 font-display text-xl font-bold text-[#0F172A] font-mono tabular-nums">
                {formatAttendanceDuration(report.attendanceSummary.averageAttendanceMs)}
              </div>
            </div>
          </section>

          {/* Section 2: Attendance Roster */}
          <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl overflow-hidden">
            <div className="px-5 py-4 border-b border-[#E2E8F0] flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div>
                <h4 className="font-display text-base font-semibold text-[#0F172A]">
                  1. Attendance Records ({filteredParticipants.length})
                </h4>
                <p className="text-xs text-[#334155] mt-0.5">
                  Non-overlapping session intervals, join/leave timestamps, and reconnect counts.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {report.scope === 'host_full' && (
                  <div className="relative">
                    <Search className="w-3.5 h-3.5 text-[#334155] absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      type="search"
                      value={participantSearch}
                      onChange={(e) => setParticipantSearch(e.target.value)}
                      placeholder="Search participant..."
                      aria-label="Search participant attendance"
                      className="w-44 pl-8 pr-3 py-1.5 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] text-xs text-[#0F172A] placeholder:text-[#334155]/70 focus:outline-none focus:border-[#0284C7]"
                    />
                  </div>
                )}

                <div className="inline-flex items-center border border-[#E2E8F0] rounded-lg bg-[#F0F9FF] p-0.5">
                  <button
                    type="button"
                    onClick={() => setViewMode('table')}
                    aria-label="Table view"
                    className={`p-1.5 rounded-md cursor-pointer ${
                      viewMode === 'table' ? 'bg-[#FFFFFF] text-[#0F172A] shadow-xs' : 'text-[#334155]'
                    }`}
                  >
                    <List className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewMode('grid')}
                    aria-label="Grid view"
                    className={`p-1.5 rounded-md cursor-pointer ${
                      viewMode === 'grid' ? 'bg-[#FFFFFF] text-[#0F172A] shadow-xs' : 'text-[#334155]'
                    }`}
                  >
                    <LayoutGrid className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>

            {report.scope === 'host_full' && (
              <div className="px-5 py-2.5 border-b border-[#E2E8F0] bg-[#FFFFFF] flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1">
                  {STATUS_FILTER_OPTIONS.map((opt) => (
                    <button
                      key={opt.key}
                      type="button"
                      onClick={() => setStatusFilter(opt.key)}
                      className={`px-2.5 py-1 rounded-lg text-xs font-medium cursor-pointer transition-colors ${
                        statusFilter === opt.key
                          ? 'bg-[#0284C7] text-white'
                          : 'text-[#334155] hover:bg-[#F0F9FF]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>

                <div className="flex items-center gap-2 text-xs text-[#334155]">
                  <span>Sort:</span>
                  <button
                    type="button"
                    onClick={() => handleToggleSort('joined')}
                    className={`inline-flex items-center gap-1 cursor-pointer ${
                      sortBy === 'joined' ? 'font-semibold text-[#0F172A]' : ''
                    }`}
                  >
                    <span>Join Time</span>
                    <ArrowUpDown className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => handleToggleSort('duration')}
                    className={`inline-flex items-center gap-1 cursor-pointer ${
                      sortBy === 'duration' ? 'font-semibold text-[#0F172A]' : ''
                    }`}
                  >
                    <span>Duration</span>
                    <ArrowUpDown className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => handleToggleSort('name')}
                    className={`inline-flex items-center gap-1 cursor-pointer ${
                      sortBy === 'name' ? 'font-semibold text-[#0F172A]' : ''
                    }`}
                  >
                    <span>Name</span>
                    <ArrowUpDown className="w-3 h-3" />
                  </button>
                </div>
              </div>
            )}

            {filteredParticipants.length === 0 ? (
              <div className="p-8 text-center text-sm text-[#334155]">
                {report.participants.length === 0
                  ? 'No one has entered the meeting signaling room yet.'
                  : 'No attendance records match your current search or status filter.'}
              </div>
            ) : viewMode === 'table' ? (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-[#E2E8F0] bg-[#F0F9FF] text-[#334155]">
                      <th className="px-5 py-3 font-medium">Participant</th>
                      <th className="px-4 py-3 font-medium">Role</th>
                      <th className="px-4 py-3 font-medium">First Joined</th>
                      <th className="px-4 py-3 font-medium">Last Left</th>
                      <th className="px-4 py-3 font-medium">Duration</th>
                      <th className="px-4 py-3 font-medium">Joins / Rejoins</th>
                      <th className="px-5 py-3 font-medium">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E2E8F0]">
                    {filteredParticipants.map((p) => {
                      const isExpanded = expandedUserId === p.userId;
                      return (
                        <tr
                          key={p.userId}
                          onClick={() =>
                            setExpandedUserId((prev) => (prev === p.userId ? null : p.userId))
                          }
                          className="hover:bg-[#FFFFFF] cursor-pointer transition-colors"
                          data-attendance-row={p.username}
                        >
                          <td className="px-5 py-3.5">
                            <div className="font-semibold text-[#0F172A]">{p.displayName}</div>
                            <div className="font-mono text-[11px] text-[#334155]">@{p.username}</div>
                            {isExpanded && p.intervals.length > 0 && (
                              <div className="mt-2 pt-2 border-t border-[#E2E8F0] space-y-1 text-[11px] text-[#334155] font-mono tabular-nums">
                                {p.intervals.map((iv, idx) => (
                                  <div key={`${p.userId}-iv-${idx}`}>
                                    #{idx + 1}: {formatClock(iv.joinedAt)} →{' '}
                                    {iv.leftAt ? formatClock(iv.leftAt) : 'Active'} (
                                    {formatAttendanceDuration(iv.durationMs)})
                                    {iv.endReason ? ` [${iv.endReason}]` : ''}
                                  </div>
                                ))}
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-3.5 capitalize text-[#334155] font-medium">
                            {p.role}
                          </td>
                          <td className="px-4 py-3.5 font-mono tabular-nums text-[#334155] whitespace-nowrap">
                            {formatClock(p.firstJoinedAt)}
                          </td>
                          <td className="px-4 py-3.5 font-mono tabular-nums text-[#334155] whitespace-nowrap">
                            {p.isCurrentlyPresent ? 'Active now' : formatClock(p.lastLeftAt)}
                          </td>
                          <td className="px-4 py-3.5 font-mono tabular-nums font-semibold text-[#0F172A] whitespace-nowrap">
                            {formatAttendanceDuration(getDisplayDurationMs(p))}
                          </td>
                          <td className="px-4 py-3.5 font-mono tabular-nums text-[#334155] whitespace-nowrap">
                            {p.joinCount} join{p.joinCount === 1 ? '' : 's'} · {p.reconnectCount} rejoin ·{' '}
                            {p.disconnectCount} drop
                          </td>
                          <td className="px-5 py-3.5 whitespace-nowrap">
                            <span
                              className={`inline-flex items-center gap-1.5 font-semibold ${statusTone(
                                p.attendanceStatus,
                              )}`}
                            >
                              {statusIcon(p.attendanceStatus)}
                              <span>{p.attendanceStatus}</span>
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="p-5 grid grid-cols-1 md:grid-cols-2 gap-3.5">
                {filteredParticipants.map((p) => (
                  <div
                    key={p.userId}
                    className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] p-4 space-y-2.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-sm font-semibold text-[#0F172A] truncate">
                          {p.displayName}
                        </div>
                        <div className="font-mono text-xs text-[#334155]">
                          @{p.username} · {p.role}
                        </div>
                      </div>
                      <span
                        className={`inline-flex items-center gap-1 text-xs font-semibold ${statusTone(
                          p.attendanceStatus,
                        )}`}
                      >
                        {statusIcon(p.attendanceStatus)}
                        <span>{p.attendanceStatus}</span>
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-2 text-xs font-mono tabular-nums text-[#334155] pt-1 border-t border-[#E2E8F0]">
                      <div>Joined: {formatClock(p.firstJoinedAt)}</div>
                      <div>
                        Left: {p.isCurrentlyPresent ? 'Active now' : formatClock(p.lastLeftAt)}
                      </div>
                      <div className="font-semibold text-[#0F172A]">
                        Stay: {formatAttendanceDuration(getDisplayDurationMs(p))}
                      </div>
                      <div>
                        {p.joinCount}j / {p.reconnectCount}r / {p.disconnectCount}d
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Section 3: Strictly Separated Voluntary Participation, Visual Availability & Audio Availability */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            {/* Voluntary Participation */}
            <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h4 className="font-display text-sm font-semibold text-[#0F172A]">
                  2. Voluntary Participation
                </h4>
                <Activity className="w-4 h-4 text-[#0284C7]" />
              </div>
              <p className="text-xs text-[#334155]">
                Interaction metadata counts only—message text and audio transcripts are excluded.
              </p>
              <div className="grid grid-cols-2 gap-2.5 text-xs">
                <div className="p-2.5 rounded-xl bg-[#FFFFFF] border border-[#E0F2FE]">
                  <div className="text-[#334155] flex items-center gap-1">
                    <MessageSquare className="w-3.5 h-3.5 text-[#0284C7]" />
                    <span>Chat Metadata</span>
                  </div>
                  <div className="mt-1 font-mono text-lg font-bold text-[#0F172A] tabular-nums">
                    {report.voluntaryParticipation.totalChatMessages}
                  </div>
                </div>
                <div className="p-2.5 rounded-xl bg-[#FFFFFF] border border-[#E0F2FE]">
                  <div className="text-[#334155] flex items-center gap-1">
                    <Smile className="w-3.5 h-3.5 text-[#0284C7]" />
                    <span>Reactions</span>
                  </div>
                  <div className="mt-1 font-mono text-lg font-bold text-[#0F172A] tabular-nums">
                    {report.voluntaryParticipation.totalReactions}
                  </div>
                </div>
                <div className="p-2.5 rounded-xl bg-[#FFFFFF] border border-[#E0F2FE]">
                  <div className="text-[#334155] flex items-center gap-1">
                    <Hand className="w-3.5 h-3.5 text-[#0284C7]" />
                    <span>Hand Raises</span>
                  </div>
                  <div className="mt-1 font-mono text-lg font-bold text-[#0F172A] tabular-nums">
                    {report.voluntaryParticipation.totalHandRaises}
                  </div>
                </div>
                <div className="p-2.5 rounded-xl bg-[#FFFFFF] border border-[#E0F2FE]">
                  <div className="text-[#334155] flex items-center gap-1">
                    <Camera className="w-3.5 h-3.5 text-[#0284C7]" />
                    <span>Cam / Mic Toggles</span>
                  </div>
                  <div className="mt-1 font-mono text-lg font-bold text-[#0F172A] tabular-nums">
                    {report.voluntaryParticipation.totalCameraToggles +
                      report.voluntaryParticipation.totalMicToggles}
                  </div>
                </div>
              </div>
            </section>

            {/* Visual Availability */}
            <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h4 className="font-display text-sm font-semibold text-[#0F172A]">
                  3. Visual Availability
                </h4>
                <Camera className="w-4 h-4 text-[#0284C7]" />
              </div>
              <p className="text-xs text-[#334155]">{report.visualAvailability.note}</p>
              <div className="space-y-2 text-xs font-mono tabular-nums pt-1">
                <div className="flex items-center justify-between py-1.5 border-b border-[#E2E8F0]">
                  <span className="text-[#334155] font-sans">Visual Signal Available</span>
                  <span className="font-semibold text-[#0F172A]">
                    {report.visualAvailability.visualAvailableParticipants}
                  </span>
                </div>
                <div className="flex items-center justify-between py-1.5 border-b border-[#E2E8F0]">
                  <span className="text-[#334155] font-sans">Visual Unavailable / Cam Off</span>
                  <span className="font-semibold text-[#0F172A]">
                    {report.visualAvailability.visualUnavailableParticipants}
                  </span>
                </div>
                <div className="flex items-center justify-between py-1.5 border-b border-[#E2E8F0]">
                  <span className="text-[#334155] font-sans">Opted-Out Participants</span>
                  <span className="font-semibold text-[#0F172A]">
                    {report.visualAvailability.optedOutParticipants}
                  </span>
                </div>
                <div className="flex items-center justify-between py-1.5">
                  <span className="text-[#334155] font-sans">Insufficient Data</span>
                  <span className="font-semibold text-[#0F172A]">
                    {report.visualAvailability.insufficientDataParticipants}
                  </span>
                </div>
              </div>
            </section>

            {/* Audio Availability */}
            <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h4 className="font-display text-sm font-semibold text-[#0F172A]">
                  4. Audio Availability
                </h4>
                <Mic className="w-4 h-4 text-[#0284C7]" />
              </div>
              <p className="text-xs text-[#334155]">{report.audioAvailability.note}</p>
              <div className="space-y-2 text-xs font-mono tabular-nums pt-1">
                <div className="flex items-center justify-between py-1.5 border-b border-[#E2E8F0]">
                  <span className="text-[#334155] font-sans">Speech Signal Available</span>
                  <span className="font-semibold text-[#0F172A]">
                    {report.audioAvailability.speechAvailableParticipants}
                  </span>
                </div>
                <div className="flex items-center justify-between py-1.5 border-b border-[#E2E8F0]">
                  <span className="text-[#334155] font-sans">Speech Observed Participants</span>
                  <span className="font-semibold text-[#0F172A]">
                    {report.audioAvailability.speechObservedParticipants}
                  </span>
                </div>
                <div className="flex items-center justify-between py-1.5 border-b border-[#E2E8F0]">
                  <span className="text-[#334155] font-sans">Total Speech Observations (VAD)</span>
                  <span className="font-semibold text-[#0F172A]">
                    {report.voluntaryParticipation.totalSpeechObservations}
                  </span>
                </div>
                <div className="flex items-center justify-between py-1.5">
                  <span className="text-[#334155] font-sans">Insufficient / Opted Out</span>
                  <span className="font-semibold text-[#0F172A]">
                    {report.audioAvailability.insufficientDataParticipants} /{' '}
                    {report.audioAvailability.optedOutParticipants}
                  </span>
                </div>
              </div>
            </section>
          </div>

          {/* Section 4: Chronological Attendance & Participation Metadata Timeline */}
          <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl overflow-hidden">
            <div className="px-5 py-4 border-b border-[#E2E8F0] flex items-center justify-between gap-3">
              <div>
                <h4 className="font-display text-base font-semibold text-[#0F172A]">
                  Attendance &amp; Participation Timeline ({report.timeline.length})
                </h4>
                <p className="text-xs text-[#334155] mt-0.5">
                  Chronological join, disconnect, rejoin, and non-content participation events.
                </p>
              </div>
              <Info className="w-4 h-4 text-[#334155] shrink-0" />
            </div>

            {report.timeline.length === 0 ? (
              <div className="p-8 text-center text-xs text-[#334155]">
                No attendance or participation metadata events recorded yet.
              </div>
            ) : (
              <div className="max-h-72 overflow-y-auto synora-scroll divide-y divide-[#E2E8F0]">
                {[...report.timeline].reverse().map((ev) => (
                  <div
                    key={ev.eventId}
                    className="px-5 py-2.5 flex items-center justify-between gap-4 text-xs"
                  >
                    <div className="min-w-0 flex items-center gap-2.5">
                      <span className="font-mono tabular-nums text-[#334155] shrink-0">
                        {formatClock(ev.timestamp)}
                      </span>
                      <span className="font-semibold text-[#0F172A] truncate">
                        {ev.displayName}
                      </span>
                      <span className="font-mono text-[11px] text-[#334155] shrink-0">
                        @{ev.username}
                      </span>
                    </div>
                    <span className="text-[#334155] font-medium text-right shrink-0">
                      {ev.label}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Section 5: Live Polls & Q&A Outcome Report */}
          <PollsQaReportSection token={token} meetingCode={report.meeting.meetingCode} />
        </>
      )}
    </div>
  );

  if (isLiveOverlay) {
    return (
      <div
        className="fixed inset-0 z-50 bg-[#0F172A]/35 backdrop-blur-[2px] flex items-center justify-center p-3 sm:p-5"
        role="dialog"
        aria-modal="true"
        aria-label="Live Meeting Attendance and Analytics"
        data-live-attendance-overlay
      >
        <div className="w-full max-w-6xl max-h-[92vh] overflow-y-auto synora-scroll bg-[#FFFFFF] border border-[#E2E8F0] rounded-3xl p-5 sm:p-6 shadow-2xl">
          {reportContent}
        </div>
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
      {/* Left Meeting List */}
      <aside className="lg:col-span-4 bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl overflow-hidden">
        <div className="p-4 border-b border-[#E2E8F0] space-y-3">
          <div>
            <h2 className="font-display text-lg font-bold text-[#0F172A]">
              Attendance &amp; Analytics
            </h2>
            <p className="text-xs text-[#334155] mt-0.5">
              Select a session to inspect attendance intervals and participation metadata.
            </p>
          </div>
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-[#334155] absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              value={overviewSearch}
              onChange={(e) => setOverviewSearch(e.target.value)}
              placeholder="Filter meetings..."
              aria-label="Filter attendance meetings"
              className="w-full pl-8 pr-3 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-xs text-[#0F172A] placeholder:text-[#334155]/70 focus:outline-none focus:border-[#0284C7]"
            />
          </div>
        </div>

        {loadingList ? (
          <div className="p-8 text-center text-xs text-[#334155]">Loading meetings…</div>
        ) : listError ? (
          <div className="p-6 text-center space-y-2">
            <p className="text-xs text-rose-700">{listError}</p>
            <button
              type="button"
              onClick={() => void loadOverview(overviewSearch)}
              className="px-3 py-1.5 rounded-lg border border-[#E2E8F0] bg-[#F0F9FF] text-xs font-semibold text-[#0F172A] cursor-pointer"
            >
              Retry
            </button>
          </div>
        ) : overviewItems.length === 0 ? (
          <div className="p-8 text-center text-xs text-[#334155]">
            No meetings available yet.
          </div>
        ) : (
          <div className="max-h-[68vh] overflow-y-auto synora-scroll divide-y divide-[#E2E8F0]">
            {overviewItems.map((item) => {
              const isSelected = selectedCode === item.meetingCode;
              return (
                <button
                  key={item.meetingCode}
                  type="button"
                  onClick={() => setSelectedCode(item.meetingCode)}
                  data-attendance-meeting-item={item.meetingCode}
                  className={`w-full text-left px-4 py-3.5 transition-colors cursor-pointer ${
                    isSelected ? 'bg-[#F0F9FF]' : 'hover:bg-[#FFFFFF]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 text-[11px] font-mono">
                    <span className="font-semibold text-[#0284C7] uppercase">
                      {item.meetingCode}
                    </span>
                    <span className="capitalize text-[#334155]">{item.status}</span>
                  </div>
                  <div className="mt-1 text-sm font-semibold text-[#0F172A] truncate">
                    {item.title}
                  </div>
                  <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-[#334155] font-mono tabular-nums">
                    <span>
                      {item.viewerRole === 'host'
                        ? `${item.uniqueJoinedCount}/${item.invitedCount} joined`
                        : item.selfAttendedMs !== null
                          ? `Your stay: ${formatAttendanceDuration(item.selfAttendedMs)}`
                          : 'Did not join'}
                    </span>
                    <span>{formatAttendanceDuration(item.meetingDurationMs)}</span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </aside>

      {/* Right Detail Panel */}
      <div className="lg:col-span-8 min-w-0">{reportContent}</div>
    </div>
  );
}
