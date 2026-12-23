import {
  Activity,
  AlertCircle,
  CameraOff,
  CheckCircle2,
  Clock,
  Info,
  MessageSquare,
  MicOff,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Users,
} from 'lucide-react';
import type {
  EngagementEvaluationResult,
  EvaluatedSignal,
  SignalAvailability,
} from '../../shared/engagementEngine';
import type { ReactNode } from 'react';
import type { HostEngagementAggregateResponse } from '../services/apiClient';

interface EngagementInsightsPanelProps {
  evaluation: EngagementEvaluationResult;
  participantName: string;
  role: 'host' | 'participant';
  hostAggregate: HostEngagementAggregateResponse | null;
  isLoadingAggregate: boolean;
  aggregateError: string | null;
  onRefreshAggregate: () => void;
  onOpenHostDashboard?: () => void;
  moderationSlot?: ReactNode;
}

const INDICATOR_STYLE: Record<
  EngagementEvaluationResult['indicator'],
  { box: string; title: string; desc: string; icon: typeof CheckCircle2 }
> = {
  interaction_observed: {
    box: 'bg-[#F0F9FF] border-[#38BDF8]/50',
    title: 'text-[#0F172A]',
    desc: 'text-[#0F172A]',
    icon: CheckCircle2,
  },
  limited_interaction_data: {
    box: 'bg-[#F0F9FF] border-[#E2E8F0]',
    title: 'text-[#0F172A]',
    desc: 'text-[#334155]',
    icon: Info,
  },
  visual_indicators_unavailable: {
    box: 'bg-amber-50 border-amber-200',
    title: 'text-amber-900',
    desc: 'text-amber-800',
    icon: CameraOff,
  },
  insufficient_data: {
    box: 'bg-[#F0F9FF] border-[#E2E8F0]',
    title: 'text-[#0F172A]',
    desc: 'text-[#334155]',
    icon: Clock,
  },
};

const AVAILABILITY_BADGE: Record<SignalAvailability, { label: string; className: string }> = {
  available: {
    label: 'Available',
    className: 'bg-[#F0F9FF] text-[#0F172A] border-[#38BDF8]/50',
  },
  camera_off: {
    label: 'Camera Off',
    className: 'bg-[#F0F9FF] text-[#334155] border-[#E2E8F0]',
  },
  mic_muted: {
    label: 'Muted',
    className: 'bg-[#F0F9FF] text-[#334155] border-[#E2E8F0]',
  },
  unavailable: {
    label: 'Unavailable',
    className: 'bg-amber-50 text-amber-800 border-amber-200',
  },
  disabled_consent: {
    label: 'Consent Off',
    className: 'bg-[#F0F9FF] text-[#334155] border-[#E2E8F0]',
  },
  disabled_meeting: {
    label: 'Host Disabled',
    className: 'bg-[#F0F9FF] text-[#334155] border-[#E2E8F0]',
  },
  not_implemented: {
    label: 'Not Available',
    className: 'bg-[#F0F9FF] text-[#334155] border-[#E2E8F0]',
  },
  stale: {
    label: 'Expired',
    className: 'bg-amber-50 text-amber-800 border-amber-200',
  },
};

function formatTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatWindow(ms: number): string {
  if (ms >= 60_000) return `${Math.round(ms / 60_000)}m window`;
  return `${Math.round(ms / 1000)}s window`;
}

function SignalRow({ signal }: { signal: EvaluatedSignal }) {
  const badge = AVAILABILITY_BADGE[signal.availability] ?? AVAILABILITY_BADGE.unavailable;
  return (
    <li
      data-engagement-signal={signal.category}
      data-engagement-availability={signal.availability}
      className="px-3 py-2.5 space-y-1"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-[#0F172A] truncate">{signal.label}</span>
        <span
          className={`inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-medium shrink-0 ${badge.className}`}
        >
          {badge.label}
        </span>
      </div>
      <p className="text-[11px] text-[#334155] leading-snug">{signal.summary}</p>
      <div className="flex items-center justify-between gap-2 text-[10px] text-[#334155]">
        <span>{formatWindow(signal.validityWindowMs)}</span>
        <span className="font-mono tabular-nums">
          {signal.timestamp ? formatTime(signal.timestamp) : 'No timestamp'}
        </span>
      </div>
    </li>
  );
}

export function EngagementInsightsPanel({
  evaluation,
  participantName,
  role,
  hostAggregate,
  isLoadingAggregate,
  aggregateError,
  onRefreshAggregate,
  onOpenHostDashboard,
  moderationSlot,
}: EngagementInsightsPanelProps) {
  const style = INDICATOR_STYLE[evaluation.indicator] ?? INDICATOR_STYLE.insufficient_data;
  const StatusIcon = style.icon;

  return (
    <div
      data-engagement-insights-panel
      data-engagement-indicator={evaluation.indicator}
      className="flex flex-col h-full min-h-0 bg-[#FFFFFF]"
    >
      <div className="flex-1 min-h-0 overflow-y-auto synora-scroll p-3.5 space-y-3.5">
        {/* Header */}
        <div className="flex items-center justify-between gap-2 pb-2 border-b border-[#E2E8F0]">
          <div className="min-w-0">
            <div className="text-xs font-semibold text-[#0F172A] truncate flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-[#0284C7] shrink-0" />
              <span>Engagement Insights</span>
            </div>
            <div className="text-[11px] text-[#334155]">
              Rule-based · Phase 4.3 · Private to {participantName} (You)
            </div>
          </div>
        </div>

        {/* Overall transparent rule-based indicator */}
        <div
          role="status"
          aria-live="polite"
          className={`rounded-lg border p-3 flex items-start gap-2.5 ${style.box}`}
        >
          <StatusIcon className={`w-5 h-5 shrink-0 mt-0.5 ${style.title}`} />
          <div className="min-w-0">
            <div className={`text-sm font-semibold ${style.title}`}>
              {evaluation.indicatorLabel}
            </div>
            <p className={`text-xs mt-0.5 leading-snug ${style.desc}`}>
              {evaluation.indicatorDescription}
            </p>
          </div>
        </div>

        {/* Phase 4.4 Chat & Spoken Language Safety Card */}
        {moderationSlot}

        {/* Signal Conflicts (if any) */}
        {evaluation.conflicts.length > 0 && (
          <div
            data-engagement-conflicts
            className="rounded-xl border border-amber-200 bg-amber-50/80 p-3 space-y-1 text-[11px] text-amber-900"
          >
            <div className="flex items-center gap-1.5 font-semibold">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span>Signal Context</span>
            </div>
            {evaluation.conflicts.map((note, idx) => (
              <p key={idx} className="leading-snug">
                {note}
              </p>
            ))}
          </div>
        )}

        {/* Signal Availability Matrix */}
        <section className="space-y-1.5">
          <div className="flex items-center justify-between text-[11px] font-semibold text-[#0F172A]">
            <span className="inline-flex items-center gap-1.5">
              <Activity className="w-3.5 h-3.5 text-[#0284C7]" />
              Signal Availability
            </span>
            <span className="text-[10px] font-normal text-[#334155]">
              {evaluation.availableCategories.length} active ·{' '}
              {evaluation.unavailableCategories.length} unavailable
            </span>
          </div>
          <ul className="rounded-xl border border-[#E2E8F0] divide-y divide-[#E2E8F0] bg-[#FFFFFF]">
            {evaluation.signals.map((sig) => (
              <SignalRow key={sig.category} signal={sig} />
            ))}
          </ul>
        </section>

        {/* Recent Voluntary Interactions */}
        <section className="space-y-1.5">
          <div className="text-[11px] font-semibold text-[#0F172A] inline-flex items-center gap-1.5">
            <MessageSquare className="w-3.5 h-3.5 text-[#0284C7]" />
            <span>Recent Voluntary Signals</span>
          </div>
          {evaluation.recentInteractions.length === 0 ? (
            <div className="rounded-xl border border-[#E2E8F0] bg-[#F0F9FF] px-3 py-3 text-[11px] text-[#334155] leading-snug">
              No recent voluntary interaction events in the current window. Quiet listening is
              normal and never penalized.
            </div>
          ) : (
            <ul
              data-engagement-recent-list
              className="rounded-xl border border-[#E2E8F0] divide-y divide-[#E2E8F0] bg-[#FFFFFF] text-[11px]"
            >
              {evaluation.recentInteractions.map((item) => (
                <li key={item.id} className="px-3 py-2 flex items-center justify-between gap-2">
                  <span className="text-[#0F172A] truncate">{item.label}</span>
                  <span className="text-[10px] font-mono text-[#334155] tabular-nums shrink-0">
                    {formatTime(item.timestamp)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* Host-Only Privacy-Conscious Aggregate (k >= 3 cohort minimum) */}
        {role === 'host' && (
          <section
            data-engagement-host-aggregate
            className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] p-3 space-y-2 text-[11px]"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="inline-flex items-center gap-1.5 font-semibold text-[#0F172A]">
                <Users className="w-3.5 h-3.5 text-[#0284C7]" />
                <span>Room Aggregate (Host Only)</span>
              </div>
              <button
                type="button"
                onClick={onRefreshAggregate}
                disabled={isLoadingAggregate}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[10px] font-medium text-[#334155] cursor-pointer disabled:opacity-50"
              >
                <RefreshCw
                  className={`w-3 h-3 text-[#0284C7] ${isLoadingAggregate ? 'animate-spin' : ''}`}
                />
                <span>Refresh</span>
              </button>
            </div>
            {aggregateError ? (
              <p className="text-rose-700">{aggregateError}</p>
            ) : hostAggregate?.aggregateAvailable ? (
              <dl className="grid grid-cols-3 gap-1.5 text-center">
                <div className="rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] px-1.5 py-1.5">
                  <dt className="text-[10px] text-[#334155]">Chatting</dt>
                  <dd className="font-mono font-semibold text-[#0F172A] tabular-nums">
                    {hostAggregate.recentChatParticipantsCount}
                  </dd>
                </div>
                <div className="rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] px-1.5 py-1.5">
                  <dt className="text-[10px] text-[#334155]">Hands Up</dt>
                  <dd className="font-mono font-semibold text-[#0F172A] tabular-nums">
                    {hostAggregate.activeHandsCount}
                  </dd>
                </div>
                <div className="rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] px-1.5 py-1.5">
                  <dt className="text-[10px] text-[#334155]">Reactions</dt>
                  <dd className="font-mono font-semibold text-[#0F172A] tabular-nums">
                    {hostAggregate.recentReactionParticipantsCount}
                  </dd>
                </div>
              </dl>
            ) : (
              <p className="text-[#334155] leading-snug">
                {hostAggregate?.note ||
                  'Anonymous aggregate counts require at least 3 opted-in participants to protect privacy.'}
              </p>
            )}
            {onOpenHostDashboard && (
              <button
                type="button"
                data-open-host-engagement-btn
                onClick={onOpenHostDashboard}
                className="w-full mt-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0F172A] hover:bg-[#1E293B] text-white text-[11px] font-medium transition-colors cursor-pointer"
              >
                <Users className="w-3.5 h-3.5" />
                <span>Open Host Engagement Dashboard</span>
              </button>
            )}
          </section>
        )}

        {/* Privacy, Consent & Limitations */}
        <div className="rounded-xl border border-[#E2E8F0] bg-[#F0F9FF]/65 p-3 space-y-2 text-[11px] text-[#334155] leading-relaxed">
          <div className="flex items-center gap-1.5 font-semibold text-[#0F172A]">
            <ShieldCheck className="w-3.5 h-3.5 text-[#0284C7] shrink-0" />
            <span>Privacy, Consent &amp; Limitations</span>
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-[10px] font-medium text-[#0F172A]">
            <span>
              Account opt-in: {evaluation.privacy.userConsentOptIn ? 'Enabled' : 'Disabled'}
            </span>
            <span>
              Meeting AI: {evaluation.privacy.meetingAiEnabled ? 'Enabled' : 'Disabled'}
            </span>
          </div>
          <ul className="list-disc pl-4 space-y-0.5 text-[10.5px]">
            {evaluation.limitations.map((item, idx) => (
              <li key={idx}>{item}</li>
            ))}
          </ul>
          <div className="flex items-center gap-2 pt-1 border-t border-[#E2E8F0] text-[10px] text-[#334155]">
            <MicOff className="w-3 h-3 shrink-0" />
            <span>Individual insights stay private to you and are never scored or ranked.</span>
          </div>
        </div>
      </div>
    </div>
  );
}
