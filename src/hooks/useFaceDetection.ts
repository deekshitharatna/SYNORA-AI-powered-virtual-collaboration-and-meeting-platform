import { useCallback, useEffect, useRef, useState } from 'react';
import {
  analyzeAttentionFrame,
  analyzeFaceFrame,
  fetchAiStatus,
  type AiAttentionMetadata,
  type AiDetectorMetadata,
  type AttentionAnalysisResponse,
  type FaceDetectionResponse,
  type HeadOrientationAngles,
} from '../services/apiClient';
import type { SignalingRoomStatus } from './useWebRTC';

export type FaceVisibilityUiState =
  | 'paused'
  | 'checking'
  | 'face_detected'
  | 'multiple_faces'
  | 'no_face'
  | 'poor_lighting'
  | 'camera_off'
  | 'unavailable'
  | 'blocked'
  | 'error';

export type SamplingIntervalMs = 2000 | 3000 | 5000;

interface UseFaceDetectionParams {
  token: string | null;
  meetingCode: string;
  localStream: MediaStream | null;
  videoEnabled: boolean;
  roomStatus: SignalingRoomStatus;
  enabledInMeeting: boolean;
  userOptIn: boolean;
}

const CAPTURE_MAX_WIDTH = 320;
const CAPTURE_JPEG_QUALITY = 0.7;
const MAX_BACKOFF_MS = 30_000;

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

export function useFaceDetection({
  token,
  meetingCode,
  localStream,
  videoEnabled,
  roomStatus,
  enabledInMeeting,
  userOptIn,
}: UseFaceDetectionParams) {
  const [isMonitoring, setIsMonitoring] = useState(false);
  const [intervalMs, setIntervalMs] = useState<SamplingIntervalMs>(3000);
  const [serviceAvailable, setServiceAvailable] = useState<boolean | null>(null);
  const [detectorMeta, setDetectorMeta] = useState<AiDetectorMetadata | null>(null);
  const [attentionMeta, setAttentionMeta] = useState<AiAttentionMetadata | null>(null);
  const [isCheckingStatus, setIsCheckingStatus] = useState(false);
  const [isCheckingFrame, setIsCheckingFrame] = useState(false);
  const [lastResult, setLastResult] = useState<FaceDetectionResponse | null>(null);
  const [lastAttentionResult, setLastAttentionResult] = useState<AttentionAnalysisResponse | null>(
    null,
  );
  const [smoothedOrientation, setSmoothedOrientation] = useState<HeadOrientationAngles | null>(null);
  const [maskAngles, setMaskAngles] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string>(
    'Checking Python AI service availability…',
  );
  const [blockedReason, setBlockedReason] = useState<
    'disabled_by_meeting' | 'consent_required' | null
  >(null);

  const hiddenVideoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const inFlightRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const timerRef = useRef<number | null>(null);
  const startupRetryTimerRef = useRef<number | null>(null);
  const startupRetryCountRef = useRef(0);
  const backoffFailuresRef = useRef(0);
  const mountedRef = useRef(true);
  const videoEnabledRef = useRef(videoEnabled);

  useEffect(() => {
    videoEnabledRef.current = videoEnabled;
    if (!videoEnabled) {
      abortRef.current?.abort();
      abortRef.current = null;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      setLastResult(null);
      setLastAttentionResult(null);
      setSmoothedOrientation(null);
      setLastError(null);
      setIsCheckingFrame(false);
    }
  }, [videoEnabled]);

  const isRoomActive = roomStatus === 'joined';
  const effectiveBlockedReason: 'disabled_by_meeting' | 'consent_required' | null =
    !enabledInMeeting
      ? 'disabled_by_meeting'
      : !userOptIn
        ? 'consent_required'
        : blockedReason;

  // Keep a single offscreen muted <video> synced with the active local stream without
  // ever stopping or mutating the shared WebRTC MediaStreamTrack.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (!hiddenVideoRef.current) {
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.autoplay = true;
      video.setAttribute('aria-hidden', 'true');
      hiddenVideoRef.current = video;
    }
    const video = hiddenVideoRef.current;

    const videoTrack = localStream?.getVideoTracks().find((t) => t.readyState === 'live') ?? null;
    if (videoTrack && videoEnabled && isRoomActive) {
      const currentStream = video.srcObject as MediaStream | null;
      const currentTrack = currentStream?.getVideoTracks()[0] ?? null;
      if (currentTrack?.id !== videoTrack.id) {
        video.srcObject = new MediaStream([videoTrack]);
      }
      video.play().catch(() => {
        // Ignore headless/autoplay interruption; check readiness before drawing
      });
    } else if (video.srcObject) {
      video.srcObject = null;
    }
  }, [localStream, videoEnabled, isRoomActive]);

  // Reset per-meeting transient state on meeting change or disconnect
  useEffect(() => {
    setLastResult(null);
    setLastAttentionResult(null);
    setSmoothedOrientation(null);
    setLastError(null);
    setBlockedReason(null);
    setIsMonitoring(false);
    backoffFailuresRef.current = 0;
    startupRetryCountRef.current = 0;
    if (startupRetryTimerRef.current !== null) {
      window.clearTimeout(startupRetryTimerRef.current);
      startupRetryTimerRef.current = null;
    }
  }, [meetingCode]);

  useEffect(() => {
    if (roomStatus === 'revoked' || roomStatus === 'ended') {
      setIsMonitoring(false);
      abortRef.current?.abort();
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    }
  }, [roomStatus]);

  // Full cleanup on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (startupRetryTimerRef.current !== null) {
        window.clearTimeout(startupRetryTimerRef.current);
        startupRetryTimerRef.current = null;
      }
      if (hiddenVideoRef.current) {
        hiddenVideoRef.current.pause();
        hiddenVideoRef.current.srcObject = null;
        hiddenVideoRef.current = null;
      }
      if (canvasRef.current) {
        const ctx = canvasRef.current.getContext('2d');
        ctx?.clearRect(0, 0, canvasRef.current.width, canvasRef.current.height);
        canvasRef.current.width = 0;
        canvasRef.current.height = 0;
        canvasRef.current = null;
      }
    };
  }, []);

  const captureLowResFrame = useCallback((): string | null => {
    const video = hiddenVideoRef.current;
    if (!video || !videoEnabled || video.readyState < 2) return null;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (vw < 32 || vh < 32) return null;

    if (!canvasRef.current) {
      canvasRef.current = document.createElement('canvas');
    }
    const canvas = canvasRef.current;
    const scale = vw > CAPTURE_MAX_WIDTH ? CAPTURE_MAX_WIDTH / vw : 1;
    const targetW = Math.max(32, Math.round(vw * scale));
    const targetH = Math.max(32, Math.round(vh * scale));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d', { willReadFrequently: false });
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, targetW, targetH);
    const dataUrl = canvas.toDataURL('image/jpeg', CAPTURE_JPEG_QUALITY);
    // Wipe temporary pixel buffer immediately
    ctx.clearRect(0, 0, targetW, targetH);
    return dataUrl;
  }, [videoEnabled]);

  const refreshStatus = useCallback(async (): Promise<boolean> => {
    if (!token || !mountedRef.current) return false;
    setIsCheckingStatus(true);
    try {
      const status = await fetchAiStatus(token);
      if (!mountedRef.current) return false;
      if (startupRetryTimerRef.current !== null) {
        window.clearTimeout(startupRetryTimerRef.current);
        startupRetryTimerRef.current = null;
      }
      setServiceAvailable(status.available);
      setDetectorMeta(status.detector);
      setAttentionMeta(status.attention ?? null);
      setStatusMessage(status.message);
      if (status.available) {
        backoffFailuresRef.current = 0;
        startupRetryCountRef.current = 0;
        setLastError(null);
      } else if (status.status === 'starting' && startupRetryCountRef.current < 15) {
        startupRetryCountRef.current += 1;
        const schedulePoll = () => {
          startupRetryTimerRef.current = window.setTimeout(() => {
            startupRetryTimerRef.current = null;
            if (!mountedRef.current) return;
            void fetchAiStatus(token)
              .then((next) => {
                if (!mountedRef.current) return;
                setServiceAvailable(next.available);
                setDetectorMeta(next.detector);
                setAttentionMeta(next.attention ?? null);
                setStatusMessage(next.message);
                if (next.available) {
                  backoffFailuresRef.current = 0;
                  startupRetryCountRef.current = 0;
                  setLastError(null);
                } else if (next.status === 'starting' && startupRetryCountRef.current < 15) {
                  startupRetryCountRef.current += 1;
                  schedulePoll();
                } else {
                  startupRetryCountRef.current = 0;
                }
              })
              .catch(() => {
                // Keep existing unavailable status; user can retry manually
              });
          }, 3000);
        };
        schedulePoll();
      } else if (status.status !== 'starting') {
        startupRetryCountRef.current = 0;
      }
      return status.available;
    } catch {
      if (!mountedRef.current) return false;
      setServiceAvailable(false);
      setStatusMessage('AI service is currently unavailable. Your meeting continues normally.');
      return false;
    } finally {
      if (mountedRef.current) {
        setIsCheckingStatus(false);
      }
    }
  }, [token]);

  // Probe AI service availability once when joining a meeting
  useEffect(() => {
    if (!token || !isRoomActive) return;
    void refreshStatus();
  }, [token, isRoomActive, refreshStatus]);

  const runSingleCheck = useCallback(
    async (manual = false): Promise<void> => {
      if (!token || !meetingCode || !isRoomActive || effectiveBlockedReason) return;
      if (inFlightRef.current) return;
      if (!manual && typeof document !== 'undefined' && document.hidden) return;
      if (!videoEnabled) return;

      // If we know the service is offline during an automated tick, probe via lightweight
      // /api/ai/status (HTTP 200) instead of uploading frame bytes to a down service.
      if (!manual && serviceAvailable === false) {
        const recovered = await refreshStatus();
        if (!recovered) {
          backoffFailuresRef.current = Math.min(backoffFailuresRef.current + 1, 5);
          return;
        }
      }

      if (manual) {
        backoffFailuresRef.current = 0;
        if (serviceAvailable === false) {
          const recovered = await refreshStatus();
          if (!recovered) return;
        }
      }

      const imageBase64 = captureLowResFrame();
      if (!imageBase64) {
        if (manual) {
          setLastError('Camera video frame is not ready yet. Wait a second and try again.');
        }
        return;
      }

      inFlightRef.current = true;
      setIsCheckingFrame(true);
      const controller = new AbortController();
      abortRef.current = controller;

      try {
        const useAttention = Boolean(attentionMeta?.ready && attentionMeta?.poseSupported);

        if (useAttention) {
          const attRes = await analyzeAttentionFrame(
            { meetingCode, imageBase64, includeLandmarks: false },
            token,
            controller.signal,
          );
          if (!mountedRef.current || !videoEnabledRef.current) return;

          if (attRes.ok) {
            const data = attRes.data;
            backoffFailuresRef.current = 0;
            setServiceAvailable(true);
            setLastAttentionResult(data);
            setLastError(null);
            setBlockedReason(null);

            if (data.orientation) {
              setSmoothedOrientation((prev) => {
                if (!prev) return data.orientation;
                const alpha = 0.55;
                return {
                  yaw: prev.yaw + alpha * (data.orientation!.yaw - prev.yaw),
                  pitch: prev.pitch + alpha * (data.orientation!.pitch - prev.pitch),
                  roll: prev.roll + alpha * (data.orientation!.roll - prev.roll),
                  isCentered: data.orientation!.isCentered,
                };
              });
            } else {
              setSmoothedOrientation(null);
            }

            // Mirror core visibility fields into lastResult so existing Phase 4.1 metrics stay populated
            const mappedStatus: FaceDetectionResponse['status'] =
              data.faceCount > 1
                ? 'multiple_faces'
                : data.faceCount === 1
                  ? 'face_detected'
                  : data.status === 'poor_lighting'
                    ? 'poor_lighting'
                    : 'no_face';

            setLastResult({
              ok: true,
              available: true,
              phase: data.phase,
              experimental: data.experimental,
              status: mappedStatus,
              faceDetected: data.faceDetected,
              faceCount: data.faceCount,
              multipleFaces: data.multipleFaces,
              confidence: data.confidence,
              confidenceType: data.confidenceType === 'heuristic' ? 'heuristic' : 'model',
              detector: data.detector,
              lighting: data.lighting,
              processingMs: data.processingMs,
              frame: data.frame,
              privacy: {
                frameStored: data.privacy.frameStored,
                inMemoryOnly: data.privacy.inMemoryOnly,
                externalServiceUsed: data.privacy.externalServiceUsed,
              },
              message: data.message,
              scopeNote: data.scopeNote,
              checkedAt: data.checkedAt,
            });
            return;
          }

          const attErr = attRes.error;
          if (attErr.code === 'disabled_by_meeting' || attErr.code === 'consent_required') {
            setBlockedReason(attErr.code);
            setIsMonitoring(false);
            setLastError(attErr.message);
            return;
          }

          if (attErr.httpStatus === 501 || attErr.code === 'not_implemented') {
            // Fall through seamlessly to Phase 4.1 face detection
            setAttentionMeta((prev) => (prev ? { ...prev, poseSupported: false } : null));
          } else if (
            attErr.httpStatus === 503 ||
            attErr.code === 'ai_service_unavailable' ||
            attErr.code === 'ai_service_starting' ||
            attErr.code === 'ai_service_misconfigured' ||
            attErr.available === false
          ) {
            backoffFailuresRef.current = Math.min(backoffFailuresRef.current + 1, 5);
            setServiceAvailable(false);
            setStatusMessage(attErr.message);
            setLastError(null);
            return;
          } else if (attErr.httpStatus === 429 || attErr.code === 'rate_limited') {
            backoffFailuresRef.current = Math.min(backoffFailuresRef.current + 1, 4);
            setLastError(attErr.message);
            return;
          } else {
            setLastError(attErr.message);
            return;
          }
        }

        const res = await analyzeFaceFrame(
          { meetingCode, imageBase64, includeBoxes: false },
          token,
          controller.signal,
        );
        if (!mountedRef.current || !videoEnabledRef.current) return;

        if (res.ok) {
          backoffFailuresRef.current = 0;
          setServiceAvailable(true);
          setLastResult(res.data);
          setLastAttentionResult(null);
          setSmoothedOrientation(null);
          setLastError(null);
          setBlockedReason(null);
          setDetectorMeta((prev) => ({
            ready: true,
            backend: res.data.detector.backend,
            modelName: res.data.detector.modelName,
            confidenceType: res.data.confidenceType,
            availableBackends: prev?.availableBackends ?? [res.data.detector.backend],
          }));
          return;
        }

        const err = res.error;
        if (err.code === 'disabled_by_meeting' || err.code === 'consent_required') {
          setBlockedReason(err.code);
          setIsMonitoring(false);
          setLastError(err.message);
          return;
        }

        if (
          err.httpStatus === 503 ||
          err.code === 'ai_service_unavailable' ||
          err.code === 'ai_service_starting' ||
          err.code === 'ai_service_misconfigured' ||
          err.available === false
        ) {
          backoffFailuresRef.current = Math.min(backoffFailuresRef.current + 1, 5);
          setServiceAvailable(false);
          setStatusMessage(err.message);
          setLastError(null);
          return;
        }

        if (err.httpStatus === 429 || err.code === 'rate_limited') {
          backoffFailuresRef.current = Math.min(backoffFailuresRef.current + 1, 4);
          setLastError(err.message);
          return;
        }

        setLastError(err.message);
      } catch (err) {
        if (isAbortError(err) || !mountedRef.current) return;
        backoffFailuresRef.current = Math.min(backoffFailuresRef.current + 1, 5);
        setServiceAvailable(false);
        setStatusMessage('AI service is currently unavailable. Your meeting continues normally.');
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        inFlightRef.current = false;
        if (mountedRef.current) {
          setIsCheckingFrame(false);
        }
      }
    },
    [
      token,
      meetingCode,
      isRoomActive,
      effectiveBlockedReason,
      videoEnabled,
      serviceAvailable,
      attentionMeta,
      refreshStatus,
      captureLowResFrame,
    ],
  );

  // Schedule non-overlapping periodic checks when monitoring is active
  useEffect(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (!isMonitoring || !isRoomActive || !videoEnabled || effectiveBlockedReason) {
      return;
    }

    let cancelled = false;
    const scheduleNext = (delay: number) => {
      if (cancelled) return;
      timerRef.current = window.setTimeout(async () => {
        await runSingleCheck(false);
        if (cancelled) return;
        const failures = backoffFailuresRef.current;
        const nextDelay =
          failures > 0
            ? Math.min(MAX_BACKOFF_MS, intervalMs * Math.pow(2, failures))
            : intervalMs;
        scheduleNext(nextDelay);
      }, delay);
    };

    // Run promptly when enabled (slight delay lets the hidden video latch its first frame)
    scheduleNext(350);

    return () => {
      cancelled = true;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [isMonitoring, isRoomActive, videoEnabled, effectiveBlockedReason, intervalMs, runSingleCheck]);

  const toggleMonitoring = useCallback(() => {
    if (effectiveBlockedReason) return;
    backoffFailuresRef.current = 0;
    setIsMonitoring((prev) => !prev);
  }, [effectiveBlockedReason]);

  const checkOnce = useCallback(async () => {
    await runSingleCheck(true);
  }, [runSingleCheck]);

  let uiState: FaceVisibilityUiState;
  if (effectiveBlockedReason) {
    uiState = 'blocked';
  } else if (serviceAvailable === false) {
    uiState = 'unavailable';
  } else if (!videoEnabled) {
    uiState = 'camera_off';
  } else if (lastError && !lastResult) {
    uiState = 'error';
  } else if (isCheckingFrame && !lastResult) {
    uiState = 'checking';
  } else if (lastResult && (isMonitoring || !isCheckingFrame)) {
    uiState = lastResult.status;
  } else if (!isMonitoring) {
    uiState = 'paused';
  } else {
    uiState = 'checking';
  }

  const toggleMaskAngles = useCallback(() => {
    setMaskAngles((prev) => !prev);
  }, []);

  return {
    uiState,
    isMonitoring,
    intervalMs,
    setIntervalMs,
    serviceAvailable,
    detectorMeta,
    attentionMeta,
    isCheckingStatus,
    isCheckingFrame,
    lastResult,
    lastAttentionResult,
    smoothedOrientation,
    maskAngles,
    toggleMaskAngles,
    lastError,
    statusMessage,
    blockedReason: effectiveBlockedReason,
    toggleMonitoring,
    checkOnce,
    refreshStatus,
  };
}
