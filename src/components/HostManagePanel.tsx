import { useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, FileSpreadsheet, Search, UserPlus, UserX, X } from 'lucide-react';
import {
  inviteUserToMeeting,
  removePendingMeetingInvitation,
  resendMeetingInvitation,
  revokeMeetingInvitation,
  searchUsersByUsername,
  updateMeetingSettings,
  type MeetingRecord,
  type RejoinRequestRecord,
} from '../services/apiClient';
import { BulkInviteModal } from './BulkInviteModal';
import { PendingRejoinRequestsSection } from './PendingRejoinRequestsSection';

interface HostManagePanelProps {
  meeting: MeetingRecord;
  token: string;
  rejoinRequests?: RejoinRequestRecord[];
  resolvingRejoinRequestId?: string | null;
  onApproveRejoinRequest?: (requestId: string) => Promise<boolean>;
  onRejectRejoinRequest?: (requestId: string) => Promise<boolean>;
  onMeetingUpdated: (updated: MeetingRecord) => void;
  onClose: () => void;
}

export function HostManagePanel({
  meeting,
  token,
  rejoinRequests = [],
  resolvingRejoinRequestId = null,
  onApproveRejoinRequest,
  onRejectRejoinRequest,
  onMeetingUpdated,
  onClose,
}: HostManagePanelProps) {
  const [title, setTitle] = useState(meeting.title);
  const [status, setStatus] = useState(meeting.status);
  const [enableAttention, setEnableAttention] = useState(meeting.settings.enableAttentionAnalytics);
  const [enableToxicity, setEnableToxicity] = useState(meeting.settings.enableToxicityDetection);
  const [enableChatToxicity, setEnableChatToxicity] = useState(
    meeting.settings.enableChatToxicity !== false,
  );
  const [enableSpokenToxicity, setEnableSpokenToxicity] = useState(
    meeting.settings.enableSpokenToxicity !== false,
  );
  const [autoRemovalEnabled, setAutoRemovalEnabled] = useState(
    meeting.settings.autoRemovalEnabled !== false,
  );
  const [moderationThreshold, setModerationThreshold] = useState(
    meeting.settings.moderationViolationThreshold ?? 3,
  );
  const [autoMute, setAutoMute] = useState(meeting.settings.autoMuteOnSevereToxicity);
  const [enableTranscription, setEnableTranscription] = useState(
    Boolean(meeting.settings.enableMeetingTranscription),
  );
  const [retainTranscript, setRetainTranscript] = useState(
    meeting.settings.retainMeetingTranscript !== false,
  );
  const [threshold, setThreshold] = useState(meeting.settings.attentionAlertThreshold);

  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<Array<{ username: string; displayName: string }>>([]);
  const [searching, setSearching] = useState(false);

  const [saving, setSaving] = useState(false);
  const [inviteBusy, setInviteBusy] = useState(false);
  const [showBulkModal, setShowBulkModal] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  useEffect(() => {
    setTitle(meeting.title);
    setStatus(meeting.status);
    setEnableAttention(meeting.settings.enableAttentionAnalytics);
    setEnableToxicity(meeting.settings.enableToxicityDetection);
    setEnableChatToxicity(meeting.settings.enableChatToxicity !== false);
    setEnableSpokenToxicity(meeting.settings.enableSpokenToxicity !== false);
    setAutoRemovalEnabled(meeting.settings.autoRemovalEnabled !== false);
    setModerationThreshold(meeting.settings.moderationViolationThreshold ?? 3);
    setAutoMute(meeting.settings.autoMuteOnSevereToxicity);
    setEnableTranscription(Boolean(meeting.settings.enableMeetingTranscription));
    setRetainTranscript(meeting.settings.retainMeetingTranscript !== false);
    setThreshold(meeting.settings.attentionAlertThreshold);
  }, [meeting]);

  useEffect(() => {
    const clean = searchQuery.trim().toLowerCase();
    if (!clean) {
      setSearchResults([]);
      return;
    }

    let cancelled = false;
    setSearching(true);

    const timer = setTimeout(async () => {
      try {
        const res = await searchUsersByUsername(clean, token);
        if (!cancelled) {
          setSearchResults(res.users.filter((u) => u.username !== meeting.hostUsername));
        }
      } catch {
        if (!cancelled) setSearchResults([]);
      } finally {
        if (!cancelled) setSearching(false);
      }
    }, 250);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [searchQuery, token, meeting.hostUsername]);

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setFeedback(null);
    try {
      const res = await updateMeetingSettings(
        meeting.meetingCode,
        {
          title,
          status,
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
        },
        token,
      );
      onMeetingUpdated(res.meeting);
      setFeedback({ type: 'success', message: 'Meeting settings saved to MongoDB.' });
    } catch (err) {
      setFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Failed to save settings',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleInvite = async (usernameToInvite: string) => {
    setInviteBusy(true);
    setFeedback(null);
    try {
      const res = await inviteUserToMeeting(meeting.meetingCode, usernameToInvite, token);
      onMeetingUpdated(res.meeting);
      setSearchQuery('');
      setSearchResults([]);
      setFeedback({
        type: 'success',
        message: `Invitation sent to @${usernameToInvite.toLowerCase()}.`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Unable to invite user',
      });
    } finally {
      setInviteBusy(false);
    }
  };

  const handleRevoke = async (usernameToRevoke: string) => {
    setInviteBusy(true);
    setFeedback(null);
    try {
      const res = await revokeMeetingInvitation(meeting.meetingCode, usernameToRevoke, token);
      onMeetingUpdated(res.meeting);
      setFeedback({
        type: 'success',
        message: `Invitation revoked for @${usernameToRevoke}.`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Unable to revoke invitation',
      });
    } finally {
      setInviteBusy(false);
    }
  };

  const handleResend = async (usernameToResend: string) => {
    setInviteBusy(true);
    setFeedback(null);
    try {
      const res = await resendMeetingInvitation(meeting.meetingCode, usernameToResend, token);
      onMeetingUpdated(res.meeting);
      setFeedback({
        type: 'success',
        message: res.emailDeliveryConfigured
          ? `Resent invitation to @${usernameToResend}.`
          : `Refreshed in-app invitation for @${usernameToResend}. Email delivery is not configured.`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Unable to resend invitation',
      });
    } finally {
      setInviteBusy(false);
    }
  };

  const handleRemovePending = async (usernameToRemove: string) => {
    setInviteBusy(true);
    setFeedback(null);
    try {
      const res = await removePendingMeetingInvitation(meeting.meetingCode, usernameToRemove, token);
      onMeetingUpdated(res.meeting);
      setFeedback({
        type: 'success',
        message: `Removed pending invitation for @${usernameToRemove}.`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Unable to remove invitation',
      });
    } finally {
      setInviteBusy(false);
    }
  };

  return (
    <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
      <div className="px-6 py-4 border-b border-[#E2E8F0] bg-gradient-to-r from-[#F0F9FF] to-[#FFFFFF] flex items-center justify-between gap-4">
        <div className="min-w-0">
          <div className="text-xs font-mono font-medium text-[#0284C7]">{meeting.meetingCode}</div>
          <h3 className="font-display text-base font-semibold text-[#0F172A] truncate">
            Host Management — {meeting.title}
          </h3>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="p-2 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[#334155] hover:text-[#0F172A] transition-colors cursor-pointer shrink-0"
          aria-label="Close host management panel"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {feedback && (
        <div
          role={feedback.type === 'error' ? 'alert' : 'status'}
          className={`px-6 py-3 border-b border-[#E2E8F0] flex items-center gap-2 text-sm ${
            feedback.type === 'success'
              ? 'bg-[#F0F9FF] text-[#0F172A]'
              : 'bg-rose-50 text-rose-800'
          }`}
        >
          {feedback.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-[#0284C7] shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
          )}
          <span>{feedback.message}</span>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-[#E2E8F0]">
        {/* Left: Meeting Settings */}
        <form onSubmit={handleSaveSettings} className="p-6 space-y-4">
          <h4 className="font-display text-sm font-semibold text-[#0F172A]">
            Meeting Configuration
          </h4>

          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Meeting Title</label>
            <input
              type="text"
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full px-3.5 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-sm text-[#0F172A] focus:outline-none focus:ring-2 focus:ring-[#0284C7]/20 focus:border-[#0284C7]"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Meeting Status</label>
            <select
              value={status}
              onChange={(e) => setStatus(e.target.value as MeetingRecord['status'])}
              className="w-full px-3.5 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-sm text-[#0F172A] focus:outline-none focus:ring-2 focus:ring-[#0284C7]/20 focus:border-[#0284C7]"
            >
              <option value="scheduled">Scheduled</option>
              <option value="active">Active</option>
              <option value="ended">Ended</option>
            </select>
          </div>

          <div className="space-y-2.5 pt-2">
            <label className="flex items-center gap-2.5 text-sm text-[#0F172A] cursor-pointer">
              <input
                type="checkbox"
                checked={enableAttention}
                onChange={(e) => setEnableAttention(e.target.checked)}
                className="accent-[#0284C7]"
              />
              <span>Enable 3D Attention Analytics (Phase 3)</span>
            </label>
            <label className="flex items-center gap-2.5 text-sm text-[#0F172A] cursor-pointer">
              <input
                type="checkbox"
                checked={enableToxicity}
                onChange={(e) => setEnableToxicity(e.target.checked)}
                className="accent-[#0284C7]"
              />
              <span>Enable NLP Toxicity Detection</span>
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
                data-host-manage-chat-toxicity-toggle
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
                data-host-manage-spoken-toxicity-toggle
                className="accent-[#0284C7]"
              />
              <span>Enable spoken toxicity analysis (requires consent)</span>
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
                data-host-manage-auto-removal-toggle
                className="accent-[#0284C7]"
              />
              <span>Auto-remove repeat offenders (hosts exempt)</span>
            </label>
            {enableToxicity && autoRemovalEnabled && (
              <div className="pl-5 flex items-center gap-2 text-xs text-[#334155]">
                <span>Threshold:</span>
                <select
                  aria-label="Automatic removal threshold"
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
              <span>Auto-mute on severe toxicity threshold</span>
            </label>
            <div className="pt-2 border-t border-[#E2E8F0] space-y-2">
              <label className="flex items-center gap-2.5 text-sm text-[#0F172A] cursor-pointer">
                <input
                  type="checkbox"
                  checked={enableTranscription}
                  onChange={(e) => setEnableTranscription(e.target.checked)}
                  data-host-manage-transcription-toggle
                  className="accent-[#0284C7]"
                />
                <span>Enable Meeting Transcription &amp; AI Summary (requires consent)</span>
              </label>
              <label
                className={`flex items-center gap-2.5 text-sm pl-5 ${
                  enableTranscription ? 'text-[#0F172A] cursor-pointer' : 'text-[#334155] opacity-60'
                }`}
              >
                <input
                  type="checkbox"
                  checked={retainTranscript}
                  onChange={(e) => setRetainTranscript(e.target.checked)}
                  data-host-manage-retain-transcript-toggle
                  className="accent-[#0284C7]"
                />
                <span>Retain transcript text for post-meeting summary review</span>
              </label>
            </div>
          </div>

          <div>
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

          <div className="pt-2">
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 rounded-lg bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-60 text-white text-sm font-medium transition-colors whitespace-nowrap cursor-pointer"
            >
              {saving ? 'Saving...' : 'Save Settings'}
            </button>
          </div>
        </form>

        {/* Right: Username Invitations */}
        <div className="p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="font-display text-sm font-semibold text-[#0F172A]">
              Username Invitation Roster
            </h4>
            {meeting.status !== 'ended' && (
              <button
                type="button"
                data-host-manage-import-csv-btn
                onClick={() => setShowBulkModal(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#38BDF8]/55 bg-[#F0F9FF] hover:bg-[#E0F2FE] text-[#0F172A] text-xs font-semibold whitespace-nowrap cursor-pointer transition-colors"
              >
                <FileSpreadsheet className="w-3.5 h-3.5 text-[#0284C7]" />
                <span>Import CSV / Excel</span>
              </button>
            )}
          </div>

          <div>
            <div className="flex gap-2">
              <div className="relative flex-1 min-w-0">
                <Search className="w-4 h-4 text-[#334155] absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search registered @username..."
                  className="w-full pl-9 pr-3 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-sm font-mono text-[#0F172A] placeholder:text-[#334155]/70 focus:outline-none focus:ring-2 focus:ring-[#0284C7]/20 focus:border-[#0284C7]"
                />
              </div>
              <button
                type="button"
                disabled={inviteBusy || searchQuery.trim().length < 3}
                onClick={() => handleInvite(searchQuery.trim())}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#0F172A] hover:bg-[#1E293B] disabled:opacity-50 text-white text-sm font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors"
              >
                <UserPlus className="w-4 h-4" />
                <span>Invite</span>
              </button>
            </div>

            {searching && (
              <div className="mt-2 text-xs text-[#334155]">Searching registered accounts...</div>
            )}

            {searchResults.length > 0 && (
              <div className="mt-2 border border-[#E2E8F0] rounded-xl divide-y divide-[#E2E8F0] bg-[#FFFFFF] overflow-hidden">
                {searchResults.map((user) => (
                  <div
                    key={user.username}
                    className="px-3 py-2 flex items-center justify-between text-xs hover:bg-[#F0F9FF]/60 transition-colors"
                  >
                    <div className="min-w-0 truncate">
                      <span className="font-mono font-medium text-[#0F172A]">@{user.username}</span>
                      <span className="text-[#334155]"> · {user.displayName}</span>
                    </div>
                    <button
                      type="button"
                      disabled={inviteBusy}
                      onClick={() => handleInvite(user.username)}
                      className="text-[#0284C7] hover:text-[#0369A1] font-semibold hover:underline cursor-pointer shrink-0 ml-2"
                    >
                      Add
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="border border-[#E2E8F0] rounded-xl divide-y divide-[#E2E8F0] overflow-hidden">
            {meeting.invitedParticipants.length === 0 ? (
              <div className="px-4 py-6 text-center text-xs text-[#334155] bg-[#F0F9FF]">
                No participants invited yet. Search a registered username above to grant access.
              </div>
            ) : (
              meeting.invitedParticipants.map((p) => (
                <div
                  key={p.username}
                  className="px-4 py-3 flex items-center justify-between gap-3 text-sm bg-[#FFFFFF]"
                >
                  <div className="min-w-0">
                    <div className="font-mono text-xs font-medium text-[#0F172A] truncate">
                      @{p.username}
                    </div>
                    <div
                      className={`text-xs capitalize ${
                        p.inviteStatus === 'revoked' ? 'text-rose-600 font-medium' : 'text-[#334155]'
                      }`}
                    >
                      Status: {p.inviteStatus}
                      {p.teamName ? ` · ${p.teamName}` : p.source === 'bulk_import' ? ' · Bulk Import' : ''}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {(p.inviteStatus === 'pending' || p.inviteStatus === 'expired' || p.inviteStatus === 'declined') && (
                      <>
                        <button
                          type="button"
                          disabled={inviteBusy}
                          onClick={() => void handleResend(p.username)}
                          className="text-xs font-medium text-[#0284C7] hover:text-[#0369A1] hover:underline whitespace-nowrap cursor-pointer"
                        >
                          Resend
                        </button>
                        <button
                          type="button"
                          disabled={inviteBusy}
                          onClick={() => void handleRemovePending(p.username)}
                          className="text-xs font-medium text-[#334155] hover:text-rose-600 hover:underline whitespace-nowrap cursor-pointer"
                        >
                          Remove
                        </button>
                      </>
                    )}
                    {p.inviteStatus === 'revoked' ? (
                      <button
                        type="button"
                        disabled={inviteBusy}
                        onClick={() => handleInvite(p.username)}
                        className="text-xs font-semibold text-[#0284C7] hover:text-[#0369A1] hover:underline whitespace-nowrap cursor-pointer"
                      >
                        Re-invite
                      </button>
                    ) : p.inviteStatus === 'accepted' ? (
                      <button
                        type="button"
                        disabled={inviteBusy}
                        onClick={() => handleRevoke(p.username)}
                        className="inline-flex items-center gap-1 text-xs font-medium text-rose-600 hover:text-rose-700 hover:underline whitespace-nowrap cursor-pointer"
                      >
                        <UserX className="w-3.5 h-3.5" />
                        <span>Revoke</span>
                      </button>
                    ) : null}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {onApproveRejoinRequest && onRejectRejoinRequest && (
        <div className="p-6 border-t border-[#E2E8F0] bg-[#FFFFFF]">
          <PendingRejoinRequestsSection
            requests={rejoinRequests}
            resolvingRequestId={resolvingRejoinRequestId}
            onApprove={onApproveRejoinRequest}
            onReject={onRejectRejoinRequest}
          />
        </div>
      )}

      {showBulkModal && (
        <BulkInviteModal
          mode="meeting"
          meetings={[meeting]}
          initialMeetingCode={meeting.meetingCode}
          token={token}
          onMeetingUpdated={onMeetingUpdated}
          onClose={() => setShowBulkModal(false)}
        />
      )}
    </section>
  );
}
