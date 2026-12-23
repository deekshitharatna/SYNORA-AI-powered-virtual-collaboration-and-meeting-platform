import { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Search,
  UserPlus,
  Users,
} from 'lucide-react';
import {
  inviteUserToMeeting,
  searchUsersByUsername,
  type MeetingRecord,
  type PublicUser,
} from '../services/apiClient';

interface ParticipantsDirectoryViewProps {
  user: PublicUser;
  token: string;
  meetings: MeetingRecord[];
  loading: boolean;
  onMeetingUpdated: (meeting: MeetingRecord) => void;
}

interface CollaboratorRow {
  username: string;
  sharedMeetings: number;
  hostedCount: number;
  invitedCount: number;
  latestMeetingTitle: string;
  latestMeetingCode: string;
  latestStatus: string;
}

function getInitials(label: string): string {
  const clean = label.replace(/^@+/, '').trim();
  return clean.slice(0, 2).toUpperCase() || 'SY';
}

export function ParticipantsDirectoryView({
  user,
  token,
  meetings,
  loading,
  onMeetingUpdated,
}: ParticipantsDirectoryViewProps) {
  const [query, setQuery] = useState('');
  const [searchResults, setSearchResults] = useState<
    Array<{ username: string; displayName: string }>
  >([]);
  const [searching, setSearching] = useState(false);
  const [selectedMeetingCode, setSelectedMeetingCode] = useState<string>('');
  const [invitingUser, setInvitingUser] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  const openHostedMeetings = useMemo(
    () => meetings.filter((m) => m.viewerRole === 'host' && m.status !== 'ended'),
    [meetings],
  );

  useEffect(() => {
    if (!selectedMeetingCode && openHostedMeetings.length > 0) {
      setSelectedMeetingCode(openHostedMeetings[0].meetingCode);
    } else if (
      selectedMeetingCode &&
      !openHostedMeetings.some((m) => m.meetingCode === selectedMeetingCode)
    ) {
      setSelectedMeetingCode(openHostedMeetings[0]?.meetingCode ?? '');
    }
  }, [openHostedMeetings, selectedMeetingCode]);

  useEffect(() => {
    const clean = query.trim().toLowerCase().replace(/^@+/, '');
    if (clean.length < 2) {
      setSearchResults([]);
      setSearching(false);
      return;
    }

    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(async () => {
      try {
        const res = await searchUsersByUsername(clean, token);
        if (!cancelled) {
          setSearchResults(res.users.filter((u) => u.username !== user.username));
        }
      } catch {
        if (!cancelled) setSearchResults([]);
      } finally {
        if (!cancelled) setSearching(false);
      }
    }, 250);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, token, user.username]);

  const collaborators = useMemo(() => {
    const map = new Map<string, CollaboratorRow>();
    const selfLower = user.username.toLowerCase();

    for (const m of meetings) {
      const hostLower = m.hostUsername.toLowerCase();
      if (hostLower !== selfLower) {
        const existing = map.get(hostLower);
        if (existing) {
          existing.sharedMeetings += 1;
          existing.hostedCount += 1;
        } else {
          map.set(hostLower, {
            username: m.hostUsername,
            sharedMeetings: 1,
            hostedCount: 1,
            invitedCount: 0,
            latestMeetingTitle: m.title,
            latestMeetingCode: m.meetingCode,
            latestStatus: 'Host',
          });
        }
      }

      for (const p of m.invitedParticipants) {
        const unameLower = p.username.toLowerCase();
        if (unameLower === selfLower) continue;
        const existing = map.get(unameLower);
        if (existing) {
          existing.sharedMeetings += 1;
          existing.invitedCount += 1;
        } else {
          map.set(unameLower, {
            username: p.username,
            sharedMeetings: 1,
            hostedCount: 0,
            invitedCount: 1,
            latestMeetingTitle: m.title,
            latestMeetingCode: m.meetingCode,
            latestStatus: p.inviteStatus,
          });
        }
      }
    }

    return Array.from(map.values()).sort((a, b) => b.sharedMeetings - a.sharedMeetings);
  }, [meetings, user.username]);

  const handleQuickInvite = async (username: string) => {
    if (!selectedMeetingCode) return;
    setInvitingUser(username);
    setFeedback(null);
    try {
      const res = await inviteUserToMeeting(selectedMeetingCode, username, token);
      onMeetingUpdated(res.meeting);
      setFeedback({
        tone: 'ok',
        text: `Invited @${username} to ${res.meeting.title}.`,
      });
    } catch (err) {
      setFeedback({
        tone: 'err',
        text: err instanceof Error ? err.message : 'Unable to send invitation',
      });
    } finally {
      setInvitingUser(null);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="font-display text-2xl font-bold tracking-tight text-[#0F172A]">
          Participants
        </h2>
        <p className="mt-1 text-sm text-[#334155]">
          Search registered SYNORA users by username and view collaborators from your meetings.
        </p>
      </div>

      {/* Directory Search Card */}
      <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-5 sm:p-6 space-y-4 shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
        <div className="flex flex-col lg:flex-row lg:items-center gap-3">
          <div className="relative flex-1 min-w-0">
            <Search className="w-4 h-4 text-[#334155] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setFeedback(null);
              }}
              placeholder="Search registered @username (min. 2 characters)..."
              aria-label="Search registered users by username"
              className="w-full pl-10 pr-4 py-2.5 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-sm font-mono text-[#0F172A] placeholder:font-sans placeholder:text-[#334155]/75 focus:outline-none focus:bg-[#FFFFFF] focus:ring-2 focus:ring-[#0284C7]/20 focus:border-[#0284C7]"
            />
          </div>

          {openHostedMeetings.length > 0 && (
            <label className="flex items-center gap-2 text-xs text-[#334155] shrink-0">
              <span className="whitespace-nowrap">Invite to:</span>
              <select
                value={selectedMeetingCode}
                onChange={(e) => setSelectedMeetingCode(e.target.value)}
                aria-label="Target meeting for quick invite"
                className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] px-3 py-2.5 text-xs text-[#0F172A] max-w-[240px] truncate focus:outline-none focus:border-[#0284C7]"
              >
                {openHostedMeetings.map((m) => (
                  <option key={m.meetingCode} value={m.meetingCode}>
                    {m.title} ({m.meetingCode})
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>

        {feedback && (
          <div
            role={feedback.tone === 'err' ? 'alert' : 'status'}
            className={`px-3.5 py-2.5 rounded-xl border text-xs flex items-center gap-2 ${
              feedback.tone === 'ok'
                ? 'bg-[#F0F9FF] border-[#38BDF8]/55 text-[#0F172A]'
                : 'bg-rose-50 border-rose-200 text-rose-800'
            }`}
          >
            {feedback.tone === 'ok' && <CheckCircle2 className="w-4 h-4 text-[#0284C7] shrink-0" />}
            <span>{feedback.text}</span>
          </div>
        )}

        {query.trim().length >= 2 && (
          <div className="border border-[#E2E8F0] rounded-xl overflow-hidden divide-y divide-[#E2E8F0]">
            {searching ? (
              <div className="px-4 py-3 text-xs text-[#334155]">Searching directory...</div>
            ) : searchResults.length === 0 ? (
              <div className="px-4 py-3 text-xs text-[#334155]">
                No registered users matched &ldquo;{query.trim()}&rdquo;.
              </div>
            ) : (
              searchResults.map((person) => (
                <div
                  key={person.username}
                  className="px-4 py-3 flex items-center justify-between gap-3 hover:bg-[#FFFFFF] transition-colors"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-8 h-8 rounded-lg bg-[#E0F2FE] text-[#0F172A] font-display font-semibold text-xs flex items-center justify-center shrink-0">
                      {getInitials(person.displayName || person.username)}
                    </div>
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-[#0F172A] truncate">
                        {person.displayName}
                      </div>
                      <div className="font-mono text-xs text-[#334155] truncate">
                        @{person.username}
                      </div>
                    </div>
                  </div>
                  {selectedMeetingCode ? (
                    <button
                      type="button"
                      disabled={invitingUser === person.username}
                      onClick={() => void handleQuickInvite(person.username)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-50 text-white text-xs font-semibold whitespace-nowrap cursor-pointer transition-colors"
                    >
                      <UserPlus className="w-3.5 h-3.5" />
                      <span>{invitingUser === person.username ? 'Inviting...' : 'Invite'}</span>
                    </button>
                  ) : (
                    <span className="text-xs text-[#334155]">No open hosted meetings</span>
                  )}
                </div>
              ))
            )}
          </div>
        )}
      </section>

      {/* Known Collaborators Table */}
      <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
        <div className="px-5 sm:px-6 py-4 border-b border-[#E2E8F0]">
          <h3 className="font-display text-base font-semibold text-[#0F172A] tabular-nums">
            Recent Collaborators ({collaborators.length})
          </h3>
          <p className="mt-0.5 text-xs text-[#334155]">
            People who hosted or were invited to your loaded meetings.
          </p>
        </div>

        {loading ? (
          <div className="p-10 text-center text-sm text-[#334155]">Loading collaborators...</div>
        ) : collaborators.length === 0 ? (
          <div className="p-12 text-center">
            <div className="w-12 h-12 rounded-2xl bg-[#F0F9FF] border border-[#E2E8F0] flex items-center justify-center mx-auto text-[#0284C7]">
              <Users className="w-5 h-5" />
            </div>
            <h4 className="mt-4 font-display text-base font-semibold text-[#0F172A]">
              No collaborators yet
            </h4>
            <p className="mt-1.5 text-sm text-[#334155] max-w-sm mx-auto">
              Invite teammates by username when creating a meeting, or use the search bar above to
              find registered accounts.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-[#E2E8F0] bg-[#F0F9FF] text-xs text-[#334155]">
                  <th className="px-5 py-3 font-medium">User</th>
                  <th className="px-5 py-3 font-medium">Shared Meetings</th>
                  <th className="px-5 py-3 font-medium">Latest Session</th>
                  <th className="px-5 py-3 font-medium">Latest Role / Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0]">
                {collaborators.map((c) => (
                  <tr key={c.username} className="hover:bg-[#FFFFFF] transition-colors">
                    <td className="px-5 py-3.5 whitespace-nowrap">
                      <div className="flex items-center gap-2.5">
                        <div className="w-8 h-8 rounded-lg bg-[#F0F9FF] border border-[#E2E8F0] text-[#0F172A] font-mono text-xs font-semibold flex items-center justify-center shrink-0">
                          {getInitials(c.username)}
                        </div>
                        <span className="font-mono text-xs font-medium text-[#0F172A]">
                          @{c.username}
                        </span>
                      </div>
                    </td>
                    <td className="px-5 py-3.5 font-mono text-xs tabular-nums text-[#0F172A]">
                      {c.sharedMeetings}
                    </td>
                    <td className="px-5 py-3.5 text-xs text-[#0F172A] whitespace-nowrap">
                      <span className="font-medium">{c.latestMeetingTitle}</span>
                      <span className="text-[#334155] font-mono ml-2">{c.latestMeetingCode}</span>
                    </td>
                    <td className="px-5 py-3.5 text-xs font-medium capitalize text-[#334155] whitespace-nowrap">
                      {c.latestStatus}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
