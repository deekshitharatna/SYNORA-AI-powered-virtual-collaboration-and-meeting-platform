import {
  AlertCircle,
  Check,
  CheckCircle2,
  Circle,
  Download,
  ExternalLink,
  FileText,
  Mic,
  MicOff,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import type { MeetingSummaryRecord } from '../services/apiClient';
import {
  downloadSummaryPdf,
  downloadSummaryTxt,
  formatSummaryModeLabel,
} from '../utils/summaryExport';

export type TranscriptionConsentDecision = 'pending' | 'accepted' | 'declined';

interface MeetingSummaryPanelProps {
  role: 'host' | 'participant';
  meetingTranscriptionEnabled: boolean;
  retainMeetingTranscript: boolean;
  consentDecision: TranscriptionConsentDecision;
  whisperAvailable: boolean | null;
  audioEnabled: boolean;
  roomJoined: boolean;
  isTranscribingSegment: boolean;
  transcriptionError: string | null;
  summary: MeetingSummaryRecord | null;
  isLoadingSummary: boolean;
  isGeneratingSummary: boolean;
  isSavingHostSetting: boolean;
  summaryError: string | null;
  togglingItemId: string | null;
  onAcceptConsent: () => void;
  onDeclineConsent: () => void;
  onRevokeConsent: () => void;
  onHostToggleTranscription: (enabled: boolean) => Promise<void>;
  onHostToggleRetention: (retain: boolean) => Promise<void>;
  onGenerateSummary: () => Promise<void>;
  onToggleActionItem: (itemId: string, nextStatus: 'pending' | 'completed') => Promise<void>;
  onRefreshSummary: () => void;
  onOpenFullDashboard?: () => void;
}

function formatSegmentTime(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  return dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function MeetingSummaryPanel({
  role,
  meetingTranscriptionEnabled,
  retainMeetingTranscript,
  consentDecision,
  whisperAvailable,
  audioEnabled,
  roomJoined,
  isTranscribingSegment,
  transcriptionError,
  summary,
  isLoadingSummary,
  isGeneratingSummary,
  isSavingHostSetting,
  summaryError,
  togglingItemId,
  onAcceptConsent,
  onDeclineConsent,
  onRevokeConsent,
  onHostToggleTranscription,
  onHostToggleRetention,
  onGenerateSummary,
  onToggleActionItem,
  onRefreshSummary,
  onOpenFullDashboard,
}: MeetingSummaryPanelProps) {
  let statusLabel = 'Disabled by Host';
  let statusToneClass = 'bg-[#FFFFFF] border-[#E2E8F0] text-[#334155]';
  let statusDotClass = 'bg-[#94A3B8]';

  if (whisperAvailable === false && meetingTranscriptionEnabled) {
    statusLabel = 'Whisper Unavailable';
    statusToneClass = 'bg-rose-50 border-rose-200 text-rose-800';
    statusDotClass = 'bg-rose-500';
  } else if (!roomJoined) {
    statusLabel = 'Stopped';
    statusToneClass = 'bg-[#FFFFFF] border-[#E2E8F0] text-[#334155]';
    statusDotClass = 'bg-[#94A3B8]';
  } else if (meetingTranscriptionEnabled) {
    if (consentDecision === 'accepted') {
      if (!audioEnabled) {
        statusLabel = 'Active (Mic Muted)';
        statusToneClass = 'bg-amber-50 border-amber-200 text-amber-900';
        statusDotClass = 'bg-amber-500';
      } else {
        statusLabel = isTranscribingSegment ? 'Transcribing Speech…' : 'Transcription Active';
        statusToneClass = 'bg-[#F0F9FF] border-[#38BDF8]/55 text-[#0F172A]';
        statusDotClass = 'bg-[#0284C7]';
      }
    } else if (consentDecision === 'declined') {
      statusLabel = 'Declined by You';
      statusToneClass = 'bg-amber-50 border-amber-200 text-amber-900';
      statusDotClass = 'bg-amber-500';
    } else {
      statusLabel = 'Consent Required';
      statusToneClass = 'bg-amber-50 border-amber-200 text-amber-900';
      statusDotClass = 'bg-amber-500';
    }
  }

  const segments = summary?.transcriptSegments ?? [];
  const segmentCount = summary?.transcriptSegmentCount ?? segments.length;

  return (
    <div
      data-live-summary-panel
      className="flex-1 min-h-0 overflow-y-auto synora-scroll p-3.5 space-y-3.5 text-xs text-[#0F172A]"
    >
      {/* Status Header */}
      <div className={`rounded-xl border px-3 py-2.5 flex items-center justify-between gap-2 ${statusToneClass}`}>
        <div className="flex items-center gap-2 min-w-0">
          <span className={`w-2 h-2 rounded-full shrink-0 ${statusDotClass}`} />
          <div className="min-w-0">
            <div className="font-semibold truncate">{statusLabel}</div>
            <div className="text-[10.5px] opacity-85 truncate">
              {whisperAvailable === null
                ? 'Checking local Whisper ASR…'
                : whisperAvailable
                  ? 'Local Whisper speech-to-text ready'
                  : 'Local Whisper speech service offline'}
            </div>
          </div>
        </div>
        <button
          type="button"
          onClick={onRefreshSummary}
          disabled={isLoadingSummary}
          title="Refresh transcript & summary"
          aria-label="Refresh transcript & summary"
          className="p-1.5 rounded-lg bg-white/80 hover:bg-white border border-black/10 text-[#334155] hover:text-[#0F172A] shrink-0 cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isLoadingSummary ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {/* Host Controls */}
      {role === 'host' && (
        <section className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] p-3 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="font-semibold text-[#0F172A]">Host Transcription Controls</div>
              <div className="text-[11px] text-[#334155]">
                Participants must still consent individually before voice capture.
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={isSavingHostSetting || !roomJoined}
              data-host-live-transcription-btn
              onClick={() => void onHostToggleTranscription(!meetingTranscriptionEnabled)}
              className={`flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl font-semibold transition-colors cursor-pointer disabled:opacity-50 ${
                meetingTranscriptionEnabled
                  ? 'bg-rose-600 hover:bg-rose-700 text-white'
                  : 'bg-[#0284C7] hover:bg-[#0369A1] text-white'
              }`}
            >
              {meetingTranscriptionEnabled ? (
                <>
                  <MicOff className="w-3.5 h-3.5" />
                  <span>Stop Transcription</span>
                </>
              ) : (
                <>
                  <Mic className="w-3.5 h-3.5" />
                  <span>Start Transcription</span>
                </>
              )}
            </button>
          </div>

          <label className="flex items-center gap-2 text-[11px] text-[#0F172A] cursor-pointer pt-0.5">
            <input
              type="checkbox"
              disabled={isSavingHostSetting}
              checked={retainMeetingTranscript}
              onChange={(e) => void onHostToggleRetention(e.target.checked)}
              data-host-live-retain-toggle
              className="accent-[#0284C7]"
            />
            <span>Retain transcript for post-meeting review</span>
          </label>
        </section>
      )}

      {/* Participant Consent Box */}
      {meetingTranscriptionEnabled && (
        <section className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] p-3 space-y-2">
          <div className="flex items-start gap-2">
            <ShieldCheck className="w-4 h-4 text-[#0284C7] shrink-0 mt-0.5" />
            <div className="min-w-0">
              <div className="font-semibold text-[#0F172A]">Your Audio Transcription Consent</div>
              <p className="text-[11px] text-[#334155] leading-relaxed mt-0.5">
                {consentDecision === 'accepted'
                  ? 'You consented for this session. Raw audio is never stored—only timestamped text associated with your username.'
                  : consentDecision === 'declined'
                    ? 'You declined voice transcription. Your microphone audio is not sent for transcription.'
                    : 'The host enabled live transcription. Choose whether your voice may be transcribed into text.'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            {consentDecision !== 'accepted' ? (
              <>
                <button
                  type="button"
                  data-panel-accept-transcription-btn
                  disabled={!roomJoined || whisperAvailable === false}
                  onClick={onAcceptConsent}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-50 text-white font-semibold cursor-pointer"
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>Accept &amp; Enable</span>
                </button>
                {consentDecision === 'pending' && (
                  <button
                    type="button"
                    data-panel-decline-transcription-btn
                    onClick={onDeclineConsent}
                    className="px-3 py-1.5 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[#0F172A] font-medium cursor-pointer"
                  >
                    Decline
                  </button>
                )}
              </>
            ) : (
              <button
                type="button"
                data-panel-revoke-transcription-btn
                onClick={onRevokeConsent}
                className="px-3 py-1.5 rounded-lg border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-800 font-semibold cursor-pointer"
              >
                Revoke Consent &amp; Stop
              </button>
            )}
          </div>
        </section>
      )}

      {transcriptionError && (
        <div
          role="alert"
          className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 flex items-start gap-2 text-[11px] text-amber-900"
        >
          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-700" />
          <span>{transcriptionError}</span>
        </div>
      )}

      {summaryError && (
        <div
          role="alert"
          className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 flex items-start gap-2 text-[11px] text-rose-800"
        >
          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-rose-600" />
          <span>{summaryError}</span>
        </div>
      )}

      {/* Live Transcript Feed */}
      <section className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] overflow-hidden">
        <div className="px-3 py-2 border-b border-[#E2E8F0] bg-[#F0F9FF] flex items-center justify-between gap-2">
          <div className="font-semibold text-[#0F172A] inline-flex items-center gap-1.5">
            <FileText className="w-3.5 h-3.5 text-[#0284C7]" />
            <span>Transcript</span>
          </div>
          <span className="font-mono text-[10.5px] text-[#334155] tabular-nums">
            {segmentCount} {segmentCount === 1 ? 'segment' : 'segments'}
          </span>
        </div>

        {!retainMeetingTranscript && (
          <div className="px-3 py-1.5 bg-amber-50/70 border-b border-amber-100 text-[10.5px] text-amber-900">
            Retention off: transcript stays in temporary session memory only and clears when the meeting ends.
          </div>
        )}

        <div className="max-h-48 overflow-y-auto synora-scroll p-2.5 space-y-2">
          {segments.length === 0 ? (
            <div className="py-4 text-center text-[11px] text-[#334155]">
              {!meetingTranscriptionEnabled
                ? 'Enable transcription and accept consent to capture spoken transcript segments.'
                : whisperAvailable === false
                  ? 'Transcription is currently unavailable because Whisper ASR is offline.'
                  : 'No spoken segments transcribed yet.'}
            </div>
          ) : (
            segments.slice(-30).map((seg) => (
              <div
                key={seg.segmentId}
                className="rounded-lg bg-[#FFFFFF] border border-[#E2E8F0] px-2.5 py-2 space-y-0.5"
              >
                <div className="flex items-center justify-between gap-2 text-[10.5px]">
                  <span className="font-semibold text-[#0F172A] truncate">
                    {seg.speakerDisplayName}{' '}
                    <span className="font-mono font-normal text-[#334155]">
                      @{seg.speakerUsername}
                    </span>
                  </span>
                  <span className="font-mono text-[#334155] tabular-nums shrink-0">
                    {formatSegmentTime(seg.timestampIso)}
                  </span>
                </div>
                <p className="text-[11.5px] text-[#0F172A] leading-snug">{seg.text}</p>
              </div>
            ))
          )}
        </div>
      </section>

      {/* AI Summary Generation & Key Points Preview */}
      <section className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] p-3 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="font-semibold text-[#0F172A] inline-flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-[#0284C7]" />
              <span>AI Summary &amp; Action Items</span>
            </div>
            <div className="text-[10.5px] text-[#334155] truncate">
              {isGeneratingSummary || summary?.status === 'generating'
                ? 'Generating…'
                : summary?.status === 'ready'
                  ? `Completed · ${formatSummaryModeLabel(summary)}`
                  : summary?.status === 'failed'
                    ? 'Failed'
                    : segmentCount > 0
                      ? 'Ready to Generate'
                      : 'Not Available'}
            </div>
          </div>
          <button
            type="button"
            data-panel-generate-summary-btn
            disabled={isGeneratingSummary || summary?.status === 'generating'}
            onClick={() => void onGenerateSummary()}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-50 text-white text-[11px] font-semibold shrink-0 cursor-pointer"
          >
            <Sparkles className="w-3 h-3" />
            <span>
              {isGeneratingSummary || summary?.status === 'generating'
                ? 'Generating…'
                : summary?.status === 'ready'
                  ? 'Regenerate'
                  : summary?.status === 'failed'
                    ? 'Retry'
                    : 'Generate'}
            </span>
          </button>
        </div>

        {summary && !summary.aiProviderConfigured && (
          <div className="rounded-lg bg-amber-50 border border-amber-200 px-2.5 py-1.5 text-[10.5px] text-amber-900">
            GEMINI_API_KEY is not configured on the server; AI summary generation requires valid provider credentials.
          </div>
        )}

        {summary?.aiFallbackReason && (
          <div className="rounded-lg bg-amber-50 border border-amber-200 px-2.5 py-1.5 text-[10.5px] text-amber-900">
            {summary.aiFallbackReason}
          </div>
        )}

        {summary?.status === 'failed' && (
          <div className="rounded-lg bg-rose-50 border border-rose-200 px-2.5 py-2 text-[11px] text-rose-800 space-y-2">
            <div>{summary.errorMessage || 'AI summary generation failed. Please retry.'}</div>
            <button
              type="button"
              disabled={isGeneratingSummary}
              onClick={() => void onGenerateSummary()}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white text-[10.5px] font-semibold cursor-pointer"
            >
              <RefreshCw className="w-3 h-3" />
              <span>Retry Generation</span>
            </button>
          </div>
        )}

        {summary?.status === 'unavailable' && (
          <div className="rounded-lg bg-[#FFFFFF] border border-[#E2E8F0] px-2.5 py-2 text-[11px] text-[#334155]">
            {summary.errorMessage || 'No transcript segments available to summarize yet.'}
          </div>
        )}

        {summary?.status === 'ready' && (
          <div className="space-y-2.5">
            <div>
              <div className="text-[10.5px] font-semibold uppercase tracking-wide text-[#334155]">
                Overview
              </div>
              <p className="mt-0.5 text-[11.5px] text-[#0F172A] leading-relaxed">
                {summary.overview}
              </p>
            </div>

            {summary.topicsDiscussed.length > 0 && (
              <div>
                <div className="text-[10.5px] font-semibold uppercase tracking-wide text-[#334155]">
                  Topics ({summary.topicsDiscussed.length})
                </div>
                <ul className="mt-1 space-y-1 text-[11px] text-[#0F172A] list-disc pl-4">
                  {summary.topicsDiscussed.slice(0, 5).map((topic, i) => (
                    <li key={i}>{topic}</li>
                  ))}
                </ul>
              </div>
            )}

            {summary.importantPoints.length > 0 && (
              <div>
                <div className="text-[10.5px] font-semibold uppercase tracking-wide text-[#334155]">
                  Important Points ({summary.importantPoints.length})
                </div>
                <ul className="mt-1 space-y-1 text-[11px] text-[#0F172A] list-disc pl-4">
                  {summary.importantPoints.slice(0, 4).map((pt, i) => (
                    <li key={i}>{pt}</li>
                  ))}
                </ul>
              </div>
            )}

            {summary.decisionsMade.length > 0 && (
              <div>
                <div className="text-[10.5px] font-semibold uppercase tracking-wide text-[#334155]">
                  Decisions ({summary.decisionsMade.length})
                </div>
                <ul className="mt-1 space-y-1 text-[11px] text-[#0F172A] list-disc pl-4">
                  {summary.decisionsMade.slice(0, 4).map((dec, i) => (
                    <li key={i}>{dec}</li>
                  ))}
                </ul>
              </div>
            )}

            <div>
              <div className="text-[10.5px] font-semibold uppercase tracking-wide text-[#334155]">
                Action Items ({summary.actionItems.length})
              </div>
              {summary.actionItems.length === 0 ? (
                <p className="mt-1 text-[11px] text-[#334155]">No explicit action items captured.</p>
              ) : (
                <div className="mt-1 space-y-1.5">
                  {summary.actionItems.map((item) => {
                    const isDone = item.status === 'completed';
                    return (
                      <button
                        key={item.id}
                        type="button"
                        disabled={togglingItemId === item.id}
                        onClick={() =>
                          void onToggleActionItem(item.id, isDone ? 'pending' : 'completed')
                        }
                        className="w-full text-left rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] px-2.5 py-2 flex items-start gap-2 cursor-pointer transition-colors disabled:opacity-60"
                      >
                        {isDone ? (
                          <CheckCircle2 className="w-3.5 h-3.5 text-[#0284C7] shrink-0 mt-0.5" />
                        ) : (
                          <Circle className="w-3.5 h-3.5 text-[#334155] shrink-0 mt-0.5" />
                        )}
                        <div className="min-w-0 flex-1">
                          <div
                            className={`text-[11px] font-medium leading-snug ${
                              isDone ? 'line-through text-[#334155]' : 'text-[#0F172A]'
                            }`}
                          >
                            {item.description}
                          </div>
                          <div className="text-[10px] text-[#334155] mt-0.5">
                            {item.assignedTo ?? 'Unassigned'} ·{' '}
                            {item.dueDate ?? 'No deadline'}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {summary.unresolvedQuestions.length > 0 && (
              <div>
                <div className="text-[10.5px] font-semibold uppercase tracking-wide text-[#334155]">
                  Unresolved Questions ({summary.unresolvedQuestions.length})
                </div>
                <ul className="mt-1 space-y-1 text-[11px] text-[#0F172A] list-disc pl-4">
                  {summary.unresolvedQuestions.slice(0, 4).map((q, i) => (
                    <li key={i}>{q}</li>
                  ))}
                </ul>
              </div>
            )}

            {summary.conclusion && (
              <div>
                <div className="text-[10.5px] font-semibold uppercase tracking-wide text-[#334155]">
                  Conclusion
                </div>
                <p className="mt-0.5 text-[11px] text-[#0F172A] leading-relaxed">
                  {summary.conclusion}
                </p>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-[#E2E8F0]">
              <button
                type="button"
                onClick={() => downloadSummaryTxt(summary)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[11px] font-medium text-[#0F172A] cursor-pointer"
              >
                <Download className="w-3 h-3" />
                <span>.txt</span>
              </button>
              <button
                type="button"
                onClick={() => downloadSummaryPdf(summary)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[11px] font-medium text-[#0F172A] cursor-pointer"
              >
                <Download className="w-3 h-3" />
                <span>.pdf</span>
              </button>
              {onOpenFullDashboard && (
                <button
                  type="button"
                  onClick={onOpenFullDashboard}
                  className="ml-auto inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#38BDF8]/55 bg-[#F0F9FF] hover:bg-[#E0F2FE] text-[11px] font-semibold text-[#0F172A] cursor-pointer"
                >
                  <span>Full View</span>
                  <ExternalLink className="w-3 h-3" />
                </button>
              )}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
