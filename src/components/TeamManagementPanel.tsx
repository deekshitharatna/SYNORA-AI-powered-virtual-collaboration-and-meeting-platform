import { useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Plus,
  Search,
  Send,
  Trash2,
  UserMinus,
  UserPlus,
  Users,
} from 'lucide-react';
import {
  addTeamMember,
  createTeam,
  deleteTeam,
  inviteTeamToMeeting,
  removeTeamMember,
  searchUsersByUsername,
  type MeetingRecord,
  type TeamRecord,
} from '../services/apiClient';

interface TeamManagementPanelProps {
  teams: TeamRecord[];
  meetings: MeetingRecord[];
  token: string;
  currentUsername: string;
  onTeamsChange: (teams: TeamRecord[]) => void;
  onMeetingUpdated: (meeting: MeetingRecord) => void;
}

export function TeamManagementPanel({
  teams,
  meetings,
  token,
  currentUsername,
  onTeamsChange,
  onMeetingUpdated,
}: TeamManagementPanelProps) {
  const openHostedMeetings = useMemo(
    () => meetings.filter((m) => m.viewerRole === 'host' && m.status !== 'ended'),
    [meetings],
  );

  const [selectedTeamId, setSelectedTeamId] = useState<string>(teams[0]?.id ?? '');
  const [targetMeetingCode, setTargetMeetingCode] = useState<string>(
    openHostedMeetings[0]?.meetingCode ?? '',
  );
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDept, setNewDept] = useState('');
  const [newDesc, setNewDesc] = useState('');

  const [memberQuery, setMemberQuery] = useState('');
  const [searchResults, setSearchResults] = useState<Array<{ username: string; displayName: string }>>([]);
  const [searching, setSearching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  const activeTeam =
    teams.find((t) => t.id === selectedTeamId) ?? teams[0] ?? null;

  const effectiveMeetingCode =
    targetMeetingCode && openHostedMeetings.some((m) => m.meetingCode === targetMeetingCode)
      ? targetMeetingCode
      : openHostedMeetings[0]?.meetingCode ?? '';

  const handleCreateTeam = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newName.trim().length < 2) {
      setFeedback({ tone: 'err', text: 'Team name must be at least 2 characters.' });
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      const res = await createTeam(
        {
          name: newName.trim(),
          department: newDept.trim(),
          description: newDesc.trim(),
        },
        token,
      );
      onTeamsChange([res.team, ...teams]);
      setSelectedTeamId(res.team.id);
      setNewName('');
      setNewDept('');
      setNewDesc('');
      setCreating(false);
      setFeedback({ tone: 'ok', text: `Created team "${res.team.name}".` });
    } catch (err) {
      setFeedback({ tone: 'err', text: err instanceof Error ? err.message : 'Unable to create team.' });
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteTeam = async (team: TeamRecord) => {
    setBusy(true);
    setFeedback(null);
    try {
      await deleteTeam(team.id, token);
      const next = teams.filter((t) => t.id !== team.id);
      onTeamsChange(next);
      setSelectedTeamId(next[0]?.id ?? '');
      setFeedback({ tone: 'ok', text: `Deleted team "${team.name}".` });
    } catch (err) {
      setFeedback({ tone: 'err', text: err instanceof Error ? err.message : 'Unable to delete team.' });
    } finally {
      setBusy(false);
    }
  };

  const handleMemberSearch = async (value: string) => {
    setMemberQuery(value);
    const clean = value.trim().toLowerCase().replace(/^@+/, '');
    if (clean.length < 2) {
      setSearchResults([]);
      return;
    }
    setSearching(true);
    try {
      const res = await searchUsersByUsername(clean, token);
      setSearchResults(res.users);
    } catch {
      setSearchResults([]);
    } finally {
      setSearching(false);
    }
  };

  const handleAddMember = async (identifier: string) => {
    if (!activeTeam) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await addTeamMember(activeTeam.id, { identifier }, token);
      onTeamsChange(teams.map((t) => (t.id === res.team.id ? res.team : t)));
      setMemberQuery('');
      setSearchResults([]);
      setFeedback({
        tone: 'ok',
        text: `Added @${res.added[0]?.username ?? identifier} to ${res.team.name}.`,
      });
    } catch (err) {
      setFeedback({ tone: 'err', text: err instanceof Error ? err.message : 'Unable to add member.' });
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveMember = async (username: string) => {
    if (!activeTeam) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await removeTeamMember(activeTeam.id, username, token);
      onTeamsChange(teams.map((t) => (t.id === res.team.id ? res.team : t)));
      setFeedback({ tone: 'ok', text: `Removed @${username} from ${res.team.name}.` });
    } catch (err) {
      setFeedback({ tone: 'err', text: err instanceof Error ? err.message : 'Unable to remove member.' });
    } finally {
      setBusy(false);
    }
  };

  const handleInviteTeam = async () => {
    if (!activeTeam || !effectiveMeetingCode) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await inviteTeamToMeeting(effectiveMeetingCode, activeTeam.id, token);
      onMeetingUpdated(res.meeting);
      setFeedback({
        tone: 'ok',
        text: `${activeTeam.name}: ${res.summary.invited + res.summary.reinvited} invited, ${res.summary.alreadyInvited} already invited, ${res.summary.skipped} skipped.`,
      });
    } catch (err) {
      setFeedback({ tone: 'err', text: err instanceof Error ? err.message : 'Unable to invite team.' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      {feedback && (
        <div
          role={feedback.tone === 'err' ? 'alert' : 'status'}
          className={`px-4 py-3 rounded-xl border text-xs flex items-center gap-2 ${
            feedback.tone === 'ok'
              ? 'bg-[#F0F9FF] border-[#38BDF8]/55 text-[#0F172A]'
              : 'bg-rose-50 border-rose-200 text-rose-800'
          }`}
        >
          {feedback.tone === 'ok' ? (
            <CheckCircle2 className="w-4 h-4 text-[#0284C7] shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
          )}
          <span>{feedback.text}</span>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* Team List */}
        <section className="lg:col-span-4 bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl overflow-hidden flex flex-col">
          <div className="px-4 py-3.5 border-b border-[#E2E8F0] flex items-center justify-between gap-2 bg-[#F0F9FF]">
            <h3 className="font-display text-sm font-semibold text-[#0F172A] tabular-nums">
              Teams ({teams.length})
            </h3>
            <button
              type="button"
              onClick={() => setCreating((v) => !v)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[#0284C7] hover:bg-[#0369A1] text-white text-xs font-semibold cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>New Team</span>
            </button>
          </div>

          {creating && (
            <form onSubmit={handleCreateTeam} className="p-4 border-b border-[#E2E8F0] bg-[#FFFFFF] space-y-2.5">
              <input
                type="text"
                required
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="Team name (e.g. Core Engineering)"
                className="w-full px-3 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-xs text-[#0F172A] focus:outline-none focus:border-[#0284C7]"
              />
              <input
                type="text"
                value={newDept}
                onChange={(e) => setNewDept(e.target.value)}
                placeholder="Department (optional)"
                className="w-full px-3 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-xs text-[#0F172A] focus:outline-none focus:border-[#0284C7]"
              />
              <input
                type="text"
                value={newDesc}
                onChange={(e) => setNewDesc(e.target.value)}
                placeholder="Short description (optional)"
                className="w-full px-3 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-xs text-[#0F172A] focus:outline-none focus:border-[#0284C7]"
              />
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setCreating(false)}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium text-[#334155] hover:text-[#0F172A] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="px-3 py-1.5 rounded-lg bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-50 text-white text-xs font-semibold cursor-pointer"
                >
                  Create
                </button>
              </div>
            </form>
          )}

          {teams.length === 0 ? (
            <div className="p-8 text-center text-xs text-[#334155]">
              <Users className="w-6 h-6 text-[#0284C7] mx-auto mb-2" />
              Create a team or department to organize registered members and invite them together.
            </div>
          ) : (
            <div className="divide-y divide-[#E2E8F0]">
              {teams.map((team) => {
                const isActive = activeTeam?.id === team.id;
                return (
                  <button
                    key={team.id}
                    type="button"
                    onClick={() => setSelectedTeamId(team.id)}
                    className={`w-full text-left px-4 py-3.5 transition-colors cursor-pointer ${
                      isActive ? 'bg-[#F0F9FF]' : 'hover:bg-[#FFFFFF]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-display text-sm font-semibold text-[#0F172A] truncate">
                        {team.name}
                      </span>
                      <span className="font-mono text-xs tabular-nums text-[#334155] shrink-0">
                        {team.memberCount}
                      </span>
                    </div>
                    <div className="mt-0.5 text-[11px] text-[#334155] truncate">
                      {team.department || 'General'} · {team.viewerRole}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* Active Team Detail */}
        <section className="lg:col-span-8 bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl overflow-hidden">
          {!activeTeam ? (
            <div className="p-12 text-center text-sm text-[#334155]">
              Select a team to view members, manage access, or invite the group to a meeting.
            </div>
          ) : (
            <div className="divide-y divide-[#E2E8F0]">
              <div className="p-5 flex flex-col sm:flex-row sm:items-start justify-between gap-4">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-[#0284C7]">
                    {activeTeam.department || 'Department'}
                  </div>
                  <h3 className="font-display text-lg font-bold text-[#0F172A] truncate">
                    {activeTeam.name}
                  </h3>
                  {activeTeam.description && (
                    <p className="mt-1 text-xs text-[#334155]">{activeTeam.description}</p>
                  )}
                </div>

                {activeTeam.viewerRole === 'owner' && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleDeleteTeam(activeTeam)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-medium cursor-pointer shrink-0 disabled:opacity-50"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Delete Team</span>
                  </button>
                )}
              </div>

              {/* Invite Entire Team */}
              <div className="p-5 bg-[#F0F9FF] flex flex-col sm:flex-row sm:items-center gap-3">
                <span className="text-xs font-medium text-[#334155] whitespace-nowrap">
                  Invite team to:
                </span>
                <select
                  value={effectiveMeetingCode}
                  onChange={(e) => setTargetMeetingCode(e.target.value)}
                  disabled={openHostedMeetings.length === 0}
                  aria-label="Target meeting for team invitation"
                  className="flex-1 min-w-0 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] px-3 py-2 text-xs text-[#0F172A] focus:outline-none focus:border-[#0284C7]"
                >
                  {openHostedMeetings.length === 0 ? (
                    <option value="">No open hosted meetings</option>
                  ) : (
                    openHostedMeetings.map((m) => (
                      <option key={m.meetingCode} value={m.meetingCode}>
                        {m.title} ({m.meetingCode})
                      </option>
                    ))
                  )}
                </select>
                <button
                  type="button"
                  disabled={busy || !effectiveMeetingCode || activeTeam.memberCount === 0}
                  onClick={() => void handleInviteTeam()}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-50 text-white text-xs font-semibold whitespace-nowrap cursor-pointer"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>Invite Team</span>
                </button>
              </div>

              {/* Add Member (Owner / Admin) */}
              {activeTeam.canManage && (
                <div className="p-5 space-y-2.5">
                  <div className="flex gap-2">
                    <div className="relative flex-1 min-w-0">
                      <Search className="w-4 h-4 text-[#334155] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        type="text"
                        value={memberQuery}
                        onChange={(e) => void handleMemberSearch(e.target.value)}
                        placeholder="Add registered @username or email..."
                        className="w-full pl-9 pr-3 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-xs font-mono text-[#0F172A] placeholder:font-sans focus:outline-none focus:border-[#0284C7]"
                      />
                    </div>
                    <button
                      type="button"
                      disabled={busy || memberQuery.trim().length < 3}
                      onClick={() => void handleAddMember(memberQuery.trim())}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#0F172A] hover:bg-[#1E293B] disabled:opacity-50 text-white text-xs font-semibold cursor-pointer whitespace-nowrap"
                    >
                      <UserPlus className="w-3.5 h-3.5" />
                      <span>Add</span>
                    </button>
                  </div>
                  {searching && <div className="text-[11px] text-[#334155]">Searching accounts...</div>}
                  {searchResults.length > 0 && (
                    <div className="border border-[#E2E8F0] rounded-xl divide-y divide-[#E2E8F0] overflow-hidden">
                      {searchResults.map((u) => (
                        <div
                          key={u.username}
                          className="px-3 py-2 flex items-center justify-between text-xs hover:bg-[#FFFFFF]"
                        >
                          <div className="min-w-0 truncate">
                            <span className="font-mono font-medium text-[#0F172A]">@{u.username}</span>
                            <span className="text-[#334155]"> · {u.displayName}</span>
                          </div>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleAddMember(u.username)}
                            className="text-[#0284C7] hover:text-[#0369A1] font-semibold cursor-pointer ml-2"
                          >
                            Add
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Members Table */}
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="bg-[#F0F9FF] border-b border-[#E2E8F0] text-[#334155]">
                      <th className="px-5 py-2.5 font-medium">Member</th>
                      <th className="px-5 py-2.5 font-medium">Username</th>
                      <th className="px-5 py-2.5 font-medium">Role</th>
                      <th className="px-5 py-2.5 font-medium text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E2E8F0]">
                    {activeTeam.members.map((m) => {
                      const canRemove =
                        m.username !== activeTeam.ownerUsername &&
                        (activeTeam.canManage || m.username === currentUsername);
                      return (
                        <tr key={m.username} className="hover:bg-[#FFFFFF]">
                          <td className="px-5 py-3 font-medium text-[#0F172A] whitespace-nowrap">
                            {m.displayName}
                          </td>
                          <td className="px-5 py-3 font-mono text-[#334155] whitespace-nowrap">
                            @{m.username}
                          </td>
                          <td className="px-5 py-3 capitalize text-[#334155] whitespace-nowrap">
                            {m.username === activeTeam.ownerUsername ? 'Owner' : m.role}
                          </td>
                          <td className="px-5 py-3 text-right whitespace-nowrap">
                            {canRemove ? (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleRemoveMember(m.username)}
                                className="inline-flex items-center gap-1 text-rose-600 hover:text-rose-700 font-medium cursor-pointer disabled:opacity-50"
                              >
                                <UserMinus className="w-3.5 h-3.5" />
                                <span>{m.username === currentUsername ? 'Leave' : 'Remove'}</span>
                              </button>
                            ) : (
                              <span className="text-[#94A3B8]">—</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
