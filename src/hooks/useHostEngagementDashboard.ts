import { useCallback, useEffect, useRef, useState } from 'react';
import type { Socket } from 'socket.io-client';
import {
  fetchHostEngagementDashboard,
  type AttentionAnalysisResponse,
  type FaceDetectionResponse,
  type HostEngagementDashboardResponse,
} from '../services/apiClient';
import type { SignalingRoomStatus } from './useWebRTC';

interface UseHostEngagementDashboardParams {
  enabled: boolean;
  role: 'host' | 'participant';
  token: string | null;
  meetingCode: string;
  socket: Socket | null;
  roomStatus: SignalingRoomStatus;
}

const SOCKET_REFRESH_DEBOUNCE_MS = 350;
const STALE_WINDOW_REFRESH_MS = 10_000;

/**
 * Host-only hook that connects the Host Engagement Dashboard to the existing
 * Socket.IO room events and GET /api/engagement/:meetingCode/host-dashboard.
 *
 * Strictly inactive for non-host participants.
 */
export function useHostEngagementDashboard({
  enabled,
  role,
  token,
  meetingCode,
  socket,
  roomStatus,
}: UseHostEngagementDashboardParams) {
  const normalizedCode = meetingCode.trim().toLowerCase();
  const isHostActive = role === 'host' && Boolean(token) && Boolean(normalizedCode) && roomStatus === 'joined';

  const [data, setData] = useState<HostEngagementDashboardResponse | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastFetchedAt, setLastFetchedAt] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasLoadedOnceRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, []);

  // Reset cleanly on meeting change or non-host role
  useEffect(() => {
    abortRef.current?.abort();
    hasLoadedOnceRef.current = false;
    setData(null);
    setError(null);
    setLastFetchedAt(null);
    setIsLoading(false);
    setIsRefreshing(false);
  }, [normalizedCode, role]);

  useEffect(() => {
    if (roomStatus === 'ended' || roomStatus === 'revoked' || roomStatus === 'idle') {
      abortRef.current?.abort();
      setData(null);
      setError(null);
      hasLoadedOnceRef.current = false;
    }
  }, [roomStatus]);

  const refresh = useCallback(
    async (options?: { silent?: boolean }): Promise<void> => {
      if (!isHostActive || !token || !normalizedCode) return;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      const isInitial = !hasLoadedOnceRef.current;
      if (!options?.silent) {
        if (isInitial) {
          setIsLoading(true);
        } else {
          setIsRefreshing(true);
        }
      }
      setError(null);

      try {
        const res = await fetchHostEngagementDashboard(normalizedCode, token, controller.signal);
        if (!mountedRef.current || controller.signal.aborted) return;
        hasLoadedOnceRef.current = true;
        setData(res);
        setLastFetchedAt(res.evaluatedAt);
        setError(null);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (!mountedRef.current) return;
        setError(
          err instanceof Error
            ? err.message
            : 'Unable to load participant engagement signals.',
        );
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        if (mountedRef.current) {
          setIsLoading(false);
          setIsRefreshing(false);
        }
      }
    },
    [isHostActive, token, normalizedCode],
  );

  const scheduleRefresh = useCallback(() => {
    if (!isHostActive || !enabled) return;
    if (debounceTimerRef.current) return;
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      void refresh({ silent: true });
    }, SOCKET_REFRESH_DEBOUNCE_MS);
  }, [isHostActive, enabled, refresh]);

  // Fetch when dashboard opens
  useEffect(() => {
    if (enabled && isHostActive) {
      void refresh();
    }
  }, [enabled, isHostActive, refresh]);

  // Periodic lightweight refresh while dashboard is visible so stale validity windows transition accurately
  useEffect(() => {
    if (!enabled || !isHostActive) return;
    const id = window.setInterval(() => {
      void refresh({ silent: true });
    }, STALE_WINDOW_REFRESH_MS);
    return () => window.clearInterval(id);
  }, [enabled, isHostActive, refresh]);

  // Reuse existing Socket.IO events + host-only engagement:host-updated trigger
  useEffect(() => {
    if (!socket || !isHostActive || !enabled) return;

    const onHostEvent = (payload?: { meetingCode?: string }) => {
      if (payload?.meetingCode && payload.meetingCode.trim().toLowerCase() !== normalizedCode) {
        return;
      }
      scheduleRefresh();
    };

    socket.on('engagement:host-updated', onHostEvent);
    socket.on('meeting:participants', onHostEvent);
    socket.on('participant:joined', onHostEvent);
    socket.on('participant:left', onHostEvent);
    socket.on('participant:media-updated', onHostEvent);
    socket.on('engagement:hand-updated', onHostEvent);
    socket.on('engagement:reaction', onHostEvent);
    socket.on('engagement:policy-updated', onHostEvent);
    socket.on('engagement:consent-updated', onHostEvent);

    return () => {
      socket.off('engagement:host-updated', onHostEvent);
      socket.off('meeting:participants', onHostEvent);
      socket.off('participant:joined', onHostEvent);
      socket.off('participant:left', onHostEvent);
      socket.off('participant:media-updated', onHostEvent);
      socket.off('engagement:hand-updated', onHostEvent);
      socket.off('engagement:reaction', onHostEvent);
      socket.off('engagement:policy-updated', onHostEvent);
      socket.off('engagement:consent-updated', onHostEvent);
    };
  }, [socket, isHostActive, enabled, normalizedCode, scheduleRefresh]);

  return {
    data,
    isLoading,
    isRefreshing,
    error,
    lastFetchedAt,
    refresh: () => void refresh({ silent: false }),
  };
}

interface UseEngagementSignalPublisherParams {
  socket: Socket | null;
  meetingCode: string;
  roomStatus: SignalingRoomStatus;
  meetingAiEnabled: boolean;
  userConsentOptIn: boolean;
  videoEnabled: boolean;
  audioEnabled: boolean;
  isLocalSpeaking: boolean;
  faceMonitoringActive: boolean;
  faceServiceAvailable: boolean | null;
  lastFaceResult: FaceDetectionResponse | null;
  lastAttentionResult: AttentionAnalysisResponse | null;
  speechServiceAvailable?: boolean | null;
  speechAnalysisEnabled?: boolean;
}

const PUBLISH_MIN_INTERVAL_MS = 1_500;

/**
 * Publishes strictly minimal, consented ephemeral status enums to the server
 * via `engagement:signal-update` for the Host Engagement Dashboard.
 *
 * Privacy guarantees:
 * - Never sends raw video frames, facial landmarks, raw head angles, audio
 *   buffers, speech transcripts, or chat message text.
 * - Immediately stops emitting and clears server-side transient fields when
 *   consent is revoked, host disables analytics, camera turns off, or mic mutes.
 */
export function useEngagementSignalPublisher({
  socket,
  meetingCode,
  roomStatus,
  meetingAiEnabled,
  userConsentOptIn,
  videoEnabled,
  audioEnabled,
  isLocalSpeaking,
  faceMonitoringActive,
  faceServiceAvailable,
  lastFaceResult,
  lastAttentionResult,
  speechServiceAvailable = null,
  speechAnalysisEnabled = false,
}: UseEngagementSignalPublisherParams): void {
  const normalizedCode = meetingCode.trim().toLowerCase();
  const lastVisualSignatureRef = useRef<string>('');
  const lastAudioActiveRef = useRef<boolean>(false);
  const lastSpeechSignatureRef = useRef<string>('');
  const lastPublishMsRef = useRef<number>(0);

  // Publish visual status updates (only when opted in + meeting AI enabled + camera on)
  useEffect(() => {
    if (!socket || !socket.connected || roomStatus !== 'joined' || !normalizedCode) return;

    if (!userConsentOptIn || !meetingAiEnabled || !videoEnabled) {
      if (lastVisualSignatureRef.current !== 'cleared') {
        lastVisualSignatureRef.current = 'cleared';
        socket.emit('engagement:signal-update', {
          meetingCode: normalizedCode,
          visual: null,
        });
      }
      return;
    }

    if (faceServiceAvailable === false) {
      const sig = 'unavailable';
      if (sig !== lastVisualSignatureRef.current) {
        lastVisualSignatureRef.current = sig;
        socket.emit('engagement:signal-update', {
          meetingCode: normalizedCode,
          visual: {
            faceStatus: 'unavailable',
            headPoseStatus: 'unavailable',
            confidence: null,
            confidenceType: null,
            lightingStatus: null,
          },
        });
      }
      return;
    }

    const latestCheckedAt = lastAttentionResult?.checkedAt ?? lastFaceResult?.checkedAt ?? null;
    if (!faceMonitoringActive && !latestCheckedAt) {
      if (lastVisualSignatureRef.current !== 'cleared') {
        lastVisualSignatureRef.current = 'cleared';
        socket.emit('engagement:signal-update', {
          meetingCode: normalizedCode,
          visual: null,
        });
      }
      return;
    }

    if (!latestCheckedAt) return;

    const rawFaceCount = lastAttentionResult?.faceCount ?? lastFaceResult?.faceCount ?? 0;
    const rawLight = lastAttentionResult?.lighting?.status ?? lastFaceResult?.lighting?.status ?? null;
    const faceStatus =
      rawFaceCount > 1
        ? 'multiple_faces'
        : lastFaceResult?.status === 'poor_lighting' || lastAttentionResult?.status === 'poor_lighting'
          ? 'poor_lighting'
          : rawFaceCount === 1
            ? 'face_detected'
            : 'no_face';

    const headPoseStatus = lastAttentionResult?.poseSupported
      ? lastAttentionResult.alignment === 'camera_aligned' ||
        lastAttentionResult.alignment === 'off_axis' ||
        lastAttentionResult.alignment === 'multiple_faces'
        ? lastAttentionResult.alignment
        : 'unavailable'
      : lastAttentionResult && !lastAttentionResult.poseSupported
        ? 'not_supported'
        : 'not_supported';

    const confidence =
      typeof lastAttentionResult?.confidence === 'number'
        ? lastAttentionResult.confidence
        : typeof lastFaceResult?.confidence === 'number'
          ? lastFaceResult.confidence
          : null;
    const confidenceType = lastAttentionResult?.confidenceType
      ? lastAttentionResult.confidenceType
      : lastFaceResult?.confidenceType
        ? lastFaceResult.confidenceType
        : null;

    const sig = `${latestCheckedAt}:${faceStatus}:${headPoseStatus}`;
    const now = Date.now();
    if (sig === lastVisualSignatureRef.current && now - lastPublishMsRef.current < 8_000) {
      return;
    }
    if (now - lastPublishMsRef.current < PUBLISH_MIN_INTERVAL_MS && lastVisualSignatureRef.current !== 'cleared') {
      return;
    }

    lastVisualSignatureRef.current = sig;
    lastPublishMsRef.current = now;
    socket.emit('engagement:signal-update', {
      meetingCode: normalizedCode,
      visual: {
        faceStatus,
        headPoseStatus,
        confidence,
        confidenceType,
        lightingStatus: rawLight,
      },
    });
  }, [
    socket,
    normalizedCode,
    roomStatus,
    meetingAiEnabled,
    userConsentOptIn,
    videoEnabled,
    faceMonitoringActive,
    faceServiceAvailable,
    lastFaceResult,
    lastAttentionResult,
  ]);

  // Publish voluntary local audio RMS amplitude state (zero audio recorded)
  useEffect(() => {
    if (!socket || !socket.connected || roomStatus !== 'joined' || !normalizedCode) return;

    if (!userConsentOptIn || !meetingAiEnabled || !audioEnabled) {
      if (lastAudioActiveRef.current) {
        lastAudioActiveRef.current = false;
        socket.emit('engagement:signal-update', {
          meetingCode: normalizedCode,
          audio: null,
        });
      }
      return;
    }

    if (isLocalSpeaking && !lastAudioActiveRef.current) {
      lastAudioActiveRef.current = true;
      socket.emit('engagement:signal-update', {
        meetingCode: normalizedCode,
        audio: { active: true, speaking: true },
      });
    } else if (!isLocalSpeaking && lastAudioActiveRef.current) {
      lastAudioActiveRef.current = false;
      socket.emit('engagement:signal-update', {
        meetingCode: normalizedCode,
        audio: { active: false, speaking: false },
      });
    }
  }, [socket, normalizedCode, roomStatus, meetingAiEnabled, userConsentOptIn, audioEnabled, isLocalSpeaking]);

  // Publish speech analysis availability/enabled metadata only (zero audio/transcripts)
  useEffect(() => {
    if (!socket || !socket.connected || roomStatus !== 'joined' || !normalizedCode) return;
    if (!userConsentOptIn || !meetingAiEnabled) return;

    const sig = `${String(speechServiceAvailable)}:${String(speechAnalysisEnabled)}`;
    if (sig === lastSpeechSignatureRef.current) return;
    lastSpeechSignatureRef.current = sig;

    socket.emit('engagement:signal-update', {
      meetingCode: normalizedCode,
      speech: {
        analysisAvailable: speechServiceAvailable,
        analysisEnabled: speechAnalysisEnabled,
      },
    });
  }, [
    socket,
    normalizedCode,
    roomStatus,
    meetingAiEnabled,
    userConsentOptIn,
    speechServiceAvailable,
    speechAnalysisEnabled,
  ]);
}
