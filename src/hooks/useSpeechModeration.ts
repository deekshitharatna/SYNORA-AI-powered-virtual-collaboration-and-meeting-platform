import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ContinuousPcm16Downsampler,
  DEFAULT_TARGET_PCM_SAMPLE_RATE,
} from '../../shared/pcmResampler';
import {
  analyzeSpeechToxicity,
  type SpeechToxicityAnalysisResponse,
} from '../services/apiClient';
import type {
  DeviceMediaStatus,
  MediaPermissionStatus,
  SignalingRoomStatus,
} from './useWebRTC';

export type SpeechModerationUiState =
  | 'disabled_user'
  | 'disabled_consent'
  | 'disabled_meeting'
  | 'muted'
  | 'permission_missing'
  | 'track_unavailable'
  | 'service_unavailable'
  | 'inactive_room'
  | 'listening'
  | 'analyzing'
  | 'no_speech'
  | 'insufficient_confidence'
  | 'unsupported_language'
  | 'safe'
  | 'flagged'
  | 'error';

export type SpeechModerationDisplayStatus =
  | 'Off'
  | 'Paused'
  | 'Starting'
  | 'Operational'
  | 'Unavailable'
  | 'Error';

export type SpeechDiagnosticStage =
  | 'Consent Required'
  | 'Microphone Unavailable'
  | 'Audio Capture Starting'
  | 'Audio Capture Active'
  | 'Audio Segment Captured'
  | 'Speech Recognition Processing'
  | 'Speech Recognized'
  | 'No Speech Detected'
  | 'Speech Recognition Unavailable'
  | 'Toxicity Analysis Processing'
  | 'Safe Language'
  | 'Potential Violation'
  | 'Confirmed Violation'
  | 'Moderation Event Sent'
  | 'Warning Issued'
  | 'Final Warning Issued'
  | 'Participant Removed'
  | 'Analysis Error';

export interface SpeechDiagnosticEntry {
  stage: SpeechDiagnosticStage;
  atIso: string;
  detail?: string;
}

export interface SpeechDiagnosticsSnapshot {
  stage: SpeechDiagnosticStage;
  audioContextState: AudioContextState | 'inactive';
  captureEngine: 'AudioWorklet' | 'ScriptProcessor' | 'Inactive';
  inputSampleRateHz: number | null;
  outputSampleRateHz: number;
  trackReadyState: MediaStreamTrackState | 'none';
  trackMuted: boolean;
  capturedFramesCount: number;
  segmentsCapturedCount: number;
  segmentsSentCount: number;
  segmentsProcessedCount: number;
  lastRmsActive: boolean;
  lastRmsLevel: number;
  hasPendingSegment: boolean;
  lastVadSpeechDetected: boolean | null;
  lastVadSegmentCount: number | null;
  lastVadSpeechSeconds: number | null;
  lastAsrStatus: string | null;
  lastAsrPassMode: string | null;
  lastDetectedLanguage: string | null;
  lastRecognitionConfidence: number | null;
  lastDurationSeconds: number | null;
  lastTranscriptWordCount: number | null;
  lastTranscriptLength: number | null;
  lastToxicityScore: number | null;
  lastAssessmentTier: string | null;
  lastModerationAction: string | null;
  lastSkipReason: string | null;
  lastActiveViolationCount: number | null;
  lastViolationThreshold: number | null;
  recentTrace: SpeechDiagnosticEntry[];
}

interface UseSpeechModerationParams {
  token: string | null;
  meetingCode: string;
  localStream: MediaStream | null;
  audioEnabled: boolean;
  mediaPermission: MediaPermissionStatus;
  micStatus?: DeviceMediaStatus;
  roomStatus: SignalingRoomStatus;
  meetingToxicityEnabled: boolean;
  meetingSpokenToxicityEnabled?: boolean;
  userConsentOptIn: boolean;
  serviceAvailable: boolean | null;
  speechTranscribeAvailable?: boolean | null;
  transcriptionCaptureEnabled?: boolean;
  onTranscriptionAudioSegment?: (payload: {
    audioBase64: string;
    segmentId: string;
    sampleRate: number;
    languageHint?: 'en' | 'te';
  }) => Promise<void> | void;
  latestSpeechSocketAction?: {
    eventId: string;
    action: string;
    isFinalWarning: boolean;
  } | null;
  isParticipantRemoved?: boolean;
  onRemovedByModeration?: (info: {
    reason?: string;
    activeViolationCount?: number;
    violationThreshold?: number;
  }) => void;
}

const TARGET_SAMPLE_RATE = DEFAULT_TARGET_PCM_SAMPLE_RATE;
// Calibrated for WebRTC AGC/noise-suppressed mic audio (matches Python MIN_SIGNAL_RMS = 0.003)
const RMS_SPEECH_THRESHOLD = 0.0035;
const PRE_ROLL_MS = 350;
const PRE_ROLL_MAX_SAMPLES = Math.round((TARGET_SAMPLE_RATE * PRE_ROLL_MS) / 1000);
const MIN_SEGMENT_MS = 500;
const MAX_SEGMENT_MS = 4_500;
const SILENCE_FLUSH_MS = 700;
const MIN_GAP_BETWEEN_REQUESTS_MS = 300;
const MAX_PENDING_SEGMENTS = 4;
const MAX_BUSY_RETRIES = 2;
const MAX_TRACE_ENTRIES = 14;

// Track AudioContexts where 'synora-speech-tap' is already registered so unmute/pause never double-registers
const registeredWorkletContexts = new WeakSet<AudioContext>();

const WORKLET_PROCESSOR_CODE = `
class SynoraSpeechTapProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input[0] && input[0].length > 0) {
      const copy = new Float32Array(input[0].length);
      copy.set(input[0]);
      this.port.postMessage(copy, [copy.buffer]);
    }
    return true;
  }
}
registerProcessor('synora-speech-tap', SynoraSpeechTapProcessor);
`;

// Resampling moved to ContinuousPcm16Downsampler in shared/pcmResampler.ts

function int16ToBase64(samples: Int16Array): string {
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  let binary = '';
  const chunkSize = 8192;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/**
 * Consent-aware, read-only local microphone speech-to-text toxicity hook (Phase 4.5).
 *
 * Strictly NEVER mutates, replaces, stops, or consumes the shared WebRTC audio track,
 * never connects the analyser tap to AudioContext.destination, never persists or logs
 * audio or transcripts, and tracks genuine runtime capture/inference diagnostics.
 */
export function useSpeechModeration({
  token,
  meetingCode,
  localStream,
  audioEnabled,
  mediaPermission,
  micStatus,
  roomStatus,
  meetingToxicityEnabled,
  meetingSpokenToxicityEnabled = true,
  userConsentOptIn,
  serviceAvailable,
  speechTranscribeAvailable = serviceAvailable,
  transcriptionCaptureEnabled = false,
  onTranscriptionAudioSegment,
  latestSpeechSocketAction,
  isParticipantRemoved = false,
  onRemovedByModeration,
}: UseSpeechModerationParams) {
  const [hasConsentedThisMeeting, setHasConsentedThisMeeting] = useState(false);
  const [isEnabledByUser, setIsEnabledByUser] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [isStarting, setIsStarting] = useState(false);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [lastResult, setLastResult] = useState<SpeechToxicityAnalysisResponse | null>(null);
  const [lastStatusMessage, setLastStatusMessage] = useState<string | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);
  const [languageHint, setLanguageHint] = useState<'auto' | 'en' | 'te'>('auto');

  // Genuine hardware / Web Audio runtime state
  const [audioContextState, setAudioContextState] = useState<AudioContextState | 'inactive'>('inactive');
  const [captureEngine, setCaptureEngine] = useState<'AudioWorklet' | 'ScriptProcessor' | 'Inactive'>('Inactive');
  const [inputSampleRateHz, setInputSampleRateHz] = useState<number | null>(null);
  const [trackHardwareMuted, setTrackHardwareMuted] = useState(false);
  const [trackEnded, setTrackEnded] = useState(false);
  const [capturedFramesCount, setCapturedFramesCount] = useState(0);
  const [segmentsCapturedCount, setSegmentsCapturedCount] = useState(0);
  const [segmentsSentCount, setSegmentsSentCount] = useState(0);
  const [segmentsProcessedCount, setSegmentsProcessedCount] = useState(0);
  const [lastRmsActive, setLastRmsActive] = useState(false);
  const [lastRmsLevel, setLastRmsLevel] = useState(0);
  const [hasPendingSegment, setHasPendingSegment] = useState(false);
  const [lastAsrStatus, setLastAsrStatus] = useState<string | null>(null);
  const [lastVadSpeechDetected, setLastVadSpeechDetected] = useState<boolean | null>(null);
  const [lastVadSegmentCount, setLastVadSegmentCount] = useState<number | null>(null);
  const [lastVadSpeechSeconds, setLastVadSpeechSeconds] = useState<number | null>(null);
  const [lastAsrPassMode, setLastAsrPassMode] = useState<string | null>(null);
  const [lastDetectedLanguage, setLastDetectedLanguage] = useState<string | null>(null);
  const [lastRecognitionConfidence, setLastRecognitionConfidence] = useState<number | null>(null);
  const [lastDurationSeconds, setLastDurationSeconds] = useState<number | null>(null);
  const [lastTranscriptWordCount, setLastTranscriptWordCount] = useState<number | null>(null);
  const [lastTranscriptLength, setLastTranscriptLength] = useState<number | null>(null);
  const [lastToxicityScore, setLastToxicityScore] = useState<number | null>(null);
  const [lastAssessmentTier, setLastAssessmentTier] = useState<string | null>(null);
  const [lastModerationAction, setLastModerationAction] = useState<string | null>(null);
  const [lastSkipReason, setLastSkipReason] = useState<string | null>(null);
  const [lastActiveViolationCount, setLastActiveViolationCount] = useState<number | null>(null);
  const [lastViolationThreshold, setLastViolationThreshold] = useState<number | null>(null);
  const [runtimeStage, setRuntimeStage] = useState<SpeechDiagnosticStage>('Consent Required');
  const [recentTrace, setRecentTrace] = useState<SpeechDiagnosticEntry[]>([]);

  const effectiveMeetingEnabled = meetingToxicityEnabled && meetingSpokenToxicityEnabled;
  const effectiveConsent = userConsentOptIn && hasConsentedThisMeeting;
  const moderationReadyForCapture =
    effectiveMeetingEnabled &&
    effectiveConsent &&
    isEnabledByUser &&
    !isPaused &&
    serviceAvailable === true;
  const transcriptionReadyForCapture =
    Boolean(transcriptionCaptureEnabled) && speechTranscribeAvailable === true;

  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const nextAllowedSendAtRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const drainTimerRef = useRef<number | null>(null);
  const canCaptureRef = useRef(false);
  const moderationActiveRef = useRef(false);
  const transcriptionActiveRef = useRef(false);
  const onTranscriptionSegmentRef = useRef(onTranscriptionAudioSegment);
  const onRemovedByModerationRef = useRef(onRemovedByModeration);
  moderationActiveRef.current = moderationReadyForCapture;
  transcriptionActiveRef.current = transcriptionReadyForCapture;
  onTranscriptionSegmentRef.current = onTranscriptionAudioSegment;
  onRemovedByModerationRef.current = onRemovedByModeration;

  // Audio capture buffers (all zero-filled immediately on consume/clear/unmount)
  const chunksRef = useRef<Int16Array[]>([]);
  const totalSamplesRef = useRef(0);
  const preRollChunksRef = useRef<Int16Array[]>([]);
  const preRollSamplesRef = useRef(0);
  const pendingQueueRef = useRef<
    Array<{ samples: Int16Array; segmentId?: string; retryCount: number }>
  >([]);
  const speechStartedAtRef = useRef<number | null>(null);
  const lastLoudAtRef = useRef<number | null>(null);
  const frameCounterRef = useRef(0);
  const lastRmsUiSyncRef = useRef(0);
  const peakRmsWindowRef = useRef(0);
  const resamplerRef = useRef<ContinuousPcm16Downsampler>(
    new ContinuousPcm16Downsampler(TARGET_SAMPLE_RATE),
  );

  // Persistent AudioContext & active Web Audio nodes (held in ref to prevent Chromium GC)
  const sharedAudioCtxRef = useRef<AudioContext | null>(null);
  const audioNodesRef = useRef<{
    source: MediaStreamAudioSourceNode | null;
    workletNode: AudioWorkletNode | null;
    scriptNode: ScriptProcessorNode | null;
    silentGain: GainNode | null;
  }>({
    source: null,
    workletNode: null,
    scriptNode: null,
    silentGain: null,
  });
  const lastHandledSocketEventIdRef = useRef<string | null>(null);

  const pushDiagnosticStage = useCallback(
    (stage: SpeechDiagnosticStage, detail?: string) => {
      if (!mountedRef.current) return;
      setRuntimeStage(stage);
      const entry: SpeechDiagnosticEntry = {
        stage,
        atIso: new Date().toISOString(),
        ...(detail ? { detail } : {}),
      };
      setRecentTrace((prev) => {
        const last = prev[prev.length - 1];
        if (last && last.stage === stage && last.detail === detail) {
          return prev;
        }
        const next = [...prev, entry];
        return next.length > MAX_TRACE_ENTRIES ? next.slice(next.length - MAX_TRACE_ENTRIES) : next;
      });
    },
    [],
  );

  const clearBuffers = useCallback(() => {
    for (const chunk of chunksRef.current) {
      chunk.fill(0);
    }
    chunksRef.current = [];
    totalSamplesRef.current = 0;

    for (const chunk of preRollChunksRef.current) {
      chunk.fill(0);
    }
    preRollChunksRef.current = [];
    preRollSamplesRef.current = 0;

    if (pendingQueueRef.current.length > 0) {
      for (const item of pendingQueueRef.current) {
        item.samples.fill(0);
      }
      pendingQueueRef.current = [];
      if (mountedRef.current) {
        setHasPendingSegment(false);
      }
    }

    speechStartedAtRef.current = null;
    lastLoudAtRef.current = null;
    resamplerRef.current.reset();
  }, []);

  const clearLastResult = useCallback(() => {
    setLastResult(null);
    setLastStatusMessage(null);
    setLastError(null);
    setLastVadSpeechDetected(null);
    setLastVadSegmentCount(null);
    setLastVadSpeechSeconds(null);
    setLastAsrStatus(null);
    setLastAsrPassMode(null);
    setLastDetectedLanguage(null);
    setLastRecognitionConfidence(null);
    setLastDurationSeconds(null);
    setLastTranscriptWordCount(null);
    setLastTranscriptLength(null);
    setLastToxicityScore(null);
    setLastAssessmentTier(null);
    setLastModerationAction(null);
    setLastSkipReason(null);
    setLastActiveViolationCount(null);
    setLastViolationThreshold(null);
  }, []);

  const closeSharedAudioContext = useCallback(() => {
    const ctx = sharedAudioCtxRef.current;
    sharedAudioCtxRef.current = null;
    if (ctx && ctx.state !== 'closed') {
      void ctx.close().catch(() => {});
    }
    if (mountedRef.current) {
      setAudioContextState('inactive');
      setCaptureEngine('Inactive');
      setInputSampleRateHz(null);
    }
  }, []);

  // Synchronously allocate/resume a native-rate AudioContext inside a user click gesture
  const unlockAudioContextFromGesture = useCallback(() => {
    if (typeof window === 'undefined') return;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    let ctx = sharedAudioCtxRef.current;
    if (!ctx || ctx.state === 'closed') {
      ctx = new AudioCtx();
      sharedAudioCtxRef.current = ctx;
    }
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
    setAudioContextState(ctx.state);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (drainTimerRef.current !== null) {
        window.clearTimeout(drainTimerRef.current);
        drainTimerRef.current = null;
      }
      abortRef.current?.abort();
      clearBuffers();
      closeSharedAudioContext();
    };
  }, [clearBuffers, closeSharedAudioContext]);

  // Reset ephemeral state whenever meeting changes
  useEffect(() => {
    if (drainTimerRef.current !== null) {
      window.clearTimeout(drainTimerRef.current);
      drainTimerRef.current = null;
    }
    abortRef.current?.abort();
    clearBuffers();
    clearLastResult();
    setIsAnalyzing(false);
    setCapturedFramesCount(0);
    setSegmentsCapturedCount(0);
    setSegmentsSentCount(0);
    setSegmentsProcessedCount(0);
    setInputSampleRateHz(null);
    setLastRmsLevel(0);
    setLastRmsActive(false);
    setRecentTrace([]);
    frameCounterRef.current = 0;
  }, [meetingCode, clearBuffers, clearLastResult]);

  useEffect(() => {
    if (roomStatus === 'ended' || roomStatus === 'revoked' || isParticipantRemoved) {
      if (drainTimerRef.current !== null) {
        window.clearTimeout(drainTimerRef.current);
        drainTimerRef.current = null;
      }
      abortRef.current?.abort();
      clearBuffers();
      if (roomStatus === 'revoked' || isParticipantRemoved) {
        pushDiagnosticStage('Participant Removed', 'Participant removed by moderation policy.');
      } else {
        clearLastResult();
      }
      setIsEnabledByUser(false);
      setIsPaused(false);
      setHasConsentedThisMeeting(false);
      setIsStarting(false);
      setIsAnalyzing(false);
      closeSharedAudioContext();
    }
  }, [
    roomStatus,
    isParticipantRemoved,
    clearBuffers,
    clearLastResult,
    closeSharedAudioContext,
    pushDiagnosticStage,
  ]);

  // Sync external Socket.IO moderation notifications for spoken-language events
  useEffect(() => {
    if (!latestSpeechSocketAction) return;
    if (lastHandledSocketEventIdRef.current === latestSpeechSocketAction.eventId) return;
    lastHandledSocketEventIdRef.current = latestSpeechSocketAction.eventId;

    if (latestSpeechSocketAction.action === 'auto_removed') {
      pushDiagnosticStage('Participant Removed', 'Socket confirmation received.');
    } else if (
      latestSpeechSocketAction.isFinalWarning ||
      latestSpeechSocketAction.action === 'final_warning'
    ) {
      pushDiagnosticStage('Final Warning Issued', 'Socket warning delivered.');
    } else if (
      latestSpeechSocketAction.action === 'warning' ||
      latestSpeechSocketAction.action === 'severe_host_review' ||
      latestSpeechSocketAction.action === 'threshold_reached_review' ||
      latestSpeechSocketAction.action === 'host_exempt_review'
    ) {
      pushDiagnosticStage('Warning Issued', 'Socket warning delivered.');
    }
  }, [latestSpeechSocketAction, pushDiagnosticStage]);

  // Flush completed speech segment on mute/pause when consent holds, or wipe immediately on revoke/disable
  useEffect(() => {
    const eitherModeActive = moderationReadyForCapture || transcriptionReadyForCapture;
    if (!audioEnabled || !eitherModeActive) {
      const consentAndPolicyIntact =
        (isEnabledByUser && effectiveMeetingEnabled && effectiveConsent) ||
        Boolean(transcriptionCaptureEnabled);
      if (consentAndPolicyIntact && totalSamplesRef.current > 0 && chunksRef.current.length > 0) {
        const durationMs = (totalSamplesRef.current / TARGET_SAMPLE_RATE) * 1000;
        if (durationMs >= MIN_SEGMENT_MS && speechStartedAtRef.current !== null && token && meetingCode) {
          const merged = new Int16Array(totalSamplesRef.current);
          let offset = 0;
          for (const chunk of chunksRef.current) {
            merged.set(chunk, offset);
            offset += chunk.length;
            chunk.fill(0);
          }
          chunksRef.current = [];
          totalSamplesRef.current = 0;
          speechStartedAtRef.current = null;
          lastLoudAtRef.current = null;
          if (mountedRef.current) {
            setSegmentsCapturedCount((c) => c + 1);
          }
          if (moderationActiveRef.current) {
            pushDiagnosticStage(
              'Audio Segment Captured',
              `${(durationMs / 1000).toFixed(1)}s @ 16kHz PCM16`,
            );
          }
          void sendSegmentRef.current(merged, true);
        }
      }

      if (!eitherModeActive) {
        abortRef.current?.abort();
      }
      if (drainTimerRef.current !== null) {
        window.clearTimeout(drainTimerRef.current);
        drainTimerRef.current = null;
      }
      clearBuffers();
      if (!audioEnabled) {
        setLastStatusMessage(null);
      }
      if (!eitherModeActive) {
        closeSharedAudioContext();
      }
    }
  }, [
    audioEnabled,
    moderationReadyForCapture,
    transcriptionReadyForCapture,
    transcriptionCaptureEnabled,
    isEnabledByUser,
    effectiveMeetingEnabled,
    effectiveConsent,
    meetingCode,
    token,
    clearBuffers,
    closeSharedAudioContext,
    pushDiagnosticStage,
  ]);

  const audioTrack =
    localStream
      ?.getAudioTracks()
      .find((t) => t.readyState === 'live' && t.enabled) ?? null;

  useEffect(() => {
    if (!audioTrack) {
      setTrackHardwareMuted(false);
      setTrackEnded(false);
      return;
    }
    setTrackHardwareMuted(Boolean(audioTrack.muted));
    setTrackEnded(audioTrack.readyState === 'ended');

    const handleMute = () => {
      setTrackHardwareMuted(true);
      clearBuffers();
      pushDiagnosticStage('Microphone Unavailable', 'Microphone hardware/OS track muted.');
    };
    const handleUnmute = () => {
      setTrackHardwareMuted(false);
    };
    const handleEnded = () => {
      setTrackEnded(true);
      clearBuffers();
      pushDiagnosticStage('Microphone Unavailable', 'Microphone track ended.');
    };

    audioTrack.addEventListener('mute', handleMute);
    audioTrack.addEventListener('unmute', handleUnmute);
    audioTrack.addEventListener('ended', handleEnded);

    return () => {
      audioTrack.removeEventListener('mute', handleMute);
      audioTrack.removeEventListener('unmute', handleUnmute);
      audioTrack.removeEventListener('ended', handleEnded);
    };
  }, [audioTrack, clearBuffers, pushDiagnosticStage]);

  const micHardwareMissing =
    !audioTrack &&
    (micStatus === 'permission_required' ||
      micStatus === 'not_detected' ||
      micStatus === 'in_use' ||
      micStatus === 'unsupported' ||
      micStatus === 'iframe_blocked' ||
      mediaPermission === 'denied' ||
      mediaPermission === 'iframe_blocked' ||
      mediaPermission === 'unavailable' ||
      mediaPermission === 'unsupported');

  const canCapture =
    roomStatus === 'joined' &&
    Boolean(token) &&
    (moderationReadyForCapture || transcriptionReadyForCapture) &&
    audioEnabled &&
    Boolean(audioTrack) &&
    !trackHardwareMuted &&
    !trackEnded &&
    !micHardwareMissing;

  canCaptureRef.current = canCapture;

  const sendSegmentRef = useRef<
    (
      merged: Int16Array,
      bypassCaptureGate?: boolean,
      options?: { segmentId?: string; retryCount?: number },
    ) => Promise<void>
  >(async () => {});

  const sendSegment = useCallback(
    async (
      merged: Int16Array,
      bypassCaptureGate = false,
      options?: { segmentId?: string; retryCount?: number },
    ) => {
      const runModeration = moderationActiveRef.current;
      const runTranscription =
        transcriptionActiveRef.current && Boolean(onTranscriptionSegmentRef.current);

      if (
        !token ||
        !meetingCode ||
        (!canCaptureRef.current && !bypassCaptureGate) ||
        (!runModeration && !runTranscription)
      ) {
        merged.fill(0);
        return;
      }

      const retryCount = options?.retryCount ?? 0;
      const retryCopy =
        runModeration && retryCount < MAX_BUSY_RETRIES ? merged.slice() : null;

      let audioBase64 = '';
      try {
        audioBase64 = int16ToBase64(merged);
      } finally {
        merged.fill(0);
      }

      const segmentId =
        options?.segmentId ||
        (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `seg_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`);

      const dispatchTranscription = () => {
        if (runTranscription && onTranscriptionSegmentRef.current) {
          void Promise.resolve(
            onTranscriptionSegmentRef.current({
              audioBase64,
              segmentId: `tr_${segmentId}`,
              sampleRate: TARGET_SAMPLE_RATE,
              ...(languageHint !== 'auto' ? { languageHint } : {}),
            }),
          ).catch(() => {
            // MeetingSummaryPanel tracks transcription errors directly
          });
        }
      };

      if (!runModeration) {
        dispatchTranscription();
        return;
      }

      inFlightRef.current = true;
      nextAllowedSendAtRef.current = Date.now() + MIN_GAP_BETWEEN_REQUESTS_MS;
      if (mountedRef.current) {
        setSegmentsSentCount((c) => c + 1);
        setIsAnalyzing(true);
        setLastError(null);
      }
      pushDiagnosticStage('Speech Recognition Processing');

      const controller = new AbortController();
      abortRef.current = controller;
      let removedDuringModeration = false;
      let shouldDiscardRetryCopy = true;
      let skipTranscriptionForRetry = false;

      try {
        const outcome = await analyzeSpeechToxicity(
          {
            meetingCode,
            audioBase64,
            sampleRate: TARGET_SAMPLE_RATE,
            segmentId,
            consentGranted: true,
            ...(languageHint !== 'auto' ? { languageHint } : {}),
          },
          token,
          controller.signal,
        );
        if (!mountedRef.current || controller.signal.aborted) return;

        if (!outcome.ok) {
          if (outcome.error.code === 'speech_busy' || outcome.error.code === 'rate_limited') {
            nextAllowedSendAtRef.current = Date.now() + 900 + retryCount * 400;
            if (retryCopy && retryCount < MAX_BUSY_RETRIES && moderationActiveRef.current) {
              // Re-queue at front so this speech segment is genuinely retried with the same segmentId
              pendingQueueRef.current.unshift({
                samples: retryCopy,
                segmentId,
                retryCount: retryCount + 1,
              });
              while (pendingQueueRef.current.length > MAX_PENDING_SEGMENTS) {
                const dropped = pendingQueueRef.current.pop();
                dropped?.samples.fill(0);
              }
              shouldDiscardRetryCopy = false;
              skipTranscriptionForRetry = true;
              setHasPendingSegment(true);
              setLastStatusMessage(
                `Analyzer busy — retrying speech segment (${retryCount + 1}/${MAX_BUSY_RETRIES}).`,
              );
              pushDiagnosticStage(
                'Audio Capture Active',
                `Analyzer busy — retry ${retryCount + 1}/${MAX_BUSY_RETRIES} queued.`,
              );
            } else {
              setLastStatusMessage('Analyzer remained busy — skipped one audio segment.');
              pushDiagnosticStage('Audio Capture Active', 'Analyzer busy — retry limit reached.');
            }
          } else if (
            outcome.error.code === 'speech_unavailable' ||
            outcome.error.code === 'ai_service_unavailable'
          ) {
            setLastError(outcome.error.message);
            pushDiagnosticStage('Speech Recognition Unavailable', outcome.error.message);
          } else {
            setLastError(outcome.error.message);
            pushDiagnosticStage('Analysis Error', outcome.error.message);
          }
          return;
        }

        setSegmentsProcessedCount((c) => c + 1);
        setLastResult(outcome.data);
        setLastVadSpeechDetected(
          typeof outcome.data.transcription.vadSpeechDetected === 'boolean'
            ? outcome.data.transcription.vadSpeechDetected
            : null,
        );
        setLastVadSegmentCount(
          typeof outcome.data.transcription.vadSegmentCount === 'number'
            ? outcome.data.transcription.vadSegmentCount
            : null,
        );
        setLastVadSpeechSeconds(
          typeof outcome.data.transcription.vadSpeechSeconds === 'number'
            ? outcome.data.transcription.vadSpeechSeconds
            : null,
        );
        setLastAsrStatus(outcome.data.transcription.status);
        setLastAsrPassMode(outcome.data.transcription.asrPassMode ?? null);
        setLastDetectedLanguage(outcome.data.transcription.language ?? null);
        setLastRecognitionConfidence(outcome.data.transcription.recognitionConfidence ?? null);
        setLastDurationSeconds(outcome.data.transcription.durationSeconds ?? null);
        setLastTranscriptWordCount(outcome.data.wordCount ?? 0);
        setLastTranscriptLength(outcome.data.transcriptLength ?? 0);
        setLastToxicityScore(
          typeof outcome.data.toxicity?.toxicityScore === 'number'
            ? outcome.data.toxicity.toxicityScore
            : null,
        );
        setLastAssessmentTier(outcome.data.toxicity?.assessmentTier ?? null);
        setLastModerationAction(outcome.data.moderation?.action ?? null);
        setLastSkipReason(outcome.data.moderation?.skipReason ?? null);
        setLastActiveViolationCount(
          typeof outcome.data.moderation?.activeViolationCount === 'number'
            ? outcome.data.moderation.activeViolationCount
            : null,
        );
        setLastViolationThreshold(
          typeof outcome.data.moderation?.violationThreshold === 'number'
            ? outcome.data.moderation.violationThreshold
            : null,
        );

        const tStatus = outcome.data.transcription.status;
        if (tStatus !== 'ok') {
          const vadNote =
            outcome.data.transcription.vadSpeechDetected === false
              ? 'Silero VAD: no human speech'
              : 'Silero VAD speech -> Whisper skipped';
          const detail =
            tStatus === 'insufficient_confidence'
              ? `${vadNote} (low ASR confidence)`
              : tStatus === 'unsupported_language'
                ? `${vadNote} (unsupported lang: ${outcome.data.transcription.language || 'unknown'})`
                : tStatus === 'short_segment'
                  ? 'Segment too brief'
                  : vadNote;
          pushDiagnosticStage('No Speech Detected', detail);
          setLastStatusMessage(
            outcome.data.transcription.message || 'No intelligible speech detected in segment.',
          );
          return;
        }

        // Speech was recognized and evaluated by toxicity classifier in memory
        pushDiagnosticStage(
          'Speech Recognized',
          `${outcome.data.wordCount} word(s) · ${outcome.data.transcription.language || 'en'} · ${Math.round((outcome.data.transcription.recognitionConfidence ?? 0) * 100)}% ASR`,
        );
        const toxTierLabel = outcome.data.toxicity?.assessmentTier ?? 'safe';
        const toxPct = Math.round((outcome.data.toxicity?.toxicityScore ?? 0) * 100);
        pushDiagnosticStage('Toxicity Analysis Processing', `${toxTierLabel} (${toxPct}%)`);

        const mod = outcome.data.moderation;
        const tox = outcome.data.toxicity;

        if (mod?.countsAsViolation) {
          pushDiagnosticStage('Confirmed Violation');
          pushDiagnosticStage('Moderation Event Sent');
          if (mod.removed || mod.action === 'auto_removed') {
            removedDuringModeration = true;
            clearBuffers();
            setIsEnabledByUser(false);
            setIsPaused(false);
            setHasConsentedThisMeeting(false);
            closeSharedAudioContext();
            pushDiagnosticStage('Participant Removed');
            setLastStatusMessage('Confirmed policy violation — participant removed.');
            onRemovedByModerationRef.current?.({
              reason:
                mod.decisionReason ||
                `Removed automatically after ${mod.activeViolationCount} confirmed policy violations in Spoken Language.`,
              activeViolationCount: mod.activeViolationCount,
              violationThreshold: mod.violationThreshold,
            });
          } else if (mod.isFinalWarning || mod.action === 'final_warning') {
            pushDiagnosticStage('Final Warning Issued');
            setLastStatusMessage(
              `Final warning issued (${mod.activeViolationCount}/${mod.violationThreshold}).`,
            );
          } else {
            pushDiagnosticStage('Warning Issued');
            setLastStatusMessage(
              `Moderation warning issued (${mod.activeViolationCount}/${mod.violationThreshold}).`,
            );
          }
        } else if (tox?.needsReview || tox?.assessmentTier === 'potentially_harmful_uncertain') {
          pushDiagnosticStage('Potential Violation', mod?.skipReason ?? undefined);
          setLastStatusMessage(
            outcome.data.transcription.message ||
              'Possible harmful phrasing flagged for review (not counted as automatic violation).',
          );
        } else {
          pushDiagnosticStage('Safe Language');
          setLastStatusMessage(
            outcome.data.transcription.message ||
              'Spoken segment checked — no concerning phrasing flagged.',
          );
        }
      } catch (err) {
        if (!mountedRef.current || controller.signal.aborted) return;
        const msg = err instanceof Error ? err.message : 'Unable to analyze spoken segment.';
        setLastError(msg);
        pushDiagnosticStage('Analysis Error', msg);
      } finally {
        if (shouldDiscardRetryCopy && retryCopy) {
          retryCopy.fill(0);
        }
        if (mountedRef.current) {
          setIsAnalyzing(false);
        }
        inFlightRef.current = false;
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        if (
          !removedDuringModeration &&
          !skipTranscriptionForRetry &&
          mountedRef.current &&
          !controller.signal.aborted
        ) {
          dispatchTranscription();
        }

        // Drain next queued speech segment (FIFO) while respecting consent/capture gates
        const hasQueued = pendingQueueRef.current.length > 0;
        if (hasQueued && !removedDuringModeration && mountedRef.current && !controller.signal.aborted) {
          const canDrainNow = canCaptureRef.current || (pendingQueueRef.current[0]?.retryCount ?? 0) > 0;
          if (canDrainNow && moderationActiveRef.current) {
            const delayMs = Math.max(0, nextAllowedSendAtRef.current - Date.now());
            if (drainTimerRef.current !== null) {
              window.clearTimeout(drainTimerRef.current);
            }
            drainTimerRef.current = window.setTimeout(() => {
              drainTimerRef.current = null;
              if (inFlightRef.current || pendingQueueRef.current.length === 0) return;
              const nextItem = pendingQueueRef.current.shift()!;
              if (mountedRef.current) {
                setHasPendingSegment(pendingQueueRef.current.length > 0);
              }
              const bypassGate = nextItem.retryCount > 0 && moderationActiveRef.current;
              if (canCaptureRef.current || bypassGate) {
                void sendSegmentRef.current(nextItem.samples, bypassGate, {
                  segmentId: nextItem.segmentId,
                  retryCount: nextItem.retryCount,
                });
              } else {
                nextItem.samples.fill(0);
              }
            }, delayMs);
          } else {
            for (const item of pendingQueueRef.current) {
              item.samples.fill(0);
            }
            pendingQueueRef.current = [];
            if (mountedRef.current) {
              setHasPendingSegment(false);
            }
          }
        }
      }
    },
    [clearBuffers, closeSharedAudioContext, languageHint, meetingCode, pushDiagnosticStage, token],
  );

  sendSegmentRef.current = sendSegment;

  const enqueueOrSendSegment = useCallback(
    (merged: Int16Array) => {
      if (!token || !meetingCode || !canCaptureRef.current) {
        merged.fill(0);
        return;
      }
      const now = Date.now();
      if (inFlightRef.current || now < nextAllowedSendAtRef.current) {
        if (pendingQueueRef.current.length >= MAX_PENDING_SEGMENTS) {
          const evicted = pendingQueueRef.current.shift();
          evicted?.samples.fill(0);
        }
        pendingQueueRef.current.push({ samples: merged, retryCount: 0 });
        if (mountedRef.current) {
          setHasPendingSegment(true);
        }
        // If not currently in-flight (just waiting out short gap), schedule drain
        if (!inFlightRef.current && drainTimerRef.current === null) {
          const delayMs = Math.max(10, nextAllowedSendAtRef.current - now);
          drainTimerRef.current = window.setTimeout(() => {
            drainTimerRef.current = null;
            if (inFlightRef.current || pendingQueueRef.current.length === 0) return;
            const nextItem = pendingQueueRef.current.shift()!;
            if (mountedRef.current) {
              setHasPendingSegment(pendingQueueRef.current.length > 0);
            }
            if (canCaptureRef.current) {
              void sendSegmentRef.current(nextItem.samples, false, {
                segmentId: nextItem.segmentId,
                retryCount: nextItem.retryCount,
              });
            } else {
              nextItem.samples.fill(0);
            }
          }, delayMs);
        }
        return;
      }
      void sendSegmentRef.current(merged);
    },
    [meetingCode, token],
  );

  const finalizeCapturedSegment = useCallback(() => {
    const totalSamples = totalSamplesRef.current;
    const durationMs = (totalSamples / TARGET_SAMPLE_RATE) * 1000;

    if (durationMs < MIN_SEGMENT_MS || chunksRef.current.length === 0) {
      for (const c of chunksRef.current) c.fill(0);
      chunksRef.current = [];
      totalSamplesRef.current = 0;
      speechStartedAtRef.current = null;
      lastLoudAtRef.current = null;
      return;
    }

    const merged = new Int16Array(totalSamples);
    let offset = 0;
    for (const chunk of chunksRef.current) {
      merged.set(chunk, offset);
      offset += chunk.length;
      chunk.fill(0);
    }
    chunksRef.current = [];
    totalSamplesRef.current = 0;
    speechStartedAtRef.current = null;
    lastLoudAtRef.current = null;

    if (mountedRef.current) {
      setSegmentsCapturedCount((c) => c + 1);
    }
    pushDiagnosticStage(
      'Audio Segment Captured',
      `${(durationMs / 1000).toFixed(1)}s @ 16kHz PCM16`,
    );
    enqueueOrSendSegment(merged);
  }, [enqueueOrSendSegment, pushDiagnosticStage]);

  // Attach a strictly read-only Web Audio tap (AudioWorklet primary, ScriptProcessor fallback)
  useEffect(() => {
    if (!canCapture || !audioTrack || typeof window === 'undefined') {
      setIsStarting(false);
      return;
    }

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      setLastError('Web Audio API is unavailable in this browser.');
      pushDiagnosticStage('Analysis Error', 'Web Audio API unavailable.');
      return;
    }

    let cancelled = false;
    const tapStream = new MediaStream([audioTrack]);
    let ctx: AudioContext | null = sharedAudioCtxRef.current;
    if (!ctx || ctx.state === 'closed') {
      ctx = new AudioCtx();
      sharedAudioCtxRef.current = ctx;
    }

    let source: MediaStreamAudioSourceNode | null = null;
    let workletNode: AudioWorkletNode | null = null;
    let scriptNode: ScriptProcessorNode | null = null;
    let silentGain: GainNode | null = null;
    let workletBlobUrl: string | null = null;
    let framesSeenInThisSession = 0;

    setIsStarting(true);
    setAudioContextState(ctx.state);
    setInputSampleRateHz(ctx.sampleRate);
    pushDiagnosticStage('Audio Capture Starting');

    const handleSamples = (input: Float32Array, inputSampleRate: number) => {
      if (cancelled || !canCaptureRef.current) return;

      framesSeenInThisSession += 1;
      frameCounterRef.current += 1;
      if (framesSeenInThisSession === 1) {
        setIsStarting(false);
        setInputSampleRateHz(inputSampleRate);
        setCapturedFramesCount(frameCounterRef.current);
        pushDiagnosticStage('Audio Capture Active', `Live audio tap @ ${inputSampleRate}Hz`);
      } else if (frameCounterRef.current % 12 === 0) {
        setCapturedFramesCount(frameCounterRef.current);
      }

      let sumSq = 0;
      for (let i = 0; i < input.length; i += 1) {
        const s = input[i];
        if (Number.isFinite(s)) {
          sumSq += s * s;
        }
      }
      const rawRms = Math.sqrt(sumSq / input.length);
      const rms = Number.isFinite(rawRms) ? rawRms : 0;
      if (rms > peakRmsWindowRef.current) {
        peakRmsWindowRef.current = rms;
      }
      const isAbove = rms >= RMS_SPEECH_THRESHOLD;
      const now = Date.now();
      if (now - lastRmsUiSyncRef.current > 200) {
        const displayRms = peakRmsWindowRef.current;
        peakRmsWindowRef.current = 0;
        lastRmsUiSyncRef.current = now;
        setLastRmsActive(displayRms >= RMS_SPEECH_THRESHOLD);
        setLastRmsLevel(Math.round(displayRms * 10000) / 10000);
      }

      const down = resamplerRef.current.push(input, inputSampleRate);
      if (down.length === 0) {
        return;
      }

      if (speechStartedAtRef.current === null) {
        if (isAbove) {
          // Prepend ~350ms pre-roll ring buffer so word onsets are never clipped
          for (const pre of preRollChunksRef.current) {
            chunksRef.current.push(pre);
            totalSamplesRef.current += pre.length;
          }
          preRollChunksRef.current = [];
          preRollSamplesRef.current = 0;

          speechStartedAtRef.current = now;
          lastLoudAtRef.current = now;
          chunksRef.current.push(down);
          totalSamplesRef.current += down.length;
        } else {
          preRollChunksRef.current.push(down);
          preRollSamplesRef.current += down.length;
          while (
            preRollSamplesRef.current > PRE_ROLL_MAX_SAMPLES &&
            preRollChunksRef.current.length > 0
          ) {
            const dropped = preRollChunksRef.current.shift();
            if (dropped) {
              preRollSamplesRef.current -= dropped.length;
              dropped.fill(0);
            }
          }
        }
        return;
      }

      chunksRef.current.push(down);
      totalSamplesRef.current += down.length;
      if (isAbove) {
        lastLoudAtRef.current = now;
      }

      const durMs = (totalSamplesRef.current / TARGET_SAMPLE_RATE) * 1000;
      if (
        durMs >= MAX_SEGMENT_MS ||
        (lastLoudAtRef.current !== null && now - lastLoudAtRef.current >= SILENCE_FLUSH_MS)
      ) {
        finalizeCapturedSegment();
      }
    };

    const handleStateChange = () => {
      if (!ctx || cancelled) return;
      setAudioContextState(ctx.state);
      if (ctx.state === 'suspended') {
        setIsStarting(true);
        pushDiagnosticStage('Audio Capture Starting', 'Waiting for browser audio resume.');
      } else if (ctx.state === 'running' && framesSeenInThisSession > 0) {
        setIsStarting(false);
        pushDiagnosticStage('Audio Capture Active', `AudioContext running @ ${ctx.sampleRate}Hz`);
      }
    };
    ctx.addEventListener('statechange', handleStateChange);

    // If browser blocked AudioContext autoplay policy, resume automatically on next interaction
    const resumeOnInteraction = () => {
      if (!ctx || ctx.state === 'closed') return;
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }
    };
    window.addEventListener('pointerdown', resumeOnInteraction, { passive: true });
    window.addEventListener('keydown', resumeOnInteraction, { passive: true });

    const setupGraph = async () => {
      if (!ctx || cancelled) return;
      try {
        if (ctx.state === 'suspended') {
          await ctx.resume().catch(() => {});
        }
        if (cancelled || !ctx) return;
        setAudioContextState(ctx.state);
        setInputSampleRateHz(ctx.sampleRate);

        source = ctx.createMediaStreamSource(tapStream);
        silentGain = ctx.createGain();
        silentGain.gain.value = 0;
        audioNodesRef.current.source = source;
        audioNodesRef.current.silentGain = silentGain;

        const inputSampleRate = ctx.sampleRate;
        let usedWorklet = false;

        if (
          typeof AudioWorkletNode !== 'undefined' &&
          ctx.audioWorklet &&
          typeof ctx.audioWorklet.addModule === 'function'
        ) {
          try {
            if (!registeredWorkletContexts.has(ctx)) {
              const blob = new Blob([WORKLET_PROCESSOR_CODE], { type: 'application/javascript' });
              workletBlobUrl = URL.createObjectURL(blob);
              await ctx.audioWorklet.addModule(workletBlobUrl);
              registeredWorkletContexts.add(ctx);
              URL.revokeObjectURL(workletBlobUrl);
              workletBlobUrl = null;
            }
            if (!cancelled && ctx.state !== 'closed') {
              workletNode = new AudioWorkletNode(ctx, 'synora-speech-tap', {
                numberOfInputs: 1,
                numberOfOutputs: 1,
                channelCount: 1,
              });
              workletNode.port.onmessage = (ev: MessageEvent<Float32Array>) => {
                if (ev.data && ev.data.length > 0) {
                  handleSamples(ev.data, inputSampleRate);
                }
              };
              source.connect(workletNode);
              workletNode.connect(silentGain);
              silentGain.connect(ctx.destination);
              audioNodesRef.current.workletNode = workletNode;
              setCaptureEngine('AudioWorklet');
              usedWorklet = true;
            }
          } catch (workletErr) {
            if (workletBlobUrl) {
              URL.revokeObjectURL(workletBlobUrl);
              workletBlobUrl = null;
            }
            const errMsg = workletErr instanceof Error ? workletErr.message : 'AudioWorklet blocked';
            pushDiagnosticStage('Audio Capture Starting', `AudioWorklet fallback: ${errMsg}`);
          }
        }

        if (!usedWorklet && !cancelled && ctx.state !== 'closed') {
          scriptNode = ctx.createScriptProcessor(4096, 1, 1);
          scriptNode.onaudioprocess = (event: AudioProcessingEvent) => {
            const input = event.inputBuffer.getChannelData(0);
            handleSamples(input, inputSampleRate);
          };
          source.connect(scriptNode);
          scriptNode.connect(silentGain);
          silentGain.connect(ctx.destination);
          audioNodesRef.current.scriptNode = scriptNode;
          setCaptureEngine('ScriptProcessor');
        }
      } catch (setupErr) {
        if (!cancelled) {
          const msg =
            setupErr instanceof Error && setupErr.message
              ? `Unable to open audio analysis tap: ${setupErr.message}`
              : 'Browser could not open a read-only audio analysis tap.';
          setIsStarting(false);
          setLastError(msg);
          pushDiagnosticStage('Analysis Error', msg);
        }
      }
    };

    void setupGraph();

    return () => {
      cancelled = true;
      setIsStarting(false);
      setCaptureEngine('Inactive');
      window.removeEventListener('pointerdown', resumeOnInteraction);
      window.removeEventListener('keydown', resumeOnInteraction);
      if (ctx) {
        ctx.removeEventListener('statechange', handleStateChange);
      }
      try {
        if (workletNode) {
          workletNode.port.onmessage = null;
          workletNode.disconnect();
        }
        if (scriptNode) {
          scriptNode.onaudioprocess = null;
          scriptNode.disconnect();
        }
        source?.disconnect();
        silentGain?.disconnect();
      } catch {
        // Ignore cleanup errors
      }
      audioNodesRef.current = {
        source: null,
        workletNode: null,
        scriptNode: null,
        silentGain: null,
      };
      if (workletBlobUrl) {
        URL.revokeObjectURL(workletBlobUrl);
      }
      clearBuffers();
    };
  }, [canCapture, audioTrack, clearBuffers, finalizeCapturedSegment, pushDiagnosticStage]);

  // Compute honest UI state
  let uiState: SpeechModerationUiState;
  if (roomStatus !== 'joined') uiState = 'inactive_room';
  else if (!effectiveMeetingEnabled) uiState = 'disabled_meeting';
  else if (!effectiveConsent) uiState = 'disabled_consent';
  else if (!isEnabledByUser) uiState = 'disabled_user';
  else if (serviceAvailable === false) uiState = 'service_unavailable';
  else if (micHardwareMissing) uiState = 'permission_missing';
  else if (!audioEnabled || trackHardwareMuted) uiState = 'muted';
  else if (!audioTrack || trackEnded) uiState = 'track_unavailable';
  else if (isAnalyzing) uiState = 'analyzing';
  else if (lastError) uiState = 'error';
  else if (lastResult) {
    const tStatus = lastResult.transcription.status;
    if (tStatus === 'no_speech' || tStatus === 'short_segment') uiState = 'no_speech';
    else if (tStatus === 'insufficient_confidence') uiState = 'insufficient_confidence';
    else if (tStatus === 'unsupported_language') uiState = 'unsupported_language';
    else if (lastResult.toxicity?.needsReview) uiState = 'flagged';
    else uiState = 'safe';
  } else {
    uiState = 'listening';
  }

  // Strictly NEVER report 'Operational' until AudioContext is genuinely running AND frames arrived
  const captureConfirmedActive =
    canCapture && audioContextState === 'running' && capturedFramesCount > 0;

  let displayStatus: SpeechModerationDisplayStatus;
  if (serviceAvailable === false) displayStatus = 'Unavailable';
  else if (uiState === 'error' || uiState === 'permission_missing' || uiState === 'track_unavailable') {
    displayStatus = 'Error';
  } else if (!effectiveMeetingEnabled || !effectiveConsent || !isEnabledByUser || roomStatus !== 'joined') {
    displayStatus = 'Off';
  } else if (isPaused || !audioEnabled || trackHardwareMuted) {
    displayStatus = 'Paused';
  } else if (serviceAvailable === null || isStarting || !captureConfirmedActive) {
    displayStatus = 'Starting';
  } else {
    displayStatus = 'Operational';
  }

  // Compute authoritative current diagnostic stage from real runtime state
  let diagnosticStage: SpeechDiagnosticStage = runtimeStage;
  if (isParticipantRemoved || roomStatus === 'revoked') {
    diagnosticStage = 'Participant Removed';
  } else if (!effectiveConsent || !isEnabledByUser) {
    diagnosticStage = 'Consent Required';
  } else if (serviceAvailable === false || !effectiveMeetingEnabled) {
    diagnosticStage = 'Speech Recognition Unavailable';
  } else if (micHardwareMissing || !audioEnabled || !audioTrack || trackHardwareMuted || trackEnded) {
    diagnosticStage = 'Microphone Unavailable';
  } else if (lastError) {
    diagnosticStage = 'Analysis Error';
  } else if (isPaused) {
    diagnosticStage = 'Microphone Unavailable';
  } else if (!captureConfirmedActive) {
    diagnosticStage = 'Audio Capture Starting';
  } else if (
    runtimeStage === 'Consent Required' ||
    runtimeStage === 'Microphone Unavailable' ||
    runtimeStage === 'Audio Capture Starting' ||
    runtimeStage === 'Speech Recognition Unavailable'
  ) {
    diagnosticStage = 'Audio Capture Active';
  }

  const toggleConsent = useCallback(() => {
    if (hasConsentedThisMeeting) {
      abortRef.current?.abort();
      clearBuffers();
      clearLastResult();
      setHasConsentedThisMeeting(false);
      setIsEnabledByUser(false);
      setIsPaused(false);
      closeSharedAudioContext();
      pushDiagnosticStage('Consent Required', 'Participant revoked meeting consent.');
    } else {
      setHasConsentedThisMeeting(true);
      unlockAudioContextFromGesture();
    }
  }, [
    clearBuffers,
    clearLastResult,
    closeSharedAudioContext,
    hasConsentedThisMeeting,
    pushDiagnosticStage,
    unlockAudioContextFromGesture,
  ]);

  const togglePause = useCallback(() => {
    if (!isPaused) {
      setIsPaused(true);
    } else {
      setIsPaused(false);
      unlockAudioContextFromGesture();
    }
  }, [isPaused, unlockAudioContextFromGesture]);

  const toggleEnabled = useCallback(() => {
    if (isEnabledByUser) {
      abortRef.current?.abort();
      clearBuffers();
      clearLastResult();
      setIsEnabledByUser(false);
      setIsPaused(false);
      closeSharedAudioContext();
      pushDiagnosticStage('Consent Required', 'Spoken analysis turned off by participant.');
    } else {
      if (userConsentOptIn) {
        setHasConsentedThisMeeting(true);
      }
      setIsEnabledByUser(true);
      setIsPaused(false);
      unlockAudioContextFromGesture();
    }
  }, [
    clearBuffers,
    clearLastResult,
    closeSharedAudioContext,
    isEnabledByUser,
    pushDiagnosticStage,
    unlockAudioContextFromGesture,
    userConsentOptIn,
  ]);

  const diagnostics: SpeechDiagnosticsSnapshot = {
    stage: diagnosticStage,
    audioContextState,
    captureEngine,
    inputSampleRateHz,
    outputSampleRateHz: TARGET_SAMPLE_RATE,
    trackReadyState: audioTrack ? audioTrack.readyState : 'none',
    trackMuted: trackHardwareMuted,
    capturedFramesCount,
    segmentsCapturedCount,
    segmentsSentCount,
    segmentsProcessedCount,
    lastRmsActive,
    lastRmsLevel,
    hasPendingSegment,
    lastVadSpeechDetected,
    lastVadSegmentCount,
    lastVadSpeechSeconds,
    lastAsrStatus,
    lastAsrPassMode,
    lastDetectedLanguage,
    lastRecognitionConfidence,
    lastDurationSeconds,
    lastTranscriptWordCount,
    lastTranscriptLength,
    lastToxicityScore,
    lastAssessmentTier,
    lastModerationAction,
    lastSkipReason,
    lastActiveViolationCount,
    lastViolationThreshold,
    recentTrace,
  };

  return {
    uiState,
    displayStatus,
    diagnostics,
    isEnabledByUser,
    isPaused,
    hasConsentedThisMeeting,
    isAnalyzing,
    languageHint,
    lastResult,
    lastStatusMessage,
    lastError,
    setLanguageHint,
    toggleConsent,
    togglePause,
    toggleEnabled,
    clearLastResult,
    unlockAudioContextFromGesture,
  };
}
