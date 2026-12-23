import { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  MessageSquare,
  Mic,
  MicOff,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  UserMinus,
  UserPlus,
  X,
} from 'lucide-react';
import type {
  HostModerationSummary,
  MeetingSettings,
  ModerationPolicyConfig,
  ParticipantModerationSnapshot,
  RejoinRequestRecord,
  SevereThreatPolicy,
  SpeechToxicityAnalysisResponse,
} from '../services/apiClient';
import type {
  SpeechDiagnosticsSnapshot,
  SpeechModerationDisplayStatus,
  SpeechModerationUiState,
} from '../hooks/useSpeechModeration';
import { PendingRejoinRequestsSection } from './PendingRejoinRequestsSection';

interface ModerationStatusCardProps {
  role: 'host' | 'participant';
  meetingToxicityEnabled: boolean;
  meetingChatToxicityEnabled?: boolean;
  meetingSpokenToxicityEnabled?: boolean;
  userConsentOptIn: boolean;
  chatServiceAvailable: boolean | null;
  speechServiceAvailable: boolean | null;
  speechEngineName?: string | null;
  speechState: SpeechModerationUiState;
  speechDisplayStatus: SpeechModerationDisplayStatus;
  speechEnabledByUser: boolean;
  speechPaused: boolean;
  speechConsentedThisMeeting: boolean;
  speechLanguageHint: 'auto' | 'en' | 'te';
  speechDiagnostics?: SpeechDiagnosticsSnapshot | null;
  speechLastResult: SpeechToxicityAnalysisResponse | null;
  speechStatusMessage: string | null;
  speechError: string | null;
  onToggleSpeech: () => void;
  onToggleSpeechPause: () => void;
  onToggleSpeechConsent: () => void;
  onChangeLanguageHint: (hint: 'auto' | 'en' | 'te') => void;
  onClearSpeechResult: () => void;
  // Continuous moderation & automatic removal props
  policy: ModerationPolicyConfig;
  myState: ParticipantModerationSnapshot | null;
  hostSummary: HostModerationSummary | null;
  isSavingPolicy: boolean;
  actionFeedback: string | null;
  actionError: string | null;
  onRefreshModeration: () => void;
  onUpdatePolicy: (partial: Partial<MeetingSettings>) => Promise<boolean>;
  onDismissViolations: (username: string, eventId?: string) => Promise<boolean>;
  onAllowRejoin: (username: string) => Promise<boolean>;
  pendingRejoinRequests?: RejoinRequestRecord[];
  resolvingRejoinRequestId?: string | null;
  onApproveRejoinRequest?: (requestId: string) => Promise<boolean>;
  onRejectRejoinRequest?: (requestId: string) => Promise<boolean>;
  onSubmitAppeal: (note: string, eventId?: string) => Promise<boolean>;
  onManualRemoveParticipant?: (username: string) => void;
}

const SPEECH_STATE_LABEL: Record<SpeechModerationUiState, { label: string; className: string }> = {
  disabled_user: { label: 'Off', className: 'bg-[#F0F9FF] text-[#334155] border-[#E2E8F0]' },
  disabled_consent: {
    label: 'Consent Off',
    className: 'bg-[#F0F9FF] text-[#334155] border-[#E2E8F0]',
  },
  disabled_meeting: {
    label: 'Host Disabled',
    className: 'bg-[#F0F9FF] text-[#334155] border-[#E2E8F0]',
  },
  muted: { label: 'Mic Muted', className: 'bg-[#F0F9FF] text-[#334155] border-[#E2E8F0]' },
  permission_missing: {
    label: 'No Mic Permission',
    className: 'bg-amber-50 text-amber-800 border-amber-200',
  },
  track_unavailable: {
    label: 'No Audio Track',
    className: 'bg-amber-50 text-amber-800 border-amber-200',
  },
  service_unavailable: {
    label: 'Unavailable',
    className: 'bg-amber-50 text-amber-800 border-amber-200',
  },
  inactive_room: {
    label: 'Not Joined',
    className: 'bg-[#F0F9FF] text-[#334155] border-[#E2E8F0]',
  },
  listening: {
    label: 'Listening (Local)',
    className: 'bg-[#F0F9FF] text-[#0F172A] border-[#38BDF8]/50',
  },
  analyzing: {
    label: 'Analyzing…',
    className: 'bg-[#F0F9FF] text-[#0F172A] border-[#38BDF8]/50',
  },
  no_speech: {
    label: 'No Speech',
    className: 'bg-[#F0F9FF] text-[#334155] border-[#E2E8F0]',
  },
  insufficient_confidence: {
    label: 'Low Confidence',
    className: 'bg-amber-50 text-amber-800 border-amber-200',
  },
  unsupported_language: {
    label: 'Unsupported Lang',
    className: 'bg-amber-50 text-amber-800 border-amber-200',
  },
  safe: {
    label: 'No Flag',
    className: 'bg-[#F0F9FF] text-[#0F172A] border-[#38BDF8]/50',
  },
  flagged: {
    label: 'Review Suggested',
    className: 'bg-amber-50 text-amber-900 border-amber-300',
  },
  error: { label: 'Error', className: 'bg-rose-50 text-rose-800 border-rose-200' },
};

const WARNING_LEVEL_META: Record<0 | 1 | 2 | 3, { label: string; className: string }> = {
  0: { label: 'Level 0 · Clear', className: 'bg-[#F0F9FF] text-[#0F172A] border-[#38BDF8]/50' },
  1: { label: 'Level 1 · Warning', className: 'bg-amber-50 text-amber-800 border-amber-200' },
  2: { label: 'Level 2 · Final Warning', className: 'bg-orange-50 text-orange-900 border-orange-300' },
  3: { label: 'Level 3 · Removed', className: 'bg-rose-50 text-rose-800 border-rose-300' },
};

const ACTION_LABEL_MAP: Record<string, string> = {
  warning: 'Warning issued',
  final_warning: 'Final warning issued',
  auto_removed: 'Auto-removed',
  threshold_reached_review: 'Threshold reached (auto-removal off)',
  host_exempt_review: 'Threshold reached (host exempt)',
  severe_host_review: 'Flagged for host review',
};

function formatActionLabel(action: string): string {
  return ACTION_LABEL_MAP[action] ?? action.replace(/_/g, ' ');
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatSourceLabel(source: string): string {
  return source === 'speech' || source === 'spoken_language' ? 'Spoken Language' : 'Chat';
}

const DISPLAY_STATUS_CLASS: Record<SpeechModerationDisplayStatus, string> = {
  Off: 'bg-[#F0F9FF] text-[#334155] border-[#E2E8F0]',
  Paused: 'bg-amber-50 text-amber-800 border-amber-200',
  Starting: 'bg-[#F0F9FF] text-[#0F172A] border-[#38BDF8]/50',
  Operational: 'bg-[#F0F9FF] text-[#0F172A] border-[#38BDF8]/50',
  Unavailable: 'bg-amber-50 text-amber-800 border-amber-200',
  Error: 'bg-rose-50 text-rose-800 border-rose-200',
};

export function ModerationStatusCard({
  role,
  meetingToxicityEnabled,
  meetingChatToxicityEnabled = true,
  meetingSpokenToxicityEnabled = true,
  userConsentOptIn,
  chatServiceAvailable,
  speechServiceAvailable,
  speechEngineName,
  speechState,
  speechDisplayStatus,
  speechEnabledByUser,
  speechPaused,
  speechConsentedThisMeeting,
  speechLanguageHint,
  speechDiagnostics,
  speechLastResult,
  speechStatusMessage,
  speechError,
  onToggleSpeech,
  onToggleSpeechPause,
  onToggleSpeechConsent,
  onChangeLanguageHint,
  onClearSpeechResult,
  policy,
  myState,
  hostSummary,
  isSavingPolicy,
  actionFeedback,
  actionError,
  onRefreshModeration,
  onUpdatePolicy,
  onDismissViolations,
  onAllowRejoin,
  pendingRejoinRequests = [],
  resolvingRejoinRequestId = null,
  onApproveRejoinRequest,
  onRejectRejoinRequest,
  onSubmitAppeal,
  onManualRemoveParticipant,
}: ModerationStatusCardProps) {
  const [appealDraft, setAppealDraft] = useState('');
  const [showAppealForm, setShowAppealForm] = useState(false);
  const [isSendingAppeal, setIsSendingAppeal] = useState(false);

  const badge = SPEECH_STATE_LABEL[speechState] ?? SPEECH_STATE_LABEL.disabled_user;
  const effectiveChatEnabled = meetingToxicityEnabled && meetingChatToxicityEnabled;
  const effectiveSpokenEnabled = meetingToxicityEnabled && meetingSpokenToxicityEnabled;
  const canToggleSpeech =
    effectiveSpokenEnabled && userConsentOptIn && speechServiceAvailable !== false;

  const warningLevel = myState?.warningLevel ?? 0;
  const warningBadge = WARNING_LEVEL_META[warningLevel] ?? WARNING_LEVEL_META[0];
  const activeCount = myState?.activeViolationCount ?? 0;

  const chatBadge = !effectiveChatEnabled
    ? { label: 'Host Disabled', className: 'bg-[#F0F9FF] text-[#334155] border-[#E2E8F0]' }
    : !userConsentOptIn
      ? { label: 'Consent Off', className: 'bg-[#F0F9FF] text-[#334155] border-[#E2E8F0]' }
      : chatServiceAvailable === false
        ? { label: 'Unavailable', className: 'bg-amber-50 text-amber-800 border-amber-200' }
        : { label: 'Active (Pre-send + Live)', className: 'bg-[#F0F9FF] text-[#0F172A] border-[#38BDF8]/50' };

  const handleAppealSubmit = async () => {
    setIsSendingAppeal(true);
    const ok = await onSubmitAppeal(appealDraft.trim());
    setIsSendingAppeal(false);
    if (ok) {
      setAppealDraft('');
      setShowAppealForm(false);
    }
  };

  return (
    <section
      data-moderation-panel
      className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] overflow-hidden text-[11px]"
    >
      {/* Header */}
      <div className="px-3 py-2 border-b border-[#E2E8F0] bg-[#F0F9FF] flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-semibold text-[#0F172A]">
          <ShieldCheck className="w-3.5 h-3.5 text-[#0284C7]" />
          <span>Moderation &amp; Safety (Phase 4.5)</span>
        </span>
        <button
          type="button"
          onClick={onRefreshModeration}
          aria-label="Refresh moderation status"
          className="text-[#334155] hover:text-[#0F172A] cursor-pointer"
        >
          <RefreshCw className="w-3 h-3" />
        </button>
      </div>

      {/* Warning Level & Policy Disclosure */}
      <div
        data-moderation-warning-status
        className="px-3 py-2.5 border-b border-[#E2E8F0] space-y-1.5 bg-[#FFFFFF]"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold text-[#0F172A]">Your Warning Status</span>
          <span
            data-moderation-warning-badge
            className={`px-1.5 py-0.5 rounded border text-[10px] font-medium ${warningBadge.className}`}
          >
            {warningBadge.label}
          </span>
        </div>
        <div className="flex items-center justify-between text-[10.5px] text-[#334155]">
          <span>
            Violations in last {policy.rollingWindowMinutes}m:{' '}
            <strong className="text-[#0F172A]" data-moderation-violation-count>
              {activeCount} / {policy.violationThreshold}
            </strong>
          </span>
          <span className="text-[10px] text-[#334155]">
            Consent: <strong>{userConsentOptIn ? 'Opted In' : 'Opted Out'}</strong>
          </span>
        </div>
        <p className="text-[10px] text-[#334155] leading-snug">
          Policy: {policy.autoModerationEnabled ? 'Active' : 'Paused'} · L1 Warning → L2 Final
          Warning → L3{' '}
          {policy.autoRemovalEnabled ? 'Auto-Removal' : 'Host Review'} ({policy.violationThreshold}{' '}
          confirmed flags in {policy.rollingWindowMinutes} min). AI can make mistakes and cannot
          judge sarcasm or intent. No raw messages, audio, or transcripts are saved.
        </p>

        {/* Participant appeal / review button */}
        {role !== 'host' && activeCount > 0 && !showAppealForm && (
          <button
            type="button"
            data-moderation-appeal-open
            onClick={() => setShowAppealForm(true)}
            className="mt-1 px-2.5 py-1 rounded-lg border border-[#E2E8F0] bg-[#F0F9FF] text-[#0F172A] text-[10px] font-semibold hover:bg-[#E0F2FE] cursor-pointer"
          >
            Request Host Review / Appeal
          </button>
        )}

        {showAppealForm && (
          <div className="pt-1 space-y-1.5">
            <textarea
              value={appealDraft}
              onChange={(e) => setAppealDraft(e.target.value)}
              maxLength={240}
              rows={2}
              placeholder="Optional note explaining context (max 240 chars)…"
              className="w-full rounded-lg border border-[#E2E8F0] px-2 py-1 text-[10.5px] text-[#0F172A] focus:outline-none focus:border-[#0284C7]"
            />
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={isSendingAppeal}
                onClick={() => void handleAppealSubmit()}
                className="px-2.5 py-1 rounded-lg bg-[#0284C7] text-white text-[10px] font-semibold hover:bg-[#0369A1] cursor-pointer disabled:opacity-50"
              >
                {isSendingAppeal ? 'Sending…' : 'Send Review Request'}
              </button>
              <button
                type="button"
                onClick={() => setShowAppealForm(false)}
                className="px-2 py-1 rounded-lg border border-[#E2E8F0] text-[#334155] text-[10px] cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {/* Participant warning history */}
        {myState && myState.recentEvents.length > 0 && (
          <div className="pt-1.5 space-y-1">
            <div className="text-[10px] font-semibold text-[#334155]">Your Warning History</div>
            {myState.recentEvents.slice(-3).reverse().map((ev) => (
              <div
                key={ev.eventId}
                className={`rounded-lg border px-2 py-1 text-[10px] ${
                  ev.hostDismissed
                    ? 'bg-[#F0F9FF] border-[#E2E8F0] text-[#334155] line-through'
                    : 'bg-amber-50/70 border-amber-200 text-amber-900'
                }`}
              >
                <div className="flex items-center justify-between gap-1 font-medium">
                  <span>
                    {formatSourceLabel(ev.source)} · {ev.categoryLabels.join(', ')}
                  </span>
                  <span>{formatTime(ev.timestampIso)}</span>
                </div>
                <div className="text-[9.5px] opacity-85">
                  {ev.hostDismissed
                    ? 'Dismissed by host'
                    : ev.appealRequested
                      ? 'Appeal requested — awaiting host review'
                      : formatActionLabel(ev.action)}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Chat Toxicity Status */}
      <div
        data-moderation-chat-status
        className="px-3 py-2 border-b border-[#E2E8F0] space-y-1"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-semibold text-[#0F172A]">
            <MessageSquare className="w-3.5 h-3.5 text-[#0284C7]" />
            <span>Chat Analysis</span>
          </span>
          <span className={`px-1.5 py-0.5 rounded border text-[10px] font-medium ${chatBadge.className}`}>
            {chatBadge.label}
          </span>
        </div>
        <p className="text-[#334155] text-[10px] leading-snug">
          Checks typed drafts before send and evaluates sent messages server-side. Uncertain,
          sarcastic, or unsupported-language text is not counted as an automatic violation.
        </p>
      </div>

      {/* Spoken Language Toxicity Status (Phase 4.5) */}
      <div
        data-moderation-speech-status={speechState}
        data-speech-display-status={speechDisplayStatus}
        className="px-3 py-2.5 border-b border-[#E2E8F0] space-y-2"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-semibold text-[#0F172A]">
            {speechEnabledByUser && !speechPaused && speechState !== 'muted' ? (
              <Mic className="w-3.5 h-3.5 text-[#0284C7]" />
            ) : (
              <MicOff className="w-3.5 h-3.5 text-[#334155]" />
            )}
            <span>Spoken Language Analysis</span>
          </span>
          <span
            className={`px-1.5 py-0.5 rounded border text-[10px] font-medium ${
              DISPLAY_STATUS_CLASS[speechDisplayStatus] ?? badge.className
            }`}
          >
            {(speechState === 'analyzing' || speechDisplayStatus === 'Starting') && (
              <Loader2 className="w-2.5 h-2.5 inline mr-1 animate-spin" />
            )}
            {speechDisplayStatus}
          </span>
        </div>

        <div className="rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] px-2.5 py-1.5 space-y-1 text-[10px] text-[#334155]">
          <div className="flex items-center justify-between gap-2">
            <span>Engine</span>
            <span className="font-mono text-[9.5px] text-[#0F172A] truncate">
              {speechServiceAvailable === false
                ? 'Unavailable'
                : speechEngineName || 'faster-whisper-tiny (INT8 CPU)'}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span>Meeting Policy</span>
            <span className="font-medium text-[#0F172A]">
              {effectiveSpokenEnabled ? 'Enabled' : 'Disabled by host'}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span>Detection State</span>
            <span className="font-medium text-[#0F172A]">{badge.label}</span>
          </div>
          {speechDiagnostics && (
            <>
              <div className="flex items-center justify-between gap-2">
                <span>Pipeline Stage</span>
                <span
                  data-speech-diagnostic-stage={speechDiagnostics.stage}
                  className="font-semibold text-[#0F172A] text-right"
                >
                  {speechDiagnostics.stage}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span>Mic / Worklet</span>
                <span className="font-mono text-[9.5px] text-[#0F172A] text-right">
                  {speechDiagnostics.trackReadyState}
                  {speechDiagnostics.trackMuted ? ' (OS muted)' : ''} · {speechDiagnostics.captureEngine}{' '}
                  · {speechDiagnostics.audioContextState}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span>PCM / RMS Gate</span>
                <span className="font-mono text-[9.5px] text-[#0F172A] text-right">
                  {speechDiagnostics.inputSampleRateHz ?? '—'}Hz→
                  {speechDiagnostics.outputSampleRateHz}Hz · {speechDiagnostics.capturedFramesCount}f ·{' '}
                  {speechDiagnostics.segmentsCapturedCount}cap/{speechDiagnostics.segmentsSentCount}sent
                  /{speechDiagnostics.segmentsProcessedCount}done · RMS{' '}
                  {speechDiagnostics.lastRmsLevel.toFixed(4)}
                  {speechDiagnostics.lastRmsActive ? ' (Voice)' : ''}
                </span>
              </div>
              {speechDiagnostics.lastVadSpeechDetected !== null && (
                <div className="flex items-center justify-between gap-2">
                  <span>Silero VAD</span>
                  <span className="font-mono text-[9.5px] text-[#0F172A] text-right">
                    {speechDiagnostics.lastVadSpeechDetected
                      ? `Speech (${speechDiagnostics.lastVadSegmentCount ?? 1} seg, ${(speechDiagnostics.lastVadSpeechSeconds ?? 0).toFixed(1)}s)`
                      : 'No speech detected'}
                  </span>
                </div>
              )}
              {speechDiagnostics.lastAsrStatus && (
                <div className="flex items-center justify-between gap-2">
                  <span>Whisper ASR</span>
                  <span className="font-mono text-[9.5px] text-[#0F172A] text-right">
                    {speechDiagnostics.lastAsrStatus}
                    {speechDiagnostics.lastDetectedLanguage
                      ? ` · ${speechDiagnostics.lastDetectedLanguage}`
                      : ''}
                    {speechDiagnostics.lastAsrPassMode
                      ? ` (${speechDiagnostics.lastAsrPassMode})`
                      : ''}
                    {typeof speechDiagnostics.lastRecognitionConfidence === 'number'
                      ? ` · ${Math.round(speechDiagnostics.lastRecognitionConfidence * 100)}%`
                      : ''}
                    {typeof speechDiagnostics.lastTranscriptWordCount === 'number' &&
                    speechDiagnostics.lastTranscriptWordCount > 0
                      ? ` · ${speechDiagnostics.lastTranscriptWordCount}w`
                      : ''}
                  </span>
                </div>
              )}
              {(speechDiagnostics.lastToxicityScore !== null ||
                speechDiagnostics.lastModerationAction ||
                speechDiagnostics.lastSkipReason) && (
                <div className="flex items-center justify-between gap-2">
                  <span>Classifier / Mod</span>
                  <span className="font-mono text-[9.5px] text-[#0F172A] text-right">
                    {typeof speechDiagnostics.lastToxicityScore === 'number'
                      ? `${Math.round(speechDiagnostics.lastToxicityScore * 100)}% (${speechDiagnostics.lastAssessmentTier ?? 'checked'})`
                      : 'skipped'}
                    {speechDiagnostics.lastModerationAction &&
                    speechDiagnostics.lastModerationAction !== 'none'
                      ? ` → ${speechDiagnostics.lastModerationAction}`
                      : speechDiagnostics.lastSkipReason
                        ? ` (${speechDiagnostics.lastSkipReason})`
                        : ''}
                    {typeof speechDiagnostics.lastActiveViolationCount === 'number' &&
                    typeof speechDiagnostics.lastViolationThreshold === 'number'
                      ? ` [${speechDiagnostics.lastActiveViolationCount}/${speechDiagnostics.lastViolationThreshold}]`
                      : ''}
                  </span>
                </div>
              )}
              {speechDiagnostics.recentTrace.length > 0 && (
                <div className="pt-0.5 text-[9.5px] text-[#334155] leading-tight">
                  Trace:{' '}
                  {speechDiagnostics.recentTrace
                    .slice(-5)
                    .map((t) => (t.detail ? `${t.stage} (${t.detail})` : t.stage))
                    .join(' → ')}
                </div>
              )}
            </>
          )}
          <div className="flex items-center justify-between gap-2">
            <span>Consent</span>
            <button
              type="button"
              data-speech-consent-toggle
              disabled={!userConsentOptIn}
              onClick={onToggleSpeechConsent}
              className={`px-1.5 py-0.5 rounded border text-[9.5px] font-semibold cursor-pointer disabled:opacity-50 ${
                userConsentOptIn && speechConsentedThisMeeting
                  ? 'bg-[#F0F9FF] border-[#38BDF8]/50 text-[#0F172A]'
                  : 'bg-white border-[#E2E8F0] text-[#334155]'
              }`}
            >
              {!userConsentOptIn
                ? 'Account Opted Out'
                : speechConsentedThisMeeting
                  ? 'Granted (Revoke)'
                  : 'Not Granted'}
            </button>
          </div>
        </div>

        <p className="text-[#334155] text-[10px] leading-snug">
          Spoken Language Analysis evaluates short speech segments for potential communication
          policy violations. Audio recordings and transcripts are not stored. Automated analysis may
          make mistakes.
        </p>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-speech-moderation-toggle
            onClick={onToggleSpeech}
            disabled={!canToggleSpeech && !speechEnabledByUser}
            className={`flex-1 px-2.5 py-1.5 rounded-lg border text-[10.5px] font-semibold cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
              speechEnabledByUser
                ? 'bg-rose-50 border-rose-200 text-rose-800 hover:bg-rose-100'
                : 'bg-[#F0F9FF] border-[#38BDF8]/55 text-[#0F172A] hover:bg-[#E0F2FE]'
            }`}
          >
            {speechEnabledByUser ? 'Disable' : 'Enable'}
          </button>

          {speechEnabledByUser && (
            <button
              type="button"
              data-speech-pause-toggle
              onClick={onToggleSpeechPause}
              className="px-2.5 py-1.5 rounded-lg border border-[#E2E8F0] bg-white hover:bg-[#F0F9FF] text-[10.5px] font-semibold text-[#0F172A] cursor-pointer"
            >
              {speechPaused ? 'Resume' : 'Pause'}
            </button>
          )}

          <select
            aria-label="Spoken language hint"
            value={speechLanguageHint}
            onChange={(e) => onChangeLanguageHint(e.target.value as 'auto' | 'en' | 'te')}
            className="rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] px-1.5 py-1.5 text-[10px] text-[#0F172A] focus:outline-none focus:border-[#0284C7]"
          >
            <option value="auto">Auto</option>
            <option value="en">EN</option>
            <option value="te">TE (Ltd)</option>
          </select>
        </div>

        {speechError && (
          <div className="rounded-lg bg-rose-50 border border-rose-200 px-2.5 py-1.5 text-[10.5px] text-rose-800">
            {speechError}
          </div>
        )}

        {speechStatusMessage && !speechError && (
          <div
            data-speech-moderation-feedback
            className={`rounded-lg border px-2.5 py-2 space-y-1 ${
              speechState === 'flagged'
                ? 'bg-amber-50 border-amber-200 text-amber-900'
                : 'bg-[#F0F9FF] border-[#E2E8F0] text-[#334155]'
            }`}
          >
            <div className="flex items-start justify-between gap-2">
              <span className="inline-flex items-start gap-1.5 leading-snug">
                {speechState === 'flagged' ? (
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-700" />
                ) : (
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#0284C7]" />
                )}
                <span>{speechStatusMessage}</span>
              </span>
              {speechLastResult && (
                <button
                  type="button"
                  onClick={onClearSpeechResult}
                  aria-label="Clear speech status"
                  className="text-[#334155] hover:text-[#0F172A] shrink-0 cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
            {speechLastResult?.toxicity?.assessmentTier && (
              <div className="text-[9.5px] opacity-85">
                Classification:{' '}
                <strong>
                  {speechLastResult.toxicity.assessmentTier === 'confirmed_policy_violation'
                    ? 'Confirmed Policy Violation'
                    : speechLastResult.toxicity.assessmentTier === 'potentially_harmful_uncertain'
                      ? 'Potentially Harmful / Uncertain'
                      : 'Safe'}
                </strong>
                {typeof speechLastResult.transcription.recognitionConfidence === 'number'
                  ? ` · ASR reliability ${Math.round(speechLastResult.transcription.recognitionConfidence * 100)}%`
                  : ''}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Host Moderation Controls & Event Review */}
      {role === 'host' && (
        <div
          data-host-moderation-controls
          className="px-3 py-2.5 space-y-2.5 bg-[#F0F9FF]"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold text-[#0F172A]">
              <ShieldAlert className="w-3.5 h-3.5 text-[#0284C7]" />
              <span>Host Moderation Controls</span>
            </span>
            {hostSummary && (
              <span className="text-[10px] text-[#334155]">
                {hostSummary.totalActiveViolations} active · {hostSummary.totalRemovedParticipants}{' '}
                removed
              </span>
            )}
          </div>

          {/* Channel & Policy toggle switches */}
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              disabled={isSavingPolicy}
              data-host-toggle-chat-tox
              onClick={() =>
                void onUpdatePolicy({ enableChatToxicity: !meetingChatToxicityEnabled })
              }
              className={`px-2 py-1.5 rounded-lg border text-[10px] font-semibold cursor-pointer transition-colors disabled:opacity-50 ${
                effectiveChatEnabled
                  ? 'bg-[#F0F9FF] border-[#38BDF8]/50 text-[#0F172A]'
                  : 'bg-white border-[#E2E8F0] text-[#334155]'
              }`}
            >
              Chat AI: {effectiveChatEnabled ? 'ON' : 'OFF'}
            </button>
            <button
              type="button"
              disabled={isSavingPolicy}
              data-host-toggle-spoken-tox
              onClick={() =>
                void onUpdatePolicy({ enableSpokenToxicity: !meetingSpokenToxicityEnabled })
              }
              className={`px-2 py-1.5 rounded-lg border text-[10px] font-semibold cursor-pointer transition-colors disabled:opacity-50 ${
                effectiveSpokenEnabled
                  ? 'bg-[#F0F9FF] border-[#38BDF8]/50 text-[#0F172A]'
                  : 'bg-white border-[#E2E8F0] text-[#334155]'
              }`}
            >
              Spoken AI: {effectiveSpokenEnabled ? 'ON' : 'OFF'}
            </button>
            <button
              type="button"
              disabled={isSavingPolicy}
              data-host-toggle-automod
              onClick={() =>
                void onUpdatePolicy({ autoModerationEnabled: !policy.autoModerationEnabled })
              }
              className={`px-2 py-1.5 rounded-lg border text-[10px] font-semibold cursor-pointer transition-colors disabled:opacity-50 ${
                policy.autoModerationEnabled
                  ? 'bg-[#F0F9FF] border-[#38BDF8]/50 text-[#0F172A]'
                  : 'bg-white border-[#E2E8F0] text-[#334155]'
              }`}
            >
              Auto-Mod: {policy.autoModerationEnabled ? 'ON' : 'OFF'}
            </button>
            <button
              type="button"
              disabled={isSavingPolicy}
              data-host-toggle-autoremove
              onClick={() =>
                void onUpdatePolicy({ autoRemovalEnabled: !policy.autoRemovalEnabled })
              }
              className={`px-2 py-1.5 rounded-lg border text-[10px] font-semibold cursor-pointer transition-colors disabled:opacity-50 ${
                policy.autoRemovalEnabled
                  ? 'bg-amber-50 border-amber-200 text-amber-900'
                  : 'bg-white border-[#E2E8F0] text-[#334155]'
              }`}
            >
              Auto-Remove: {policy.autoRemovalEnabled ? 'ON' : 'OFF'}
            </button>
          </div>
          <p className="text-[9.5px] text-[#334155] leading-snug">
            {policy.autoRemovalEnabled
              ? 'Automatic removal is active for non-host participants. Meeting hosts are never auto-removed—test with a second participant account.'
              : 'Automatic removal is off. Reaching the violation threshold will alert you for manual review.'}
          </p>

          {/* Threshold / Window / Severe Threat Policy */}
          <div className="grid grid-cols-3 gap-1.5 text-[10px]">
            <label className="space-y-0.5">
              <span className="text-[#334155] block">Threshold</span>
              <select
                aria-label="Violation threshold"
                disabled={isSavingPolicy}
                value={policy.violationThreshold}
                onChange={(e) =>
                  void onUpdatePolicy({ moderationViolationThreshold: Number(e.target.value) })
                }
                className="w-full rounded-lg border border-[#E2E8F0] bg-white px-1.5 py-1 text-[#0F172A]"
              >
                {[2, 3, 4, 5, 6].map((n) => (
                  <option key={n} value={n}>
                    {n} flags
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-0.5">
              <span className="text-[#334155] block">Window</span>
              <select
                aria-label="Rolling violation window"
                disabled={isSavingPolicy}
                value={policy.rollingWindowMinutes}
                onChange={(e) =>
                  void onUpdatePolicy({ moderationWindowMinutes: Number(e.target.value) })
                }
                className="w-full rounded-lg border border-[#E2E8F0] bg-white px-1.5 py-1 text-[#0F172A]"
              >
                {[5, 10, 15, 30, 60].map((m) => (
                  <option key={m} value={m}>
                    {m} min
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-0.5">
              <span className="text-[#334155] block">Severe</span>
              <select
                aria-label="Severe threat policy"
                disabled={isSavingPolicy}
                value={policy.severeThreatPolicy}
                onChange={(e) =>
                  void onUpdatePolicy({
                    severeThreatPolicy: e.target.value as SevereThreatPolicy,
                  })
                }
                className="w-full rounded-lg border border-[#E2E8F0] bg-white px-1.5 py-1 text-[#0F172A]"
              >
                <option value="host_review">Review</option>
                <option value="final_warning">Final Warn</option>
                <option value="immediate_remove">Remove</option>
              </select>
            </label>
          </div>

          {/* Pending Rejoin Requests (MongoDB-persisted, live synced) */}
          {onApproveRejoinRequest && onRejectRejoinRequest && (
            <PendingRejoinRequestsSection
              compact
              requests={pendingRejoinRequests}
              resolvingRequestId={resolvingRejoinRequestId}
              onApprove={onApproveRejoinRequest}
              onReject={onRejectRejoinRequest}
            />
          )}

          {/* Participant Review List */}
          {hostSummary && hostSummary.participants.length > 0 && (
            <div className="space-y-1.5 pt-1 border-t border-[#E2E8F0]">
              <div className="text-[10px] font-semibold text-[#334155]">
                Flagged / Removed Participants
              </div>
              {hostSummary.participants.map((p) => (
                <div
                  key={p.userId}
                  className="rounded-lg border border-[#E2E8F0] bg-white px-2.5 py-2 space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-[#0F172A] truncate">
                      {p.displayName} <span className="font-normal text-[#334155]">@{p.username}</span>
                    </span>
                    <span
                      className={`px-1.5 py-0.5 rounded border text-[9.5px] font-medium ${
                        (WARNING_LEVEL_META[p.warningLevel] ?? WARNING_LEVEL_META[0]).className
                      }`}
                    >
                      {p.removed ? (p.reentryRequested ? 'Re-entry Requested' : 'Removed') : `${p.activeViolationCount}/${p.violationThreshold}`}
                    </span>
                  </div>
                  {p.removed && p.reentryRequested && (
                    <div
                      data-host-reentry-request={p.username}
                      className="rounded-md bg-amber-50 border border-amber-200 px-2 py-1 text-[9.5px] text-amber-900"
                    >
                      <span className="font-semibold">Re-entry request pending</span>
                      {p.reentryNote ? `: “${p.reentryNote}”` : ''}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-1.5">
                    {p.activeViolationCount > 0 && (
                      <button
                        type="button"
                        onClick={() => void onDismissViolations(p.username)}
                        className="px-2 py-0.5 rounded border border-[#E2E8F0] bg-[#F0F9FF] text-[#0F172A] text-[9.5px] font-medium hover:bg-[#E0F2FE] cursor-pointer"
                      >
                        Dismiss Warnings
                      </button>
                    )}
                    {p.removed && (
                      <button
                        type="button"
                        data-host-allow-rejoin={p.username}
                        onClick={() => void onAllowRejoin(p.username)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[#38BDF8]/50 bg-[#F0F9FF] text-[#0F172A] text-[9.5px] font-medium hover:bg-[#E0F2FE] cursor-pointer"
                      >
                        <UserPlus className="w-2.5 h-2.5" />
                        <span>Approve Re-entry</span>
                      </button>
                    )}
                    {!p.removed && p.role !== 'host' && onManualRemoveParticipant && (
                      <button
                        type="button"
                        onClick={() => onManualRemoveParticipant(p.username)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-rose-200 bg-rose-50 text-rose-800 text-[9.5px] font-medium hover:bg-rose-100 cursor-pointer"
                      >
                        <UserMinus className="w-2.5 h-2.5" />
                        <span>Remove</span>
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Recent metadata-only events */}
          {hostSummary && hostSummary.recentEvents.length > 0 && (
            <div className="space-y-1 pt-1 border-t border-[#E2E8F0]">
              <div className="text-[10px] font-semibold text-[#334155]">
                Recent Events (metadata only)
              </div>
              {hostSummary.recentEvents.slice(0, 4).map((ev) => (
                <div
                  key={ev.eventId}
                  className="rounded-lg bg-white border border-[#E2E8F0] px-2 py-1 text-[9.5px] text-[#334155] space-y-0.5"
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="font-semibold text-[#0F172A]">
                      @{ev.username} · {formatSourceLabel(ev.source)}
                    </span>
                    <span>{formatTime(ev.timestampIso)}</span>
                  </div>
                  <div>
                    {ev.categoryLabels.join(', ')} · {Math.round(ev.confidence * 100)}% ·{' '}
                    {formatActionLabel(ev.action)}
                  </div>
                  {ev.appealRequested && (
                    <div className="text-amber-800 font-medium">
                      Appeal: {ev.appealNote || 'Requested host review'}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Inline feedback */}
      {(actionFeedback || actionError) && (
        <div
          className={`px-3 py-1.5 border-t text-[10px] ${
            actionError
              ? 'border-rose-200 bg-rose-50 text-rose-800'
              : 'border-[#E2E8F0] bg-[#F0F9FF] text-[#0F172A]'
          }`}
        >
          {actionError || actionFeedback}
        </div>
      )}
    </section>
  );
}
