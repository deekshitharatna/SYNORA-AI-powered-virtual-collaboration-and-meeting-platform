import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  CameraOff,
  CheckCircle2,
  Clock,
  EyeOff,
  Hand,
  Info,
  LayoutGrid,
  List,
  MessageSquare,
  Mic,
  MicOff,
  RefreshCw,
  Search,
  ShieldCheck,
  Users,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import type {
  HostConnectionStatus,
  HostParticipantClassificationStatus,
  HostParticipantEngagementCard,
  HostSpeechParticipationStatus,
} from '../../shared/engagementEngine';
import type { HostEngagementDashboardResponse } from '../services/apiClient';
import LiveEngagementDonutChart from './LiveEngagementDonutChart';

interface HostEngagementDashboardProps {
  meetingCode: string;
  meetingTitle: string;
  data: HostEngagementDashboardResponse | null;
  isLoading: boolean;
  isRefreshing: boolean;
  error: string | null;
  lastFetchedAt: string | null;
  onRefresh: () => void;
  onClose: () => void;
}

type StatusFilterKey = 'all' | HostParticipantClassificationStatus;
type ConnectionFilterKey = 'all' | HostConnectionStatus;
type VisualFilterKey = 'all' | 'available' | 'unavailable' | 'camera_off' | 'opted_out';
type SpeechFilterKey =
  | 'all'
  | 'recent_speech'
  | 'no_recent_speech'
  | 'mic_muted'
  | 'speech_unavailable'
  | 'analysis_disabled';
type InteractionFilterKey = 'all' | 'has_recent' | 'recent_chat' | 'recent_reaction' | 'hand_raised' | 'none';

const EXACT_PHASE7_NOTICE =
  'These indicators represent observable participation and signal availability. They do not measure cognitive attention or prove that participants are focused.';

const STATUS_FILTER_OPTIONS: Array<{ key: StatusFilterKey; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'multiple_signals_available', label: 'Multiple Signals' },
  { key: 'interaction_observed', label: 'Participation Observed' },
  { key: 'visual_signals_available', label: 'Visual Available' },
  { key: 'limited_signals', label: 'Limited' },
  { key: 'visual_signals_unavailable', label: 'Visual Unavailable' },
  { key: 'participant_opted_out', label: 'Opted Out' },
  { key: 'insufficient_data', label: 'Insufficient Data' },
  { key: 'disconnected', label: 'Disconnected' },
];

const CLASSIFICATION_TEXT_TONE: Record<HostParticipantClassificationStatus, string> = {
  multiple_signals_available: 'text-[#0F172A]',
  interaction_observed: 'text-[#0F172A]',
  visual_signals_available: 'text-[#0369A1]',
  limited_signals: 'text-[#334155]',
  visual_signals_unavailable: 'text-amber-800',
  participant_opted_out: 'text-[#334155]',
  insufficient_data: 'text-[#334155]',
  disconnected: 'text-[#334155]',
};

const SIGNAL_LIMITATION_TIPS = {
  faceVisibility:
    'Reports whether a face is visible in the local camera feed. Visible face does not prove focus, and hidden or off-camera state is never treated as inattentiveness.',
  headPose:
    'Coarse facing direction when supported by the browser. Looking off-axis often means reading notes, referencing another window, or using a second monitor.',
  speechParticipation:
    'Uses Silero VAD speech detection metadata (45s window) without storing audio or transcripts. Unmuted silence and muted microphones never count as speech or imply disengagement.',
  chatMetadata:
    'Uses recent chat message counts and timestamps only. Message text, tone, and system notices are never read or exposed here.',
  meetingActions:
    'Tracks voluntary emoji reactions and active hand raises. Quiet listening without reactions is valid participation.',
  overview:
    'Room totals separate connected and disconnected participants. Voluntary speech, chat, and interaction aggregates require at least k opted-in participants to protect privacy.',
};

function InfoTooltip({ text, label }: { text: string; label: string }) {
  const [open, setOpen] = useState(false);

  return (
    <span
      className="relative inline-flex items-center align-middle"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        aria-label={label}
        aria-expanded={open}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onClick={() => setOpen((prev) => !prev)}
        className="inline-flex items-center justify-center rounded-full text-[#64748B] hover:text-[#0F172A] focus:outline-none focus:ring-2 focus:ring-[#0284C7]/40 cursor-pointer"
      >
        <Info className="w-3.5 h-3.5" />
      </button>
      {open && (
        <span
          role="tooltip"
          className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 w-64 max-w-[75vw] rounded-lg border border-[#E2E8F0] bg-[#0F172A] px-3 py-2 text-[11px] font-normal leading-snug text-white shadow-md z-30 pointer-events-none"
        >
          {text}
        </span>
      )}
    </span>
  );
}

function formatClockTime(iso: string | null): string {
  if (!iso) return '—';
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return '—';
  return parsed.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatConfidence(card: HostParticipantEngagementCard): string | null {
  if (card.faceVisibility.confidence === null || !card.faceVisibility.confidenceType) {
    return null;
  }
  const pct = Math.round(card.faceVisibility.confidence * 100);
  if (card.faceVisibility.confidenceType === 'geometric_fit') {
    return `${pct}% pose fit`;
  }
  if (card.faceVisibility.confidenceType === 'heuristic') {
    return `${pct}% heuristic`;
  }
  return `${pct}% detector`;
}

function hasRecentVoluntaryParticipation(card: HostParticipantEngagementCard): boolean {
  if (card.connectionStatus === 'disconnected' || card.consentStatus === 'opted_out') {
    return false;
  }
  return (
    card.speechParticipation.isRecent ||
    card.chatInteraction.isRecent ||
    card.meetingActions.handRaised ||
    card.meetingActions.isRecent ||
    card.audioParticipation.status === 'recent_activity'
  );
}

function formatSpeechLabel(card: HostParticipantEngagementCard): string {
  if (card.connectionStatus === 'disconnected') return 'Disconnected';
  if (card.consentStatus === 'opted_out') return 'Analysis Disabled';
  if (card.speechParticipation.isRecent) {
    return card.speechParticipation.source === 'silero_vad'
      ? `${card.speechParticipation.label} (VAD)`
      : card.speechParticipation.label;
  }
  return card.speechParticipation.label;
}

function formatChatLabel(card: HostParticipantEngagementCard): string {
  if (card.connectionStatus === 'disconnected') return 'Disconnected';
  if (card.consentStatus === 'opted_out') return 'Opted out';
  if (card.chatInteraction.countInWindow > 0) {
    const n = card.chatInteraction.countInWindow;
    return `${card.chatInteraction.label} (${n})`;
  }
  return card.chatInteraction.label;
}

function formatReactionLabel(card: HostParticipantEngagementCard): string {
  if (card.connectionStatus === 'disconnected') return 'Disconnected';
  if (card.consentStatus === 'opted_out') return 'Opted out';
  if (!card.meetingActions.available) return 'Interaction Signal Unavailable';
  if (card.meetingActions.reactionCountInWindow > 0) {
    return `Recent Reaction (${card.meetingActions.reactionCountInWindow})`;
  }
  return 'No Recent Reaction';
}

function formatHandRaiseLabel(card: HostParticipantEngagementCard): string {
  if (card.connectionStatus === 'disconnected') return 'Disconnected';
  if (card.consentStatus === 'opted_out') return 'Opted out';
  if (!card.meetingActions.available) return 'Unavailable';
  return card.meetingActions.handRaised ? 'Hand Raised' : 'Not Raised';
}

function summarizeSignalChannels(card: HostParticipantEngagementCard): string {
  if (card.connectionStatus === 'disconnected') return 'None (disconnected)';
  if (card.consentStatus === 'opted_out') return 'Withheld (opted out)';
  const active: string[] = [];
  if (card.signalAvailability.visual === 'available') active.push('Visual');
  if (card.signalAvailability.speech === 'available' || card.signalAvailability.audio === 'available') {
    active.push('Speech');
  }
  if (card.signalAvailability.chat === 'available') active.push('Chat');
  if (card.signalAvailability.meetingActions === 'available') active.push('Actions');
  return active.length > 0
    ? `${card.availableSignalCount}/${card.totalTrackedChannels} (${active.join(', ')})`
    : `0/${card.totalTrackedChannels} channels`;
}

function matchesVisualFilter(
  card: HostParticipantEngagementCard,
  filter: VisualFilterKey,
): boolean {
  if (filter === 'all') return true;
  if (filter === 'opted_out') return card.consentStatus === 'opted_out';
  if (filter === 'available') {
    return (
      card.connectionStatus === 'connected' &&
      card.consentStatus === 'opted_in' &&
      card.signalAvailability.visual === 'available'
    );
  }
  if (filter === 'camera_off') {
    return (
      card.connectionStatus === 'connected' &&
      card.consentStatus !== 'opted_out' &&
      !card.cameraEnabled
    );
  }
  return (
    card.connectionStatus === 'disconnected' ||
    (card.consentStatus !== 'opted_out' && card.signalAvailability.visual !== 'available')
  );
}

function matchesSpeechFilter(
  card: HostParticipantEngagementCard,
  filter: SpeechFilterKey,
): boolean {
  if (filter === 'all') return true;
  if (card.connectionStatus === 'disconnected') return false;
  if (card.consentStatus === 'opted_out') {
    return filter === 'analysis_disabled';
  }
  const st: HostSpeechParticipationStatus = card.speechParticipation.status;
  if (filter === 'recent_speech') return st === 'recent_speech';
  if (filter === 'no_recent_speech') return st === 'no_recent_speech';
  if (filter === 'mic_muted') return st === 'mic_muted' || !card.micEnabled;
  if (filter === 'speech_unavailable') return st === 'speech_unavailable';
  return st === 'analysis_disabled' || st === 'opted_out';
}

function matchesInteractionFilter(
  card: HostParticipantEngagementCard,
  filter: InteractionFilterKey,
): boolean {
  if (filter === 'all') return true;
  if (filter === 'has_recent') return hasRecentVoluntaryParticipation(card);
  if (filter === 'none') return !hasRecentVoluntaryParticipation(card);
  if (card.connectionStatus === 'disconnected' || card.consentStatus === 'opted_out') return false;
  if (filter === 'recent_chat') return card.chatInteraction.isRecent;
  if (filter === 'recent_reaction') return card.meetingActions.reactionCountInWindow > 0;
  return card.meetingActions.handRaised;
}

function ParticipantCard({ card }: { card: HostParticipantEngagementCard }) {
  const isDisconnected = card.connectionStatus === 'disconnected';
  const isOptedOut = card.consentStatus === 'opted_out';
  const confidenceText = formatConfidence(card);
  const statusTone = CLASSIFICATION_TEXT_TONE[card.classification.status];
  const channelsSummary = summarizeSignalChannels(card);

  return (
    <article
      data-host-engagement-card={card.username}
      data-classification={card.classification.status}
      data-connection={card.connectionStatus}
      className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-xl p-5 flex flex-col gap-3.5 transition-colors hover:border-[#CBD5E1]"
    >
      {/* Header: Name + metadata + qualitative classification */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="font-display text-sm font-semibold text-[#0F172A] truncate">
            {card.displayName}
          </h3>
          <p className="text-xs text-[#334155] truncate mt-0.5">
            @{card.username}
            <span aria-hidden="true"> · </span>
            <span>{card.role === 'host' ? 'Host' : 'Participant'}</span>
            <span aria-hidden="true"> · </span>
            <span>{card.consentLabel}</span>
          </p>
        </div>

        <span
          className={`text-xs font-semibold text-right shrink-0 max-w-[52%] leading-snug ${statusTone}`}
        >
          {card.classification.label}
        </span>
      </div>

      {/* Connection & media state row */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-[#334155] pb-3 border-b border-[#E2E8F0]">
        <span
          data-connection-badge={card.connectionStatus}
          className={`inline-flex items-center gap-1.5 font-medium ${
            isDisconnected ? 'text-[#334155]' : 'text-[#0F172A]'
          }`}
        >
          {isDisconnected ? (
            <WifiOff className="w-3.5 h-3.5 text-[#334155]" />
          ) : (
            <Wifi className="w-3.5 h-3.5 text-[#0284C7]" />
          )}
          <span>{isDisconnected ? 'Disconnected' : 'Connected'}</span>
        </span>

        {!isDisconnected && (
          <>
            <span className="inline-flex items-center gap-1.5">
              {card.cameraEnabled ? (
                <Camera className="w-3.5 h-3.5 text-[#0284C7]" />
              ) : (
                <CameraOff className="w-3.5 h-3.5 text-[#334155]" />
              )}
              <span>{card.cameraEnabled ? 'Camera on' : 'Camera off'}</span>
            </span>

            <span className="inline-flex items-center gap-1.5">
              {card.micEnabled ? (
                <Mic className="w-3.5 h-3.5 text-[#0284C7]" />
              ) : (
                <MicOff className="w-3.5 h-3.5 text-[#334155]" />
              )}
              <span>{card.micEnabled ? 'Mic unmuted' : 'Muted'}</span>
            </span>

            {card.meetingActions.handRaised && !isOptedOut && (
              <span className="inline-flex items-center gap-1 text-amber-800 font-medium">
                <Hand className="w-3.5 h-3.5" />
                <span>Hand raised</span>
              </span>
            )}
          </>
        )}
      </div>

      {/* Plain-language classification summary */}
      <p className="text-[11px] text-[#334155] leading-relaxed -mt-0.5">
        {card.classification.description}
      </p>

      {isDisconnected ? (
        <div className="py-2 flex flex-col gap-2 text-xs text-[#334155] leading-relaxed">
          <div className="flex items-start gap-2.5">
            <WifiOff className="w-4 h-4 shrink-0 mt-0.5 text-[#334155]" />
            <p>
              All live visual and speech signals were cleared immediately when this participant left
              or lost connection.
            </p>
          </div>
          <div className="pt-2 border-t border-[#F0F9FF] flex items-center justify-between text-[11px]">
            <span className="text-[#334155]">Disconnected at</span>
            <span className="font-mono text-[#334155] tabular-nums">
              {formatClockTime(card.disconnectedAt)}
            </span>
          </div>
        </div>
      ) : isOptedOut ? (
        <div className="py-3 flex items-start gap-2.5 text-xs text-[#334155] leading-relaxed">
          <EyeOff className="w-4 h-4 shrink-0 mt-0.5 text-[#334155]" />
          <p>
            This participant opted out of engagement analytics. Visual, speech, chat, and voluntary
            interaction details are withheld immediately in respect of their privacy setting.
          </p>
        </div>
      ) : (
        <>
          {/* Multimodal signal readout (clean hairline rows) */}
          <dl className="divide-y divide-[#F0F9FF] text-xs">
            <div className="py-1.5 flex items-center justify-between gap-3">
              <dt className="text-[#334155] inline-flex items-center gap-1.5">
                <span>Face visibility</span>
                <InfoTooltip
                  label="About face visibility signal"
                  text={SIGNAL_LIMITATION_TIPS.faceVisibility}
                />
              </dt>
              <dd className="font-medium text-[#0F172A] text-right">
                {card.faceVisibility.label}
                {confidenceText && (
                  <span className="text-[#334155] font-mono font-normal tabular-nums">
                    {' '}
                    · {confidenceText}
                  </span>
                )}
              </dd>
            </div>
            <div className="py-1.5 flex items-center justify-between gap-3">
              <dt className="text-[#334155] inline-flex items-center gap-1.5">
                <span>Head pose</span>
                <InfoTooltip
                  label="About coarse head pose signal"
                  text={SIGNAL_LIMITATION_TIPS.headPose}
                />
              </dt>
              <dd className="font-medium text-[#0F172A] text-right">{card.headPose.label}</dd>
            </div>
            <div className="py-1.5 flex items-center justify-between gap-3">
              <dt className="text-[#334155] inline-flex items-center gap-1.5">
                <span>Speech activity</span>
                <InfoTooltip
                  label="About speech participation signal"
                  text={SIGNAL_LIMITATION_TIPS.speechParticipation}
                />
              </dt>
              <dd
                data-speech-status={card.speechParticipation.status}
                className={`font-medium text-right ${
                  card.speechParticipation.isRecent ? 'text-[#0F172A]' : 'text-[#0F172A]'
                }`}
              >
                {formatSpeechLabel(card)}
              </dd>
            </div>
            <div className="py-1.5 flex items-center justify-between gap-3">
              <dt className="text-[#334155] inline-flex items-center gap-1.5">
                <span>Recent chat</span>
                <InfoTooltip
                  label="About chat metadata signal"
                  text={SIGNAL_LIMITATION_TIPS.chatMetadata}
                />
              </dt>
              <dd
                data-chat-status={card.chatInteraction.status}
                className={`font-medium text-right ${
                  card.chatInteraction.isRecent ? 'text-[#0F172A]' : 'text-[#0F172A]'
                }`}
              >
                {formatChatLabel(card)}
              </dd>
            </div>
            <div className="py-1.5 flex items-center justify-between gap-3">
              <dt className="text-[#334155] inline-flex items-center gap-1.5">
                <span>Reactions</span>
                <InfoTooltip
                  label="About reactions signal"
                  text={SIGNAL_LIMITATION_TIPS.meetingActions}
                />
              </dt>
              <dd className="font-medium text-[#0F172A] text-right">{formatReactionLabel(card)}</dd>
            </div>
            <div className="py-1.5 flex items-center justify-between gap-3">
              <dt className="text-[#334155]">Hand raise</dt>
              <dd
                className={`font-medium text-right ${
                  card.meetingActions.handRaised ? 'text-amber-800' : 'text-[#0F172A]'
                }`}
              >
                {formatHandRaiseLabel(card)}
              </dd>
            </div>
            <div className="py-1.5 flex items-center justify-between gap-3">
              <dt className="text-[#334155]">Available channels</dt>
              <dd className="font-mono text-[#0F172A] tabular-nums text-right text-[11px]">
                {channelsSummary}
              </dd>
            </div>
            <div className="py-1.5 flex items-center justify-between gap-3">
              <dt className="text-[#334155]">Last signal update</dt>
              <dd className="font-mono text-[#334155] tabular-nums text-right">
                {formatClockTime(card.lastSignalUpdateAt)}
              </dd>
            </div>
          </dl>

          {/* Transparent rule-based explanation */}
          <div className="pt-2 border-t border-[#E2E8F0] space-y-1">
            <div className="text-[11px] font-semibold text-[#0F172A]">Why this label</div>
            <ul className="space-y-0.5 text-[11px] text-[#334155] leading-snug list-disc pl-4">
              {card.classification.explanation.map((reason, idx) => (
                <li key={idx}>{reason}</li>
              ))}
            </ul>
            {card.classification.unavailableSignals.length > 0 && (
              <p className="text-[10px] text-[#334155] pt-0.5">
                Unavailable: {card.classification.unavailableSignals.join(' · ')}
              </p>
            )}
          </div>
        </>
      )}
    </article>
  );
}

function ParticipantListRow({ card }: { card: HostParticipantEngagementCard }) {
  const isDisconnected = card.connectionStatus === 'disconnected';
  const isOptedOut = card.consentStatus === 'opted_out';
  const confidenceText = formatConfidence(card);

  return (
    <tr
      data-host-engagement-row={card.username}
      data-classification={card.classification.status}
      data-connection={card.connectionStatus}
      className="hover:bg-[#F0F9FF] transition-colors"
    >
      <td className="px-4 py-3 text-xs align-top">
        <div className="font-semibold text-[#0F172A] whitespace-nowrap">{card.displayName}</div>
        <div className="text-[11px] text-[#334155] whitespace-nowrap">
          @{card.username} · {card.role === 'host' ? 'Host' : 'Participant'}
        </div>
      </td>
      <td className="px-3 py-3 text-xs align-top whitespace-nowrap">
        <span
          className={`inline-flex items-center gap-1.5 font-medium ${
            isDisconnected ? 'text-[#334155]' : 'text-[#0F172A]'
          }`}
        >
          {isDisconnected ? (
            <WifiOff className="w-3.5 h-3.5 text-[#334155]" />
          ) : (
            <Wifi className="w-3.5 h-3.5 text-[#0284C7]" />
          )}
          <span>{isDisconnected ? 'Disconnected' : 'Connected'}</span>
        </span>
      </td>
      <td className="px-3 py-3 text-xs align-top whitespace-nowrap">
        <span className={`font-semibold ${CLASSIFICATION_TEXT_TONE[card.classification.status]}`}>
          {card.classification.label}
        </span>
      </td>
      <td className="px-3 py-3 text-xs text-[#334155] align-top whitespace-nowrap">
        {isDisconnected
          ? '—'
          : `${card.cameraEnabled ? 'Cam on' : 'Cam off'} · ${card.micEnabled ? 'Unmuted' : 'Muted'}`}
      </td>
      <td className="px-3 py-3 text-xs text-[#0F172A] align-top whitespace-nowrap">
        {isDisconnected ? (
          <span className="text-[#334155]">Disconnected</span>
        ) : isOptedOut ? (
          <span className="text-[#334155]">Opted out</span>
        ) : (
          <div>
            <div>
              {card.faceVisibility.label}
              {confidenceText && (
                <span className="text-[#334155] font-mono tabular-nums"> · {confidenceText}</span>
              )}
            </div>
            <div className="text-[11px] text-[#334155]">Pose: {card.headPose.label}</div>
          </div>
        )}
      </td>
      <td className="px-3 py-3 text-xs text-[#0F172A] align-top whitespace-nowrap">
        {isDisconnected ? (
          <span className="text-[#334155]">Disconnected</span>
        ) : isOptedOut ? (
          <span className="text-[#334155]">Analysis Disabled</span>
        ) : (
          <span className={card.speechParticipation.isRecent ? 'font-medium text-[#0F172A]' : ''}>
            {formatSpeechLabel(card)}
          </span>
        )}
      </td>
      <td className="px-3 py-3 text-xs text-[#0F172A] align-top whitespace-nowrap">
        {isDisconnected ? (
          <span className="text-[#334155]">Cleared</span>
        ) : isOptedOut ? (
          <span className="text-[#334155]">Opted out</span>
        ) : (
          <div>
            <div>{formatChatLabel(card)}</div>
            <div className="text-[11px] text-[#334155]">
              {formatReactionLabel(card)} · {formatHandRaiseLabel(card)}
            </div>
          </div>
        )}
      </td>
      <td className="px-3 py-3 text-xs font-mono text-[#0F172A] tabular-nums text-right align-top whitespace-nowrap">
        {isOptedOut || isDisconnected
          ? '—'
          : `${card.availableSignalCount}/${card.totalTrackedChannels}`}
      </td>
      <td className="px-4 py-3 text-xs font-mono text-[#334155] tabular-nums text-right align-top whitespace-nowrap">
        {formatClockTime(isDisconnected ? card.disconnectedAt : card.lastSignalUpdateAt)}
      </td>
    </tr>
  );
}

export function HostEngagementDashboard({
  meetingCode,
  meetingTitle,
  data,
  isLoading,
  isRefreshing,
  error,
  lastFetchedAt,
  onRefresh,
  onClose,
}: HostEngagementDashboardProps) {
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilterKey>('all');
  const [connectionFilter, setConnectionFilter] = useState<ConnectionFilterKey>('all');
  const [visualFilter, setVisualFilter] = useState<VisualFilterKey>('all');
  const [speechFilter, setSpeechFilter] = useState<SpeechFilterKey>('all');
  const [interactionFilter, setInteractionFilter] = useState<InteractionFilterKey>('all');

  const participants = data?.participants ?? [];
  const overview = data?.overview ?? null;

  const hasActiveFilters =
    searchQuery.trim().length > 0 ||
    statusFilter !== 'all' ||
    connectionFilter !== 'all' ||
    visualFilter !== 'all' ||
    speechFilter !== 'all' ||
    interactionFilter !== 'all';

  const clearAllFilters = () => {
    setSearchQuery('');
    setStatusFilter('all');
    setConnectionFilter('all');
    setVisualFilter('all');
    setSpeechFilter('all');
    setInteractionFilter('all');
  };

  const filteredParticipants = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return participants.filter((p) => {
      if (statusFilter !== 'all' && p.classification.status !== statusFilter) {
        return false;
      }
      if (connectionFilter !== 'all' && p.connectionStatus !== connectionFilter) {
        return false;
      }
      if (!matchesVisualFilter(p, visualFilter)) {
        return false;
      }
      if (!matchesSpeechFilter(p, speechFilter)) {
        return false;
      }
      if (!matchesInteractionFilter(p, interactionFilter)) {
        return false;
      }
      if (!q) return true;
      return (
        p.displayName.toLowerCase().includes(q) ||
        p.username.toLowerCase().includes(q) ||
        p.classification.label.toLowerCase().includes(q)
      );
    });
  }, [
    participants,
    searchQuery,
    statusFilter,
    connectionFilter,
    visualFilter,
    speechFilter,
    interactionFilter,
  ]);

  return (
    <section
      aria-label="Host Engagement Intelligence Dashboard"
      data-host-engagement-dashboard
      className="fixed inset-0 z-50 bg-[#FFFFFF] flex flex-col overflow-hidden"
    >
      {/* Clean single-row header */}
      <header className="h-14 shrink-0 bg-[#FFFFFF] border-b border-[#E2E8F0] px-4 sm:px-6 flex items-center justify-between gap-4">
        <div className="min-w-0 flex items-center gap-3">
          <h2 className="font-display text-base font-bold text-[#0F172A] whitespace-nowrap shrink-0">
            Host Engagement Intelligence
          </h2>
          <span aria-hidden="true" className="hidden sm:inline text-[#CBD5E1]">
            /
          </span>
          <span className="hidden sm:inline text-xs text-[#334155] truncate">
            {meetingTitle} · {meetingCode}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {lastFetchedAt && (
            <span className="hidden md:inline-flex items-center gap-1.5 text-[11px] font-mono text-[#334155] tabular-nums mr-1 whitespace-nowrap">
              <Clock className="w-3.5 h-3.5 text-[#0284C7]" />
              Updated {formatClockTime(lastFetchedAt)}
            </span>
          )}
          <button
            type="button"
            data-host-engagement-refresh-btn
            onClick={onRefresh}
            disabled={isLoading || isRefreshing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-xs font-medium text-[#0F172A] transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 text-[#0284C7] ${isLoading || isRefreshing ? 'animate-spin' : ''}`}
            />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            data-host-engagement-close-btn
            onClick={onClose}
            aria-label="Return to meeting stage"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0F172A] hover:bg-[#1E293B] text-xs font-medium text-white transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <X className="w-3.5 h-3.5" />
            <span>Back to Meeting</span>
          </button>
        </div>
      </header>

      {/* Scrollable workspace body */}
      <div className="flex-1 min-h-0 overflow-y-auto synora-scroll">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6 space-y-5">
          {/* Error state */}
          {error && (
            <div
              role="alert"
              data-host-engagement-error
              className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 flex items-center justify-between gap-3 text-xs text-rose-900"
            >
              <div className="flex items-center gap-2 min-w-0">
                <AlertTriangle className="w-4 h-4 shrink-0 text-rose-600" />
                <span className="truncate">{error}</span>
              </div>
              <button
                type="button"
                onClick={onRefresh}
                className="px-3 py-1 rounded-md border border-rose-300 bg-white hover:bg-rose-50 font-semibold text-rose-800 cursor-pointer whitespace-nowrap shrink-0"
              >
                Retry
              </button>
            </div>
          )}

          {/* Room-level Meeting Intelligence Overview (11 real multimodal metrics + cohort/availability) */}
          {isLoading && !overview ? (
            <div
              data-host-engagement-loading
              className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-px bg-[#E2E8F0] border border-[#E2E8F0] rounded-xl overflow-hidden"
            >
              {Array.from({ length: 12 }).map((_, idx) => (
                <div key={idx} className="bg-[#FFFFFF] p-3.5 space-y-2 animate-pulse">
                  <div className="h-3 w-20 bg-[#F0F9FF] rounded" />
                  <div className="h-6 w-10 bg-[#F0F9FF] rounded" />
                </div>
              ))}
            </div>
          ) : overview ? (
            <section aria-label="Meeting Intelligence Overview" className="space-y-2.5">
              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-px bg-[#E2E8F0] border border-[#E2E8F0] rounded-xl overflow-hidden">
                <div className="bg-[#FFFFFF] p-3.5">
                  <div className="text-[11px] text-[#334155] leading-tight">Total Participants</div>
                  <div
                    data-overview-total
                    className="mt-1 font-mono text-xl font-semibold text-[#0F172A] tabular-nums"
                  >
                    {overview.totalParticipants}
                  </div>
                </div>
                <div className="bg-[#FFFFFF] p-3.5">
                  <div className="text-[11px] text-[#334155] leading-tight">Connected</div>
                  <div
                    data-overview-connected
                    className="mt-1 font-mono text-xl font-semibold text-[#0284C7] tabular-nums"
                  >
                    {overview.connectedParticipants}
                  </div>
                </div>
                <div className="bg-[#FFFFFF] p-3.5">
                  <div className="text-[11px] text-[#334155] leading-tight">Visual Available</div>
                  <div
                    data-overview-visual
                    className="mt-1 font-mono text-xl font-semibold text-[#0F172A] tabular-nums"
                  >
                    {overview.visualSignalsAvailableCount}
                  </div>
                </div>
                <div className="bg-[#FFFFFF] p-3.5">
                  <div className="text-[11px] text-[#334155] leading-tight">Recent Speech</div>
                  <div
                    data-overview-speech
                    className="mt-1 font-mono text-xl font-semibold text-[#0F172A] tabular-nums"
                  >
                    {overview.aggregatePrivacyGate.cohortMet
                      ? (overview.recentSpeechCount ?? 0)
                      : '—'}
                  </div>
                  {!overview.aggregatePrivacyGate.cohortMet && (
                    <div className="text-[10px] text-[#334155] mt-0.5 leading-tight">
                      Min {overview.aggregatePrivacyGate.minCohortRequired} opted in
                    </div>
                  )}
                </div>
                <div className="bg-[#FFFFFF] p-3.5">
                  <div className="text-[11px] text-[#334155] leading-tight">Recent Chat</div>
                  <div
                    data-overview-chat
                    className="mt-1 font-mono text-xl font-semibold text-[#0F172A] tabular-nums"
                  >
                    {overview.aggregatePrivacyGate.cohortMet
                      ? (overview.recentChatCount ?? 0)
                      : '—'}
                  </div>
                  {!overview.aggregatePrivacyGate.cohortMet && (
                    <div className="text-[10px] text-[#334155] mt-0.5 leading-tight">
                      Min {overview.aggregatePrivacyGate.minCohortRequired} opted in
                    </div>
                  )}
                </div>
                <div className="bg-[#FFFFFF] p-3.5">
                  <div className="text-[11px] text-[#334155] leading-tight">
                    Voluntary Interactions
                  </div>
                  <div
                    data-overview-interactions
                    className="mt-1 font-mono text-xl font-semibold text-[#0F172A] tabular-nums"
                  >
                    {overview.aggregatePrivacyGate.cohortMet
                      ? (overview.recentVoluntaryInteractionsCount ?? 0)
                      : '—'}
                  </div>
                  {!overview.aggregatePrivacyGate.cohortMet && (
                    <div className="text-[10px] text-[#334155] mt-0.5 leading-tight">
                      Min {overview.aggregatePrivacyGate.minCohortRequired} opted in
                    </div>
                  )}
                </div>
                <div className="bg-[#FFFFFF] p-3.5">
                  <div className="text-[11px] text-[#334155] leading-tight">Multiple Signals</div>
                  <div
                    data-overview-multiple
                    className="mt-1 font-mono text-xl font-semibold text-[#0F172A] tabular-nums"
                  >
                    {overview.multipleSignalsObservedCount}
                  </div>
                </div>
                <div className="bg-[#FFFFFF] p-3.5">
                  <div className="text-[11px] text-[#334155] leading-tight">Limited Signals</div>
                  <div
                    data-overview-limited
                    className="mt-1 font-mono text-xl font-semibold text-[#0F172A] tabular-nums"
                  >
                    {overview.limitedSignalAvailabilityCount}
                  </div>
                </div>
                <div className="bg-[#FFFFFF] p-3.5">
                  <div className="text-[11px] text-[#334155] leading-tight">Opted Out</div>
                  <div
                    data-overview-opted-out
                    className="mt-1 font-mono text-xl font-semibold text-[#0F172A] tabular-nums"
                  >
                    {overview.optedOutParticipants}
                  </div>
                </div>
                <div className="bg-[#FFFFFF] p-3.5">
                  <div className="text-[11px] text-[#334155] leading-tight">Insufficient Data</div>
                  <div
                    data-overview-insufficient
                    className="mt-1 font-mono text-xl font-semibold text-[#0F172A] tabular-nums"
                  >
                    {overview.insufficientDataCount}
                  </div>
                </div>
                <div className="bg-[#FFFFFF] p-3.5">
                  <div className="text-[11px] text-[#334155] leading-tight">Disconnected</div>
                  <div
                    data-overview-disconnected
                    className="mt-1 font-mono text-xl font-semibold text-[#334155] tabular-nums"
                  >
                    {overview.disconnectedParticipants}
                  </div>
                </div>
                <div className="bg-[#FFFFFF] p-3.5">
                  <div className="text-[11px] text-[#334155] leading-tight">Opted-In Cohort</div>
                  <div
                    data-overview-cohort
                    className="mt-1 font-mono text-xl font-semibold text-[#0284C7] tabular-nums"
                  >
                    {overview.optedInParticipants}
                  </div>
                  <div className="text-[10px] text-[#334155] mt-0.5 leading-tight">
                    {overview.aggregatePrivacyGate.cohortMet
                      ? 'Aggregate unlocked'
                      : `Requires ≥${overview.aggregatePrivacyGate.minCohortRequired}`}
                  </div>
                </div>
              </div>

              {/* Exact Phase 7 interpretation notice + live signal summary */}
              <div className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] px-4 py-2.5 flex flex-col md:flex-row md:items-center justify-between gap-2 text-xs">
                <p
                  data-phase7-notice
                  className="text-[#0F172A] font-medium flex items-start md:items-center gap-2 leading-snug"
                >
                  <ShieldCheck className="w-4 h-4 text-[#0284C7] shrink-0 mt-0.5 md:mt-0" />
                  <span>{EXACT_PHASE7_NOTICE}</span>
                  <InfoTooltip
                    label="About overview metrics"
                    text={SIGNAL_LIMITATION_TIPS.overview}
                  />
                </p>
                <span
                  data-overview-availability
                  className="text-[11px] font-semibold text-[#0284C7] whitespace-nowrap shrink-0"
                >
                  {overview.overallSignalAvailabilityLabel}
                </span>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#334155] px-1">
                <span>{overview.overallSignalAvailabilityNote}</span>
                {overview.aggregatePrivacyGate.cohortMet ? (
                  <span className="font-mono tabular-nums">
                    Aggregate (k≥{overview.aggregatePrivacyGate.minCohortRequired}):{' '}
                    {overview.recentSpeechParticipantsCount ?? 0} speaking ·{' '}
                    {overview.recentChatParticipantsCount ?? 0} chatting ·{' '}
                    {overview.activeHandsCount ?? 0} hands up ·{' '}
                    {overview.recentReactionParticipantsCount ?? 0} reactions
                  </span>
                ) : (
                  <span>{overview.aggregatePrivacyGate.note}</span>
                )}
              </div>
            </section>
          ) : null}

          {/* Unified Live Participation Distribution Donut Graph (Phase 9) */}
          <LiveEngagementDonutChart
            distribution={overview?.categoryDistribution ?? null}
            meetingStatus={data?.meetingStatus}
            meetingAiEnabled={data?.meetingAiEnabled}
            isLoading={isLoading}
            isRefreshing={isRefreshing}
            lastUpdatedAt={lastFetchedAt ?? data?.evaluatedAt ?? null}
            activeStatusFilter={statusFilter}
            onSelectStatusFilter={setStatusFilter}
            onRefresh={onRefresh}
          />

          {/* Search, Multimodal Filters & View Mode Toolbar */}
          <div className="space-y-2.5 pt-1">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div className="flex flex-col sm:flex-row sm:items-center gap-3 flex-1 min-w-0">
                <label className="relative flex-1 max-w-xs">
                  <Search className="w-3.5 h-3.5 text-[#334155] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="search"
                    data-host-engagement-search
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search name or username..."
                    aria-label="Search participants"
                    className="w-full h-9 pl-9 pr-3 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] text-xs text-[#0F172A] placeholder:text-[#64748B] focus:outline-none focus:border-[#0284C7]"
                  />
                </label>

                <div
                  role="group"
                  aria-label="Filter by qualitative status"
                  className="flex items-center gap-1 p-1 bg-[#E0F2FE] rounded-lg overflow-x-auto synora-scroll"
                >
                  {STATUS_FILTER_OPTIONS.map((opt) => {
                    const active = statusFilter === opt.key;
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        data-status-filter={opt.key}
                        onClick={() => setStatusFilter(opt.key)}
                        className={`px-2.5 py-1 rounded-md text-[11px] font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                          active
                            ? 'bg-[#FFFFFF] text-[#0F172A] shadow-xs'
                            : 'text-[#334155] hover:text-[#0F172A]'
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex items-center gap-1 p-1 bg-[#E0F2FE] rounded-lg self-start lg:self-auto shrink-0">
                <button
                  type="button"
                  data-view-mode="grid"
                  onClick={() => setViewMode('grid')}
                  aria-pressed={viewMode === 'grid'}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-medium cursor-pointer transition-colors whitespace-nowrap ${
                    viewMode === 'grid'
                      ? 'bg-[#FFFFFF] text-[#0F172A] shadow-xs'
                      : 'text-[#334155] hover:text-[#0F172A]'
                  }`}
                >
                  <LayoutGrid className="w-3.5 h-3.5" />
                  <span>Grid</span>
                </button>
                <button
                  type="button"
                  data-view-mode="list"
                  onClick={() => setViewMode('list')}
                  aria-pressed={viewMode === 'list'}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-medium cursor-pointer transition-colors whitespace-nowrap ${
                    viewMode === 'list'
                      ? 'bg-[#FFFFFF] text-[#0F172A] shadow-xs'
                      : 'text-[#334155] hover:text-[#0F172A]'
                  }`}
                >
                  <List className="w-3.5 h-3.5" />
                  <span>List</span>
                </button>
              </div>
            </div>

            {/* Secondary facet filters: Connection, Visual, Speech, Interactions */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label="Filter by connection state"
                  data-filter-connection
                  value={connectionFilter}
                  onChange={(e) => setConnectionFilter(e.target.value as ConnectionFilterKey)}
                  className="h-8 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] px-2.5 text-[11px] font-medium text-[#0F172A] focus:outline-none focus:border-[#0284C7] cursor-pointer"
                >
                  <option value="all">All connections</option>
                  <option value="connected">Connected only</option>
                  <option value="disconnected">Disconnected only</option>
                </select>

                <select
                  aria-label="Filter by visual signal availability"
                  data-filter-visual
                  value={visualFilter}
                  onChange={(e) => setVisualFilter(e.target.value as VisualFilterKey)}
                  className="h-8 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] px-2.5 text-[11px] font-medium text-[#0F172A] focus:outline-none focus:border-[#0284C7] cursor-pointer"
                >
                  <option value="all">All visual states</option>
                  <option value="available">Visual signals available</option>
                  <option value="unavailable">Visual signals unavailable</option>
                  <option value="camera_off">Camera off</option>
                  <option value="opted_out">Opted out</option>
                </select>

                <select
                  aria-label="Filter by speech participation status"
                  data-filter-speech
                  value={speechFilter}
                  onChange={(e) => setSpeechFilter(e.target.value as SpeechFilterKey)}
                  className="h-8 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] px-2.5 text-[11px] font-medium text-[#0F172A] focus:outline-none focus:border-[#0284C7] cursor-pointer"
                >
                  <option value="all">All speech states</option>
                  <option value="recent_speech">Recent speech activity</option>
                  <option value="no_recent_speech">Unmuted (no recent speech)</option>
                  <option value="mic_muted">Microphone muted</option>
                  <option value="speech_unavailable">Speech signal unavailable</option>
                  <option value="analysis_disabled">Speech analysis disabled</option>
                </select>

                <select
                  aria-label="Filter by chat and voluntary interactions"
                  data-filter-interaction
                  value={interactionFilter}
                  onChange={(e) => setInteractionFilter(e.target.value as InteractionFilterKey)}
                  className="h-8 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] px-2.5 text-[11px] font-medium text-[#0F172A] focus:outline-none focus:border-[#0284C7] cursor-pointer"
                >
                  <option value="all">All interaction states</option>
                  <option value="has_recent">Any recent participation</option>
                  <option value="recent_chat">Recent chat activity</option>
                  <option value="recent_reaction">Recent reaction</option>
                  <option value="hand_raised">Hand raised</option>
                  <option value="none">No recent interaction</option>
                </select>

                {hasActiveFilters && (
                  <button
                    type="button"
                    data-clear-filters-btn
                    onClick={clearAllFilters}
                    className="h-8 px-2.5 rounded-lg text-[11px] font-medium text-[#0F172A] hover:bg-[#F0F9FF] transition-colors cursor-pointer"
                  >
                    Clear filters
                  </button>
                )}
              </div>

              {participants.length > 0 && (
                <span className="text-[11px] font-mono text-[#334155] tabular-nums">
                  Showing {filteredParticipants.length} of {participants.length}
                </span>
              )}
            </div>
          </div>

          {/* Participant Cards / List */}
          {isLoading && participants.length === 0 ? (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {Array.from({ length: 3 }).map((_, idx) => (
                <div
                  key={idx}
                  className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-xl p-5 space-y-3 animate-pulse"
                >
                  <div className="h-4 w-32 bg-[#F0F9FF] rounded" />
                  <div className="h-3 w-48 bg-[#F0F9FF] rounded" />
                  <div className="h-24 w-full bg-[#FFFFFF] rounded" />
                </div>
              ))}
            </div>
          ) : participants.length === 0 ? (
            <div
              data-host-engagement-empty
              className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-xl p-12 text-center space-y-3"
            >
              <Users className="w-7 h-7 text-[#0284C7] mx-auto" />
              <h3 className="font-display text-sm font-semibold text-[#0F172A]">
                No participants have joined this meeting room yet
              </h3>
              <p className="text-xs text-[#334155] max-w-md mx-auto leading-relaxed">
                Participant intelligence cards will appear automatically as people join and live
                observable signals become available.
              </p>
              <button
                type="button"
                onClick={onRefresh}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-xs font-medium text-[#0F172A] cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5 text-[#0284C7]" />
                <span>Refresh Roster</span>
              </button>
            </div>
          ) : filteredParticipants.length === 0 ? (
            <div className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-xl p-10 text-center space-y-2">
              <p className="text-sm font-semibold text-[#0F172A]">
                No participants match your current filters
              </p>
              <p className="text-xs text-[#334155]">
                Try clearing your search text or resetting the active filter dropdowns.
              </p>
              <button
                type="button"
                onClick={clearAllFilters}
                className="mt-1 px-3 py-1.5 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-xs font-medium text-[#0F172A] cursor-pointer"
              >
                Clear filters
              </button>
            </div>
          ) : viewMode === 'grid' ? (
            <div
              data-host-engagement-grid
              className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4"
            >
              {filteredParticipants.map((card) => (
                <ParticipantCard key={card.socketId} card={card} />
              ))}
            </div>
          ) : (
            <div
              data-host-engagement-list
              className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-xl overflow-x-auto synora-scroll"
            >
              <table className="w-full text-left border-collapse min-w-[1040px]">
                <thead>
                  <tr className="border-b border-[#E2E8F0] bg-[#FFFFFF] text-[11px] font-semibold text-[#334155]">
                    <th className="px-4 py-2.5">Participant</th>
                    <th className="px-3 py-2.5">Connection</th>
                    <th className="px-3 py-2.5">Observable State</th>
                    <th className="px-3 py-2.5">Media</th>
                    <th className="px-3 py-2.5">Visual &amp; Pose</th>
                    <th className="px-3 py-2.5">Speech Activity</th>
                    <th className="px-3 py-2.5">Chat &amp; Actions</th>
                    <th className="px-3 py-2.5 text-right">Channels</th>
                    <th className="px-4 py-2.5 text-right">Last Update</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E2E8F0]">
                  {filteredParticipants.map((card) => (
                    <ParticipantListRow key={card.socketId} card={card} />
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Privacy & Non-Punitive Interpretation Notice */}
          <footer className="border-t border-[#E2E8F0] pt-5 flex flex-col md:flex-row md:items-start justify-between gap-4 text-[11px] text-[#334155] leading-relaxed">
            <div className="flex items-start gap-2.5 max-w-3xl">
              <ShieldCheck className="w-4 h-4 text-[#0284C7] shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="font-semibold text-[#0F172A]">
                  Observable signals only · Privacy-conscious &amp; non-punitive
                </p>
                <p>
                  SYNORA does not compute attention percentages, track eye gaze, recognize
                  emotions, or infer cognitive focus. Muted microphones, cameras off, disconnection,
                  and silence are never treated as disengagement or inattentiveness. No raw video
                  frames, facial landmarks, head angles, audio recordings, speech transcripts, or
                  chat message text are stored or exposed.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-3 shrink-0 text-[11px] text-[#334155]">
              <span className="inline-flex items-center gap-1">
                <CheckCircle2 className="w-3.5 h-3.5 text-[#0284C7]" />
                <span>Host-only view</span>
              </span>
              <span className="inline-flex items-center gap-1">
                <MessageSquare className="w-3.5 h-3.5 text-[#0284C7]" />
                <span>Polls unavailable</span>
              </span>
            </div>
          </footer>
        </div>
      </div>
    </section>
  );
}
