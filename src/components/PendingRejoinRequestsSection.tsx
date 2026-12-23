import { Check, Clock, ShieldAlert, X } from 'lucide-react';
import type { RejoinRequestRecord } from '../services/apiClient';

interface PendingRejoinRequestsSectionProps {
  requests: RejoinRequestRecord[];
  loading?: boolean;
  resolvingRequestId?: string | null;
  feedback?: string | null;
  error?: string | null;
  compact?: boolean;
  onApprove: (requestId: string) => void | Promise<unknown>;
  onReject: (requestId: string) => void | Promise<unknown>;
}

function formatRequestedTime(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return 'Just now';
  return dt.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function formatRemovalSourceLabel(source?: 'chat' | 'speech' | null): string | null {
  if (source === 'speech') return 'Spoken Language';
  if (source === 'chat') return 'Chat';
  return null;
}

export function PendingRejoinRequestsSection({
  requests,
  loading = false,
  resolvingRequestId = null,
  feedback = null,
  error = null,
  compact = false,
  onApprove,
  onReject,
}: PendingRejoinRequestsSectionProps) {
  const pendingRequests = requests.filter((r) => r.status === 'pending');

  if (compact) {
    return (
      <div
        data-pending-rejoin-requests="compact"
        className="space-y-1.5 pt-1.5 border-t border-[#E2E8F0]"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-[#0F172A]">
            <ShieldAlert className="w-3 h-3 text-[#0284C7]" />
            <span>Pending Rejoin Requests</span>
          </span>
          <span
            data-rejoin-requests-count={pendingRequests.length}
            className={`px-1.5 py-0.5 rounded border text-[9.5px] font-semibold tabular-nums ${
              pendingRequests.length > 0
                ? 'bg-amber-50 border-amber-200 text-amber-900'
                : 'bg-white border-[#E2E8F0] text-[#334155]'
            }`}
          >
            {pendingRequests.length}
          </span>
        </div>

        {pendingRequests.length === 0 ? (
          <div
            data-rejoin-requests-empty
            className="rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-2 text-[10px] text-[#334155]"
          >
            {loading ? 'Loading pending rejoin requests…' : 'No pending rejoin requests'}
          </div>
        ) : (
          <div className="space-y-1.5">
            {pendingRequests.map((req) => {
              const busy = resolvingRequestId === req.requestId;
              return (
                <div
                  key={req.requestId}
                  data-rejoin-request-card={req.requestId}
                  className="rounded-lg border border-amber-200 bg-white px-2.5 py-2 space-y-1.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-semibold text-[#0F172A] truncate text-[10.5px]">
                        {req.participantDisplayName}{' '}
                        <span className="font-mono font-normal text-[#334155]">
                          @{req.participantUsername}
                        </span>
                      </div>
                      <div className="text-[9.5px] text-[#334155] font-mono truncate">
                        {req.meetingTitle} · {req.meetingCode}
                      </div>
                    </div>
                    <span className="shrink-0 px-1.5 py-0.5 rounded border border-amber-200 bg-amber-50 text-amber-900 text-[9px] font-semibold">
                      Pending
                    </span>
                  </div>

                  <div className="text-[9.5px] text-[#334155] leading-snug">
                    <div>
                      <span className="font-medium text-[#0F172A]">Reason:</span>{' '}
                      {req.removalReason}
                    </div>
                    <div className="text-[#334155] mt-0.5 flex flex-wrap items-center gap-1.5">
                      {formatRemovalSourceLabel(req.removalSource) && (
                        <span
                          data-rejoin-request-source={req.removalSource}
                          className="px-1.5 py-0.25 rounded border border-[#E2E8F0] bg-[#F0F9FF] text-[#0F172A] font-semibold"
                        >
                          {formatRemovalSourceLabel(req.removalSource)}
                        </span>
                      )}
                      <span>
                        Violations: {req.violationCount} / {req.violationThreshold} ·{' '}
                        {formatRequestedTime(req.requestedAt)}
                      </span>
                    </div>
                  </div>

                  {req.message && (
                    <div className="rounded bg-[#FFFFFF] border border-[#E2E8F0] px-2 py-1 text-[9.5px] text-[#0F172A]">
                      “{req.message}”
                    </div>
                  )}

                  <div className="flex items-center gap-1.5 pt-0.5">
                    <button
                      type="button"
                      disabled={busy}
                      data-approve-rejoin-request={req.requestId}
                      onClick={() => void onApprove(req.requestId)}
                      className="flex-1 inline-flex items-center justify-center gap-1 px-2 py-1 rounded-md bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-50 text-white text-[9.5px] font-semibold cursor-pointer"
                    >
                      <Check className="w-2.5 h-2.5" />
                      <span>Approve Rejoin</span>
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      data-reject-rejoin-request={req.requestId}
                      onClick={() => void onReject(req.requestId)}
                      className="inline-flex items-center justify-center gap-1 px-2 py-1 rounded-md border border-rose-200 bg-rose-50 hover:bg-rose-100 disabled:opacity-50 text-rose-800 text-[9.5px] font-semibold cursor-pointer"
                    >
                      <X className="w-2.5 h-2.5" />
                      <span>Reject Request</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  return (
    <section
      data-pending-rejoin-requests="dashboard"
      className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.03)]"
    >
      <div className="px-5 sm:px-6 py-4 border-b border-[#E2E8F0] bg-[#FFFFFF] flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-[#F0F9FF] border border-[#E2E8F0] flex items-center justify-center text-[#0284C7] shrink-0">
            <ShieldAlert className="w-4 h-4" />
          </div>
          <div>
            <h3 className="font-display text-sm sm:text-base font-semibold text-[#0F172A]">
              Pending Rejoin Requests
            </h3>
            <p className="text-xs text-[#334155]">
              Participants removed from your hosted meetings requesting host approval to re-enter.
            </p>
          </div>
        </div>
        <span
          data-rejoin-requests-count={pendingRequests.length}
          className={`px-2.5 py-1 rounded-lg border text-xs font-semibold tabular-nums shrink-0 ${
            pendingRequests.length > 0
              ? 'bg-amber-50 border-amber-200 text-amber-900'
              : 'bg-white border-[#E2E8F0] text-[#334155]'
          }`}
        >
          {pendingRequests.length} pending
        </span>
      </div>

      {(feedback || error) && (
        <div
          role={error ? 'alert' : 'status'}
          className={`px-5 sm:px-6 py-2.5 border-b border-[#E2E8F0] text-xs ${
            error
              ? 'bg-rose-50 text-rose-800'
              : 'bg-[#F0F9FF] text-[#0F172A]'
          }`}
        >
          {error || feedback}
        </div>
      )}

      {loading && pendingRequests.length === 0 ? (
        <div className="px-6 py-6 text-center text-xs text-[#334155]">
          Loading pending rejoin requests…
        </div>
      ) : pendingRequests.length === 0 ? (
        <div
          data-rejoin-requests-empty
          className="px-6 py-6 text-center text-xs text-[#334155] bg-[#FFFFFF]"
        >
          No pending rejoin requests
        </div>
      ) : (
        <div className="divide-y divide-[#E2E8F0]">
          {pendingRequests.map((req) => {
            const busy = resolvingRequestId === req.requestId;
            return (
              <div
                key={req.requestId}
                data-rejoin-request-card={req.requestId}
                className="px-5 sm:px-6 py-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4 hover:bg-[#FFFFFF] transition-colors"
              >
                <div className="space-y-1.5 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-[#0F172A]">
                      {req.participantDisplayName}
                    </span>
                    <span className="font-mono text-xs text-[#334155]">
                      @{req.participantUsername}
                    </span>
                    <span className="px-2 py-0.5 rounded-md border border-amber-200 bg-amber-50 text-amber-900 text-[11px] font-semibold">
                      Pending Approval
                    </span>
                    {formatRemovalSourceLabel(req.removalSource) && (
                      <span
                        data-rejoin-request-source={req.removalSource}
                        className="px-2 py-0.5 rounded-md border border-[#E2E8F0] bg-[#F0F9FF] text-[#0F172A] text-[11px] font-semibold"
                      >
                        {formatRemovalSourceLabel(req.removalSource)}
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[#334155]">
                    <span>
                      Meeting: <strong className="text-[#0F172A]">{req.meetingTitle}</strong>
                    </span>
                    <span className="font-mono text-[#0F172A]">{req.meetingCode}</span>
                    <span className="inline-flex items-center gap-1 text-[#334155]">
                      <Clock className="w-3 h-3" />
                      <span>{formatRequestedTime(req.requestedAt)}</span>
                    </span>
                    <span>
                      Violations:{' '}
                      <strong className="font-mono text-[#0F172A]">
                        {req.violationCount} / {req.violationThreshold}
                      </strong>
                    </span>
                  </div>

                  <div className="text-xs text-[#0F172A]">
                    <span className="text-[#334155] font-medium">Removal reason:</span>{' '}
                    {req.removalReason}
                  </div>

                  {req.message && (
                    <div className="rounded-xl border border-[#E2E8F0] bg-[#F0F9FF] px-3 py-2 text-xs text-[#0F172A] max-w-2xl">
                      <span className="text-[#334155] font-medium">Participant note:</span> “
                      {req.message}”
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={busy}
                    data-approve-rejoin-request={req.requestId}
                    onClick={() => void onApprove(req.requestId)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-50 text-white text-xs font-semibold cursor-pointer transition-colors"
                  >
                    <Check className="w-3.5 h-3.5" />
                    <span>{busy ? 'Processing…' : 'Approve Rejoin'}</span>
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    data-reject-rejoin-request={req.requestId}
                    onClick={() => void onReject(req.requestId)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 disabled:opacity-50 text-rose-800 text-xs font-semibold cursor-pointer transition-colors"
                  >
                    <X className="w-3.5 h-3.5" />
                    <span>Reject Request</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
