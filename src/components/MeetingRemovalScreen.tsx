import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  RefreshCw,
  Send,
  ShieldAlert,
} from 'lucide-react';
import type { Socket } from 'socket.io-client';
import {
  fetchRemovalStatus,
  requestMeetingReentry,
  type ParticipantRemovalStatus,
} from '../services/apiClient';
import { SynoraLogo } from './SynoraLogo';

interface MeetingRemovalScreenProps {
  initialStatus: ParticipantRemovalStatus;
  token: string | null;
  socket: Socket | null;
  onReturnToDashboard: () => void;
  onRejoinApprovedMeeting: (meetingCode: string) => void;
  standalone?: boolean;
}

const REJOIN_STATUS_META: Record<
  ParticipantRemovalStatus['rejoinStatus'],
  { label: string; badgeClass: string }
> = {
  restricted: {
    label: 'Restricted — Host approval required',
    badgeClass: 'bg-rose-50 text-rose-800 border-rose-200',
  },
  reentry_requested: {
    label: 'Re-entry requested — Awaiting host approval',
    badgeClass: 'bg-amber-50 text-amber-900 border-amber-200',
  },
  approved: {
    label: 'Approved — You may rejoin this meeting',
    badgeClass: 'bg-[#F0F9FF] text-[#0F172A] border-[#38BDF8]/50',
  },
  rejected: {
    label: 'Request Declined — Access remains restricted',
    badgeClass: 'bg-rose-50 text-rose-800 border-rose-200',
  },
  meeting_ended: {
    label: 'Meeting ended — Re-entry unavailable',
    badgeClass: 'bg-[#F0F9FF] text-[#334155] border-[#E2E8F0]',
  },
};

function formatRemovalTimestamp(iso: string | null): string {
  if (!iso) return 'Recorded this session';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Recorded this session';
  return d.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function MeetingRemovalScreen({
  initialStatus,
  token,
  socket,
  onReturnToDashboard,
  onRejoinApprovedMeeting,
  standalone = false,
}: MeetingRemovalScreenProps) {
  const [status, setStatus] = useState<ParticipantRemovalStatus>(initialStatus);
  const [copied, setCopied] = useState(false);
  const [showNoteForm, setShowNoteForm] = useState(false);
  const [noteDraft, setNoteDraft] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setStatus(initialStatus);
  }, [initialStatus]);

  const normalizedCode = status.meetingCode.trim().toLowerCase();

  const refreshStatus = useCallback(async () => {
    if (!token || !normalizedCode) return;
    setRefreshing(true);
    setError(null);
    try {
      const res = await fetchRemovalStatus(normalizedCode, token);
      setStatus(res.removalStatus);
      if (res.removalStatus.rejoinStatus === 'approved') {
        setFeedback('The host approved your re-entry request. You can rejoin now.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to refresh removal status.');
    } finally {
      setRefreshing(false);
    }
  }, [normalizedCode, token]);

  // Listen for real-time host approval or meeting-end notifications while on this screen
  useEffect(() => {
    if (!socket || !normalizedCode) return;

    const handleApproved = (payload: { meetingCode?: string }) => {
      if (payload?.meetingCode?.toLowerCase() !== normalizedCode) return;
      setStatus((prev) => ({
        ...prev,
        removed: false,
        rejoinStatus: 'approved',
        reentryRequested: false,
      }));
      setFeedback('The host approved your re-entry request. You can rejoin now.');
      setError(null);
    };

    const handleRejected = (payload: { meetingCode?: string }) => {
      if (payload?.meetingCode?.toLowerCase() !== normalizedCode) return;
      setStatus((prev) => ({
        ...prev,
        removed: true,
        rejoinStatus: 'rejected',
        reentryRequested: false,
      }));
      setFeedback(null);
      setError('The host declined your re-entry request. Direct rejoining remains restricted.');
    };

    const handleEnded = (payload: { meetingCode?: string }) => {
      if (payload?.meetingCode?.toLowerCase() !== normalizedCode) return;
      setStatus((prev) => ({
        ...prev,
        meetingStatus: 'ended',
        rejoinStatus: 'meeting_ended',
      }));
    };

    socket.on('moderation:reentry-approved', handleApproved);
    socket.on('moderation:reentry-rejected', handleRejected);
    socket.on('meeting:ended', handleEnded);
    return () => {
      socket.off('moderation:reentry-approved', handleApproved);
      socket.off('moderation:reentry-rejected', handleRejected);
      socket.off('meeting:ended', handleEnded);
    };
  }, [normalizedCode, socket]);

  const handleCopyCode = async () => {
    try {
      await navigator.clipboard.writeText(status.meetingCode);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setError('Clipboard unavailable. Select and copy the meeting code manually.');
    }
  };

  const handleRequestReentry = async () => {
    if (!token) return;
    setSubmitting(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await requestMeetingReentry(normalizedCode, noteDraft.trim(), token);
      setStatus(res.removalStatus);
      setShowNoteForm(false);
      setNoteDraft('');
      setFeedback(
        res.alreadyPending
          ? 'Your re-entry request is already pending host approval.'
          : 'Re-entry request sent privately to the meeting host.',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to send re-entry request.');
    } finally {
      setSubmitting(false);
    }
  };

  const rejoinMeta = REJOIN_STATUS_META[status.rejoinStatus] ?? REJOIN_STATUS_META.restricted;
  const isApproved = status.rejoinStatus === 'approved';
  const isEnded = status.rejoinStatus === 'meeting_ended';
  const isRequested = status.rejoinStatus === 'reentry_requested';

  const card = (
    <div
      data-meeting-removal-screen
      data-moderation-removed-screen={status.removedByAutoModeration ? 'auto' : 'manual'}
      className="max-w-lg w-full rounded-3xl bg-[#FFFFFF] border border-[#E2E8F0] shadow-[0_12px_40px_rgba(15,23,42,0.08)] overflow-hidden"
    >
      {/* Header */}
      <div
        className={`px-6 pt-6 pb-5 border-b border-[#E2E8F0] text-center space-y-2.5 ${
          isApproved ? 'bg-[#F0F9FF]' : 'bg-[#FFF8F8]'
        }`}
      >
        <div
          className={`w-12 h-12 rounded-2xl border flex items-center justify-center mx-auto ${
            isApproved
              ? 'bg-[#E0F2FE] border-[#38BDF8]/50 text-[#0284C7]'
              : 'bg-rose-50 border-rose-200 text-rose-600'
          }`}
        >
          {isApproved ? (
            <CheckCircle2 className="w-6 h-6" />
          ) : status.removedByAutoModeration ? (
            <ShieldAlert className="w-6 h-6" />
          ) : (
            <AlertTriangle className="w-6 h-6" />
          )}
        </div>
        <h2 className="font-display text-xl font-bold text-[#0F172A]">
          {isApproved
            ? 'Re-entry Approved by Host'
            : status.removedByAutoModeration
              ? 'Removed from Meeting'
              : 'Access Revoked by Host'}
        </h2>
        <p className="text-sm text-[#334155] leading-relaxed max-w-md mx-auto">
          {isApproved
            ? 'The host has cleared your restriction for this meeting. You may rejoin now.'
            : status.removedByAutoModeration
              ? 'You were removed from this meeting due to repeated violations of the communication policy.'
              : 'Your invitation for this meeting was revoked by the host. You cannot rejoin unless the host approves re-entry.'}
        </p>
      </div>

      {/* Removal Details Grid */}
      <div className="px-6 py-5 space-y-4">
        <div className="rounded-2xl border border-[#E2E8F0] bg-[#F0F9FF] divide-y divide-[#E2E8F0] text-xs">
          <div className="px-4 py-3 flex items-center justify-between gap-3">
            <span className="text-[#334155] font-medium">Meeting Name</span>
            <span
              data-removal-meeting-title
              className="font-semibold text-[#0F172A] text-right truncate max-w-[60%]"
            >
              {status.meetingTitle}
            </span>
          </div>

          <div className="px-4 py-3 flex items-center justify-between gap-3">
            <span className="text-[#334155] font-medium">Meeting Code</span>
            <div className="inline-flex items-center gap-2">
              <span
                data-removal-meeting-code
                className="font-mono font-semibold text-[#0F172A] bg-white border border-[#E2E8F0] px-2.5 py-1 rounded-lg uppercase tracking-wide"
              >
                {status.meetingCode}
              </span>
              <button
                type="button"
                data-removal-copy-code
                onClick={() => void handleCopyCode()}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[#E2E8F0] bg-white hover:bg-[#F0F9FF] text-[#0F172A] font-semibold cursor-pointer transition-colors"
              >
                {copied ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-[#0284C7]" />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    <span>Copy</span>
                  </>
                )}
              </button>
            </div>
          </div>

          <div className="px-4 py-3 space-y-1">
            <div className="text-[#334155] font-medium">Removal Reason</div>
            <div data-removal-reason className="text-[#0F172A] leading-relaxed">
              {status.removalReason}
            </div>
          </div>

          {status.removalSource && (
            <div className="px-4 py-3 flex items-center justify-between gap-3">
              <span className="text-[#334155] font-medium">Moderation Channel</span>
              <span
                data-removal-source={status.removalSource}
                className="px-2 py-0.5 rounded-md border border-[#E2E8F0] bg-white text-[#0F172A] text-[11px] font-semibold"
              >
                {status.removalSource === 'speech' ? 'Spoken Language' : 'Chat'}
              </span>
            </div>
          )}

          <div className="px-4 py-3 flex items-center justify-between gap-3">
            <span className="text-[#334155] font-medium">Violation Threshold</span>
            <span data-removal-threshold className="font-mono font-semibold text-[#0F172A]">
              {status.removedByAutoModeration
                ? `${Math.max(status.activeViolationCount, status.violationThreshold)} / ${status.violationThreshold} flags (${status.rollingWindowMinutes}m window)`
                : `${status.activeViolationCount} / ${status.violationThreshold} flags`}
            </span>
          </div>

          <div className="px-4 py-3 flex items-center justify-between gap-3">
            <span className="text-[#334155] font-medium inline-flex items-center gap-1">
              <Clock className="w-3.5 h-3.5" />
              <span>Removed At</span>
            </span>
            <span data-removal-timestamp className="text-[#0F172A] tabular-nums">
              {formatRemovalTimestamp(status.removedAt)}
            </span>
          </div>

          <div className="px-4 py-3 flex items-center justify-between gap-3 flex-wrap">
            <span className="text-[#334155] font-medium">Rejoin Status</span>
            <span
              data-removal-rejoin-status={status.rejoinStatus}
              className={`px-2.5 py-1 rounded-lg border text-[11px] font-semibold ${rejoinMeta.badgeClass}`}
            >
              {rejoinMeta.label}
            </span>
          </div>
        </div>

        {/* Optional Note Form for Re-entry Request */}
        {showNoteForm && !isApproved && !isEnded && (
          <div className="rounded-2xl border border-[#E2E8F0] bg-[#FFFFFF] p-3.5 space-y-2.5">
            <label className="block text-xs font-medium text-[#0F172A]">
              Optional message for the host (max 240 chars)
            </label>
            <textarea
              data-reentry-note-input
              value={noteDraft}
              onChange={(e) => setNoteDraft(e.target.value)}
              maxLength={240}
              rows={2}
              placeholder="Briefly explain why you are requesting re-entry..."
              className="w-full rounded-xl border border-[#E2E8F0] bg-white px-3 py-2 text-xs text-[#0F172A] focus:outline-none focus:ring-2 focus:ring-[#0284C7]/20 focus:border-[#0284C7]"
            />
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowNoteForm(false)}
                className="px-3 py-1.5 rounded-xl border border-[#E2E8F0] text-xs font-medium text-[#334155] hover:bg-[#FFFFFF] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                data-reentry-submit-btn
                disabled={submitting}
                onClick={() => void handleRequestReentry()}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-60 text-white text-xs font-semibold cursor-pointer"
              >
                <Send className="w-3.5 h-3.5" />
                <span>{submitting ? 'Sending...' : 'Send Re-entry Request'}</span>
              </button>
            </div>
          </div>
        )}

        {(feedback || error) && (
          <div
            role={error ? 'alert' : 'status'}
            className={`rounded-xl border px-3.5 py-2.5 text-xs ${
              error
                ? 'bg-rose-50 border-rose-200 text-rose-800'
                : 'bg-[#F0F9FF] border-[#38BDF8]/55 text-[#0F172A]'
            }`}
          >
            {error || feedback}
          </div>
        )}

        {/* Actions */}
        <div className="space-y-2.5 pt-1">
          {isApproved ? (
            <button
              type="button"
              data-removal-rejoin-btn
              onClick={() => onRejoinApprovedMeeting(status.meetingCode)}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] text-white text-sm font-semibold cursor-pointer transition-colors"
            >
              <CheckCircle2 className="w-4 h-4" />
              <span>Rejoin Meeting</span>
            </button>
          ) : !isEnded && !showNoteForm ? (
            <div className="flex flex-col sm:flex-row gap-2">
              <button
                type="button"
                data-removal-request-reentry
                disabled={submitting || !token}
                onClick={() => setShowNoteForm(true)}
                className={`flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm font-semibold cursor-pointer transition-colors disabled:opacity-60 ${
                  isRequested
                    ? 'bg-amber-50 border border-amber-300 text-amber-900 hover:bg-amber-100'
                    : 'bg-[#0F172A] hover:bg-[#1E293B] text-white'
                }`}
              >
                <Send className="w-4 h-4" />
                <span>{isRequested ? 'Update Re-entry Request' : 'Request Re-entry'}</span>
              </button>
              <button
                type="button"
                data-removal-refresh-status
                disabled={refreshing || !token}
                onClick={() => void refreshStatus()}
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl border border-[#E2E8F0] bg-white hover:bg-[#F0F9FF] text-xs font-semibold text-[#0F172A] cursor-pointer disabled:opacity-60"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                <span>Refresh Status</span>
              </button>
            </div>
          ) : null}

          <button
            type="button"
            data-removal-return-dashboard
            onClick={onReturnToDashboard}
            className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border border-[#E2E8F0] bg-[#F0F9FF] hover:bg-[#E0F2FE] text-[#0F172A] text-sm font-semibold cursor-pointer transition-colors"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Return to Dashboard</span>
          </button>
        </div>

        <p className="text-[11px] text-[#334155] text-center leading-snug">
          Direct rejoining remains blocked while this restriction is active. Only the meeting host
          can approve re-entry.
        </p>
      </div>
    </div>
  );

  if (standalone) {
    return (
      <div className="min-h-screen bg-[#F0F9FF] flex flex-col">
        <header className="px-6 py-4 bg-white border-b border-[#E2E8F0] flex items-center justify-between">
          <SynoraLogo size="sm" />
          <span className="font-mono text-xs text-[#334155] uppercase">{status.meetingCode}</span>
        </header>
        <main className="flex-1 flex items-center justify-center p-4 sm:p-6">{card}</main>
      </div>
    );
  }

  return <div className="flex-1 flex items-center justify-center p-4">{card}</div>;
}
