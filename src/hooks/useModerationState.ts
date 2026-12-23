import { useCallback, useEffect, useState } from 'react';
import type { Socket } from 'socket.io-client';
import {
  approveHostRejoinRequest,
  fetchHostModerationSummary,
  fetchMeetingRejoinRequests,
  fetchMyModerationState,
  hostAllowParticipantRejoin,
  hostDismissModerationViolations,
  rejectHostRejoinRequest,
  submitModerationAppealRequest,
  updateMeetingModerationSettings,
  type HostModerationSummary,
  type MeetingRecord,
  type MeetingSettings,
  type ModerationHostAlertPayload,
  type ModerationPolicyConfig,
  type ModerationWarningPayload,
  type ParticipantModerationSnapshot,
  type RejoinRequestRecord,
} from '../services/apiClient';

interface UseModerationStateParams {
  socket: Socket | null;
  token: string | null;
  meetingCode: string;
  role: 'host' | 'participant';
  hasEnteredRoom: boolean;
  onMeetingUpdated?: (meeting: MeetingRecord) => void;
}

const DEFAULT_POLICY: ModerationPolicyConfig = {
  autoModerationEnabled: true,
  autoRemovalEnabled: true,
  violationThreshold: 3,
  rollingWindowMinutes: 10,
  minConfidenceForViolation: 0.65,
  severeThreatScoreThreshold: 0.8,
  severeThreatPolicy: 'host_review',
};

export function useModerationState({
  socket,
  token,
  meetingCode,
  role,
  hasEnteredRoom,
  onMeetingUpdated,
}: UseModerationStateParams) {
  const [policy, setPolicy] = useState<ModerationPolicyConfig>(DEFAULT_POLICY);
  const [enableToxicityDetection, setEnableToxicityDetection] = useState(true);
  const [enableChatToxicity, setEnableChatToxicity] = useState(true);
  const [enableSpokenToxicity, setEnableSpokenToxicity] = useState(true);
  const [myState, setMyState] = useState<ParticipantModerationSnapshot | null>(null);
  const [hostSummary, setHostSummary] = useState<HostModerationSummary | null>(null);
  const [pendingRejoinRequests, setPendingRejoinRequests] = useState<RejoinRequestRecord[]>([]);
  const [resolvingRequestId, setResolvingRequestId] = useState<string | null>(null);
  const [activeWarningBanner, setActiveWarningBanner] = useState<ModerationWarningPayload | null>(
    null,
  );
  const [activeHostAlert, setActiveHostAlert] = useState<ModerationHostAlertPayload | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isSavingPolicy, setIsSavingPolicy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);
  const [latestSpeechSocketAction, setLatestSpeechSocketAction] = useState<{
    eventId: string;
    action: string;
    isFinalWarning: boolean;
  } | null>(null);

  const normalizedCode = meetingCode.trim().toLowerCase();

  const refresh = useCallback(async () => {
    if (!token || !normalizedCode) return;
    setIsLoading(true);
    try {
      const meRes = await fetchMyModerationState(normalizedCode, token);
      setPolicy(meRes.policy);
      setEnableToxicityDetection(meRes.enableToxicityDetection);
      setEnableChatToxicity(meRes.enableChatToxicity !== false);
      setEnableSpokenToxicity(meRes.enableSpokenToxicity !== false);
      setMyState(meRes.state);
      if (role === 'host') {
        const [hostRes, rejoinRes] = await Promise.all([
          fetchHostModerationSummary(normalizedCode, token),
          fetchMeetingRejoinRequests(normalizedCode, token, 'pending'),
        ]);
        setHostSummary(hostRes.summary);
        setPendingRejoinRequests(rejoinRes.requests);
      }
    } catch {
      // Non-fatal: moderation panel retries on user action or socket event
    } finally {
      setIsLoading(false);
    }
  }, [normalizedCode, role, token]);

  // Initial load on room entry
  useEffect(() => {
    if (!hasEnteredRoom || !token || !normalizedCode) return;
    void refresh();
  }, [hasEnteredRoom, normalizedCode, refresh, token]);

  // Clear local warnings when switching meetings
  useEffect(() => {
    setActiveWarningBanner(null);
    setActiveHostAlert(null);
    setPendingRejoinRequests([]);
    setResolvingRequestId(null);
    setActionError(null);
    setActionFeedback(null);
    setLatestSpeechSocketAction(null);
  }, [normalizedCode]);

  // Subscribe to live server-authoritative moderation events
  useEffect(() => {
    if (!socket || !hasEnteredRoom || !normalizedCode) return;

    const handleWarning = (payload: ModerationWarningPayload) => {
      if (payload.meetingCode !== normalizedCode) return;
      setActiveWarningBanner(payload);
      if (payload.source === 'speech') {
        setLatestSpeechSocketAction({
          eventId: payload.eventId,
          action: payload.action,
          isFinalWarning: Boolean(payload.isFinalWarning),
        });
      }
    };

    const handleRemoved = (payload: { meetingCode?: string; eventId?: string; source?: string }) => {
      if (payload?.meetingCode?.toLowerCase() !== normalizedCode) return;
      if (payload.source === 'speech') {
        setLatestSpeechSocketAction({
          eventId: payload.eventId || `removed_${Date.now()}`,
          action: 'auto_removed',
          isFinalWarning: true,
        });
      }
    };

    const handleStateUpdated = (snapshot: ParticipantModerationSnapshot) => {
      if (snapshot.meetingCode !== normalizedCode) return;
      setMyState(snapshot);
    };

    const handleHostSummary = (summary: HostModerationSummary) => {
      if (summary.meetingCode !== normalizedCode) return;
      setHostSummary(summary);
      if (summary.policy) setPolicy(summary.policy);
    };

    const handleHostAlert = (alert: ModerationHostAlertPayload) => {
      if (alert.meetingCode !== normalizedCode) return;
      setActiveHostAlert(alert);
    };

    const handleReentryRequested = (payload: { request?: RejoinRequestRecord }) => {
      const req = payload?.request;
      if (!req || req.meetingCode !== normalizedCode || req.status !== 'pending') return;
      setPendingRejoinRequests((prev) => [
        req,
        ...prev.filter((item) => item.requestId !== req.requestId),
      ]);
    };

    const handleReentryResolved = (payload: { request?: RejoinRequestRecord }) => {
      const req = payload?.request;
      if (!req || req.meetingCode !== normalizedCode) return;
      setPendingRejoinRequests((prev) =>
        prev.filter((item) => item.requestId !== req.requestId),
      );
    };

    const handlePolicyUpdated = (payload: {
      meetingCode: string;
      enableToxicityDetection: boolean;
      enableChatToxicity?: boolean;
      enableSpokenToxicity?: boolean;
      policy: ModerationPolicyConfig;
    }) => {
      if (payload.meetingCode !== normalizedCode) return;
      setEnableToxicityDetection(payload.enableToxicityDetection);
      if (typeof payload.enableChatToxicity === 'boolean') {
        setEnableChatToxicity(payload.enableChatToxicity);
      }
      if (typeof payload.enableSpokenToxicity === 'boolean') {
        setEnableSpokenToxicity(payload.enableSpokenToxicity);
      }
      setPolicy(payload.policy);
    };

    socket.on('moderation:warning', handleWarning);
    socket.on('moderation:removed', handleRemoved);
    socket.on('moderation:state-updated', handleStateUpdated);
    socket.on('moderation:host-summary', handleHostSummary);
    socket.on('moderation:host-alert', handleHostAlert);
    socket.on('moderation:reentry-requested', handleReentryRequested);
    socket.on('moderation:reentry-resolved', handleReentryResolved);
    socket.on('moderation:policy-updated', handlePolicyUpdated);

    return () => {
      socket.off('moderation:warning', handleWarning);
      socket.off('moderation:removed', handleRemoved);
      socket.off('moderation:state-updated', handleStateUpdated);
      socket.off('moderation:host-summary', handleHostSummary);
      socket.off('moderation:host-alert', handleHostAlert);
      socket.off('moderation:reentry-requested', handleReentryRequested);
      socket.off('moderation:reentry-resolved', handleReentryResolved);
      socket.off('moderation:policy-updated', handlePolicyUpdated);
    };
  }, [hasEnteredRoom, normalizedCode, socket]);

  const updatePolicy = useCallback(
    async (partial: Partial<MeetingSettings>) => {
      if (!token || role !== 'host') return false;
      setIsSavingPolicy(true);
      setActionError(null);
      setActionFeedback(null);
      try {
        const res = await updateMeetingModerationSettings(normalizedCode, partial, token);
        onMeetingUpdated?.(res.meeting);
        const s = res.meeting.settings;
        setEnableToxicityDetection(s.enableToxicityDetection !== false);
        setEnableChatToxicity(s.enableChatToxicity !== false);
        setEnableSpokenToxicity(s.enableSpokenToxicity !== false);
        setPolicy((prev) => ({
          ...prev,
          autoModerationEnabled: s.autoModerationEnabled !== false,
          autoRemovalEnabled: s.autoRemovalEnabled !== false,
          violationThreshold: s.moderationViolationThreshold ?? prev.violationThreshold,
          rollingWindowMinutes: s.moderationWindowMinutes ?? prev.rollingWindowMinutes,
          minConfidenceForViolation: s.moderationMinConfidence ?? prev.minConfidenceForViolation,
          severeThreatPolicy: s.severeThreatPolicy ?? prev.severeThreatPolicy,
        }));
        setActionFeedback('Moderation policy updated.');
        return true;
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Unable to update policy.');
        return false;
      } finally {
        setIsSavingPolicy(false);
      }
    },
    [normalizedCode, onMeetingUpdated, role, token],
  );

  const dismissViolations = useCallback(
    async (username: string, eventId?: string) => {
      if (!token || role !== 'host') return false;
      setActionError(null);
      setActionFeedback(null);
      try {
        const res = await hostDismissModerationViolations(normalizedCode, { username, eventId }, token);
        setHostSummary(res.summary);
        setActionFeedback(`Cleared active warning(s) for @${username}.`);
        return true;
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Unable to dismiss violation.');
        return false;
      }
    },
    [normalizedCode, role, token],
  );

  const allowRejoin = useCallback(
    async (username: string) => {
      if (!token || role !== 'host') return false;
      setActionError(null);
      setActionFeedback(null);
      try {
        const res = await hostAllowParticipantRejoin(normalizedCode, { username }, token);
        setHostSummary(res.summary);
        setPendingRejoinRequests((prev) =>
          prev.filter((item) => item.participantUsername !== username.trim().toLowerCase()),
        );
        setActionFeedback(`Allowed @${username} to rejoin this meeting.`);
        return true;
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Unable to allow rejoin.');
        return false;
      }
    },
    [normalizedCode, role, token],
  );

  const approveRejoinRequest = useCallback(
    async (requestId: string) => {
      if (!token || role !== 'host') return false;
      setResolvingRequestId(requestId);
      setActionError(null);
      setActionFeedback(null);
      try {
        const res = await approveHostRejoinRequest(requestId, token);
        setPendingRejoinRequests((prev) => prev.filter((item) => item.requestId !== requestId));
        setHostSummary(res.summary);
        setActionFeedback(
          `Approved rejoin for @${res.request.participantUsername}. They may rejoin now.`,
        );
        return true;
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Unable to approve rejoin request.');
        return false;
      } finally {
        setResolvingRequestId(null);
      }
    },
    [role, token],
  );

  const rejectRejoinRequest = useCallback(
    async (requestId: string) => {
      if (!token || role !== 'host') return false;
      setResolvingRequestId(requestId);
      setActionError(null);
      setActionFeedback(null);
      try {
        const res = await rejectHostRejoinRequest(requestId, token);
        setPendingRejoinRequests((prev) => prev.filter((item) => item.requestId !== requestId));
        setHostSummary(res.summary);
        setActionFeedback(
          `Declined rejoin request from @${res.request.participantUsername}. Access remains restricted.`,
        );
        return true;
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Unable to reject rejoin request.');
        return false;
      } finally {
        setResolvingRequestId(null);
      }
    },
    [role, token],
  );

  const submitAppeal = useCallback(
    async (note: string, eventId?: string) => {
      if (!token) return false;
      setActionError(null);
      setActionFeedback(null);
      try {
        await submitModerationAppealRequest(normalizedCode, { note, eventId }, token);
        setActionFeedback('Review request sent privately to the host.');
        await refresh();
        return true;
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Unable to submit appeal.');
        return false;
      }
    },
    [normalizedCode, refresh, token],
  );

  return {
    policy,
    enableToxicityDetection,
    enableChatToxicity,
    enableSpokenToxicity,
    myState,
    hostSummary,
    pendingRejoinRequests,
    resolvingRequestId,
    activeWarningBanner,
    activeHostAlert,
    isLoading,
    isSavingPolicy,
    actionError,
    actionFeedback,
    latestSpeechSocketAction,
    dismissWarningBanner: () => setActiveWarningBanner(null),
    dismissHostAlert: () => setActiveHostAlert(null),
    refresh,
    updatePolicy,
    dismissViolations,
    allowRejoin,
    approveRejoinRequest,
    rejectRejoinRequest,
    submitAppeal,
  };
}

