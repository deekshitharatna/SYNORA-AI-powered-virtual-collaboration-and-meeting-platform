import {
  AlertCircle,
  AlertTriangle,
  CameraOff,
  CheckCircle2,
  FlaskConical,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  ScanFace,
  ShieldCheck,
  Sun,
  Users,
  X,
} from 'lucide-react';
import type { FaceVisibilityUiState, SamplingIntervalMs } from '../hooks/useFaceDetection';
import type {
  AiAttentionMetadata,
  AiDetectorMetadata,
  AttentionAnalysisResponse,
  FaceDetectionResponse,
  HeadOrientationAngles,
} from '../services/apiClient';
import { OrientationCompass } from './OrientationCompass';

interface AIVisibilityPanelProps {
  uiState: FaceVisibilityUiState;
  isMonitoring: boolean;
  intervalMs: SamplingIntervalMs;
  onChangeInterval: (ms: SamplingIntervalMs) => void;
  serviceAvailable: boolean | null;
  detectorMeta: AiDetectorMetadata | null;
  attentionMeta?: AiAttentionMetadata | null;
  isCheckingStatus: boolean;
  isCheckingFrame: boolean;
  lastResult: FaceDetectionResponse | null;
  lastAttentionResult?: AttentionAnalysisResponse | null;
  smoothedOrientation?: HeadOrientationAngles | null;
  maskAngles?: boolean;
  onToggleMaskAngles?: () => void;
  lastError: string | null;
  statusMessage: string;
  blockedReason: 'disabled_by_meeting' | 'consent_required' | null;
  videoEnabled: boolean;
  roomJoined: boolean;
  analyzedParticipantName?: string;
  onToggleMonitoring: () => void;
  onCheckOnce: () => void;
  onRefreshStatus: () => void;
  onClose: () => void;
  embedded?: boolean;
}

const LIGHTING_LABELS: Record<string, string> = {
  ok: 'Adequate',
  low_light: 'Low light',
  very_dark: 'Very dark',
  overexposed: 'Overexposed',
};

function formatBackendLabel(backend: string | null | undefined): string {
  if (!backend) return 'Unavailable';
  if (backend === 'mediapipe_face_mesh') return 'MediaPipe Face Mesh';
  if (backend === 'mediapipe') return 'MediaPipe BlazeFace';
  if (backend === 'opencv') return 'OpenCV Haar Cascade';
  return backend;
}

function formatCheckedTime(iso: string | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function getFaceVisibilityShortLabel(
  uiState: FaceVisibilityUiState,
  faceCount?: number,
): string {
  switch (uiState) {
    case 'face_detected':
      return 'Face Detected';
    case 'multiple_faces':
      return `${faceCount && faceCount > 1 ? faceCount : 'Multiple'} Faces`;
    case 'no_face':
      return 'Face Not Detected';
    case 'poor_lighting':
      return 'Poor Lighting';
    case 'unavailable':
      return 'AI Service Unavailable';
    case 'camera_off':
      return 'Camera Off';
    case 'blocked':
      return 'AI Disabled';
    case 'checking':
      return 'Checking…';
    case 'error':
      return 'Check Failed';
    case 'paused':
    default:
      return 'Paused';
  }
}

export function getFaceVisibilityDotClass(uiState: FaceVisibilityUiState): string {
  switch (uiState) {
    case 'face_detected':
      return 'bg-[#0284C7]';
    case 'multiple_faces':
    case 'no_face':
    case 'poor_lighting':
      return 'bg-amber-500';
    case 'unavailable':
    case 'error':
      return 'bg-rose-500';
    case 'checking':
      return 'bg-[#0284C7]';
    case 'camera_off':
    case 'blocked':
    case 'paused':
    default:
      return 'bg-[#334155]/60';
  }
}

export function AIVisibilityPanel({
  uiState,
  isMonitoring,
  intervalMs,
  onChangeInterval,
  serviceAvailable,
  detectorMeta,
  attentionMeta,
  isCheckingStatus,
  isCheckingFrame,
  lastResult,
  lastAttentionResult,
  smoothedOrientation,
  maskAngles = false,
  onToggleMaskAngles,
  lastError,
  statusMessage,
  blockedReason,
  videoEnabled,
  roomJoined,
  analyzedParticipantName,
  onToggleMonitoring,
  onCheckOnce,
  onRefreshStatus,
  onClose,
  embedded = false,
}: AIVisibilityPanelProps) {
  const canSample = roomJoined && videoEnabled && !blockedReason && serviceAvailable !== false;
  const phaseLabel = attentionMeta?.poseSupported ? 'Phase 4.1 + 4.2.1' : 'Phase 4.1';

  const statusConfig = (() => {
    switch (uiState) {
      case 'face_detected':
        return {
          title: 'Face Detected',
          detail: lastResult?.message || 'One face is clearly visible in your camera frame.',
          container: 'bg-[#F0F9FF] border-[#38BDF8]/50',
          titleClass: 'text-[#0F172A]',
          detailClass: 'text-[#0F172A]',
          icon: <CheckCircle2 className="w-5 h-5 text-[#0284C7] shrink-0" />,
        };
      case 'multiple_faces':
        return {
          title: `${lastResult?.faceCount ?? 2} Faces Detected`,
          detail:
            lastResult?.message ||
            'More than one face is visible in the sampled camera frame.',
          container: 'bg-amber-50 border-amber-200',
          titleClass: 'text-amber-900',
          detailClass: 'text-amber-800',
          icon: <Users className="w-5 h-5 text-amber-600 shrink-0" />,
        };
      case 'no_face':
        return {
          title: 'Face Not Detected',
          detail: lastResult?.message || 'No face was detected in the sampled camera frame.',
          container: 'bg-amber-50 border-amber-200',
          titleClass: 'text-amber-900',
          detailClass: 'text-amber-800',
          icon: <AlertCircle className="w-5 h-5 text-amber-600 shrink-0" />,
        };
      case 'poor_lighting':
        return {
          title: 'Poor Lighting',
          detail:
            lastResult?.lighting.warning ||
            'Lighting conditions make it difficult to detect a face.',
          container: 'bg-amber-50 border-amber-200',
          titleClass: 'text-amber-900',
          detailClass: 'text-amber-800',
          icon: <Sun className="w-5 h-5 text-amber-600 shrink-0" />,
        };
      case 'unavailable':
        return {
          title: 'AI Service Unavailable',
          detail:
            statusMessage ||
            'The local Python AI service is offline. Audio, video, chat, and controls continue normally.',
          container: 'bg-rose-50 border-rose-200',
          titleClass: 'text-rose-900',
          detailClass: 'text-rose-800',
          icon: <AlertTriangle className="w-5 h-5 text-rose-600 shrink-0" />,
        };
      case 'camera_off':
        return {
          title: 'Camera Off',
          detail: 'Turn on your camera to check local face visibility.',
          container: 'bg-[#F0F9FF] border-[#E2E8F0]',
          titleClass: 'text-[#0F172A]',
          detailClass: 'text-[#334155]',
          icon: <CameraOff className="w-5 h-5 text-[#334155] shrink-0" />,
        };
      case 'blocked':
        return {
          title: 'Monitoring Disabled',
          detail:
            blockedReason === 'consent_required'
              ? 'Disabled by your account privacy preference selected during registration.'
              : 'Disabled in this meeting’s host settings.',
          container: 'bg-[#F0F9FF] border-[#E2E8F0]',
          titleClass: 'text-[#0F172A]',
          detailClass: 'text-[#334155]',
          icon: <ShieldCheck className="w-5 h-5 text-[#334155] shrink-0" />,
        };
      case 'checking':
        return {
          title: 'Checking Frame…',
          detail: 'Analyzing a single low-resolution frame in memory.',
          container: 'bg-[#F0F9FF] border-[#38BDF8]/55',
          titleClass: 'text-[#0F172A]',
          detailClass: 'text-[#0369A1]',
          icon: <Loader2 className="w-5 h-5 text-[#0284C7] animate-spin shrink-0" />,
        };
      case 'error':
        return {
          title: 'Check Failed',
          detail: lastError || 'Unable to analyze the frame right now.',
          container: 'bg-rose-50 border-rose-200',
          titleClass: 'text-rose-900',
          detailClass: 'text-rose-800',
          icon: <AlertTriangle className="w-5 h-5 text-rose-600 shrink-0" />,
        };
      case 'paused':
      default:
        return {
          title: 'Monitoring Paused',
          detail:
            serviceAvailable === null
              ? statusMessage
              : 'Enable monitoring to periodically check whether your face is visible.',
          container: 'bg-[#F0F9FF] border-[#E2E8F0]',
          titleClass: 'text-[#0F172A]',
          detailClass: 'text-[#334155]',
          icon: <ScanFace className="w-5 h-5 text-[#0284C7] shrink-0" />,
        };
    }
  })();

  const showLiveMetrics = Boolean(lastResult && serviceAvailable !== false && !blockedReason && videoEnabled);

  const isGeometricFit = lastAttentionResult?.confidenceType === 'geometric_fit';
  const reprojErrPx = lastAttentionResult?.diagnostics?.reprojectionErrorPx;

  const confidenceDisplay = (() => {
    if (!showLiveMetrics || !lastResult || lastResult.confidence === null) return '—';
    const pct = Math.round(lastResult.confidence * 100);
    if (isGeometricFit) {
      return typeof reprojErrPx === 'number'
        ? `${pct}% fit (${reprojErrPx.toFixed(1)} px)`
        : `${pct}% fit (geometry)`;
    }
    return `${pct}% (${lastResult.confidenceType})`;
  })();

  const panelBody = (
    <div className="flex-1 min-h-0 overflow-y-auto synora-scroll p-3.5 space-y-3.5">
      {embedded && (
        <div className="flex items-center justify-between gap-2 pb-2 border-b border-[#E2E8F0]">
          <div className="min-w-0">
            <div className="text-xs font-semibold text-[#0F172A] truncate">
              {attentionMeta?.poseSupported ? 'Face & Orientation' : 'Face Visibility'}
            </div>
            <div className="text-[11px] text-[#334155]">Experimental · {phaseLabel}</div>
          </div>
          <button
            type="button"
            onClick={onRefreshStatus}
            disabled={isCheckingStatus || !roomJoined}
            data-ai-refresh-btn
            aria-label="Refresh AI service status"
            title="Refresh AI service status"
            className="inline-flex items-center justify-center w-7 h-7 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[#334155] hover:text-[#0F172A] transition-colors cursor-pointer disabled:opacity-50 shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isCheckingStatus ? 'animate-spin' : ''}`} />
          </button>
        </div>
      )}
          {/* Status card */}
          <div
            data-ai-status={uiState}
            role="status"
            aria-live="polite"
            className={`rounded-lg border p-3 flex items-start gap-2.5 ${statusConfig.container}`}
          >
            {statusConfig.icon}
            <div className="min-w-0">
              <div className={`text-sm font-semibold ${statusConfig.titleClass}`}>
                {statusConfig.title}
              </div>
              <p className={`text-xs mt-0.5 leading-snug ${statusConfig.detailClass}`}>
                {statusConfig.detail}
              </p>
            </div>
          </div>

          {lastError && lastResult && (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
              {lastError}
            </div>
          )}

          {/* Phase 4.2 Orientation Compass (only rendered when pose estimation is active & visible) */}
          {showLiveMetrics && lastAttentionResult && onToggleMaskAngles && (
            <OrientationCompass
              alignment={lastAttentionResult.alignment}
              orientation={smoothedOrientation ?? lastAttentionResult.orientation}
              maskAngles={maskAngles}
              onToggleMaskAngles={onToggleMaskAngles}
              diagnostics={lastAttentionResult.diagnostics}
              thresholds={lastAttentionResult.thresholds ?? attentionMeta?.thresholds}
              poseSupported={lastAttentionResult.poseSupported}
            />
          )}

          {/* Controls */}
          <div className="space-y-2.5">
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                data-ai-toggle-btn
                disabled={!roomJoined || Boolean(blockedReason) || (serviceAvailable === false && !isMonitoring)}
                onClick={onToggleMonitoring}
                aria-pressed={isMonitoring}
                className={`inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                  isMonitoring
                    ? 'bg-[#0F172A] border-[#0F172A] text-white hover:bg-[#1E293B]'
                    : 'bg-[#0284C7] border-[#0284C7] text-white hover:bg-[#0369A1]'
                }`}
              >
                {isMonitoring ? (
                  <>
                    <Pause className="w-3.5 h-3.5" />
                    <span>Pause</span>
                  </>
                ) : (
                  <>
                    <Play className="w-3.5 h-3.5" />
                    <span>Start Monitoring</span>
                  </>
                )}
              </button>

              {serviceAvailable === false ? (
                <button
                  type="button"
                  data-ai-retry-btn
                  disabled={!roomJoined || isCheckingStatus}
                  onClick={onRefreshStatus}
                  className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[#0F172A] text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <RefreshCw className={`w-3.5 h-3.5 text-[#0284C7] ${isCheckingStatus ? 'animate-spin' : ''}`} />
                  <span>Retry Status</span>
                </button>
              ) : (
                <button
                  type="button"
                  data-ai-check-once-btn
                  disabled={!canSample || isCheckingFrame}
                  onClick={onCheckOnce}
                  className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[#0F172A] text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {isCheckingFrame ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-[#0284C7]" />
                  ) : (
                    <ScanFace className="w-3.5 h-3.5 text-[#0284C7]" />
                  )}
                  <span>Check Once</span>
                </button>
              )}
            </div>

            <label className="flex items-center justify-between gap-2 text-xs text-[#334155]">
              <span>Sampling interval</span>
              <select
                aria-label="Face detection sampling interval"
                data-ai-interval-select
                value={intervalMs}
                onChange={(e) => onChangeInterval(Number(e.target.value) as SamplingIntervalMs)}
                className="rounded-lg border border-[#E2E8F0] bg-[#F0F9FF] px-2.5 py-1 text-xs text-[#0F172A] focus:outline-none focus:border-[#0284C7]"
              >
                <option value={2000}>Every 2 seconds</option>
                <option value={3000}>Every 3 seconds</option>
                <option value={5000}>Every 5 seconds</option>
              </select>
            </label>
          </div>

          {/* Readout metrics */}
          <dl className="rounded-xl border border-[#E2E8F0] divide-y divide-[#E2E8F0] text-xs">
            <div className="px-3 py-2 flex items-center justify-between gap-2">
              <dt className="text-[#334155]">Analyzed stream</dt>
              <dd
                data-ai-analyzed-stream
                className="font-medium text-[#0F172A] truncate text-right"
                title="Only your own local camera feed is sampled. Remote participants are never analyzed."
              >
                {analyzedParticipantName
                  ? `${analyzedParticipantName} (You)`
                  : 'Your local camera'}
              </dd>
            </div>
            <div className="px-3 py-2 flex items-center justify-between gap-2">
              <dt
                className="text-[#334155]"
                title="Count of faces visible in the single sampled local frame only — not the total number of meeting participants."
              >
                Faces in frame
              </dt>
              <dd data-ai-face-count className="font-mono font-medium text-[#0F172A] tabular-nums">
                {showLiveMetrics && lastResult ? lastResult.faceCount : '—'}
              </dd>
            </div>
            <div className="px-3 py-2 flex items-center justify-between gap-2">
              <dt
                className="text-[#334155]"
                title={
                  isGeometricFit
                    ? '3D-to-2D landmark reprojection fit normalized by eye span. Measures geometric alignment quality only, never cognitive attention.'
                    : 'Model detection score for the sampled frame.'
                }
              >
                {isGeometricFit ? 'Model fit' : 'Detection score'}
              </dt>
              <dd data-ai-confidence className="font-mono font-medium text-[#0F172A] tabular-nums">
                {confidenceDisplay}
              </dd>
            </div>
            <div className="px-3 py-2 flex items-center justify-between gap-2">
              <dt className="text-[#334155]">Lighting</dt>
              <dd className="font-medium text-[#0F172A]">
                {showLiveMetrics && lastResult
                  ? LIGHTING_LABELS[lastResult.lighting.status] ?? lastResult.lighting.status
                  : '—'}
              </dd>
            </div>
            <div className="px-3 py-2 flex items-center justify-between gap-2">
              <dt className="text-[#334155]">Detector</dt>
              <dd className="font-medium text-[#0F172A] truncate">
                {serviceAvailable === false
                  ? 'Offline'
                  : formatBackendLabel(
                      (lastAttentionResult?.poseSupported
                        ? lastAttentionResult.detector.backend
                        : null) ??
                        (attentionMeta?.ready && attentionMeta?.poseSupported
                          ? attentionMeta.backend
                          : null) ??
                        detectorMeta?.backend ??
                        lastResult?.detector.backend,
                    )}
              </dd>
            </div>
            <div className="px-3 py-2 flex items-center justify-between gap-2">
              <dt className="text-[#334155]">Last check</dt>
              <dd data-ai-last-check className="font-mono text-[#334155] tabular-nums">
                {showLiveMetrics && lastResult
                  ? `${formatCheckedTime(lastResult.checkedAt)} · ${Math.round(lastResult.processingMs)} ms`
                  : '—'}
              </dd>
            </div>
          </dl>

          {/* Privacy & experimental disclosure */}
          <div className="rounded-xl border border-[#E2E8F0] bg-[#F0F9FF]/65 p-3 space-y-1.5 text-[11px] text-[#334155] leading-relaxed">
            <div className="flex items-center gap-1.5 font-semibold text-[#0F172A]">
              <FlaskConical className="w-3.5 h-3.5 text-[#0284C7] shrink-0" />
              <span>Experimental &amp; Privacy-First</span>
            </div>
            <p>
              Measures physical face visibility and camera-relative head orientation only. Head
              direction and model fit score do not measure cognitive attention, focus, or
              comprehension.
            </p>
            <ul className="list-disc pl-4 space-y-0.5">
              <li>Samples only your local unmirrored camera frame (320 px wide).</li>
              <li>Faces in frame reflects that single frame only, not the whole meeting.</li>
              <li>Frames and landmarks are processed in memory and discarded immediately.</li>
              <li>Never stored, never shared with hosts, never sent to external AI services.</li>
            </ul>
          </div>
        </div>
  );

  if (embedded) {
    return (
      <div
        aria-label="AI Face Visibility"
        data-ai-visibility-panel
        className="flex flex-col h-full min-h-0 bg-[#FFFFFF]"
      >
        {panelBody}
      </div>
    );
  }

  return (
    <>
      <div
        aria-hidden="true"
        onClick={onClose}
        className="fixed inset-0 z-40 bg-[#0F172A]/30 lg:hidden"
      />
      <aside
        aria-label="AI Face Visibility"
        data-ai-visibility-panel
        className="fixed inset-y-0 right-0 z-50 w-full max-w-sm lg:static lg:z-auto lg:w-auto lg:max-w-none flex flex-col bg-[#FFFFFF] border-l lg:border border-[#E2E8F0] lg:rounded-2xl overflow-hidden h-full"
      >
        <div className="px-4 py-3 border-b border-[#E2E8F0] bg-gradient-to-r from-[#F0F9FF] to-[#FFFFFF] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <ScanFace className="w-4 h-4 text-[#0284C7] shrink-0" />
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-[#0F172A] truncate">
                {attentionMeta?.poseSupported ? 'Face & Orientation' : 'Face Visibility'}
              </h3>
              <p className="text-[11px] text-[#334155]">Experimental · {phaseLabel}</p>
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={onRefreshStatus}
              disabled={isCheckingStatus || !roomJoined}
              data-ai-refresh-btn
              aria-label="Refresh AI service status"
              title="Refresh AI service status"
              className="inline-flex items-center justify-center w-8 h-8 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[#334155] hover:text-[#0F172A] transition-colors cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isCheckingStatus ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close AI visibility panel"
              className="inline-flex items-center justify-center w-8 h-8 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[#334155] hover:text-[#0F172A] transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
        {panelBody}
      </aside>
    </>
  );
}
