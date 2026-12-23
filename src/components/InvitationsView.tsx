import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CalendarDays,
  Check,
  CheckCircle2,
  Copy,
  FileSpreadsheet,
  Inbox,
  Lock,
  Mail,
  RotateCw,
  Search,
  Send,
  Settings2,
  Trash2,
  UserPlus,
  Users,
  Video,
  XCircle,
} from 'lucide-react';
import {
  declineMeetingInvitation,
  fetchRemovalStatus,
  fetchTeams,
  inviteUserToMeeting,
  joinMeetingByCode,
  MeetingJoinRestrictedError,
  removePendingMeetingInvitation,
  resendMeetingInvitation,
  type JoinLobbyResponse,
  type MeetingRecord,
  type ParticipantRemovalStatus,
  type PublicUser,
  type TeamRecord,
} from '../services/apiClient';
import { BulkInviteModal } from './BulkInviteModal';
import { HostManagePanel } from './HostManagePanel';
import { TeamManagementPanel } from './TeamManagementPanel';

interface InvitationsViewProps {
  user: PublicUser;
  token: string;
  meetings: MeetingRecord[];
  loading: boolean;
  onMeetingUpdated: (meeting: MeetingRecord) => void;
  onEnterLobby: (lobby: JoinLobbyResponse) => void;
  onRemovalRestricted?: (status: ParticipantRemovalStatus) => void;
  onCreateMeetingClick: () => void;
}

function formatDate(iso: string | null): string {
  if (!iso) return 'Instant / Flexible';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Instant / Flexible';
  return d.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function inviteStatusTone(status: string, ended: boolean): string {
  if (ended) return 'text-[#334155]';
  switch (status) {
    case 'accepted':
      return 'text-[#0284C7]';
    case 'pending':
      return 'text-amber-700';
    case 'expired':
      return 'text-orange-700';
    case 'revoked':
    case 'declined':
    case 'failed':
      return 'text-rose-600';
    default:
      return 'text-[#334155]';
  }
}

export function InvitationsView({
  user,
  token,
  meetings,
  loading,
  onMeetingUpdated,
  onEnterLobby,
  onRemovalRestricted,
  onCreateMeetingClick,
}: InvitationsViewProps) {
  const [tab, setTab] = useState<'received' | 'sent' | 'teams'>('received');
  const [joiningCode, setJoiningCode] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  const [managingCode, setManagingCode] = useState<string | null>(null);
  const [showBulkModal, setShowBulkModal] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [teamFilter, setTeamFilter] = useState<string>('all');
  const [teams, setTeams] = useState<TeamRecord[]>([]);
  const [teamsLoaded, setTeamsLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadTeams = useCallback(async () => {
    try {
      const res = await fetchTeams(token);
      setTeams(res.teams);
    } catch {
      // Non-blocking for Received/Sent tabs
    } finally {
      setTeamsLoaded(true);
    }
  }, [token]);

  useEffect(() => {
    void loadTeams();
  }, [loadTeams]);

  const openHostedMeetings = useMemo(
    () => meetings.filter((m) => m.viewerRole === 'host' && m.status !== 'ended'),
    [meetings],
  );

  const received = useMemo(
    () => meetings.filter((m) => m.viewerRole === 'participant'),
    [meetings],
  );

  const allSentRows = useMemo(() => {
    const rows: Array<{
      meeting: MeetingRecord;
      username: string;
      inviteStatus: 'pending' | 'accepted' | 'declined' | 'expired' | 'revoked' | 'failed';
      invitedAt: string;
      teamName: string | null;
      teamId: string | null;
      source: 'manual' | 'bulk_import' | 'team';
    }> = [];
    for (const m of meetings) {
      if (m.viewerRole !== 'host') continue;
      for (const p of m.invitedParticipants) {
        rows.push({
          meeting: m,
          username: p.username,
          inviteStatus: p.inviteStatus,
          invitedAt: p.invitedAt,
          teamName: p.teamName ?? null,
          teamId: p.teamId ?? null,
          source: p.source ?? 'manual',
        });
      }
    }
    return rows;
  }, [meetings]);

  const statusCounts = useMemo(() => {
    const counts = {
      pending: 0,
      accepted: 0,
      declined: 0,
      expired: 0,
      revoked: 0,
    };
    for (const row of allSentRows) {
      if (row.inviteStatus in counts) {
        counts[row.inviteStatus as keyof typeof counts] += 1;
      }
    }
    return counts;
  }, [allSentRows]);

  const distinctTeamNames = useMemo(() => {
    const names = new Set<string>();
    for (const row of allSentRows) {
      if (row.teamName) names.add(row.teamName);
    }
    return Array.from(names).sort();
  }, [allSentRows]);

  const filteredSent = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allSentRows.filter((row) => {
      if (statusFilter !== 'all' && row.inviteStatus !== statusFilter) return false;
      if (teamFilter !== 'all' && (row.teamName || '') !== teamFilter) return false;
      if (q) {
        const hay = `${row.username} ${row.meeting.title} ${row.meeting.meetingCode} ${row.teamName || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [allSentRows, searchQuery, statusFilter, teamFilter]);

  const filteredReceived = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return received.filter((meeting) => {
      if (statusFilter !== 'all' && meeting.viewerInviteStatus !== statusFilter) return false;
      if (q) {
        const hay = `${meeting.title} ${meeting.meetingCode} ${meeting.hostUsername}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [received, searchQuery, statusFilter]);

  const managedMeeting = managingCode
    ? meetings.find((m) => m.meetingCode === managingCode) ?? null
    : null;

  const handleJoin = async (code: string) => {
    setJoiningCode(code);
    setError(null);
    setNotice(null);
    try {
      const res = await joinMeetingByCode(code, token);
      onEnterLobby(res);
    } catch (err) {
      if (err instanceof MeetingJoinRestrictedError && onRemovalRestricted) {
        onRemovalRestricted(err.removalStatus);
        return;
      }
      setError(err instanceof Error ? err.message : 'Unable to enter meeting');
    } finally {
      setJoiningCode(null);
    }
  };

  const handleDecline = async (code: string) => {
    const key = `decline:${code}`;
    setBusyKey(key);
    setError(null);
    setNotice(null);
    try {
      const res = await declineMeetingInvitation(code, user.username, token);
      onMeetingUpdated(res.meeting);
      setNotice(`Declined invitation for ${res.meeting.title}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to decline invitation');
    } finally {
      setBusyKey(null);
    }
  };

  const handleViewRemoval = async (code: string) => {
    setJoiningCode(code);
    setError(null);
    try {
      const res = await fetchRemovalStatus(code, token);
      onRemovalRestricted?.(res.removalStatus);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load removal status');
    } finally {
      setJoiningCode(null);
    }
  };

  const handleReinvite = async (code: string, username: string) => {
    const key = `${code}:${username}:reinvite`;
    setBusyKey(key);
    setError(null);
    setNotice(null);
    try {
      const res = await inviteUserToMeeting(code, username, token);
      onMeetingUpdated(res.meeting);
      setNotice(`Re-invited @${username} to ${res.meeting.title}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to re-invite participant');
    } finally {
      setBusyKey(null);
    }
  };

  const handleResend = async (code: string, username: string) => {
    const key = `${code}:${username}:resend`;
    setBusyKey(key);
    setError(null);
    setNotice(null);
    try {
      const res = await resendMeetingInvitation(code, username, token);
      onMeetingUpdated(res.meeting);
      setNotice(
        res.emailDeliveryConfigured
          ? `Resent invitation to @${username}.`
          : `Refreshed in-app invitation for @${username}. Outbound email delivery is not configured.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to resend invitation');
    } finally {
      setBusyKey(null);
    }
  };

  const handleRemovePending = async (code: string, username: string) => {
    const key = `${code}:${username}:remove`;
    setBusyKey(key);
    setError(null);
    setNotice(null);
    try {
      const res = await removePendingMeetingInvitation(code, username, token);
      onMeetingUpdated(res.meeting);
      setNotice(`Removed invitation for @${username}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to remove invitation');
    } finally {
      setBusyKey(null);
    }
  };

  const handleCopy = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedCode(code);
      window.setTimeout(() => setCopiedCode(null), 1500);
    } catch {
      // Ignore clipboard error
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <h2 className="font-display text-2xl font-bold tracking-tight text-[#0F172A]">
            Invitations &amp; Teams
          </h2>
          <p className="mt-1 text-sm text-[#334155]">
            Manage incoming invites, import CSV/Excel rosters, organize teams, and track delivery status.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {openHostedMeetings.length > 0 && (
            <button
              type="button"
              onClick={() => setShowBulkModal(true)}
              className="inline-flex items-center gap-2 px-3.5 py-2.5 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] text-white text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer"
            >
              <FileSpreadsheet className="w-4 h-4" />
              <span>Bulk Import CSV / Excel</span>
            </button>
          )}

          <div className="inline-flex items-center p-1 rounded-xl bg-[#F0F9FF] border border-[#E2E8F0]">
            <button
              type="button"
              onClick={() => setTab('received')}
              className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
                tab === 'received'
                  ? 'bg-[#FFFFFF] text-[#0F172A] border border-[#E2E8F0] shadow-xs'
                  : 'text-[#334155] hover:text-[#0F172A]'
              }`}
            >
              <Inbox className="w-3.5 h-3.5" />
              <span>Received ({received.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('sent')}
              className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
                tab === 'sent'
                  ? 'bg-[#FFFFFF] text-[#0F172A] border border-[#E2E8F0] shadow-xs'
                  : 'text-[#334155] hover:text-[#0F172A]'
              }`}
            >
              <Send className="w-3.5 h-3.5" />
              <span>Sent ({allSentRows.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('teams')}
              className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
                tab === 'teams'
                  ? 'bg-[#FFFFFF] text-[#0F172A] border border-[#E2E8F0] shadow-xs'
                  : 'text-[#334155] hover:text-[#0F172A]'
              }`}
            >
              <Users className="w-3.5 h-3.5" />
              <span>Teams ({teams.length})</span>
            </button>
          </div>
        </div>
      </div>

      {/* Status Overview Strip (Sent tab) */}
      {tab === 'sent' && allSentRows.length > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl px-5 py-4">
          <div>
            <div className="text-[11px] text-[#334155]">Pending</div>
            <div className="font-display text-xl font-bold tabular-nums text-amber-700">
              {statusCounts.pending}
            </div>
          </div>
          <div>
            <div className="text-[11px] text-[#334155]">Accepted</div>
            <div className="font-display text-xl font-bold tabular-nums text-[#0284C7]">
              {statusCounts.accepted}
            </div>
          </div>
          <div>
            <div className="text-[11px] text-[#334155]">Declined</div>
            <div className="font-display text-xl font-bold tabular-nums text-rose-600">
              {statusCounts.declined}
            </div>
          </div>
          <div>
            <div className="text-[11px] text-[#334155]">Expired</div>
            <div className="font-display text-xl font-bold tabular-nums text-orange-700">
              {statusCounts.expired}
            </div>
          </div>
          <div>
            <div className="text-[11px] text-[#334155]">Revoked</div>
            <div className="font-display text-xl font-bold tabular-nums text-[#334155]">
              {statusCounts.revoked}
            </div>
          </div>
        </div>
      )}

      {/* Search & Filter Controls */}
      {tab !== 'teams' && (
        <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
          <div className="relative flex-1 min-w-0">
            <Search className="w-4 h-4 text-[#334155] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={
                tab === 'sent'
                  ? 'Filter by @username, meeting title, code, or team...'
                  : 'Filter by meeting title, code, or @host...'
              }
              className="w-full pl-10 pr-3.5 py-2.5 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-xs text-[#0F172A] focus:outline-none focus:border-[#0284C7]"
            />
          </div>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            aria-label="Filter by invitation status"
            className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] px-3 py-2.5 text-xs text-[#0F172A] focus:outline-none focus:border-[#0284C7]"
          >
            <option value="all">All statuses</option>
            <option value="pending">Pending</option>
            <option value="accepted">Accepted</option>
            <option value="declined">Declined</option>
            <option value="expired">Expired</option>
            <option value="revoked">Revoked</option>
          </select>

          {tab === 'sent' && distinctTeamNames.length > 0 && (
            <select
              value={teamFilter}
              onChange={(e) => setTeamFilter(e.target.value)}
              aria-label="Filter by team"
              className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] px-3 py-2.5 text-xs text-[#0F172A] focus:outline-none focus:border-[#0284C7]"
            >
              <option value="all">All teams</option>
              {distinctTeamNames.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          )}
        </div>
      )}

      {notice && (
        <div
          role="status"
          className="p-3.5 rounded-2xl bg-[#F0F9FF] border border-[#38BDF8]/55 flex items-center gap-2.5 text-xs text-[#0F172A]"
        >
          <CheckCircle2 className="w-4 h-4 text-[#0284C7] shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="p-3.5 rounded-2xl bg-rose-50 border border-rose-200 flex items-center gap-2.5 text-xs text-rose-800"
        >
          <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {managedMeeting && managedMeeting.viewerRole === 'host' && (
        <HostManagePanel
          meeting={managedMeeting}
          token={token}
          onMeetingUpdated={onMeetingUpdated}
          onClose={() => setManagingCode(null)}
        />
      )}

      {showBulkModal && (
        <BulkInviteModal
          meetings={meetings}
          initialMeetingCode={managingCode ?? openHostedMeetings[0]?.meetingCode}
          token={token}
          onMeetingUpdated={onMeetingUpdated}
          onClose={() => setShowBulkModal(false)}
        />
      )}

      {tab === 'teams' ? (
        !teamsLoaded ? (
          <div className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-10 text-center text-sm text-[#334155]">
            Loading teams...
          </div>
        ) : (
          <TeamManagementPanel
            teams={teams}
            meetings={meetings}
            token={token}
            currentUsername={user.username}
            onTeamsChange={setTeams}
            onMeetingUpdated={onMeetingUpdated}
          />
        )
      ) : loading ? (
        <div className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-10 text-center text-sm text-[#334155]">
          Loading invitations...
        </div>
      ) : tab === 'received' ? (
        filteredReceived.length === 0 ? (
          <div className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-12 text-center">
            <div className="w-12 h-12 rounded-2xl bg-[#F0F9FF] border border-[#E2E8F0] flex items-center justify-center mx-auto text-[#0284C7]">
              <Mail className="w-5 h-5" />
            </div>
            <h3 className="mt-4 font-display text-base font-semibold text-[#0F172A]">
              {received.length === 0 ? 'No received invitations yet' : 'No matching invitations'}
            </h3>
            <p className="mt-1.5 text-sm text-[#334155] max-w-sm mx-auto">
              {received.length === 0
                ? 'When another host invites your username to a SYNORA meeting, it will appear here in real time.'
                : 'Try adjusting your search query or status filter.'}
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {filteredReceived.map((meeting) => {
              const isEnded = meeting.status === 'ended';
              const isRevoked = meeting.viewerInviteStatus === 'revoked';
              const isExpired = meeting.viewerInviteStatus === 'expired';
              const isDeclined = meeting.viewerInviteStatus === 'declined';
              const isPending = meeting.viewerInviteStatus === 'pending';
              const canJoin = !isEnded && !isRevoked && !isExpired;
              return (
                <article
                  key={meeting.id}
                  className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-5 flex flex-col justify-between gap-4 shadow-[0_1px_2px_rgba(15,23,42,0.03)]"
                >
                  <div className="space-y-3">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <h3 className="font-display text-base font-semibold text-[#0F172A] truncate flex items-center gap-1.5">
                          <span className="truncate">{meeting.title}</span>
                          {meeting.isLocked && !isEnded && (
                            <Lock className="w-3.5 h-3.5 text-amber-600 shrink-0" aria-label="Locked" />
                          )}
                        </h3>
                        <p className="mt-0.5 text-xs text-[#334155]">
                          Hosted by{' '}
                          <span className="font-mono font-medium text-[#0F172A]">
                            @{meeting.hostUsername}
                          </span>
                        </p>
                      </div>
                      <span
                        className={`text-xs font-semibold capitalize shrink-0 ${inviteStatusTone(
                          meeting.viewerInviteStatus,
                          isEnded,
                        )}`}
                      >
                        {isEnded ? 'Ended' : meeting.viewerInviteStatus}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-[#334155] pt-2 border-t border-[#E0F2FE]">
                      <span className="inline-flex items-center gap-1.5">
                        <CalendarDays className="w-3.5 h-3.5 text-[#0284C7]" />
                        <span>{formatDate(meeting.scheduledAt)}</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleCopy(meeting.meetingCode)}
                        className="inline-flex items-center gap-1 font-mono text-[#0F172A] hover:text-[#0284C7] cursor-pointer"
                      >
                        <span>{meeting.meetingCode}</span>
                        {copiedCode === meeting.meetingCode ? (
                          <Check className="w-3 h-3 text-[#0284C7]" />
                        ) : (
                          <Copy className="w-3 h-3 text-[#334155]" />
                        )}
                      </button>
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-1">
                    <span className="text-xs text-[#334155] capitalize">
                      Room: {meeting.status}
                    </span>
                    <div className="flex items-center gap-2">
                      {isPending && !isEnded && (
                        <button
                          type="button"
                          disabled={busyKey === `decline:${meeting.meetingCode}`}
                          onClick={() => void handleDecline(meeting.meetingCode)}
                          className="inline-flex items-center gap-1 px-3 py-2 rounded-xl border border-[#E2E8F0] hover:bg-rose-50 hover:border-rose-200 hover:text-rose-700 text-[#334155] text-xs font-medium cursor-pointer disabled:opacity-50"
                        >
                          <XCircle className="w-3.5 h-3.5" />
                          <span>Decline</span>
                        </button>
                      )}
                      {isRevoked && !isEnded && onRemovalRestricted ? (
                        <button
                          type="button"
                          disabled={joiningCode === meeting.meetingCode}
                          onClick={() => void handleViewRemoval(meeting.meetingCode)}
                          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-800 text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer"
                        >
                          <span>{joiningCode === meeting.meetingCode ? 'Opening...' : 'View Status'}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={!canJoin || joiningCode === meeting.meetingCode}
                          onClick={() => void handleJoin(meeting.meetingCode)}
                          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-50 text-white text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer"
                        >
                          <Video className="w-3.5 h-3.5" />
                          <span>
                            {joiningCode === meeting.meetingCode
                              ? 'Opening...'
                              : isRevoked
                                ? 'Removed'
                                : isExpired
                                  ? 'Expired'
                                  : isEnded
                                    ? 'Ended'
                                    : isDeclined
                                      ? 'Join Anyway'
                                      : 'Enter Lobby'}
                          </span>
                        </button>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )
      ) : filteredSent.length === 0 ? (
        <div className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-12 text-center">
          <div className="w-12 h-12 rounded-2xl bg-[#F0F9FF] border border-[#E2E8F0] flex items-center justify-center mx-auto text-[#0284C7]">
            <Send className="w-5 h-5" />
          </div>
          <h3 className="mt-4 font-display text-base font-semibold text-[#0F172A]">
            {allSentRows.length === 0 ? 'No sent invitations yet' : 'No matching invitations'}
          </h3>
          <p className="mt-1.5 text-sm text-[#334155] max-w-sm mx-auto">
            {allSentRows.length === 0
              ? 'Create a meeting, import a CSV/Excel roster, or invite a team to get started.'
              : 'Try clearing your search or changing the status/team filters.'}
          </p>
          {allSentRows.length === 0 && (
            <button
              type="button"
              onClick={onCreateMeetingClick}
              className="mt-5 inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] text-white text-sm font-semibold transition-colors cursor-pointer"
            >
              Create Meeting
            </button>
          )}
        </div>
      ) : (
        <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-[#E2E8F0] bg-[#F0F9FF] text-xs text-[#334155]">
                  <th className="px-5 py-3 font-medium">Invitee</th>
                  <th className="px-5 py-3 font-medium">Meeting</th>
                  <th className="px-5 py-3 font-medium">Team / Source</th>
                  <th className="px-5 py-3 font-medium">Status</th>
                  <th className="px-5 py-3 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0]">
                {filteredSent.map((row) => {
                  const baseKey = `${row.meeting.meetingCode}:${row.username}`;
                  const isEnded = row.meeting.status === 'ended';
                  const canResend =
                    !isEnded &&
                    (row.inviteStatus === 'pending' ||
                      row.inviteStatus === 'expired' ||
                      row.inviteStatus === 'declined');
                  const canRemove =
                    !isEnded && row.inviteStatus !== 'accepted' && row.inviteStatus !== 'revoked';
                  return (
                    <tr key={baseKey} className="hover:bg-[#FFFFFF] transition-colors">
                      <td className="px-5 py-3.5 font-mono text-xs font-medium text-[#0F172A] whitespace-nowrap">
                        @{row.username}
                      </td>
                      <td className="px-5 py-3.5 text-xs whitespace-nowrap">
                        <div className="font-medium text-[#0F172A]">{row.meeting.title}</div>
                        <div className="font-mono text-[11px] text-[#334155]">
                          {row.meeting.meetingCode}
                        </div>
                      </td>
                      <td className="px-5 py-3.5 text-xs text-[#334155] whitespace-nowrap">
                        {row.teamName
                          ? row.teamName
                          : row.source === 'bulk_import'
                            ? 'Bulk Import'
                            : 'Manual'}
                      </td>
                      <td
                        className={`px-5 py-3.5 text-xs font-semibold capitalize whitespace-nowrap ${inviteStatusTone(
                          row.inviteStatus,
                          isEnded,
                        )}`}
                      >
                        {isEnded ? 'Ended' : row.inviteStatus}
                      </td>
                      <td className="px-5 py-3.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          {canResend && (
                            <button
                              type="button"
                              disabled={busyKey === `${baseKey}:resend`}
                              onClick={() => void handleResend(row.meeting.meetingCode, row.username)}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[#0F172A] text-xs font-medium cursor-pointer disabled:opacity-50"
                            >
                              <RotateCw className="w-3 h-3 text-[#0284C7]" />
                              <span>Resend</span>
                            </button>
                          )}
                          {row.inviteStatus === 'revoked' && !isEnded && (
                            <button
                              type="button"
                              disabled={busyKey === `${baseKey}:reinvite`}
                              onClick={() => void handleReinvite(row.meeting.meetingCode, row.username)}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#38BDF8]/55 bg-[#F0F9FF] hover:bg-[#E0F2FE] text-[#0F172A] text-xs font-medium cursor-pointer disabled:opacity-50"
                            >
                              <UserPlus className="w-3.5 h-3.5" />
                              <span>{busyKey === `${baseKey}:reinvite` ? 'Inviting...' : 'Re-invite'}</span>
                            </button>
                          )}
                          {canRemove && (
                            <button
                              type="button"
                              disabled={busyKey === `${baseKey}:remove`}
                              onClick={() => void handleRemovePending(row.meeting.meetingCode, row.username)}
                              aria-label={`Remove invitation for @${row.username}`}
                              className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg border border-[#E2E8F0] hover:bg-rose-50 hover:border-rose-200 text-[#334155] hover:text-rose-600 text-xs cursor-pointer disabled:opacity-50"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setManagingCode(row.meeting.meetingCode)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#E2E8F0] hover:bg-[#F0F9FF] text-[#0F172A] text-xs font-medium cursor-pointer"
                          >
                            <Settings2 className="w-3.5 h-3.5 text-[#334155]" />
                            <span>Manage</span>
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
