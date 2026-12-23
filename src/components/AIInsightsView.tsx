import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Eye,
  MessageSquare,
  Mic,
  RefreshCw,
  ScanFace,
  ShieldCheck,
} from 'lucide-react';
import {
  fetchAiStatus,
  type AiStatusResponse,
  type HealthResponse,
  type MeetingRecord,
  type PublicUser,
} from '../services/apiClient';

interface AIInsightsViewProps {
  user: PublicUser;
  token: string;
  health: HealthResponse | null;
  meetings: MeetingRecord[];
}

export function AIInsightsView({ user, token, health, meetings }: AIInsightsViewProps) {
  const [aiStatus, setAiStatus] = useState<AiStatusResponse | null>(null);
  const [checking, setChecking] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    setChecking(true);
    setError(null);
    try {
      const res = await fetchAiStatus(token);
      setAiStatus(res);
    } catch (err) {
      setAiStatus(null);
      setError(err instanceof Error ? err.message : 'Unable to reach AI status endpoint');
    } finally {
      setChecking(false);
    }
  }, [token]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    if (checking || aiStatus?.status !== 'starting') return;
    const timer = window.setTimeout(() => {
      void loadStatus();
    }, 3000);
    return () => window.clearTimeout(timer);
  }, [aiStatus, checking, loadStatus]);

  const hostedCounts = useMemo(() => {
    const hosted = meetings.filter((m) => m.viewerRole === 'host');
    const attentionEnabled = hosted.filter((m) => m.settings.enableAttentionAnalytics).length;
    const toxicityEnabled = hosted.filter((m) => m.settings.enableToxicityDetection).length;
    return { total: hosted.length, attentionEnabled, toxicityEnabled };
  }, [meetings]);

  const isAvailable = aiStatus
    ? aiStatus.available
    : !error && Boolean(health?.aiService?.reachable && health?.aiService?.ready);
  const detector = aiStatus?.detector ?? health?.aiService?.detector ?? null;
  const attention = aiStatus?.attention ?? health?.aiService?.attention ?? null;
  const toxicity = aiStatus?.toxicity ?? health?.aiService?.toxicity ?? null;
  const speech = aiStatus?.speech ?? health?.aiService?.speech ?? null;
  const isPoseOperational = Boolean(isAvailable && attention?.ready && attention?.poseSupported);
  const isToxicityOperational = Boolean(aiStatus?.available !== false && toxicity?.ready);
  const isSpeechOperational = Boolean(
    isToxicityOperational && speech?.ready,
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="font-display text-2xl font-bold tracking-tight text-[#0F172A]">
            AI Insights
          </h2>
          <p className="mt-1 text-sm text-[#334155]">
            Live operational status of SYNORA&apos;s privacy-first AI capabilities and your account
            preferences.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void loadStatus()}
          disabled={checking}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] disabled:opacity-60 text-xs font-semibold text-[#0F172A] transition-colors self-start whitespace-nowrap cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 text-[#0284C7] ${checking ? 'animate-spin' : ''}`} />
          <span>{checking ? 'Checking...' : 'Check Service Status'}</span>
        </button>
      </div>

      {/* Primary Live Module: Face Visibility (Phase 4.1) */}
      <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
        <div className="px-6 py-5 border-b border-[#E2E8F0] bg-gradient-to-r from-[#F0F9FF] via-[#F0F9FF] to-[#FFFFFF] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-[#E0F2FE] text-[#0F172A] flex items-center justify-center shrink-0">
              <ScanFace className="w-5 h-5" />
            </div>
            <div>
              <h3 className="font-display text-base font-semibold text-[#0F172A]">
                Face Visibility Detection
              </h3>
              <p className="text-xs text-[#334155]">
                Real-time local frame checks during active meetings · Stateless &amp; in-memory only
              </p>
            </div>
          </div>

          <div
            className={`inline-flex items-center gap-1.5 text-xs font-semibold self-start sm:self-center ${
              checking
                ? 'text-[#334155]'
                : isAvailable
                  ? 'text-[#0284C7]'
                  : 'text-rose-600'
            }`}
          >
            {checking ? (
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
            ) : isAvailable ? (
              <CheckCircle2 className="w-4 h-4" />
            ) : (
              <AlertCircle className="w-4 h-4" />
            )}
            <span>
              {checking
                ? 'Checking service...'
                : isAvailable
                  ? 'AI Service Online'
                  : 'AI Service Unavailable'}
            </span>
          </div>
        </div>

        <div className="p-6 space-y-5">
          {!checking && !isAvailable && (
            <div className="p-4 rounded-xl bg-rose-50/70 border border-rose-200 text-xs text-rose-900 leading-relaxed">
              {aiStatus?.message ||
                error ||
                'The Python AI service is currently offline. Meetings, audio, video, chat, reactions, and host controls continue to work normally without it.'}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 border border-[#E2E8F0] rounded-xl overflow-hidden bg-[#E2E8F0] gap-px text-xs">
            <div className="p-4 bg-[#FFFFFF]">
              <div className="text-[#334155]">Detector Backend</div>
              <div className="mt-1 font-mono font-semibold text-[#0F172A]">
                {isAvailable && detector?.backend
                  ? detector.modelName || detector.backend
                  : 'Unavailable'}
              </div>
            </div>
            <div className="p-4 bg-[#FFFFFF]">
              <div className="text-[#334155]">Frame Storage</div>
              <div className="mt-1 font-semibold text-[#0F172A]">
                Never stored (in-memory only)
              </div>
            </div>
            <div className="p-4 bg-[#FFFFFF]">
              <div className="text-[#334155]">Your Account Opt-In</div>
              <div className="mt-1 font-semibold text-[#0F172A]">
                {user.privacyConsent.attentionAnalyticsOptIn ? 'Enabled' : 'Disabled'}
              </div>
            </div>
          </div>

          <p className="text-xs text-[#334155] leading-relaxed">
            To run Face Visibility, join a live meeting and open the{' '}
            <strong className="text-[#0F172A] font-semibold">Face AI</strong> tab in the right-hand
            meeting panel.
          </p>
        </div>
      </section>

      {/* Planned / Upcoming Modules */}
      <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
        <div className="px-6 py-4 border-b border-[#E2E8F0]">
          <h3 className="font-display text-base font-semibold text-[#0F172A]">
            Module Availability
          </h3>
        </div>
        <div className="divide-y divide-[#E2E8F0] text-sm">
          <div className="px-6 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-start gap-3">
              <ScanFace className="w-4 h-4 text-[#0284C7] mt-0.5 shrink-0" />
              <div>
                <div className="font-medium text-[#0F172A]">
                  Face Visibility AI — Phase 4.1
                </div>
                <p className="text-xs text-[#334155] mt-0.5">
                  {isAvailable && detector?.modelName
                    ? `${detector.modelName} · Stateless local frame visibility checks.`
                    : 'Local face detection backend is currently unavailable.'}
                </p>
              </div>
            </div>
            <span
              className={`inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap ${
                isAvailable ? 'text-[#0284C7]' : 'text-[#334155]'
              }`}
            >
              {isAvailable ? (
                <>
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>Operational (Local Inference)</span>
                </>
              ) : (
                <>
                  <Clock className="w-3.5 h-3.5" />
                  <span>Unavailable</span>
                </>
              )}
            </span>
          </div>

          <div className="px-6 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-start gap-3">
              <Eye className="w-4 h-4 text-[#0284C7] mt-0.5 shrink-0" />
              <div>
                <div className="font-medium text-[#0F172A]">
                  Head Orientation AI — Phase 4.2
                </div>
                <p className="text-xs text-[#334155] mt-0.5">
                  {isPoseOperational
                    ? `${attention?.modelName || 'MediaPipe Face Mesh + OpenCV solvePnP'} · Estimates physical yaw/pitch/roll locally. Enabled in ${hostedCounts.attentionEnabled} of ${hostedCounts.total} hosted meetings.`
                    : `Enabled in ${hostedCounts.attentionEnabled} of ${hostedCounts.total} hosted meetings. Eye-gaze and historical scoring are not yet active.`}
                </p>
              </div>
            </div>
            <span
              className={`inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap ${
                isPoseOperational ? 'text-[#0284C7]' : 'text-[#334155]'
              }`}
            >
              {isPoseOperational ? (
                <>
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>Operational (Local Inference)</span>
                </>
              ) : (
                <>
                  <Clock className="w-3.5 h-3.5" />
                  <span>Not yet available</span>
                </>
              )}
            </span>
          </div>

          <div className="px-6 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-start gap-3">
              <ShieldCheck className="w-4 h-4 text-[#0284C7] mt-0.5 shrink-0" />
              <div>
                <div className="font-medium text-[#0F172A]">
                  Multimodal Engagement Indicator Engine — Phase 4.3
                </div>
                <p className="text-xs text-[#334155] mt-0.5">
                  Rule-based, non-punitive indicator combining consented local signals with chat,
                  hand-raise, and reaction events. Individual insights stay private to each
                  participant; no cognitive attention claims.
                </p>
              </div>
            </div>
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#0284C7] whitespace-nowrap">
              <CheckCircle2 className="w-3.5 h-3.5" />
              <span>Operational (Rule-Based)</span>
            </span>
          </div>

          <div className="px-6 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-start gap-3">
              <MessageSquare className="w-4 h-4 text-[#0284C7] mt-0.5 shrink-0" />
              <div>
                <div className="font-medium text-[#0F172A]">
                  Chat Toxicity Detection — Phase 4.4
                </div>
                <p className="text-xs text-[#334155] mt-0.5">
                  {isToxicityOperational
                    ? `${toxicity?.modelName || 'Xenova/toxic-bert INT8 ONNX'} (${toxicity?.modelSizeMb ?? 105} MB, ${toxicity?.license || 'Apache-2.0'}) · Pre-send warnings with edit/send choice; English primary, Telugu flagged as limited. Enabled in ${hostedCounts.toxicityEnabled} of ${hostedCounts.total} hosted meetings.`
                    : `Local toxicity classifier is unavailable. Enabled in ${hostedCounts.toxicityEnabled} of ${hostedCounts.total} hosted meetings.`}
                </p>
              </div>
            </div>
            <span
              className={`inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap ${
                isToxicityOperational ? 'text-[#0284C7]' : 'text-[#334155]'
              }`}
            >
              {isToxicityOperational ? (
                <>
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>Operational (Local ONNX)</span>
                </>
              ) : (
                <>
                  <Clock className="w-3.5 h-3.5" />
                  <span>Unavailable</span>
                </>
              )}
            </span>
          </div>

          <div className="px-6 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-start gap-3">
              <Mic className="w-4 h-4 text-[#0284C7] mt-0.5 shrink-0" />
              <div>
                <div className="font-medium text-[#0F172A]">
                  Spoken Language Toxicity Detection — Phase 4.4
                </div>
                <p className="text-xs text-[#334155] mt-0.5">
                  {isSpeechOperational
                    ? `${speech?.modelName || 'Systran/faster-whisper-tiny (int8)'} (${speech?.modelSizeMb ?? 72} MB, ${speech?.license || 'MIT'}) + toxic-bert · Explicit opt-in in live meetings; temporary in-memory transcripts only, no recordings saved. Telugu accuracy is limited.`
                    : 'Local Whisper ASR + NLP moderation pipeline is currently unavailable.'}
                </p>
              </div>
            </div>
            <span
              className={`inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap ${
                isSpeechOperational ? 'text-[#0284C7]' : 'text-[#334155]'
              }`}
            >
              {isSpeechOperational ? (
                <>
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>Operational (Opt-In Local ASR)</span>
                </>
              ) : (
                <>
                  <Clock className="w-3.5 h-3.5" />
                  <span>Unavailable</span>
                </>
              )}
            </span>
          </div>
        </div>
      </section>

      {/* Honest Empty State for Historical Analytics */}
      <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-10 text-center shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
        <div className="w-11 h-11 rounded-2xl bg-[#F0F9FF] border border-[#E2E8F0] flex items-center justify-center mx-auto text-[#0284C7]">
          <ScanFace className="w-5 h-5" />
        </div>
        <h3 className="mt-3.5 font-display text-base font-semibold text-[#0F172A]">
          No recorded session insights yet
        </h3>
        <p className="mt-1.5 text-sm text-[#334155] max-w-md mx-auto">
          Face Visibility currently evaluates sampled frames transiently during live meetings
          without storing scores or video history.
        </p>
      </section>
    </div>
  );
}
