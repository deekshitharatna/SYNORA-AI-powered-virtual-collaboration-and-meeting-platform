import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Socket } from 'socket.io-client';
import {
  AlertCircle,
  ArrowRight,
  CalendarClock,
  CalendarDays,
  Check,
  ClipboardCheck,
  Copy,
  FileSpreadsheet,
  FileText,
  KeyRound,
  Lock,
  Mail,
  Plus,
  Radio,
  Search,
  Settings2,
  ShieldAlert,
  UserPlus,
  Video,
  X,
} from 'lucide-react';
import {
  approveHostRejoinRequest,
  createMeeting,
  fetchHostRejoinRequests,
  fetchRemovalStatus,
  joinMeetingByCode,
  MeetingJoinRestrictedError,
  rejectHostRejoinRequest,
  searchUsersByUsername,
  type JoinLobbyResponse,
  type MeetingRecord,
  type ParticipantRemovalStatus,
  type PublicUser,
  type RejoinRequestRecord,
} from '../services/apiClient';
import { BulkInviteModal } from './BulkInviteModal';
import { HostManagePanel } from './HostManagePanel';
import { PendingRejoinRequestsSection } from './PendingRejoinRequestsSection';
import type { WorkspaceSection } from './Sidebar';

interface MeetingDashboardProps {
  mode?: 'dashboard' | 'meetings';
  user: PublicUser;
  token: string;
  socket?: Socket | null;
  meetings: MeetingRecord[];
  loading: boolean;
  error: string | null;
  showCreateForm: boolean;
  onToggleCreateForm: (open: boolean) => void;
  onMeetingCreated: (meeting: MeetingRecord) => void;
  onMeetingUpdated: (meeting: MeetingRecord) => void;
  onReloadMeetings: () => void;
  onEnterLobby: (lobby: JoinLobbyResponse) => void;
  onRemovalRestricted?: (status: ParticipantRemovalStatus) => void;
  onOpenSummary?: (meetingCode: string) => void;
  onOpenAttendance?: (meetingCode: string) => void;
  onNavigateSection: (section: WorkspaceSection) => void;
}

type FilterTab = 'all' | 'host' | 'participant' | 'active' | 'scheduled' | 'ended';

function formatMeetingTime(meeting: MeetingRecord): string {
  const iso = meeting.scheduledAt || meeting.createdAt;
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

function statusTone(status: MeetingRecord['status']): string {
  if (status === 'active') return 'text-[#0284C7]';
  if (status === 'scheduled') return 'text-[#0F172A]';
  return 'text-[#334155]';
}

export function MeetingDashboard({
  mode = 'dashboard',
  user,
  token,
  socket = null,
  meetings,
  loading,
  error,
  showCreateForm,
  onToggleCreateForm,
  onMeetingCreated,
  onMeetingUpdated,
  onReloadMeetings,
  onEnterLobby,
  onRemovalRestricted,
  onOpenSummary,
  onOpenAttendance,
  onNavigateSection,
}: MeetingDashboardProps) {
  const [filter, setFilter] = useState<FilterTab>('all');
  const [searchTerm, setSearchTerm] = useState('');

  // Join by code state
  const [joinCode, setJoinCode] = useState('');
  const [joinBusy, setJoinBusy] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);

  // Create meeting state
  const [title, setTitle] = useState('');
  const [scheduledAt, setScheduledAt] = useState('');
  const [enableAttention, setEnableAttention] = useState(true);
  const [enableToxicity, setEnableToxicity] = useState(true);
  const [enableChatToxicity, setEnableChatToxicity] = useState(true);
  const [enableSpokenToxicity, setEnableSpokenToxicity] = useState(true);
  const [autoRemovalEnabled, setAutoRemovalEnabled] = useState(true);
  const [moderationThreshold, setModerationThreshold] = useState(3);
  const [autoMute, setAutoMute] = useState(false);
  const [enableTranscription, setEnableTranscription] = useState(false);
  const [retainTranscript, setRetainTranscript] = useState(true);
  const [threshold, setThreshold] = useState(0.45);
  const [inviteSearch, setInviteSearch] = useState('');
  const [inviteCandidates, setInviteCandidates] = useState<
    Array<{ username: string; displayName: string }>
  >([]);
  const [selectedInvitees, setSelectedInvitees] = useState<string[]>([]);
  const [bulkImportedInvitees, setBulkImportedInvitees] = useState<string[]>([]);
  const [showDraftBulkModal, setShowDraftBulkModal] = useState(false);
  const [bulkImportNote, setBulkImportNote] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // Host manage & copy state
  const [managingCode, setManagingCode] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState<string | null>(null);

  // Host persisted pending rejoin requests state
  const [rejoinRequests, setRejoinRequests] = useState<RejoinRequestRecord[]>([]);
  const [loadingRejoinRequests, setLoadingRejoinRequests] = useState(false);
  const [resolvingRejoinRequestId, setResolvingRejoinRequestId] = useState<string | null>(null);
  const [rejoinFeedback, setRejoinFeedback] = useState<string | null>(null);
  const [rejoinError, setRejoinError] = useState<string | null>(null);
  const [liveRejoinAlert, setLiveRejoinAlert] = useState<RejoinRequestRecord | null>(null);

  const loadRejoinRequests = useCallback(async () => {
    if (!token) return;
    setLoadingRejoinRequests(true);
    try {
      const res = await fetchHostRejoinRequests(token, 'pending');
      setRejoinRequests(res.requests);
    } catch {
      // Non-fatal: dashboard continues operating even if background refresh fails
    } finally {
      setLoadingRejoinRequests(false);
    }
  }, [token]);

  useEffect(() => {
    void loadRejoinRequests();
  }, [loadRejoinRequests]);

  useEffect(() => {
    if (!socket) return;

    const handleReentryRequested = (payload: {
      request?: RejoinRequestRecord;
      alreadyPending?: boolean;
    }) => {
      const req = payload?.request;
      if (!req || req.status !== 'pending') return;
      setRejoinRequests((prev) => [
        req,
        ...prev.filter((item) => item.requestId !== req.requestId),
      ]);
      setLiveRejoinAlert(req);
    };

    const handleReentryResolved = (payload: { request?: RejoinRequestRecord }) => {
      const req = payload?.request;
      if (!req) return;
      setRejoinRequests((prev) => prev.filter((item) => item.requestId !== req.requestId));
      setLiveRejoinAlert((prev) => (prev?.requestId === req.requestId ? null : prev));
      onReloadMeetings();
    };

    socket.on('moderation:reentry-requested', handleReentryRequested);
    socket.on('moderation:reentry-resolved', handleReentryResolved);
    return () => {
      socket.off('moderation:reentry-requested', handleReentryRequested);
      socket.off('moderation:reentry-resolved', handleReentryResolved);
    };
  }, [onReloadMeetings, socket]);

  const handleApproveRejoinRequest = useCallback(
    async (requestId: string) => {
      setResolvingRejoinRequestId(requestId);
      setRejoinError(null);
      setRejoinFeedback(null);
      try {
        const res = await approveHostRejoinRequest(requestId, token);
        setRejoinRequests((prev) => prev.filter((item) => item.requestId !== requestId));
        setLiveRejoinAlert((prev) => (prev?.requestId === requestId ? null : prev));
        setRejoinFeedback(
          `Approved rejoin for @${res.request.participantUsername}. They can now re-enter ${res.request.meetingCode}.`,
        );
        onReloadMeetings();
        return true;
      } catch (err) {
        setRejoinError(err instanceof Error ? err.message : 'Unable to approve rejoin request.');
        return false;
      } finally {
        setResolvingRejoinRequestId(null);
      }
    },
    [onReloadMeetings, token],
  );

  const handleRejectRejoinRequest = useCallback(
    async (requestId: string) => {
      setResolvingRejoinRequestId(requestId);
      setRejoinError(null);
      setRejoinFeedback(null);
      try {
        const res = await rejectHostRejoinRequest(requestId, token);
        setRejoinRequests((prev) => prev.filter((item) => item.requestId !== requestId));
        setLiveRejoinAlert((prev) => (prev?.requestId === requestId ? null : prev));
        setRejoinFeedback(
          `Rejected rejoin request from @${res.request.participantUsername}. Access remains restricted.`,
        );
        return true;
      } catch (err) {
        setRejoinError(err instanceof Error ? err.message : 'Unable to reject rejoin request.');
        return false;
      } finally {
        setResolvingRejoinRequestId(null);
      }
    },
    [token],
  );

  useEffect(() => {
    const clean = inviteSearch.trim().toLowerCase().replace(/^@+/, '');
    if (!clean) {
      setInviteCandidates([]);
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const res = await searchUsersByUsername(clean, token);
        if (!cancelled) {
          setInviteCandidates(
            res.users.filter(
              (u) => u.username !== user.username && !selectedInvitees.includes(u.username),
            ),
          );
        }
      } catch {
        if (!cancelled) setInviteCandidates([]);
      }
    }, 250);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [inviteSearch, token, user.username, selectedInvitees]);

  const handleJoinSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const code = joinCode.trim().toLowerCase();
    if (!code) return;
    await handleEnterMeeting(code);
  };

  const handleEnterMeeting = async (code: string) => {
    setJoinBusy(true);
    setJoinError(null);
    try {
      const res = await joinMeetingByCode(code, token);
      onEnterLobby(res);
    } catch (err) {
      if (err instanceof MeetingJoinRestrictedError && onRemovalRestricted) {
        onRemovalRestricted(err.removalStatus);
        return;
      }
      setJoinError(err instanceof Error ? err.message : 'Unable to join meeting');
    } finally {
      setJoinBusy(false);
    }
  };

  const handleViewRemovalStatus = async (code: string) => {
    setJoinBusy(true);
    setJoinError(null);
    try {
      const res = await fetchRemovalStatus(code, token);
      onRemovalRestricted?.(res.removalStatus);
    } catch (err) {
      setJoinError(err instanceof Error ? err.message : 'Unable to load removal status');
    } finally {
      setJoinBusy(false);
    }
  };

  const handleAddInvitee = (uname: string) => {
    const clean = uname.trim().toLowerCase().replace(/^@+/, '');
    if (!clean || clean === user.username || selectedInvitees.includes(clean)) return;
    setSelectedInvitees((prev) => [...prev, clean]);
    setInviteSearch('');
    setInviteCandidates([]);
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreateError(null);
    setCreating(true);
    try {
      const res = await createMeeting(
        {
          title,
          scheduledAt: scheduledAt || undefined,
          settings: {
            enableAttentionAnalytics: enableAttention,
            enableToxicityDetection: enableToxicity,
            enableChatToxicity: enableToxicity && enableChatToxicity,
            enableSpokenToxicity: enableToxicity && enableSpokenToxicity,
            enableMeetingTranscription: enableTranscription,
            retainMeetingTranscript: retainTranscript,
            autoRemovalEnabled: enableToxicity && autoRemovalEnabled,
            moderationViolationThreshold: moderationThreshold,
            autoMuteOnSevereToxicity: autoMute,
            attentionAlertThreshold: threshold,
          },
          invitedUsernames: selectedInvitees,
          bulkImportedUsernames: bulkImportedInvitees,
        },
        token,
      );
      onMeetingCreated(res.meeting);
      setTitle('');
      setScheduledAt('');
      setSelectedInvitees([]);
      setBulkImportedInvitees([]);
      setBulkImportNote(null);
      onToggleCreateForm(false);
      setManagingCode(res.meeting.meetingCode);
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : 'Unable to create meeting');
    } finally {
      setCreating(false);
    }
  };

  const handleCopyCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedCode(code);
      window.setTimeout(() => setCopiedCode(null), 1500);
    } catch {
      // Clipboard API unavailable
    }
  };

  // Real metrics computed strictly from loaded MongoDB meetings
  const stats = useMemo(() => {
    const total = meetings.length;
    const hosted = meetings.filter((m) => m.viewerRole === 'host').length;
    const active = meetings.filter((m) => m.status === 'active').length;
    const scheduled = meetings.filter((m) => m.status === 'scheduled').length;
    const invited = meetings.filter((m) => m.viewerRole === 'participant').length;
    const openInvites = meetings.filter(
      (m) =>
        m.viewerRole === 'participant' &&
        (m.viewerInviteStatus === 'pending' || m.viewerInviteStatus === 'accepted') &&
        m.status !== 'ended',
    );
    return { total, hosted, active, scheduled, invited, openInvites };
  }, [meetings]);

  const filteredMeetings = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return meetings.filter((m) => {
      if (filter === 'host' && m.viewerRole !== 'host') return false;
      if (filter === 'participant' && m.viewerRole !== 'participant') return false;
      if (filter === 'active' && m.status !== 'active') return false;
      if (filter === 'scheduled' && m.status !== 'scheduled') return false;
      if (filter === 'ended' && m.status !== 'ended') return false;
      if (q) {
        return (
          m.title.toLowerCase().includes(q) ||
          m.meetingCode.toLowerCase().includes(q) ||
          m.hostUsername.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [meetings, filter, searchTerm]);

  const visibleMeetings =
    mode === 'dashboard' && filter === 'all' && !searchTerm.trim()
      ? filteredMeetings.slice(0, 8)
      : filteredMeetings;

  const managedMeeting = managingCode
    ? meetings.find((m) => m.meetingCode === managingCode) ?? null
    : null;

  const firstName = user.displayName.trim().split(/\s+/)[0] || user.displayName;

  return (
    <div className="space-y-6">
      {mode === 'dashboard' ? (
        <>
          {/* Premium Welcome Hero with Join-by-Code & New Meeting */}
          <section className="relative overflow-hidden bg-gradient-to-r from-[#E0F2FE] via-[#F0F9FF] to-[#FFFFFF] border border-[#E2E8F0] rounded-3xl p-6 sm:p-7 shadow-[0_2px_10px_rgba(15,23,42,0.04)]">
            <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-5">
              <div className="min-w-0">
                <h2 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-[#0F172A] truncate">
                  Welcome back, {firstName}
                </h2>
                <p className="mt-1.5 text-sm text-[#334155]">
                  Start a new meeting, enter a session code, or jump right back in.
                </p>
              </div>

              <form
                onSubmit={handleJoinSubmit}
                className="flex flex-col sm:flex-row sm:items-center gap-2.5 w-full xl:w-auto shrink-0"
              >
                <div className="relative flex-1 sm:flex-initial">
                  <KeyRound className="w-4 h-4 text-[#334155] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={joinCode}
                    onChange={(e) => {
                      setJoinCode(e.target.value);
                      setJoinError(null);
                    }}
                    placeholder="Code (syn-xxx-xxxx)"
                    aria-label="Meeting code"
                    className="w-full sm:w-56 pl-10 pr-3 py-2.5 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-sm font-mono text-[#0F172A] placeholder:text-[#334155]/70 focus:outline-none focus:ring-2 focus:ring-[#0284C7]/20 focus:border-[#0284C7]"
                  />
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="submit"
                    disabled={joinBusy || !joinCode.trim()}
                    className="flex-1 sm:flex-initial px-4 py-2.5 rounded-xl border border-transparent bg-[#0F172A] hover:bg-[#1E293B] disabled:bg-[#E0F2FE] disabled:text-[#334155] disabled:border-[#E2E8F0] disabled:cursor-not-allowed text-white text-sm font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {joinBusy ? 'Verifying...' : 'Join Meeting'}
                  </button>
                  <button
                    type="button"
                    onClick={() => onToggleCreateForm(!showCreateForm)}
                    className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] text-white text-sm font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer shadow-[0_2px_8px_rgba(2,132,199,0.25)]"
                  >
                    <Plus className="w-4 h-4" />
                    <span>New Meeting</span>
                  </button>
                </div>
              </form>
            </div>

            {joinError && (
              <div
                role="alert"
                className="mt-4 p-3 rounded-xl bg-rose-50 border border-rose-200 flex items-center gap-2 text-xs text-rose-800"
              >
                <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
                <span>{joinError}</span>
              </div>
            )}
          </section>

          {/* 4-Column Real Meeting Statistics */}
          <section
            aria-label="Meeting summary"
            className="grid grid-cols-2 lg:grid-cols-4 gap-3.5 sm:gap-4"
          >
            <div className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-4 sm:p-5 shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
              <div className="flex items-center justify-between gap-2 text-xs font-medium text-[#334155]">
                <span>Total Meetings</span>
                <CalendarDays className="w-4 h-4 text-[#0284C7] shrink-0" />
              </div>
              <div
                data-kpi-total
                className="mt-2 font-display text-2xl sm:text-3xl font-bold text-[#0F172A] tabular-nums"
              >
                {loading ? '—' : stats.total}
              </div>
              <div className="mt-1 text-xs text-[#334155] tabular-nums">
                {loading ? 'Loading...' : `${stats.hosted} hosted by you`}
              </div>
            </div>

            <div className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-4 sm:p-5 shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
              <div className="flex items-center justify-between gap-2 text-xs font-medium text-[#334155]">
                <span>Active Now</span>
                <Radio className="w-4 h-4 text-[#0284C7] shrink-0" />
              </div>
              <div
                data-kpi-active
                className="mt-2 font-display text-2xl sm:text-3xl font-bold text-[#0284C7] tabular-nums"
              >
                {loading ? '—' : stats.active}
              </div>
              <div className="mt-1 text-xs text-[#334155]">Open live rooms</div>
            </div>

            <div className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-4 sm:p-5 shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
              <div className="flex items-center justify-between gap-2 text-xs font-medium text-[#334155]">
                <span>Scheduled</span>
                <CalendarClock className="w-4 h-4 text-[#334155] shrink-0" />
              </div>
              <div
                data-kpi-scheduled
                className="mt-2 font-display text-2xl sm:text-3xl font-bold text-[#0F172A] tabular-nums"
              >
                {loading ? '—' : stats.scheduled}
              </div>
              <div className="mt-1 text-xs text-[#334155]">Ready for lobby entry</div>
            </div>

            <button
              type="button"
              onClick={() => onNavigateSection('invitations')}
              className="text-left bg-[#FFFFFF] border border-[#E2E8F0] hover:border-[#38BDF8]/55 hover:bg-[#FFFFFF] rounded-2xl p-4 sm:p-5 shadow-[0_1px_2px_rgba(15,23,42,0.03)] transition-colors cursor-pointer"
            >
              <div className="flex items-center justify-between gap-2 text-xs font-medium text-[#334155]">
                <span>Invitations</span>
                <Mail className="w-4 h-4 text-[#0284C7] shrink-0" />
              </div>
              <div
                data-kpi-invited
                className="mt-2 font-display text-2xl sm:text-3xl font-bold text-[#0F172A] tabular-nums"
              >
                {loading ? '—' : stats.invited}
              </div>
              <div className="mt-1 text-xs text-[#334155] tabular-nums">
                {loading
                  ? 'Loading...'
                  : stats.openInvites.length > 0
                    ? `${stats.openInvites.length} open to join`
                    : 'No pending invites'}
              </div>
            </button>
          </section>
        </>
      ) : (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h2 className="font-display text-2xl font-bold tracking-tight text-[#0F172A]">
              Meetings
            </h2>
            <p className="mt-1 text-sm text-[#334155]">
              Create, filter, manage, and launch all of your hosted and invited sessions.
            </p>
          </div>
          <form onSubmit={handleJoinSubmit} className="flex items-center gap-2">
            <div className="relative">
              <KeyRound className="w-4 h-4 text-[#334155] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={joinCode}
                onChange={(e) => {
                  setJoinCode(e.target.value);
                  setJoinError(null);
                }}
                placeholder="Code (syn-xxx-xxxx)"
                aria-label="Meeting code"
                className="w-48 sm:w-52 pl-9 pr-3 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-xs font-mono text-[#0F172A] placeholder:text-[#334155]/70 focus:outline-none focus:border-[#0284C7]"
              />
            </div>
            <button
              type="submit"
              disabled={joinBusy || !joinCode.trim()}
              className="px-3.5 py-2 rounded-xl bg-[#0F172A] hover:bg-[#1E293B] disabled:opacity-45 text-white text-xs font-semibold whitespace-nowrap cursor-pointer"
            >
              Join
            </button>
          </form>
        </div>
      )}

      {mode === 'meetings' && joinError && (
        <div
          role="alert"
          className="p-3 rounded-xl bg-rose-50 border border-rose-200 flex items-center gap-2 text-xs text-rose-800"
        >
          <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
          <span>{joinError}</span>
        </div>
      )}

      {/* Create Hosted Meeting Form */}
      {showCreateForm && (
        <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl overflow-hidden shadow-[0_4px_18px_rgba(15,23,42,0.06)]">
          <div className="px-6 py-4 border-b border-[#E2E8F0] bg-gradient-to-r from-[#F0F9FF] to-[#FFFFFF] flex items-center justify-between gap-4">
            <h3 className="font-display text-base font-semibold text-[#0F172A]">
              Create Hosted Meeting
            </h3>
            <button
              type="button"
              onClick={() => onToggleCreateForm(false)}
              className="p-1.5 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[#334155] hover:text-[#0F172A] transition-colors cursor-pointer"
              aria-label="Close create meeting form"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <form onSubmit={handleCreateSubmit} className="p-6 space-y-5">
            {createError && (
              <div
                role="alert"
                className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 flex items-start gap-2 text-sm text-rose-800"
              >
                <AlertCircle className="w-4 h-4 mt-0.5 text-rose-600 shrink-0" />
                <span>{createError}</span>
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-sm font-medium text-[#0F172A] mb-1.5">
                  Meeting Title
                </label>
                <input
                  type="text"
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="e.g. Weekly Product Review"
                  className="w-full px-3.5 py-2.5 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-sm text-[#0F172A] placeholder:text-[#334155]/70 focus:outline-none focus:bg-[#FFFFFF] focus:ring-2 focus:ring-[#0284C7]/20 focus:border-[#0284C7]"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-[#0F172A] mb-1.5">
                  Scheduled Date &amp; Time (Optional)
                </label>
                <input
                  type="datetime-local"
                  value={scheduledAt}
                  onChange={(e) => setScheduledAt(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-sm text-[#0F172A] focus:outline-none focus:bg-[#FFFFFF] focus:ring-2 focus:ring-[#0284C7]/20 focus:border-[#0284C7]"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 pt-4 border-t border-[#E2E8F0]">
              <div className="space-y-2.5">
                <div className="text-xs font-medium text-[#334155]">
                  Meeting AI &amp; Safety Settings
                </div>
                <label className="flex items-center gap-2.5 text-sm text-[#0F172A] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={enableAttention}
                    onChange={(e) => setEnableAttention(e.target.checked)}
                    className="accent-[#0284C7]"
                  />
                  <span>Enable Face Visibility &amp; Attention Checks</span>
                </label>
                <label className="flex items-center gap-2.5 text-sm text-[#0F172A] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={enableToxicity}
                    onChange={(e) => setEnableToxicity(e.target.checked)}
                    className="accent-[#0284C7]"
                  />
                  <span>Enable Toxicity Detection</span>
                </label>
                <label
                  className={`flex items-center gap-2.5 text-sm pl-5 ${
                    enableToxicity ? 'text-[#0F172A] cursor-pointer' : 'text-[#334155] opacity-60'
                  }`}
                >
                  <input
                    type="checkbox"
                    disabled={!enableToxicity}
                    checked={enableChatToxicity}
                    onChange={(e) => setEnableChatToxicity(e.target.checked)}
                    data-create-chat-toxicity-toggle
                    className="accent-[#0284C7]"
                  />
                  <span>Enable chat toxicity analysis</span>
                </label>
                <label
                  className={`flex items-center gap-2.5 text-sm pl-5 ${
                    enableToxicity ? 'text-[#0F172A] cursor-pointer' : 'text-[#334155] opacity-60'
                  }`}
                >
                  <input
                    type="checkbox"
                    disabled={!enableToxicity}
                    checked={enableSpokenToxicity}
                    onChange={(e) => setEnableSpokenToxicity(e.target.checked)}
                    data-create-spoken-toxicity-toggle
                    className="accent-[#0284C7]"
                  />
                  <span>Enable spoken toxicity analysis (requires participant consent)</span>
                </label>
                <label
                  className={`flex items-center gap-2.5 text-sm pl-5 ${
                    enableToxicity ? 'text-[#0F172A] cursor-pointer' : 'text-[#334155] opacity-60'
                  }`}
                >
                  <input
                    type="checkbox"
                    disabled={!enableToxicity}
                    checked={autoRemovalEnabled}
                    onChange={(e) => setAutoRemovalEnabled(e.target.checked)}
                    data-create-auto-removal-toggle
                    className="accent-[#0284C7]"
                  />
                  <span>Auto-remove repeat offenders (participants only)</span>
                </label>
                {enableToxicity && autoRemovalEnabled && (
                  <div className="pl-5 flex items-center gap-2 text-xs text-[#334155]">
                    <span>Remove after</span>
                    <select
                      aria-label="Automatic removal violation threshold"
                      value={moderationThreshold}
                      onChange={(e) => setModerationThreshold(Number(e.target.value))}
                      className="rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] px-2 py-1 text-[#0F172A]"
                    >
                      {[2, 3, 4, 5, 6].map((n) => (
                        <option key={n} value={n}>
                          {n} confirmed flags
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                <label className="flex items-center gap-2.5 text-sm text-[#0F172A] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoMute}
                    onChange={(e) => setAutoMute(e.target.checked)}
                    className="accent-[#0284C7]"
                  />
                  <span>Auto-mute on severe toxicity</span>
                </label>
                <div className="pt-2 border-t border-[#E2E8F0] space-y-2">
                  <label className="flex items-center gap-2.5 text-sm text-[#0F172A] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={enableTranscription}
                      onChange={(e) => setEnableTranscription(e.target.checked)}
                      data-create-transcription-toggle
                      className="accent-[#0284C7]"
                    />
                    <span>Enable Meeting Transcription &amp; AI Summary (consent-gated)</span>
                  </label>
                  <label
                    className={`flex items-center gap-2.5 text-sm pl-5 ${
                      enableTranscription
                        ? 'text-[#0F172A] cursor-pointer'
                        : 'text-[#334155] opacity-60'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={retainTranscript}
                      onChange={(e) => setRetainTranscript(e.target.checked)}
                      data-create-retain-transcript-toggle
                      className="accent-[#0284C7]"
                    />
                    <span>Retain transcript text for post-meeting summary review</span>
                  </label>
                </div>
                <div className="pt-1">
                  <div className="flex items-center justify-between text-xs text-[#334155] mb-1">
                    <span>Attention Alert Threshold</span>
                    <span className="font-mono tabular-nums font-medium text-[#0F172A]">
                      {threshold.toFixed(2)}
                    </span>
                  </div>
                  <input
                    type="range"
                    min="0.1"
                    max="0.9"
                    step="0.05"
                    value={threshold}
                    onChange={(e) => setThreshold(Number(e.target.value))}
                    className="w-full accent-[#0284C7]"
                  />
                </div>
              </div>

              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs font-medium text-[#334155]">
                    Invite Registered Users by Username
                  </div>
                  <button
                    type="button"
                    data-create-import-csv-btn
                    onClick={() => setShowDraftBulkModal(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#38BDF8]/55 bg-[#F0F9FF] hover:bg-[#E0F2FE] text-[#0F172A] text-xs font-semibold whitespace-nowrap cursor-pointer transition-colors"
                  >
                    <FileSpreadsheet className="w-3.5 h-3.5 text-[#0284C7]" />
                    <span>Import CSV / Excel</span>
                  </button>
                </div>
                <div className="flex gap-2">
                  <div className="relative flex-1 min-w-0">
                    <Search className="w-4 h-4 text-[#334155] absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      value={inviteSearch}
                      onChange={(e) => setInviteSearch(e.target.value)}
                      placeholder="Type registered @username..."
                      className="w-full pl-9 pr-3 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-sm font-mono text-[#0F172A] placeholder:text-[#334155]/70 focus:outline-none focus:bg-[#FFFFFF] focus:ring-2 focus:ring-[#0284C7]/20 focus:border-[#0284C7]"
                    />
                  </div>
                  <button
                    type="button"
                    disabled={inviteSearch.trim().length < 3}
                    onClick={() => handleAddInvitee(inviteSearch)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-[#E2E8F0] bg-[#F0F9FF] hover:bg-[#E0F2FE]/70 disabled:opacity-50 text-sm font-medium text-[#0F172A] whitespace-nowrap cursor-pointer transition-colors"
                  >
                    <UserPlus className="w-4 h-4" />
                    <span>Add</span>
                  </button>
                </div>

                {bulkImportNote && (
                  <div
                    role="status"
                    className="px-3 py-2 rounded-xl border border-[#38BDF8]/55 bg-[#F0F9FF] text-xs text-[#0F172A]"
                  >
                    {bulkImportNote}
                  </div>
                )}

                {inviteCandidates.length > 0 && (
                  <div className="border border-[#E2E8F0] rounded-xl divide-y divide-[#E2E8F0] overflow-hidden">
                    {inviteCandidates.map((u) => (
                      <button
                        key={u.username}
                        type="button"
                        onClick={() => handleAddInvitee(u.username)}
                        className="w-full px-3 py-2 text-left text-xs hover:bg-[#F0F9FF] flex items-center justify-between cursor-pointer transition-colors"
                      >
                        <span className="font-mono font-medium text-[#0F172A]">@{u.username}</span>
                        <span className="text-[#334155]">{u.displayName}</span>
                      </button>
                    ))}
                  </div>
                )}

                {selectedInvitees.length > 0 && (
                  <div className="border border-[#E2E8F0] rounded-xl divide-y divide-[#E2E8F0] overflow-hidden">
                    {selectedInvitees.map((uname) => (
                      <div
                        key={uname}
                        className="px-3 py-2 flex items-center justify-between text-xs bg-[#FFFFFF]"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="font-mono font-medium text-[#0F172A] truncate">
                            @{uname}
                          </span>
                          {bulkImportedInvitees.includes(uname) && (
                            <span className="text-[11px] text-[#0284C7]">Imported</span>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedInvitees((prev) => prev.filter((item) => item !== uname));
                            setBulkImportedInvitees((prev) => prev.filter((item) => item !== uname));
                          }}
                          className="text-rose-600 hover:underline font-medium cursor-pointer"
                        >
                          Remove
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {showDraftBulkModal && (
              <BulkInviteModal
                mode="draft"
                meetings={meetings}
                draftExistingUsernames={selectedInvitees}
                token={token}
                onDraftSelected={(usernames) => {
                  const uniqueNew = usernames.filter((u) => !selectedInvitees.includes(u));
                  if (uniqueNew.length > 0) {
                    setSelectedInvitees((prev) => Array.from(new Set([...prev, ...uniqueNew])));
                    setBulkImportedInvitees((prev) => Array.from(new Set([...prev, ...uniqueNew])));
                    setBulkImportNote(
                      `Added ${uniqueNew.length} validated participant${uniqueNew.length === 1 ? '' : 's'} from spreadsheet. Invitations will be saved and sent when you click Create Meeting.`,
                    );
                  } else {
                    setBulkImportNote('All selected participants were already in the invite list.');
                  }
                }}
                onClose={() => setShowDraftBulkModal(false)}
              />
            )}

            <div className="pt-2 flex items-center gap-3">
              <button
                type="submit"
                disabled={creating}
                className="px-5 py-2.5 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-60 text-white text-sm font-semibold transition-colors whitespace-nowrap cursor-pointer"
              >
                {creating ? 'Creating Meeting...' : 'Create Meeting'}
              </button>
              <button
                type="button"
                onClick={() => onToggleCreateForm(false)}
                className="px-4 py-2.5 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-sm font-medium text-[#334155] whitespace-nowrap cursor-pointer transition-colors"
              >
                Cancel
              </button>
            </div>
          </form>
        </section>
      )}

      {/* Host Management Panel */}
      {managedMeeting && managedMeeting.viewerRole === 'host' && (
        <HostManagePanel
          meeting={managedMeeting}
          token={token}
          rejoinRequests={rejoinRequests.filter(
            (r) => r.meetingCode === managedMeeting.meetingCode,
          )}
          resolvingRejoinRequestId={resolvingRejoinRequestId}
          onApproveRejoinRequest={handleApproveRejoinRequest}
          onRejectRejoinRequest={handleRejectRejoinRequest}
          onMeetingUpdated={onMeetingUpdated}
          onClose={() => setManagingCode(null)}
        />
      )}

      {/* Real-time Host Rejoin Alert Banner */}
      {liveRejoinAlert && (
        <div
          role="status"
          data-dashboard-rejoin-alert={liveRejoinAlert.requestId}
          className="rounded-2xl border border-amber-200 bg-amber-50 px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-950 shadow-xs"
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <ShieldAlert className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
            <div className="min-w-0 space-y-0.5">
              <div className="font-semibold">
                New Rejoin Request: {liveRejoinAlert.participantDisplayName} (@
                {liveRejoinAlert.participantUsername})
              </div>
              <div className="text-amber-900">
                Meeting: <strong>{liveRejoinAlert.meetingTitle}</strong> (
                <span className="font-mono">{liveRejoinAlert.meetingCode}</span>)
                {liveRejoinAlert.message ? ` — “${liveRejoinAlert.message}”` : ''}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={resolvingRejoinRequestId === liveRejoinAlert.requestId}
              onClick={() => void handleApproveRejoinRequest(liveRejoinAlert.requestId)}
              className="px-3 py-1.5 rounded-lg bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-50 text-white font-semibold cursor-pointer"
            >
              Approve Rejoin
            </button>
            <button
              type="button"
              disabled={resolvingRejoinRequestId === liveRejoinAlert.requestId}
              onClick={() => void handleRejectRejoinRequest(liveRejoinAlert.requestId)}
              className="px-3 py-1.5 rounded-lg border border-rose-200 bg-white hover:bg-rose-50 disabled:opacity-50 text-rose-800 font-semibold cursor-pointer"
            >
              Reject
            </button>
            <button
              type="button"
              onClick={() => setLiveRejoinAlert(null)}
              aria-label="Dismiss rejoin alert"
              className="p-1 rounded-lg hover:bg-black/5 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Host Pending Rejoin Requests Section (persisted in MongoDB) */}
      {(stats.hosted > 0 || rejoinRequests.length > 0) && (
        <PendingRejoinRequestsSection
          requests={rejoinRequests}
          loading={loadingRejoinRequests}
          resolvingRequestId={resolvingRejoinRequestId}
          feedback={rejoinFeedback}
          error={rejoinError}
          onApprove={handleApproveRejoinRequest}
          onReject={handleRejectRejoinRequest}
        />
      )}

      {/* Open Invitations quick strip on Dashboard (only when real open invites exist) */}
      {mode === 'dashboard' && stats.openInvites.length > 0 && (
        <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-5 shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
          <div className="flex items-center justify-between gap-3 mb-3.5">
            <div className="flex items-center gap-2">
              <Mail className="w-4 h-4 text-[#0284C7]" />
              <h3 className="font-display text-sm font-semibold text-[#0F172A]">
                Open Invitations ({stats.openInvites.length})
              </h3>
            </div>
            <button
              type="button"
              onClick={() => onNavigateSection('invitations')}
              className="inline-flex items-center gap-1 text-xs font-semibold text-[#0284C7] hover:text-[#0369A1] cursor-pointer"
            >
              <span>View all</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {stats.openInvites.slice(0, 2).map((inv) => (
              <div
                key={inv.id}
                className="px-4 py-3 rounded-xl bg-[#FFFFFF] border border-[#E0F2FE] flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="text-sm font-semibold text-[#0F172A] truncate">{inv.title}</div>
                  <div className="text-xs text-[#334155] truncate">
                    Host: <span className="font-mono">@{inv.hostUsername}</span> ·{' '}
                    <span className="font-mono">{inv.meetingCode}</span>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={joinBusy}
                  onClick={() => void handleEnterMeeting(inv.meetingCode)}
                  className="px-3 py-1.5 rounded-lg bg-[#0284C7] hover:bg-[#0369A1] text-white text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Enter Lobby
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Meetings List */}
      <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
        <div className="px-5 sm:px-6 py-4 border-b border-[#E2E8F0] flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div>
            <h3 className="font-display text-base font-semibold text-[#0F172A] tabular-nums">
              {mode === 'dashboard' ? 'Your Meetings' : 'All Meetings'} ({filteredMeetings.length})
            </h3>
            <p className="text-xs text-[#334155] mt-0.5">
              Sessions hosted by @{user.username} or shared with your account.
            </p>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
            {meetings.length > 0 && (
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-[#334155] absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="search"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  placeholder="Filter meetings..."
                  aria-label="Filter meetings by title, code, or host"
                  className="w-full sm:w-44 pl-8 pr-3 py-1.5 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] text-xs text-[#0F172A] placeholder:text-[#334155]/70 focus:outline-none focus:bg-[#FFFFFF] focus:border-[#0284C7]"
                />
              </div>
            )}

            <div className="flex flex-wrap items-center gap-1 p-1 bg-[#F0F9FF] border border-[#E2E8F0] rounded-xl">
              {(
                [
                  ['all', 'All'],
                  ['host', 'Hosted'],
                  ['participant', 'Invited'],
                  ['active', 'Active'],
                  ['scheduled', 'Scheduled'],
                  ...(mode === 'meetings' ? ([['ended', 'Ended']] as const) : []),
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setFilter(id)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap cursor-pointer ${
                    filter === id
                      ? 'bg-[#FFFFFF] text-[#0F172A] shadow-xs border border-[#E2E8F0]'
                      : 'text-[#334155] hover:text-[#0F172A]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {error ? (
          <div className="p-8 text-center space-y-3">
            <p className="text-sm text-rose-700">{error}</p>
            <button
              type="button"
              onClick={onReloadMeetings}
              className="px-4 py-2 rounded-xl border border-[#E2E8F0] bg-[#F0F9FF] hover:bg-[#E0F2FE]/70 text-xs font-semibold text-[#0F172A] cursor-pointer"
            >
              Retry
            </button>
          </div>
        ) : loading ? (
          <div className="p-10 text-center text-sm text-[#334155]">Loading meetings...</div>
        ) : visibleMeetings.length === 0 ? (
          <div className="p-12 text-center">
            <div className="w-12 h-12 rounded-2xl bg-[#F0F9FF] border border-[#E2E8F0] flex items-center justify-center mx-auto text-[#0284C7]">
              <Video className="w-5 h-5" />
            </div>
            <h4 className="mt-4 font-display text-base font-semibold text-[#0F172A]">
              {meetings.length === 0 ? 'No meetings yet' : 'No meetings match this filter'}
            </h4>
            <p className="mt-1.5 text-sm text-[#334155] max-w-sm mx-auto">
              {meetings.length === 0
                ? 'Create your first invite-only meeting or enter a code to join a session.'
                : 'Try clearing your search term or switching back to All meetings.'}
            </p>
            <div className="mt-5">
              {meetings.length === 0 ? (
                <button
                  type="button"
                  onClick={() => onToggleCreateForm(true)}
                  className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] text-white text-sm font-semibold cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  <span>Create Meeting</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setFilter('all');
                    setSearchTerm('');
                  }}
                  className="px-4 py-2 rounded-xl border border-[#E2E8F0] bg-[#F0F9FF] hover:bg-[#E0F2FE]/70 text-xs font-semibold text-[#0F172A] cursor-pointer"
                >
                  Reset Filters
                </button>
              )}
            </div>
          </div>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-[#E2E8F0] bg-[#F0F9FF] text-xs text-[#334155]">
                    <th className="px-5 sm:px-6 py-3 font-medium">Meeting</th>
                    <th className="px-4 py-3 font-medium">Code</th>
                    <th className="px-4 py-3 font-medium hidden md:table-cell">Date</th>
                    <th className="px-4 py-3 font-medium">Role</th>
                    <th className="px-4 py-3 font-medium">Status</th>
                    <th className="px-4 py-3 font-medium hidden sm:table-cell">Invitees</th>
                    <th className="px-5 sm:px-6 py-3 font-medium text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E2E8F0]">
                  {visibleMeetings.map((m) => {
                    const isEnded = m.status === 'ended';
                    const isRevoked =
                      m.viewerRole === 'participant' && m.viewerInviteStatus === 'revoked';
                    const canEnter = !isEnded && !isRevoked;
                    return (
                      <tr key={m.id} className="hover:bg-[#FFFFFF] transition-colors">
                        <td className="px-5 sm:px-6 py-4">
                          <div className="font-semibold text-[#0F172A] flex items-center gap-1.5">
                            <span>{m.title}</span>
                            {m.isLocked && !isEnded && (
                              <Lock
                                className="w-3.5 h-3.5 text-amber-600 shrink-0"
                                aria-label="Meeting locked"
                              />
                            )}
                          </div>
                          <div className="mt-0.5 text-xs text-[#334155] font-mono">
                            Host: @{m.hostUsername}
                          </div>
                        </td>
                        <td className="px-4 py-4 whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => void handleCopyCode(m.meetingCode)}
                            title="Copy meeting code"
                            className="inline-flex items-center gap-1.5 font-mono text-xs text-[#0F172A] hover:text-[#0284C7] cursor-pointer"
                          >
                            <span>{m.meetingCode}</span>
                            {copiedCode === m.meetingCode ? (
                              <Check className="w-3.5 h-3.5 text-[#0284C7]" />
                            ) : (
                              <Copy className="w-3.5 h-3.5 text-[#334155]" />
                            )}
                          </button>
                        </td>
                        <td className="px-4 py-4 text-xs text-[#334155] whitespace-nowrap hidden md:table-cell tabular-nums">
                          {formatMeetingTime(m)}
                        </td>
                        <td className="px-4 py-4 text-xs font-medium whitespace-nowrap">
                          <span
                            className={
                              m.viewerRole === 'host'
                                ? 'text-[#0284C7] font-semibold'
                                : 'text-[#334155] capitalize'
                            }
                          >
                            {m.viewerRole === 'host'
                              ? 'Host'
                              : `Participant (${m.viewerInviteStatus})`}
                          </span>
                        </td>
                        <td className="px-4 py-4 text-xs font-semibold capitalize whitespace-nowrap">
                          <span className={statusTone(m.status)}>{m.status}</span>
                        </td>
                        <td className="px-4 py-4 font-mono text-xs tabular-nums text-[#0F172A] hidden sm:table-cell">
                          {m.invitedParticipants.length}
                        </td>
                        <td className="px-5 sm:px-6 py-4 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-2">
                            {onOpenSummary && (isEnded || m.settings.enableMeetingTranscription) && (
                              <button
                                type="button"
                                onClick={() => onOpenSummary(m.meetingCode)}
                                data-dashboard-summary={m.meetingCode}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-xs font-medium text-[#0F172A] cursor-pointer transition-colors"
                              >
                                <FileText className="w-3.5 h-3.5 text-[#0284C7]" />
                                <span>Summary</span>
                              </button>
                            )}
                            {onOpenAttendance && (m.status === 'active' || isEnded) && !isRevoked && (
                              <button
                                type="button"
                                onClick={() => onOpenAttendance(m.meetingCode)}
                                data-dashboard-attendance={m.meetingCode}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-xs font-medium text-[#0F172A] cursor-pointer transition-colors"
                              >
                                <ClipboardCheck className="w-3.5 h-3.5 text-[#0284C7]" />
                                <span>Attendance</span>
                              </button>
                            )}
                            {m.viewerRole === 'host' && (
                              <button
                                type="button"
                                onClick={() =>
                                  setManagingCode(
                                    managingCode === m.meetingCode ? null : m.meetingCode,
                                  )
                                }
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-xs font-medium text-[#0F172A] cursor-pointer transition-colors"
                              >
                                <Settings2 className="w-3.5 h-3.5 text-[#334155]" />
                                <span>Manage</span>
                              </button>
                            )}
                            {isRevoked && !isEnded && onRemovalRestricted ? (
                              <button
                                type="button"
                                data-dashboard-view-removal={m.meetingCode}
                                disabled={joinBusy}
                                onClick={() => void handleViewRemovalStatus(m.meetingCode)}
                                className="px-3.5 py-1.5 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-800 text-xs font-semibold cursor-pointer transition-colors"
                              >
                                View Status
                              </button>
                            ) : (
                              <button
                                type="button"
                                disabled={!canEnter || joinBusy}
                                onClick={() => void handleEnterMeeting(m.meetingCode)}
                                className="px-3.5 py-1.5 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-45 text-white text-xs font-semibold cursor-pointer transition-colors"
                              >
                                {isEnded ? 'Ended' : isRevoked ? 'Removed' : 'Enter Lobby'}
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {mode === 'dashboard' && filteredMeetings.length > visibleMeetings.length && (
              <div className="px-6 py-3.5 border-t border-[#E2E8F0] bg-[#FFFFFF] flex justify-center">
                <button
                  type="button"
                  onClick={() => onNavigateSection('meetings')}
                  className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#0284C7] hover:text-[#0369A1] cursor-pointer"
                >
                  <span>View all {filteredMeetings.length} meetings</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
