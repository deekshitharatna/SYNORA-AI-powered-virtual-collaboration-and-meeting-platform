import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  evaluateEngagementIndicators,
  type EngagementEvaluationResult,
} from '../../shared/engagementEngine';
import {
  fetchHostEngagementAggregate,
  type AttentionAnalysisResponse,
  type ChatMessage,
  type FaceDetectionResponse,
  type HostEngagementAggregateResponse,
} from '../services/apiClient';
import type { HandRaiseRecord, LiveReaction } from './useMeetingEngagement';
import type { MediaPermissionStatus, SignalingRoomStatus } from './useWebRTC';

interface UseEngagementInsightsParams {
  token: string | null;
  meetingCode: string;
  role: 'host' | 'participant';
  currentUsername: string;
  selfSocketId: string | null;
  roomStatus: SignalingRoomStatus;
  meetingAiEnabled: boolean;
  userConsentOptIn: boolean;
  videoEnabled: boolean;
  audioEnabled: boolean;
  mediaPermission: MediaPermissionStatus;
  isLocalSpeaking: boolean;
  faceServiceAvailable: boolean | null;
  faceMonitoringActive: boolean;
  lastFaceResult: FaceDetectionResponse | null;
  lastAttentionResult: AttentionAnalysisResponse | null;
  chatMessages: ChatMessage[];
  raisedHandQueue: HandRaiseRecord[];
  activeReactions: LiveReaction[];
  pollResponseTimestampsMs?: number[];
}

export function useEngagementInsights({
  token,
  meetingCode,
  role,
  currentUsername,
  selfSocketId,
  roomStatus,
  meetingAiEnabled,
  userConsentOptIn,
  videoEnabled,
  audioEnabled,
  mediaPermission,
  isLocalSpeaking,
  faceServiceAvailable,
  faceMonitoringActive,
  lastFaceResult,
  lastAttentionResult,
  chatMessages,
  raisedHandQueue,
  activeReactions,
  pollResponseTimestampsMs = [],
}: UseEngagementInsightsParams): {
  evaluation: EngagementEvaluationResult;
  hostAggregate: HostEngagementAggregateResponse | null;
  isLoadingAggregate: boolean;
  aggregateError: string | null;
  refreshHostAggregate: () => Promise<void>;
} {
  const [tickNowMs, setTickNowMs] = useState(() => Date.now());
  const [hostAggregate, setHostAggregate] = useState<HostEngagementAggregateResponse | null>(null);
  const [isLoadingAggregate, setIsLoadingAggregate] = useState(false);
  const [aggregateError, setAggregateError] = useState<string | null>(null);

  const lastAudioActivityMsRef = useRef<number | null>(null);
  const reactionTimestampsRef = useRef<number[]>([]);
  const seenReactionIdsRef = useRef<Set<string>>(new Set());
  const recentHandEventMsRef = useRef<number | null>(null);
  const prevHandRaisedRef = useRef(false);

  const normalizedUser = currentUsername.trim().toLowerCase();
  const isRoomActive = roomStatus === 'joined';

  // Reset ephemeral local buffers when switching meetings or leaving
  useEffect(() => {
    lastAudioActivityMsRef.current = null;
    reactionTimestampsRef.current = [];
    seenReactionIdsRef.current.clear();
    recentHandEventMsRef.current = null;
    prevHandRaisedRef.current = false;
    setHostAggregate(null);
    setAggregateError(null);
  }, [meetingCode]);

  useEffect(() => {
    if (roomStatus === 'revoked' || roomStatus === 'ended') {
      lastAudioActivityMsRef.current = null;
      reactionTimestampsRef.current = [];
      seenReactionIdsRef.current.clear();
      recentHandEventMsRef.current = null;
      prevHandRaisedRef.current = false;
      setHostAggregate(null);
    }
  }, [roomStatus]);

  // Clear local audio activity timestamp when muted (never treated as disengagement)
  useEffect(() => {
    if (!audioEnabled) {
      lastAudioActivityMsRef.current = null;
    }
  }, [audioEnabled]);

  // Track voluntary local speaking amplitude timestamps (zero audio recorded)
  useEffect(() => {
    if (isRoomActive && audioEnabled && isLocalSpeaking && userConsentOptIn) {
      lastAudioActivityMsRef.current = Date.now();
    }
  }, [isRoomActive, audioEnabled, isLocalSpeaking, userConsentOptIn]);

  // Track self-sent reactions across their 3s floating animation lifetime
  useEffect(() => {
    for (const r of activeReactions) {
      if (
        (r.socketId === selfSocketId || r.username.toLowerCase() === normalizedUser) &&
        !seenReactionIdsRef.current.has(r.id)
      ) {
        seenReactionIdsRef.current.add(r.id);
        const ts = Date.parse(r.createdAt);
        if (Number.isFinite(ts)) {
          reactionTimestampsRef.current = [...reactionTimestampsRef.current.slice(-49), ts];
        }
      }
    }
  }, [activeReactions, selfSocketId, normalizedUser]);

  // Detect self hand-raise / lower transitions
  const selfHandEntry = useMemo(
    () =>
      raisedHandQueue.find(
        (h) => h.socketId === selfSocketId || h.username.toLowerCase() === normalizedUser,
      ) ?? null,
    [raisedHandQueue, selfSocketId, normalizedUser],
  );
  const selfHandRaised = Boolean(selfHandEntry);

  useEffect(() => {
    if (selfHandRaised !== prevHandRaisedRef.current) {
      prevHandRaisedRef.current = selfHandRaised;
      recentHandEventMsRef.current = Date.now();
    }
  }, [selfHandRaised]);

  // Refresh clock every 5s so stale signal expiry updates smoothly without extra network calls
  useEffect(() => {
    if (!isRoomActive) return;
    const id = window.setInterval(() => setTickNowMs(Date.now()), 5_000);
    return () => window.clearInterval(id);
  }, [isRoomActive]);

  const selfChatTimestampsMs = useMemo(() => {
    const out: number[] = [];
    for (const m of chatMessages) {
      if (m.senderUsername.toLowerCase() === normalizedUser) {
        const ts = Date.parse(m.createdAt);
        if (Number.isFinite(ts)) out.push(ts);
      }
    }
    return out;
  }, [chatMessages, normalizedUser]);

  const visualTimestampMs = useMemo(() => {
    const raw = lastAttentionResult?.checkedAt ?? lastFaceResult?.checkedAt ?? null;
    if (!raw) return null;
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }, [lastAttentionResult?.checkedAt, lastFaceResult?.checkedAt]);

  const evaluation = useMemo<EngagementEvaluationResult>(() => {
    const meetingEndReason =
      roomStatus === 'ended'
        ? 'Meeting has ended; local engagement indicators were cleared.'
        : roomStatus === 'revoked'
          ? 'Access was revoked; engagement indicators were cleared.'
          : roomStatus !== 'joined'
            ? 'Join the meeting room to view live engagement indicators.'
            : null;

    return evaluateEngagementIndicators({
      nowMs: tickNowMs,
      meetingActive: isRoomActive,
      meetingEndReason,
      meetingAiEnabled,
      userConsentOptIn,
      visual: {
        cameraEnabled: videoEnabled,
        monitoringActive: faceMonitoringActive,
        serviceAvailable: faceServiceAvailable,
        timestampMs: videoEnabled ? visualTimestampMs : null,
        faceCount: lastAttentionResult?.faceCount ?? lastFaceResult?.faceCount ?? null,
        alignment: lastAttentionResult?.alignment ?? null,
        lightingStatus:
          lastAttentionResult?.lighting?.status ?? lastFaceResult?.lighting?.status ?? null,
      },
      audio: {
        micEnabled: audioEnabled,
        permissionGranted:
          mediaPermission !== 'denied' &&
          mediaPermission !== 'iframe_blocked' &&
          mediaPermission !== 'unavailable' &&
          mediaPermission !== 'unsupported',
        lastActivityMs: audioEnabled ? lastAudioActivityMsRef.current : null,
        currentlySpeaking: audioEnabled && isLocalSpeaking,
      },
      chat: {
        available: isRoomActive,
        eventTimestampsMs: selfChatTimestampsMs,
      },
      meetingActions: {
        available: isRoomActive,
        handRaised: selfHandRaised,
        handRaisedAtMs: selfHandEntry ? Date.parse(selfHandEntry.raisedAt) : null,
        recentHandEventMs: recentHandEventMsRef.current,
        reactionTimestampsMs: reactionTimestampsRef.current,
      },
      polls: {
        implemented: true,
        responseTimestampsMs: pollResponseTimestampsMs,
      },
    });
  }, [
    tickNowMs,
    isRoomActive,
    roomStatus,
    meetingAiEnabled,
    userConsentOptIn,
    videoEnabled,
    faceMonitoringActive,
    faceServiceAvailable,
    visualTimestampMs,
    lastAttentionResult,
    lastFaceResult,
    audioEnabled,
    mediaPermission,
    isLocalSpeaking,
    selfChatTimestampsMs,
    selfHandRaised,
    selfHandEntry,
    pollResponseTimestampsMs,
  ]);

  const refreshHostAggregate = useCallback(async () => {
    if (role !== 'host' || !token || !meetingCode || !isRoomActive) return;
    setIsLoadingAggregate(true);
    setAggregateError(null);
    try {
      const agg = await fetchHostEngagementAggregate(meetingCode, token);
      setHostAggregate(agg);
    } catch (err) {
      setAggregateError(err instanceof Error ? err.message : 'Unable to load aggregate counts.');
    } finally {
      setIsLoadingAggregate(false);
    }
  }, [role, token, meetingCode, isRoomActive]);

  useEffect(() => {
    if (role === 'host' && isRoomActive && token && meetingCode) {
      void refreshHostAggregate();
    }
  }, [role, isRoomActive, token, meetingCode, refreshHostAggregate]);

  return {
    evaluation,
    hostAggregate,
    isLoadingAggregate,
    aggregateError,
    refreshHostAggregate,
  };
}
