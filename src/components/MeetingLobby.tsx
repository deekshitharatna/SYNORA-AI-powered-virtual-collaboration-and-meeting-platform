import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  BarChart3,
  Calendar,
  Camera,
  Check,
  CheckCircle2,
  ChevronUp,
  ClipboardCheck,
  Clock,
  Copy,
  ExternalLink,
  FileText,
  Hand,
  Info,
  LayoutDashboard,
  Lock,
  LogOut,
  Mail,
  Maximize2,
  MessageCircleQuestion,
  MessageSquare,
  Mic,
  MicOff,
  Minimize2,
  MonitorOff,
  MonitorUp,
  MoreHorizontal,
  PhoneOff,
  RefreshCw,
  ScanFace,
  Settings,
  Shield,
  Smile,
  StopCircle,
  Terminal,
  Unlock,
  User,
  Users,
  UserX,
  Video,
  VideoOff,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type { Socket } from 'socket.io-client';
import { useActiveSpeaker } from '../hooks/useActiveSpeaker';
import { useEngagementInsights } from '../hooks/useEngagementInsights';
import { useFaceDetection } from '../hooks/useFaceDetection';
import {
  useEngagementSignalPublisher,
  useHostEngagementDashboard,
} from '../hooks/useHostEngagementDashboard';
import { useMeetingChat } from '../hooks/useMeetingChat';
import {
  REACTION_OPTIONS,
  useMeetingEngagement,
  type ReactionEmoji,
} from '../hooks/useMeetingEngagement';
import { useModerationState } from '../hooks/useModerationState';
import { usePollsAndQa } from '../hooks/usePollsAndQa';
import { useSpeechModeration } from '../hooks/useSpeechModeration';
import { useWebRTC, type SignalingRoomStatus } from '../hooks/useWebRTC';
import {
  fetchAiStatus,
  fetchMeetingSummary,
  fetchRemovalStatus,
  generateMeetingSummary,
  inviteUserToMeeting,
  SummaryApiError,
  transcribeMeetingSegment,
  updateMeetingSettings,
  updateSummaryActionItem,
  type JoinLobbyResponse,
  type MeetingRecord,
  type MeetingSummaryRecord,
  type ParticipantRemovalStatus,
  type PublicUser,
  type TranscriptSegmentRecord,
} from '../services/apiClient';
import { MeetingRemovalScreen } from './MeetingRemovalScreen';
import {
  AIVisibilityPanel,
  getFaceVisibilityDotClass,
  getFaceVisibilityShortLabel,
} from './AIVisibilityPanel';
import { EngagementInsightsPanel } from './EngagementInsightsPanel';
import { AttendanceAnalyticsView } from './AttendanceAnalyticsView';
import { HostEngagementDashboard } from './HostEngagementDashboard';
import { MediaDiagnosticsPanel } from './MediaDiagnosticsPanel';
import { MeetingChatPanel } from './MeetingChatPanel';
import {
  MeetingSummaryPanel,
  type TranscriptionConsentDecision,
} from './MeetingSummaryPanel';
import { ModerationStatusCard } from './ModerationStatusCard';
import { ParticipantsPanel } from './ParticipantsPanel';
import { PollsPanel } from './PollsPanel';
import { QaPanel } from './QaPanel';
import { ScreenShareStage } from './ScreenShareStage';
import type { WorkspaceSection } from './Sidebar';
import { SynoraLogo } from './SynoraLogo';
import { VideoTile, type RemoteAudioPlaybackState } from './VideoTile';

interface MeetingLobbyProps {
  lobby: JoinLobbyResponse;
  socket: Socket | null;
  token: string | null;
  user?: PublicUser | null;
  displayName?: string;
  attentionAnalyticsOptIn?: boolean;
  pendingInvitesCount?: number;
  onLeaveLobby: (nextSection?: WorkspaceSection) => void;
  onOpenSummary?: (meetingCode: string) => void;
  onRejoinApprovedMeeting?: (meetingCode: string) => void;
  onLogout?: () => void;
}

const ROOM_STATUS_LABELS: Record<SignalingRoomStatus, string> = {
  idle: 'Ready',
  joining: 'Connecting to room…',
  joined: 'Connected',
  reconnecting: 'Reconnecting…',
  revoked: 'Access Revoked by Host',
  ended: 'Meeting Ended by Host',
  error: 'Room Error',
};

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'SY';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function formatScheduledDate(iso: string | null): string {
  if (!iso) return 'Instant / Flexible';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Instant / Flexible';
  const datePart = d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
  const timePart = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return `${datePart} • ${timePart}`;
}

function formatElapsed(totalSeconds: number): string {
  const hrs = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  return [hrs, mins, secs].map((n) => String(n).padStart(2, '0')).join(':');
}

function getMeterBarHeight(level: number, threshold: number): string {
  const active = Math.max(0, level - threshold) / (1 - threshold);
  if (active > 0.72) return 'h-6';
  if (active > 0.45) return 'h-4';
  if (active > 0.2) return 'h-3';
  if (active > 0.05) return 'h-2';
  return 'h-1.5';
}

export function MeetingLobby({
  lobby,
  socket,
  token,
  user,
  displayName,
  attentionAnalyticsOptIn = true,
  pendingInvitesCount = 0,
  onLeaveLobby,
  onOpenSummary,
  onRejoinApprovedMeeting,
  onLogout,
}: MeetingLobbyProps) {
  const { meeting, role, lobbyAccess } = lobby;
  const [hasEnteredRoom, setHasEnteredRoom] = useState(false);
  const [activeSidePanel, setActiveSidePanel] = useState<
    'chat' | 'participants' | 'polls' | 'qa' | 'ai' | 'insights' | 'summary' | null
  >(() => (typeof window !== 'undefined' && window.innerWidth >= 1280 ? 'participants' : null));
  const [showMediaDiagnostics, setShowMediaDiagnostics] = useState(false);
  const [showHostEngagementDashboard, setShowHostEngagementDashboard] = useState(false);
  const [showHostAttendanceDashboard, setShowHostAttendanceDashboard] = useState(false);
  const [liveAttentionOptIn, setLiveAttentionOptIn] = useState(attentionAnalyticsOptIn);
  const [isReactionsOpen, setIsReactionsOpen] = useState(false);
  const [isMoreOpen, setIsMoreOpen] = useState(false);
  const [showMeetingInfo, setShowMeetingInfo] = useState(false);
  const [showInvitePreview, setShowInvitePreview] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [micLevel, setMicLevel] = useState(0);
  const [roomAutoplayBlocked, setRoomAutoplayBlocked] = useState(false);

  const stageContainerRef = useRef<HTMLDivElement | null>(null);
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const reactionsPickerRef = useRef<HTMLDivElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const infoPopoverRef = useRef<HTMLDivElement | null>(null);
  const blockedAudioPeersRef = useRef<Set<string>>(new Set());
  const audioCallbackMapRef = useRef<Map<string, (state: RemoteAudioPlaybackState) => void>>(
    new Map(),
  );

  const isChatOpen = hasEnteredRoom && activeSidePanel === 'chat';
  const isParticipantsOpen = hasEnteredRoom && activeSidePanel === 'participants';
  const isPollsOpen = hasEnteredRoom && activeSidePanel === 'polls';
  const isQaOpen = hasEnteredRoom && activeSidePanel === 'qa';
  const isAiPanelOpen = hasEnteredRoom && activeSidePanel === 'ai';
  const isInsightsOpen = hasEnteredRoom && activeSidePanel === 'insights';
  const isSummaryOpen = hasEnteredRoom && activeSidePanel === 'summary';
  const isSidePanelOpen = hasEnteredRoom && activeSidePanel !== null;

  const {
    roomStatus,
    roomError,
    selfSocketId,
    participants,
    peerSnapshots,
    totalAudioSendersCount,
    totalRemoteAudioTracksCount,
    turnConfigured,
    localStream,
    screenStream,
    audioEnabled,
    videoEnabled,
    isScreenSharing,
    isStartingScreenShare,
    screenShareSupported,
    screenShareError,
    screenShareIframeBlocked,
    screenShareLabel,
    isScreenAudioShared,
    mediaPermission,
    mediaError,
    cameraStatus,
    micStatus,
    cameraStatusLabel,
    micStatusLabel,
    cameraError,
    micError,
    lastCameraErrorDetail,
    lastMicErrorDetail,
    localAudioTrackInfo,
    localVideoTrackInfo,
    isIframeBlocked,
    audioInputs,
    videoInputs,
    selectedAudioDeviceId,
    selectedVideoDeviceId,
    toggleAudio,
    toggleVideo,
    startScreenShare,
    stopScreenShare,
    dismissScreenShareError,
    selectAudioDevice,
    selectVideoDevice,
    retryMediaAccess,
    leaveMeeting,
    markRevokedByModeration,
    isMeetingLocked,
    pendingMuteRequest,
    acceptMuteRequest,
    dismissMuteRequest,
    hostRequestMute,
    hostRemoveParticipant,
    hostLockMeeting,
    hostEndMeeting,
  } = useWebRTC({
    socket,
    token,
    meetingCode: meeting.meetingCode,
    initialIsLocked: Boolean(meeting.isLocked),
    joinEnabled: hasEnteredRoom,
  });

  const [meetingRecord, setMeetingRecord] = useState<MeetingRecord>(meeting);
  const [showEndMeetingModal, setShowEndMeetingModal] = useState(false);
  const [participantToRemove, setParticipantToRemove] = useState<{
    username: string;
    displayName: string;
  } | null>(null);
  const [isLockingMeeting, setIsLockingMeeting] = useState(false);
  const [isRemovingParticipant, setIsRemovingParticipant] = useState(false);
  const [isEndingMeeting, setIsEndingMeeting] = useState(false);
  const [reinvitingUsername, setReinvitingUsername] = useState<string | null>(null);
  const [hostFeedback, setHostFeedback] = useState<{
    tone: 'info' | 'error';
    message: string;
  } | null>(null);

  useEffect(() => {
    setMeetingRecord(meeting);
  }, [meeting]);

  useEffect(() => {
    setLiveAttentionOptIn(attentionAnalyticsOptIn);
  }, [attentionAnalyticsOptIn]);

  useEffect(() => {
    if (!hostFeedback) return;
    const timer = window.setTimeout(() => setHostFeedback(null), 4500);
    return () => window.clearTimeout(timer);
  }, [hostFeedback]);

  useEffect(() => {
    if (!copiedCode) return;
    const timer = window.setTimeout(() => setCopiedCode(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copiedCode]);

  // Attach local camera stream in Pre-Meeting Lobby preview
  useEffect(() => {
    if (hasEnteredRoom) return;
    const el = previewVideoRef.current;
    if (!el) return;
    if (el.srcObject !== localStream) {
      el.srcObject = localStream;
    }
    if (localStream) {
      void el.play().catch(() => {
        // Muted preview autoplay rarely fails
      });
    }
  }, [hasEnteredRoom, localStream]);

  // Real Web Audio API 4-bar microphone level meter in Pre-Meeting Lobby
  useEffect(() => {
    if (
      hasEnteredRoom ||
      !audioEnabled ||
      !localStream ||
      localStream.getAudioTracks().length === 0
    ) {
      setMicLevel(0);
      return;
    }

    const AudioCtx = window.AudioContext;
    if (!AudioCtx) {
      setMicLevel(0);
      return;
    }

    let audioCtx: AudioContext | null = null;
    let source: MediaStreamAudioSourceNode | null = null;
    let analyser: AnalyserNode | null = null;
    let intervalId: number | null = null;

    try {
      audioCtx = new AudioCtx();
      source = audioCtx.createMediaStreamSource(localStream);
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.65;
      source.connect(analyser);

      const data = new Uint8Array(analyser.frequencyBinCount);
      intervalId = window.setInterval(() => {
        if (!analyser) return;
        analyser.getByteTimeDomainData(data);
        let sumSquares = 0;
        for (let i = 0; i < data.length; i += 1) {
          const normalized = (data[i] - 128) / 128;
          sumSquares += normalized * normalized;
        }
        const rms = Math.sqrt(sumSquares / data.length);
        setMicLevel(Math.min(1, rms * 3.8));
      }, 110);
    } catch {
      setMicLevel(0);
    }

    return () => {
      if (intervalId !== null) window.clearInterval(intervalId);
      try {
        source?.disconnect();
        analyser?.disconnect();
        if (audioCtx && audioCtx.state !== 'closed') {
          void audioCtx.close();
        }
      } catch {
        // Ignore cleanup errors
      }
      setMicLevel(0);
    };
  }, [hasEnteredRoom, audioEnabled, localStream]);

  const isBlockedState =
    roomStatus === 'revoked' || roomStatus === 'ended' || roomStatus === 'error';

  // Real live elapsed timer starting on room entry (no fake recording indicator)
  useEffect(() => {
    if (!hasEnteredRoom || isBlockedState) return;
    const started = Date.now();
    setElapsedSeconds(0);
    const id = window.setInterval(() => {
      setElapsedSeconds(Math.floor((Date.now() - started) / 1000));
    }, 1000);
    return () => window.clearInterval(id);
  }, [hasEnteredRoom, isBlockedState]);

  // Sync fullscreen state
  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const handleToggleFullscreen = useCallback(async () => {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      // Fullscreen may be disallowed in sandboxed iframes
    }
  }, []);

  const handleCopyCode = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(meeting.meetingCode);
      setCopiedCode(true);
    } catch {
      // Clipboard may be restricted
    }
  }, [meeting.meetingCode]);

  const {
    messages: chatMessages,
    isLoadingHistory: isLoadingChatHistory,
    historyError: chatHistoryError,
    isSending: isSendingChat,
    sendError: chatSendError,
    unreadCount: unreadChatCount,
    maxMessageLength: maxChatMessageLength,
    sendMessage: sendChatMessage,
    reloadHistory: reloadChatHistory,
    dismissSendError: dismissChatSendError,
  } = useMeetingChat({
    socket,
    token,
    meetingCode: meeting.meetingCode,
    roomStatus,
    currentUsername: lobbyAccess.verifiedUsername,
    isChatOpen,
  });

  const {
    isLocalHandRaised,
    isTogglingHand,
    raisedHandQueue,
    activeReactions,
    engagementError,
    getHandState,
    getTileReactions,
    toggleRaiseHand,
    sendReaction,
    dismissEngagementError,
  } = useMeetingEngagement({
    socket,
    meetingCode: meeting.meetingCode,
    roomStatus,
    participants,
    selfSocketId,
  });

  const faceDetection = useFaceDetection({
    token,
    meetingCode: meeting.meetingCode,
    localStream,
    videoEnabled,
    roomStatus,
    enabledInMeeting: meetingRecord.settings.enableAttentionAnalytics !== false,
    userOptIn: liveAttentionOptIn,
  });

  const handleToggleChat = useCallback(() => {
    setActiveSidePanel((prev) => (prev === 'chat' ? null : 'chat'));
  }, []);

  const handleToggleParticipants = useCallback(() => {
    setActiveSidePanel((prev) => (prev === 'participants' ? null : 'participants'));
  }, []);

  const handleToggleAiPanel = useCallback(() => {
    setActiveSidePanel((prev) => (prev === 'ai' ? null : 'ai'));
  }, []);

  const handlePickReaction = useCallback(
    async (emoji: ReactionEmoji) => {
      setIsReactionsOpen(false);
      await sendReaction(emoji);
    },
    [sendReaction],
  );

  // Close popovers on outside click / Escape
  useEffect(() => {
    if (!isReactionsOpen && !isMoreOpen && !showMeetingInfo) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (isReactionsOpen && reactionsPickerRef.current && !reactionsPickerRef.current.contains(target)) {
        setIsReactionsOpen(false);
      }
      if (isMoreOpen && moreMenuRef.current && !moreMenuRef.current.contains(target)) {
        setIsMoreOpen(false);
      }
      if (showMeetingInfo && infoPopoverRef.current && !infoPopoverRef.current.contains(target)) {
        setShowMeetingInfo(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsReactionsOpen(false);
        setIsMoreOpen(false);
        setShowMeetingInfo(false);
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isReactionsOpen, isMoreOpen, showMeetingInfo]);

  const handleLeave = useCallback(
    (nextSection?: WorkspaceSection) => {
      setActiveSidePanel(null);
      setIsReactionsOpen(false);
      setIsMoreOpen(false);
      setShowMeetingInfo(false);
      setShowMediaDiagnostics(false);
      if (document.fullscreenElement) {
        void document.exitFullscreen().catch(() => {});
      }
      leaveMeeting();
      onLeaveLobby(nextSection);
    },
    [leaveMeeting, onLeaveLobby],
  );

  const handleJoinRoom = useCallback(() => {
    setShowMediaDiagnostics(false);
    setHasEnteredRoom(true);
  }, []);

  const handleUnlockAllAudio = async () => {
    const audioElements = Array.from(document.querySelectorAll('audio, video'));
    for (const el of audioElements) {
      if (el instanceof HTMLMediaElement && el.srcObject) {
        try {
          if (el instanceof HTMLAudioElement) {
            el.muted = false;
            el.volume = 1.0;
          }
          await el.play();
        } catch {
          // Ignore
        }
      }
    }
    blockedAudioPeersRef.current.clear();
    setRoomAutoplayBlocked(false);
  };

  const getAudioPlaybackCallback = useCallback((socketId: string) => {
    let cb = audioCallbackMapRef.current.get(socketId);
    if (!cb) {
      cb = (state: RemoteAudioPlaybackState) => {
        const set = blockedAudioPeersRef.current;
        if (state.isAutoplayBlocked) {
          set.add(socketId);
        } else {
          set.delete(socketId);
        }
        setRoomAutoplayBlocked(set.size > 0);
      };
      audioCallbackMapRef.current.set(socketId, cb);
    }
    return cb;
  }, []);

  useEffect(() => {
    const activeIds = new Set(participants.map((p) => p.socketId));
    let changed = false;
    for (const id of blockedAudioPeersRef.current) {
      if (!activeIds.has(id)) {
        blockedAudioPeersRef.current.delete(id);
        changed = true;
      }
    }
    for (const id of audioCallbackMapRef.current.keys()) {
      if (!activeIds.has(id)) {
        audioCallbackMapRef.current.delete(id);
      }
    }
    if (changed) {
      setRoomAutoplayBlocked(blockedAudioPeersRef.current.size > 0);
    }
  }, [participants]);

  const peerMap = useMemo(
    () => new Map(peerSnapshots.map((peer) => [peer.socketId, peer])),
    [peerSnapshots],
  );

  const effectiveSelfSocketId = selfSocketId || socket?.id || null;
  const { activeSpeakerSocketId, speakingSocketIds } = useActiveSpeaker({
    selfSocketId: effectiveSelfSocketId,
    localStream: hasEnteredRoom ? localStream : null,
    localAudioEnabled: hasEnteredRoom && audioEnabled,
    participants: hasEnteredRoom ? participants : [],
    peerMap,
  });

  const pollsQa = usePollsAndQa({
    token,
    meetingCode: meeting.meetingCode,
    socket,
    hasEnteredRoom,
    isRoomJoined: roomStatus === 'joined',
    role,
  });

  const engagementInsights = useEngagementInsights({
    token,
    meetingCode: meeting.meetingCode,
    role,
    currentUsername: lobbyAccess.verifiedUsername,
    selfSocketId: effectiveSelfSocketId,
    roomStatus,
    meetingAiEnabled: meetingRecord.settings.enableAttentionAnalytics !== false,
    userConsentOptIn: liveAttentionOptIn,
    videoEnabled,
    audioEnabled,
    mediaPermission,
    isLocalSpeaking: effectiveSelfSocketId ? speakingSocketIds.has(effectiveSelfSocketId) : false,
    faceServiceAvailable: faceDetection.serviceAvailable,
    faceMonitoringActive: faceDetection.isMonitoring,
    lastFaceResult: faceDetection.lastResult,
    lastAttentionResult: faceDetection.lastAttentionResult,
    chatMessages,
    raisedHandQueue,
    activeReactions,
    pollResponseTimestampsMs: pollsQa.selfPollResponseTimestampsMs,
  });

  const hostEngagementDashboard = useHostEngagementDashboard({
    enabled: role === 'host' && hasEnteredRoom && showHostEngagementDashboard,
    role,
    token,
    meetingCode: meeting.meetingCode,
    socket,
    roomStatus,
  });

  // Phase 4.4–4.5 & Phase 5: Probe chat, spoken moderation, and Whisper transcription readiness
  const [moderationAvailability, setModerationAvailability] = useState<{
    chat: boolean | null;
    speech: boolean | null;
    whisperOnly: boolean | null;
    speechEngine: string | null;
  }>({ chat: null, speech: null, whisperOnly: null, speechEngine: null });

  const [transcriptionConsent, setTranscriptionConsent] =
    useState<TranscriptionConsentDecision>('pending');
  const [summaryRecord, setSummaryRecord] = useState<MeetingSummaryRecord | null>(null);
  const [isLoadingSummary, setIsLoadingSummary] = useState(false);
  const [isGeneratingSummary, setIsGeneratingSummary] = useState(false);
  const [isTranscribingSegment, setIsTranscribingSegment] = useState(false);
  const [isSavingTranscriptionSetting, setIsSavingTranscriptionSetting] = useState(false);
  const [transcriptionError, setTranscriptionError] = useState<string | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [togglingActionItemId, setTogglingActionItemId] = useState<string | null>(null);
  const transcribeQueueRef = useRef<Promise<void>>(Promise.resolve());

  const voiceModerationOptIn = user?.privacyConsent?.voiceModerationOptIn !== false;
  const meetingToxicityEnabled = meetingRecord.settings.enableToxicityDetection !== false;
  const meetingChatToxicityEnabled = meetingRecord.settings.enableChatToxicity !== false;
  const meetingSpokenToxicityEnabled = meetingRecord.settings.enableSpokenToxicity !== false;
  const meetingTranscriptionEnabled = Boolean(meetingRecord.settings.enableMeetingTranscription);
  const retainMeetingTranscript = meetingRecord.settings.retainMeetingTranscript !== false;

  useEngagementSignalPublisher({
    socket,
    meetingCode: meeting.meetingCode,
    roomStatus,
    meetingAiEnabled: meetingRecord.settings.enableAttentionAnalytics !== false,
    userConsentOptIn: liveAttentionOptIn,
    videoEnabled,
    audioEnabled,
    isLocalSpeaking: effectiveSelfSocketId ? speakingSocketIds.has(effectiveSelfSocketId) : false,
    faceMonitoringActive: faceDetection.isMonitoring,
    faceServiceAvailable: faceDetection.serviceAvailable,
    lastFaceResult: faceDetection.lastResult,
    lastAttentionResult: faceDetection.lastAttentionResult,
    speechServiceAvailable: moderationAvailability.whisperOnly ?? moderationAvailability.speech,
    speechAnalysisEnabled:
      (voiceModerationOptIn && meetingToxicityEnabled && meetingSpokenToxicityEnabled) ||
      (meetingTranscriptionEnabled && transcriptionConsent === 'accepted'),
  });

  const refreshModerationAvailability = useCallback(
    async (signal?: AbortSignal): Promise<{ ready: boolean; status: string }> => {
      if (!token) return { ready: false, status: 'offline' };
      try {
        const res = await fetchAiStatus(token, signal);
        if (signal?.aborted) return { ready: false, status: 'aborted' };
        const chatReady = Boolean(res.toxicity?.ready);
        const whisperReady = Boolean(res.speech?.ready);
        const speechReady = Boolean(res.toxicity?.ready && res.speech?.ready);
        setModerationAvailability({
          chat: chatReady,
          speech: speechReady,
          whisperOnly: whisperReady,
          speechEngine: res.speech?.modelName ?? null,
        });
        return { ready: speechReady, status: res.status };
      } catch {
        if (signal?.aborted) return { ready: false, status: 'aborted' };
        setModerationAvailability({
          chat: false,
          speech: false,
          whisperOnly: false,
          speechEngine: null,
        });
        return { ready: false, status: 'offline' };
      }
    },
    [token],
  );

  const refreshMeetingSummary = useCallback(
    async (signal?: AbortSignal) => {
      if (!token) return;
      setIsLoadingSummary(true);
      setSummaryError(null);
      try {
        const res = await fetchMeetingSummary(meeting.meetingCode, token, signal);
        if (!signal?.aborted) {
          setSummaryRecord(res.summary);
        }
      } catch (err) {
        if (!signal?.aborted) {
          setSummaryError(err instanceof Error ? err.message : 'Unable to load meeting summary.');
        }
      } finally {
        if (!signal?.aborted) {
          setIsLoadingSummary(false);
        }
      }
    },
    [meeting.meetingCode, token],
  );

  useEffect(() => {
    setTranscriptionConsent('pending');
    setSummaryRecord(null);
    setTranscriptionError(null);
    setSummaryError(null);
    setShowHostEngagementDashboard(false);
    setShowHostAttendanceDashboard(false);
  }, [meeting.meetingCode, lobbyAccess.verifiedAt]);

  // Phase 5: Immediately reflect host meeting-AI toggle & user consent revocation live
  useEffect(() => {
    if (!socket) return;

    const handleEngagementPolicyUpdated = (payload: {
      meetingCode?: string;
      enableAttentionAnalytics?: boolean;
    }) => {
      if (payload?.meetingCode?.toLowerCase() !== meeting.meetingCode.toLowerCase()) return;
      if (typeof payload.enableAttentionAnalytics === 'boolean') {
        const nextEnabled = payload.enableAttentionAnalytics;
        setMeetingRecord((prev) => ({
          ...prev,
          settings: {
            ...prev.settings,
            enableAttentionAnalytics: nextEnabled,
          },
        }));
      }
    };

    const handleConsentUpdated = (payload: { attentionAnalyticsOptIn?: boolean }) => {
      if (typeof payload?.attentionAnalyticsOptIn === 'boolean') {
        setLiveAttentionOptIn(payload.attentionAnalyticsOptIn);
      }
    };

    socket.on('engagement:policy-updated', handleEngagementPolicyUpdated);
    socket.on('engagement:consent-updated', handleConsentUpdated);
    return () => {
      socket.off('engagement:policy-updated', handleEngagementPolicyUpdated);
      socket.off('engagement:consent-updated', handleConsentUpdated);
    };
  }, [socket, meeting.meetingCode]);

  useEffect(() => {
    if (!hasEnteredRoom || !token || isBlockedState) return;
    const controller = new AbortController();
    void refreshMeetingSummary(controller.signal);
    return () => controller.abort();
  }, [hasEnteredRoom, isBlockedState, refreshMeetingSummary, token]);

  useEffect(() => {
    if (isBlockedState || !meetingTranscriptionEnabled) {
      setIsTranscribingSegment(false);
    }
  }, [isBlockedState, meetingTranscriptionEnabled]);

  useEffect(() => {
    if (!socket) return;

    const handlePolicyUpdated = (payload: {
      meetingCode?: string;
      enableMeetingTranscription?: boolean;
      retainMeetingTranscript?: boolean;
      updatedBy?: string;
    }) => {
      if (payload?.meetingCode?.toLowerCase() !== meeting.meetingCode.toLowerCase()) return;
      const enabled = Boolean(payload.enableMeetingTranscription);
      const retain = payload.retainMeetingTranscript !== false;
      setMeetingRecord((prev) => ({
        ...prev,
        settings: {
          ...prev.settings,
          enableMeetingTranscription: enabled,
          retainMeetingTranscript: retain,
        },
      }));
      if (!enabled) {
        setTranscriptionConsent('pending');
        setTranscriptionError(null);
      }
      setSummaryRecord((prev) =>
        prev
          ? {
              ...prev,
              enableMeetingTranscription: enabled,
              retainMeetingTranscript: retain,
              transcriptSegments: retain ? prev.transcriptSegments : prev.transcriptSegments,
            }
          : prev,
      );
      if (payload.updatedBy && payload.updatedBy !== lobbyAccess.verifiedUsername) {
        setHostFeedback({
          tone: 'info',
          message: enabled
            ? 'The host enabled live meeting transcription. Review consent to participate.'
            : 'The host stopped live meeting transcription.',
        });
      }
    };

    const handleSegmentRecorded = (payload: {
      meetingCode?: string;
      retainTranscript?: boolean;
      transcriptSegmentCount?: number;
      segment?: TranscriptSegmentRecord;
    }) => {
      if (payload?.meetingCode?.toLowerCase() !== meeting.meetingCode.toLowerCase()) return;
      const seg = payload.segment;
      if (!seg) return;
      setSummaryRecord((prev) => {
        if (!prev) return prev;
        const already = prev.transcriptSegments.some((s) => s.segmentId === seg.segmentId);
        const nextSegments = already ? prev.transcriptSegments : [...prev.transcriptSegments, seg];
        return {
          ...prev,
          transcriptSegmentCount:
            typeof payload.transcriptSegmentCount === 'number'
              ? payload.transcriptSegmentCount
              : nextSegments.length,
          transcriptSegments: nextSegments.slice(-250),
          lastTranscriptAt: seg.timestampIso,
        };
      });
    };

    const handleTranscriptionEnded = (payload: { meetingCode?: string }) => {
      if (payload?.meetingCode?.toLowerCase() !== meeting.meetingCode.toLowerCase()) return;
      setTranscriptionConsent('pending');
      setMeetingRecord((prev) => ({
        ...prev,
        settings: { ...prev.settings, enableMeetingTranscription: false },
      }));
    };

    const handleSummaryUpdated = (payload: {
      meetingCode?: string;
      summary?: MeetingSummaryRecord;
    }) => {
      if (payload?.meetingCode?.toLowerCase() !== meeting.meetingCode.toLowerCase()) return;
      if (payload.summary) {
        setSummaryRecord(payload.summary);
      }
    };

    socket.on('transcription:policy-updated', handlePolicyUpdated);
    socket.on('transcription:segment-recorded', handleSegmentRecorded);
    socket.on('transcription:ended', handleTranscriptionEnded);
    socket.on('summary:updated', handleSummaryUpdated);

    return () => {
      socket.off('transcription:policy-updated', handlePolicyUpdated);
      socket.off('transcription:segment-recorded', handleSegmentRecorded);
      socket.off('transcription:ended', handleTranscriptionEnded);
      socket.off('summary:updated', handleSummaryUpdated);
    };
  }, [lobbyAccess.verifiedUsername, meeting.meetingCode, socket]);

  const handleTranscriptionAudioSegment = useCallback(
    (payload: {
      audioBase64: string;
      segmentId: string;
      sampleRate: number;
      languageHint?: 'en' | 'te';
    }) => {
      if (!token) return;
      transcribeQueueRef.current = transcribeQueueRef.current
        .then(async () => {
          setIsTranscribingSegment(true);
          try {
            let outcome = await transcribeMeetingSegment(
              meeting.meetingCode,
              {
                audioBase64: payload.audioBase64,
                sampleRate: payload.sampleRate,
                segmentId: payload.segmentId,
                consentGranted: true,
                ...(payload.languageHint ? { languageHint: payload.languageHint } : {}),
              },
              token,
            );
            for (
              let retry = 0;
              retry < 2 && !outcome.ok && outcome.error.code === 'speech_busy';
              retry += 1
            ) {
              await new Promise((resolve) => window.setTimeout(resolve, 900 + retry * 600));
              outcome = await transcribeMeetingSegment(
                meeting.meetingCode,
                {
                  audioBase64: payload.audioBase64,
                  sampleRate: payload.sampleRate,
                  segmentId: payload.segmentId,
                  consentGranted: true,
                  ...(payload.languageHint ? { languageHint: payload.languageHint } : {}),
                },
                token,
              );
            }
            if (!outcome.ok) {
              if (
                outcome.error.code === 'transcription_unavailable' ||
                outcome.error.code === 'speech_unavailable'
              ) {
                setModerationAvailability((prev) => ({ ...prev, whisperOnly: false }));
              }
              setTranscriptionError(outcome.error.message);
            } else {
              setTranscriptionError(null);
              const recordedSeg = outcome.data.segment;
              if (outcome.data.recorded && recordedSeg) {
                setSummaryRecord((prev) => {
                  if (!prev) return prev;
                  const exists = prev.transcriptSegments.some(
                    (s) => s.segmentId === recordedSeg.segmentId,
                  );
                  if (exists) return prev;
                  return {
                    ...prev,
                    transcriptSegmentCount:
                      typeof outcome.data.transcriptSegmentCount === 'number'
                        ? outcome.data.transcriptSegmentCount
                        : prev.transcriptSegmentCount + 1,
                    transcriptSegments: [...prev.transcriptSegments, recordedSeg].slice(-250),
                    lastTranscriptAt: recordedSeg.timestampIso,
                  };
                });
              }
            }
          } catch (err) {
            setTranscriptionError(
              err instanceof Error ? err.message : 'Unable to transcribe audio segment.',
            );
          } finally {
            setIsTranscribingSegment(false);
          }
        })
        .catch(() => {
          setIsTranscribingSegment(false);
        });
    },
    [meeting.meetingCode, token],
  );

  useEffect(() => {
    if (!hasEnteredRoom || !token || isBlockedState) return;
    const controller = new AbortController();
    let retryTimer: number | null = null;
    let attempts = 0;
    const MAX_ATTEMPTS = 10;

    const probe = async () => {
      attempts += 1;
      const result = await refreshModerationAvailability(controller.signal);
      if (controller.signal.aborted) return;
      if (!result.ready && attempts < MAX_ATTEMPTS) {
        const delayMs = result.status === 'starting' ? 2500 : 4000;
        retryTimer = window.setTimeout(() => {
          void probe();
        }, delayMs);
      }
    };

    void probe();
    return () => {
      controller.abort();
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
      }
    };
  }, [hasEnteredRoom, token, isBlockedState, refreshModerationAvailability]);

  const moderationState = useModerationState({
    socket,
    token,
    meetingCode: meeting.meetingCode,
    role,
    hasEnteredRoom,
    onMeetingUpdated: setMeetingRecord,
  });

  const speechModeration = useSpeechModeration({
    token,
    meetingCode: meeting.meetingCode,
    localStream,
    audioEnabled,
    mediaPermission,
    micStatus,
    roomStatus,
    meetingToxicityEnabled: moderationState.enableToxicityDetection && meetingToxicityEnabled,
    meetingSpokenToxicityEnabled:
      moderationState.enableSpokenToxicity && meetingSpokenToxicityEnabled,
    userConsentOptIn: voiceModerationOptIn,
    serviceAvailable: moderationAvailability.speech,
    speechTranscribeAvailable: moderationAvailability.whisperOnly,
    transcriptionCaptureEnabled:
      !isBlockedState && meetingTranscriptionEnabled && transcriptionConsent === 'accepted',
    onTranscriptionAudioSegment: handleTranscriptionAudioSegment,
    latestSpeechSocketAction: moderationState.latestSpeechSocketAction,
    isParticipantRemoved: roomStatus === 'revoked',
    onRemovedByModeration: (info) => {
      markRevokedByModeration(info.reason);
      if (token) {
        void fetchRemovalStatus(meeting.meetingCode, token)
          .then((res) => {
            setRemovalStatus(res.removalStatus);
          })
          .catch(() => {
            // Inline fallback rendered by MeetingRemovalScreen
          });
      }
    },
  });

  const handleAcceptTranscriptionConsent = useCallback(() => {
    setTranscriptionConsent('accepted');
    setTranscriptionError(null);
    speechModeration.unlockAudioContextFromGesture();
  }, [speechModeration]);

  const handleDeclineTranscriptionConsent = useCallback(() => {
    setTranscriptionConsent('declined');
    setTranscriptionError(null);
  }, []);

  const handleRevokeTranscriptionConsent = useCallback(() => {
    setTranscriptionConsent('declined');
  }, []);

  const handleHostToggleTranscription = useCallback(
    async (enabled: boolean) => {
      if (!token) return;
      setIsSavingTranscriptionSetting(true);
      setSummaryError(null);
      try {
        const res = await updateMeetingSettings(
          meeting.meetingCode,
          { settings: { enableMeetingTranscription: enabled } },
          token,
        );
        setMeetingRecord(res.meeting);
        if (!enabled) {
          setTranscriptionConsent('pending');
        }
      } catch (err) {
        setSummaryError(
          err instanceof Error ? err.message : 'Failed to update transcription setting.',
        );
      } finally {
        setIsSavingTranscriptionSetting(false);
      }
    },
    [meeting.meetingCode, token],
  );

  const handleHostToggleRetention = useCallback(
    async (retain: boolean) => {
      if (!token) return;
      setIsSavingTranscriptionSetting(true);
      setSummaryError(null);
      try {
        const res = await updateMeetingSettings(
          meeting.meetingCode,
          { settings: { retainMeetingTranscript: retain } },
          token,
        );
        setMeetingRecord(res.meeting);
        void refreshMeetingSummary();
      } catch (err) {
        setSummaryError(
          err instanceof Error ? err.message : 'Failed to update retention setting.',
        );
      } finally {
        setIsSavingTranscriptionSetting(false);
      }
    },
    [meeting.meetingCode, refreshMeetingSummary, token],
  );

  const handleGenerateMeetingSummary = useCallback(async () => {
    if (!token) return;
    setIsGeneratingSummary(true);
    setSummaryError(null);
    try {
      const res = await generateMeetingSummary(meeting.meetingCode, token);
      setSummaryRecord(res.summary);
    } catch (err) {
      if (err instanceof SummaryApiError && err.summary) {
        setSummaryRecord(err.summary);
      }
      setSummaryError(
        err instanceof Error ? err.message : 'Failed to generate meeting summary.',
      );
    } finally {
      setIsGeneratingSummary(false);
    }
  }, [meeting.meetingCode, token]);

  const handleToggleSummaryActionItem = useCallback(
    async (itemId: string, nextStatus: 'pending' | 'completed') => {
      if (!token) return;
      setTogglingActionItemId(itemId);
      setSummaryError(null);
      try {
        const res = await updateSummaryActionItem(meeting.meetingCode, itemId, nextStatus, token);
        setSummaryRecord(res.summary);
      } catch (err) {
        setSummaryError(err instanceof Error ? err.message : 'Failed to update action item.');
      } finally {
        setTogglingActionItemId(null);
      }
    },
    [meeting.meetingCode, token],
  );

  const [removalStatus, setRemovalStatus] = useState<ParticipantRemovalStatus | null>(null);

  useEffect(() => {
    setRemovalStatus(null);
  }, [lobbyAccess.verifiedAt]);

  useEffect(() => {
    if (!socket) return;
    const handleModerationRemoved = (payload: {
      meetingCode?: string;
      reason?: string;
      removalStatus?: ParticipantRemovalStatus;
    }) => {
      if (payload?.meetingCode?.toLowerCase() !== meeting.meetingCode.toLowerCase()) return;
      if (payload.removalStatus) {
        setRemovalStatus(payload.removalStatus);
      }
      markRevokedByModeration(payload.reason || payload.removalStatus?.removalReason);
    };
    socket.on('moderation:removed', handleModerationRemoved);
    return () => {
      socket.off('moderation:removed', handleModerationRemoved);
    };
  }, [markRevokedByModeration, meeting.meetingCode, socket]);

  useEffect(() => {
    if (roomStatus !== 'revoked' || !token) return;
    if (removalStatus && removalStatus.meetingCode === meeting.meetingCode.toLowerCase()) return;
    const controller = new AbortController();
    fetchRemovalStatus(meeting.meetingCode, token, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setRemovalStatus(res.removalStatus);
        }
      })
      .catch(() => {
        // Fallback object is constructed inline when rendering MeetingRemovalScreen
      });
    return () => controller.abort();
  }, [meeting.meetingCode, removalStatus, roomStatus, token]);

  useEffect(() => {
    if (isBlockedState) {
      setActiveSidePanel(null);
      setIsReactionsOpen(false);
      setIsMoreOpen(false);
      setShowMeetingInfo(false);
      setShowEndMeetingModal(false);
      setParticipantToRemove(null);
      setIsEndingMeeting(false);
      setIsRemovingParticipant(false);
      setHostFeedback(null);
    }
  }, [isBlockedState]);

  useEffect(() => {
    if (!showEndMeetingModal && !participantToRemove && !showMediaDiagnostics) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (participantToRemove && !isRemovingParticipant) {
        setParticipantToRemove(null);
      } else if (showEndMeetingModal && !isEndingMeeting) {
        setShowEndMeetingModal(false);
      } else if (showMediaDiagnostics) {
        setShowMediaDiagnostics(false);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [
    showEndMeetingModal,
    participantToRemove,
    showMediaDiagnostics,
    isRemovingParticipant,
    isEndingMeeting,
  ]);

  const handleToggleLockMeeting = useCallback(async () => {
    setIsLockingMeeting(true);
    try {
      const nextLocked = !isMeetingLocked;
      await hostLockMeeting(nextLocked);
      setMeetingRecord((prev) => ({ ...prev, isLocked: nextLocked }));
      setHostFeedback({
        tone: 'info',
        message: nextLocked
          ? 'Meeting locked. New participants cannot join while locked.'
          : 'Meeting unlocked. Invited participants can join again.',
      });
    } catch (err) {
      setHostFeedback({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Failed to update meeting lock.',
      });
    } finally {
      setIsLockingMeeting(false);
    }
  }, [hostLockMeeting, isMeetingLocked]);

  const handleHostRequestMute = useCallback(
    async (participant: { socketId: string; username: string; displayName: string }) => {
      try {
        const result = await hostRequestMute(participant.socketId);
        setHostFeedback({
          tone: 'info',
          message: result.alreadyMuted
            ? `@${participant.username} is already muted.`
            : `Mute request sent to @${participant.username}.`,
        });
      } catch (err) {
        setHostFeedback({
          tone: 'error',
          message: err instanceof Error ? err.message : 'Failed to send mute request.',
        });
      }
    },
    [hostRequestMute],
  );

  const handleConfirmRemoveParticipant = useCallback(async () => {
    if (!participantToRemove) return;
    const target = participantToRemove;
    setIsRemovingParticipant(true);
    try {
      await hostRemoveParticipant(target.username);
      setMeetingRecord((prev) => {
        const exists = prev.invitedParticipants.some((p) => p.username === target.username);
        const invitedParticipants = exists
          ? prev.invitedParticipants.map((p) =>
              p.username === target.username ? { ...p, inviteStatus: 'revoked' as const } : p,
            )
          : [
              ...prev.invitedParticipants,
              {
                username: target.username,
                inviteStatus: 'revoked' as const,
                invitedAt: new Date().toISOString(),
                joinedAt: null,
              },
            ];
        return { ...prev, invitedParticipants };
      });
      setParticipantToRemove(null);
      setHostFeedback({
        tone: 'info',
        message: `Removed @${target.username} from the meeting. Re-invite them to allow rejoining.`,
      });
    } catch (err) {
      setHostFeedback({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Failed to remove participant.',
      });
    } finally {
      setIsRemovingParticipant(false);
    }
  }, [hostRemoveParticipant, participantToRemove]);

  const handleReinviteParticipant = useCallback(
    async (username: string) => {
      if (!token) return;
      setReinvitingUsername(username);
      try {
        const res = await inviteUserToMeeting(meeting.meetingCode, username, token);
        setMeetingRecord(res.meeting);
        setHostFeedback({
          tone: 'info',
          message: `Re-invited @${username}. They are now authorized to rejoin.`,
        });
      } catch (err) {
        setHostFeedback({
          tone: 'error',
          message: err instanceof Error ? err.message : 'Failed to re-invite participant.',
        });
      } finally {
        setReinvitingUsername(null);
      }
    },
    [meeting.meetingCode, token],
  );

  const handleConfirmEndMeeting = useCallback(async () => {
    setIsEndingMeeting(true);
    try {
      await hostEndMeeting();
      setShowEndMeetingModal(false);
    } catch (err) {
      setHostFeedback({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Failed to end meeting.',
      });
      setShowEndMeetingModal(false);
    } finally {
      setIsEndingMeeting(false);
    }
  }, [hostEndMeeting]);

  const selfParticipant = participants.find((p) => p.socketId === selfSocketId);
  const resolvedLocalName =
    selfParticipant?.displayName ||
    user?.displayName ||
    displayName ||
    `@${lobbyAccess.verifiedUsername}`;

  const remoteParticipants = participants.filter((p) => p.socketId !== selfSocketId);
  const remoteSharer = remoteParticipants.find((p) => {
    const peer = peerMap.get(p.socketId);
    return Boolean(peer?.screenShareEnabled ?? p.screenShareEnabled);
  });
  const isPresentationActive = isScreenSharing || Boolean(remoteSharer);
  const anotherUserSharing = !isScreenSharing && Boolean(remoteSharer);
  const remoteSharerPeer = remoteSharer ? peerMap.get(remoteSharer.socketId) : undefined;
  const totalTiles = 1 + remoteParticipants.length;

  const hasLivePreviewVideo = Boolean(
    localStream && localStream.getVideoTracks().some((t) => t.readyState === 'live'),
  );
  const showPreviewVideo = videoEnabled && hasLivePreviewVideo;

  const hasMediaWarning = Boolean(
    !isBlockedState &&
      (mediaError ||
        isIframeBlocked ||
        (cameraStatus !== 'ready' && cameraStatus !== 'idle') ||
        (micStatus !== 'ready' && micStatus !== 'idle')),
  );

  const directMeetingUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}/?meeting=${encodeURIComponent(meeting.meetingCode)}`
      : '';

  const activeInvitedCount = meetingRecord.invitedParticipants.filter(
    (p) => p.inviteStatus !== 'revoked',
  ).length;

  const gridClassName =
    totalTiles === 1
      ? 'w-full max-w-[min(860px,calc((100dvh-11.5rem)*16/9))] mx-auto'
      : totalTiles === 2
        ? 'grid grid-cols-1 md:grid-cols-2 gap-3 w-full max-w-[1260px] mx-auto items-center'
        : totalTiles <= 4
          ? 'grid grid-cols-1 sm:grid-cols-2 gap-3 w-full lg:h-full max-w-[1260px] mx-auto'
          : totalTiles <= 6
            ? 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 w-full lg:h-full mx-auto'
            : 'grid grid-cols-2 lg:grid-cols-3 gap-2.5 w-full mx-auto';

  const useFillHeight = !isPresentationActive && totalTiles >= 3 && totalTiles <= 6;

  // Shared Media Diagnostics & Device Switcher Modal
  const diagnosticsModal = showMediaDiagnostics && (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="media-diagnostics-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-[#0F172A]/35 backdrop-blur-xs"
    >
      <div className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl w-full max-w-4xl max-h-[88dvh] flex flex-col shadow-2xl overflow-hidden">
        <div className="px-4 sm:px-5 py-3.5 border-b border-[#E2E8F0] bg-[#FFFFFF] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Settings className="w-4 h-4 text-[#0284C7] shrink-0" />
            <h3
              id="media-diagnostics-modal-title"
              className="font-display text-sm sm:text-base font-bold text-[#0F172A] truncate"
            >
              Audio, Video &amp; Media Diagnostics
            </h3>
          </div>
          <button
            type="button"
            onClick={() => setShowMediaDiagnostics(false)}
            aria-label="Close media diagnostics"
            className="inline-flex items-center justify-center w-8 h-8 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[#334155] hover:text-[#0F172A] cursor-pointer transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto synora-scroll p-4 sm:p-5 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3.5 rounded-xl bg-[#FFFFFF] border border-[#E2E8F0]">
            <label className="space-y-1 text-xs">
              <span className="font-semibold text-[#0F172A] flex items-center gap-1.5">
                <Mic className="w-3.5 h-3.5 text-[#0284C7]" />
                Microphone
              </span>
              <select
                aria-label="Select microphone"
                value={selectedAudioDeviceId}
                onChange={(e) => void selectAudioDevice(e.target.value)}
                disabled={audioInputs.length === 0}
                className="w-full rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] px-2.5 py-2 text-xs text-[#0F172A] focus:outline-none focus:border-[#0284C7] disabled:opacity-60"
              >
                {audioInputs.length === 0 ? (
                  <option value="">No Microphone Detected</option>
                ) : (
                  audioInputs.map((device, idx) => (
                    <option key={`${device.deviceId || 'empty'}-${idx}`} value={device.deviceId}>
                      {device.label || `Microphone ${idx + 1}`}
                    </option>
                  ))
                )}
              </select>
            </label>

            <label className="space-y-1 text-xs">
              <span className="font-semibold text-[#0F172A] flex items-center gap-1.5">
                <Camera className="w-3.5 h-3.5 text-[#0284C7]" />
                Camera
              </span>
              <select
                aria-label="Select camera"
                value={selectedVideoDeviceId}
                onChange={(e) => void selectVideoDevice(e.target.value)}
                disabled={videoInputs.length === 0}
                className="w-full rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] px-2.5 py-2 text-xs text-[#0F172A] focus:outline-none focus:border-[#0284C7] disabled:opacity-60"
              >
                {videoInputs.length === 0 ? (
                  <option value="">No Camera Detected</option>
                ) : (
                  videoInputs.map((device, idx) => (
                    <option key={`${device.deviceId || 'empty'}-${idx}`} value={device.deviceId}>
                      {device.label || `Camera ${idx + 1}`}
                    </option>
                  ))
                )}
              </select>
            </label>
          </div>

          <MediaDiagnosticsPanel
            meetingCode={meeting.meetingCode}
            audioEnabled={audioEnabled}
            videoEnabled={videoEnabled}
            cameraStatus={cameraStatus}
            micStatus={micStatus}
            lastCameraErrorDetail={lastCameraErrorDetail}
            lastMicErrorDetail={lastMicErrorDetail}
            localAudioTrackInfo={localAudioTrackInfo}
            localVideoTrackInfo={localVideoTrackInfo}
            audioInputs={audioInputs}
            videoInputs={videoInputs}
            onRefreshDevices={retryMediaAccess}
            peerSnapshots={peerSnapshots}
            totalAudioSendersCount={totalAudioSendersCount}
            totalRemoteAudioTracksCount={totalRemoteAudioTracksCount}
          />
        </div>
      </div>
    </div>
  );

  // =========================================================================
  // STAGE 1: PRE-MEETING LOBBY (Hair-check screen before entering live room)
  // =========================================================================
  if (!hasEnteredRoom) {
    return (
      <div
        data-pre-meeting-lobby
        className="min-h-dvh w-full bg-gradient-to-b from-[#FFFFFF] via-[#F0F9FF] to-[#E0F2FE] text-[#0F172A] flex flex-col"
      >
        {/* Minimal Top Navigation */}
        <header className="h-16 bg-[#FFFFFF]/95 backdrop-blur-xs border-b border-[#E2E8F0] px-4 sm:px-6 flex items-center justify-between gap-4 shrink-0">
          <button
            type="button"
            onClick={() => handleLeave('dashboard')}
            className="inline-flex items-center cursor-pointer rounded-lg focus-visible:outline-2"
            aria-label="Return to SYNORA Dashboard"
          >
            <SynoraLogo size="sm" />
          </button>

          <nav aria-label="Workspace shortcuts" className="hidden md:flex items-center gap-1">
            {(
              [
                { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
                { id: 'meetings', label: 'Meetings', icon: Calendar },
                { id: 'invitations', label: 'Invitations', icon: Mail },
              ] as const
            ).map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleLeave(item.id)}
                  className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-medium text-[#334155] hover:text-[#0F172A] hover:bg-[#F0F9FF] transition-colors cursor-pointer"
                >
                  <Icon className="w-3.5 h-3.5 text-[#0284C7]" />
                  <span>{item.label}</span>
                  {item.id === 'invitations' && pendingInvitesCount > 0 && (
                    <span className="inline-flex items-center justify-center min-w-[18px] h-4 px-1 rounded-full bg-[#0284C7] text-white text-[10px] font-mono font-semibold tabular-nums">
                      {pendingInvitesCount}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          <div className="flex items-center gap-2.5 shrink-0">
            <div className="flex items-center gap-2">
              <span className="w-8 h-8 rounded-full bg-gradient-to-br from-[#0284C7] to-[#0F172A] text-white text-xs font-display font-bold flex items-center justify-center shadow-xs">
                {getInitials(resolvedLocalName)}
              </span>
              <span className="hidden sm:inline text-xs font-medium text-[#0F172A] max-w-[140px] truncate">
                {resolvedLocalName}
              </span>
            </div>
            {onLogout && (
              <button
                type="button"
                onClick={() => {
                  leaveMeeting();
                  onLogout();
                }}
                aria-label="Sign out"
                title="Sign out"
                className="inline-flex items-center justify-center w-8 h-8 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[#334155] hover:text-[#0F172A] cursor-pointer transition-colors"
              >
                <LogOut className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </header>

        {/* Lobby Main Content */}
        <main className="flex-1 max-w-[1160px] w-full mx-auto px-4 sm:px-6 py-4 sm:py-5 flex flex-col justify-center">
          <div>
            <button
              type="button"
              onClick={() => handleLeave('dashboard')}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-[#334155] hover:text-[#0F172A] transition-colors cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Back to Dashboard</span>
            </button>

            <div className="mt-3 flex items-center gap-2.5">
              <span className="inline-flex items-center justify-center w-9 h-9 rounded-xl bg-[#F0F9FF] border border-[#38BDF8]/55 text-[#0284C7] shrink-0">
                <Video className="w-5 h-5" />
              </span>
              <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-[#0F172A]">
                Meeting Lobby
              </h1>
            </div>
            <p className="mt-1.5 text-sm text-[#334155]">
              Configure your audio and video before joining the meeting.
            </p>
          </div>

          {hasMediaWarning && (
            <div className="mt-5 px-4 py-3 rounded-xl bg-amber-50 border border-amber-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-950">
              <div className="flex items-start gap-2.5 min-w-0">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <div className="font-semibold">
                    {isIframeBlocked
                      ? 'Camera or microphone access is restricted inside this embedded preview.'
                      : `${cameraStatusLabel} · ${micStatusLabel}`}
                  </div>
                  {(cameraError || micError || mediaError) && (
                    <p className="mt-0.5 text-amber-800 line-clamp-2">
                      {cameraError || micError || mediaError}
                    </p>
                  )}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void retryMediaAccess()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#FFFFFF] border border-amber-300 hover:bg-amber-100 font-medium cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Retry Devices</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowMediaDiagnostics(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#FFFFFF] border border-amber-300 hover:bg-amber-100 font-medium cursor-pointer"
                >
                  <Terminal className="w-3.5 h-3.5 text-[#0284C7]" />
                  <span>Diagnostics</span>
                </button>
                {isIframeBlocked && directMeetingUrl && (
                  <a
                    href={directMeetingUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0F172A] text-white font-medium hover:bg-[#1E293B]"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>Open Direct Tab</span>
                  </a>
                )}
              </div>
            </div>
          )}

          {/* 2-Column Lobby Grid */}
          <div className="mt-4 grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
            {/* Left: Camera Preview */}
            <div className="lg:col-span-7">
              <div className="relative aspect-video w-full rounded-2xl overflow-hidden bg-[#0F172A] border border-[#E2E8F0] shadow-[0_14px_34px_rgba(15,23,42,0.09)]">
                <video
                  ref={previewVideoRef}
                  autoPlay
                  playsInline
                  muted
                  className={`w-full h-full object-cover -scale-x-100 transition-opacity duration-200 ${
                    showPreviewVideo ? 'opacity-100' : 'opacity-0'
                  }`}
                />

                {!showPreviewVideo && (
                  <div className="absolute inset-0 flex flex-col items-center justify-center bg-gradient-to-b from-[#1E293B] via-[#0F172A] to-[#0F172A] pb-10">
                    <div className="w-20 h-20 rounded-full bg-gradient-to-br from-[#0284C7] to-[#0F172A] border border-[#38BDF8]/55 text-white font-display text-2xl font-bold flex items-center justify-center shadow-md">
                      {getInitials(resolvedLocalName)}
                    </div>
                    <p className="mt-3 text-sm font-medium text-white">{resolvedLocalName}</p>
                    <p className="mt-0.5 text-xs text-[#E0F2FE] inline-flex items-center gap-1.5">
                      <VideoOff className="w-3.5 h-3.5" />
                      <span>Camera is off</span>
                    </p>
                  </div>
                )}

                {/* Top-left chip */}
                <div className="absolute top-3.5 left-3.5 z-10 inline-flex items-center gap-1.5 rounded-lg bg-[#0F172A]/75 backdrop-blur-xs border border-[#38BDF8]/35 px-3 py-1.5 text-xs font-medium text-[#E0F2FE]">
                  {showPreviewVideo ? (
                    <Video className="w-3.5 h-3.5 text-[#38BDF8]" />
                  ) : (
                    <VideoOff className="w-3.5 h-3.5 text-[#E0F2FE]" />
                  )}
                  <span>{showPreviewVideo ? 'Camera Preview' : 'Camera Off'}</span>
                </div>

                {/* Top-right diagnostics settings gear */}
                <button
                  type="button"
                  onClick={() => setShowMediaDiagnostics(true)}
                  aria-label="Open media diagnostics"
                  title="Audio, video & media diagnostics"
                  className="absolute top-3.5 right-3.5 z-10 inline-flex items-center justify-center w-9 h-9 rounded-xl bg-[#0F172A]/75 hover:bg-[#0F172A]/90 backdrop-blur-xs border border-white/15 text-white transition-colors cursor-pointer"
                >
                  <Settings className="w-4 h-4" />
                </button>

                {/* Bottom translucent preview controls bar */}
                <div className="absolute inset-x-0 bottom-0 z-10 bg-[#0F172A]/72 backdrop-blur-xs border-t border-white/10 px-4 py-3 flex items-center justify-between gap-3">
                  <div className="w-12 hidden sm:block" aria-hidden="true" />

                  <div className="flex items-center gap-2.5 mx-auto sm:mx-0">
                    <button
                      type="button"
                      onClick={() => void toggleAudio()}
                      aria-pressed={audioEnabled}
                      aria-label={
                        audioEnabled
                          ? 'Mute microphone'
                          : micStatus === 'permission_required'
                            ? 'Allow microphone'
                            : 'Unmute microphone'
                      }
                      className={`inline-flex items-center justify-center gap-1.5 h-10 px-4 rounded-xl border text-xs font-medium transition-colors cursor-pointer ${
                        audioEnabled
                          ? 'bg-white/12 border-white/20 text-white hover:bg-white/20'
                          : micStatus === 'permission_required'
                            ? 'bg-amber-500 border-amber-400 text-white hover:bg-amber-600'
                            : 'bg-rose-600 border-rose-500 text-white hover:bg-rose-700'
                      }`}
                    >
                      {audioEnabled ? (
                        <Mic className="w-4 h-4" />
                      ) : (
                        <MicOff className="w-4 h-4" />
                      )}
                      <span className="hidden sm:inline">
                        {audioEnabled ? 'Mic On' : 'Muted'}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => void toggleVideo()}
                      aria-pressed={videoEnabled}
                      aria-label={
                        videoEnabled
                          ? 'Turn camera off'
                          : cameraStatus === 'permission_required'
                            ? 'Allow camera'
                            : 'Turn camera on'
                      }
                      className={`inline-flex items-center justify-center gap-1.5 h-10 px-4 rounded-xl border text-xs font-medium transition-colors cursor-pointer ${
                        videoEnabled
                          ? 'bg-white/12 border-white/20 text-white hover:bg-white/20'
                          : cameraStatus === 'permission_required'
                            ? 'bg-amber-500 border-amber-400 text-white hover:bg-amber-600'
                            : 'bg-rose-600 border-rose-500 text-white hover:bg-rose-700'
                      }`}
                    >
                      {videoEnabled ? (
                        <Video className="w-4 h-4" />
                      ) : (
                        <VideoOff className="w-4 h-4" />
                      )}
                      <span className="hidden sm:inline">
                        {videoEnabled ? 'Cam On' : 'Cam Off'}
                      </span>
                    </button>
                  </div>

                  {/* Real 4-bar audio level meter (discrete Tailwind heights, zero inline styles) */}
                  <div
                    role="meter"
                    aria-label="Microphone input level"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(micLevel * 100)}
                    title={audioEnabled ? 'Live microphone level' : 'Microphone muted'}
                    className="w-12 h-6 flex items-end justify-end gap-1"
                  >
                    {[0.02, 0.14, 0.3, 0.48].map((threshold, idx) => (
                      <span
                        key={idx}
                        className={`w-1.5 rounded-full transition-all duration-100 ${
                          audioEnabled
                            ? `${getMeterBarHeight(micLevel, threshold)} ${
                                micLevel > threshold ? 'bg-[#38BDF8]' : 'bg-[#38BDF8]/35'
                              }`
                            : 'h-1.5 bg-white/25'
                        }`}
                      />
                    ))}
                  </div>
                </div>
              </div>
            </div>

            {/* Right: Meeting Details & Join Card */}
            <div className="lg:col-span-5 bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-4 sm:p-5 shadow-[0_14px_34px_rgba(15,23,42,0.06)] flex flex-col gap-3.5">
              <div className="flex items-start gap-3">
                <div className="w-11 h-11 rounded-xl bg-[#F0F9FF] border border-[#38BDF8]/55 text-[#0284C7] flex items-center justify-center shrink-0">
                  <Users className="w-5 h-5" />
                </div>
                <div className="min-w-0 flex-1">
                  <h2 className="font-display text-lg font-bold text-[#0F172A] leading-snug truncate">
                    {meetingRecord.title}
                  </h2>
                  <div className="mt-0.5 flex items-center gap-1.5 text-xs text-[#334155]">
                    <span>Meeting Code:</span>
                    <span className="font-mono font-semibold text-[#0F172A] uppercase">
                      {meetingRecord.meetingCode}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCopyCode()}
                      aria-label="Copy meeting code"
                      title={copiedCode ? 'Copied' : 'Copy meeting code'}
                      className="inline-flex items-center justify-center w-6 h-6 rounded-md hover:bg-[#F0F9FF] text-[#0284C7] cursor-pointer transition-colors"
                    >
                      {copiedCode ? (
                        <Check className="w-3.5 h-3.5" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                    </button>
                  </div>
                </div>
              </div>

              <dl className="divide-y divide-[#E0F2FE] text-xs border-y border-[#E0F2FE]">
                <div className="py-2.5 flex items-center justify-between gap-3">
                  <dt className="inline-flex items-center gap-2 text-[#334155] shrink-0">
                    <Calendar className="w-3.5 h-3.5 text-[#0284C7]" />
                    <span>Date &amp; Time</span>
                  </dt>
                  <dd className="font-medium text-[#0F172A] text-right">
                    {formatScheduledDate(meetingRecord.scheduledAt)}
                  </dd>
                </div>

                <div className="py-2.5 flex items-center justify-between gap-3">
                  <dt className="inline-flex items-center gap-2 text-[#334155] shrink-0">
                    <User className="w-3.5 h-3.5 text-[#0284C7]" />
                    <span>Host</span>
                  </dt>
                  <dd className="text-right">
                    {role === 'host' ? (
                      <span className="inline-flex items-center px-2.5 py-0.5 rounded-full bg-[#F0F9FF] border border-[#38BDF8]/55 text-[#0F172A] font-semibold">
                        You (Host)
                      </span>
                    ) : (
                      <span className="font-mono font-medium text-[#0F172A]">
                        @{meetingRecord.hostUsername}
                      </span>
                    )}
                  </dd>
                </div>

                <div className="py-2.5 flex items-center justify-between gap-3">
                  <dt className="inline-flex items-center gap-2 text-[#334155] shrink-0">
                    <Shield className="w-3.5 h-3.5 text-[#0284C7]" />
                    <span>Access</span>
                  </dt>
                  <dd className="font-medium text-[#0F172A] text-right inline-flex items-center gap-1.5">
                    <span>Invited users only</span>
                    {isMeetingLocked && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-amber-800 text-[10px] font-semibold">
                        <Lock className="w-2.5 h-2.5" />
                        Locked
                      </span>
                    )}
                  </dd>
                </div>

                <div className="py-2.5">
                  <div className="flex items-center justify-between gap-3">
                    <dt className="inline-flex items-center gap-2 text-[#334155] shrink-0">
                      <Users className="w-3.5 h-3.5 text-[#0284C7]" />
                      <span>Participants</span>
                    </dt>
                    <dd className="flex items-center gap-2.5">
                      <span className="font-medium text-[#0F172A] tabular-nums">
                        {activeInvitedCount} invited
                      </span>
                      <button
                        type="button"
                        onClick={() => setShowInvitePreview((prev) => !prev)}
                        aria-expanded={showInvitePreview}
                        className="text-[#0284C7] hover:text-[#0369A1] font-semibold cursor-pointer"
                      >
                        {showInvitePreview ? 'Hide' : 'View'}
                      </button>
                    </dd>
                  </div>

                  {showInvitePreview && (
                    <div className="mt-2.5 rounded-xl bg-[#FFFFFF] border border-[#E2E8F0] p-2.5 space-y-1 max-h-28 overflow-y-auto synora-scroll">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="font-mono text-[#0F172A]">
                          @{meetingRecord.hostUsername}
                        </span>
                        <span className="text-[#0284C7] font-semibold">Host</span>
                      </div>
                      {meetingRecord.invitedParticipants.length === 0 ? (
                        <div className="text-[11px] text-[#334155]">
                          No additional participants invited yet.
                        </div>
                      ) : (
                        meetingRecord.invitedParticipants.map((p) => (
                          <div
                            key={p.username}
                            className="flex items-center justify-between text-[11px]"
                          >
                            <span className="font-mono text-[#0F172A]">@{p.username}</span>
                            <span
                              className={`capitalize ${
                                p.inviteStatus === 'revoked'
                                  ? 'text-rose-600 font-medium'
                                  : 'text-[#334155]'
                              }`}
                            >
                              {p.inviteStatus}
                            </span>
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </div>
              </dl>

              {/* Device selectors */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] px-3 py-2 flex items-center gap-2.5 min-w-0 focus-within:border-[#0284C7] focus-within:bg-[#FFFFFF] transition-colors">
                  <Mic className="w-4 h-4 text-[#0284C7] shrink-0" />
                  <div className="min-w-0 flex-1">
                    <span className="block text-[10px] font-semibold uppercase tracking-wide text-[#334155]">
                      Microphone
                    </span>
                    <select
                      aria-label="Select microphone"
                      value={selectedAudioDeviceId}
                      onChange={(e) => void selectAudioDevice(e.target.value)}
                      disabled={audioInputs.length === 0}
                      className="w-full bg-transparent text-xs font-medium text-[#0F172A] truncate focus:outline-none disabled:opacity-60 cursor-pointer"
                    >
                      {audioInputs.length === 0 ? (
                        <option value="">No Microphone</option>
                      ) : (
                        audioInputs.map((device, idx) => (
                          <option
                            key={`${device.deviceId || 'empty'}-${idx}`}
                            value={device.deviceId}
                          >
                            {device.label || `Microphone ${idx + 1}`}
                          </option>
                        ))
                      )}
                    </select>
                  </div>
                </label>

                <label className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] px-3 py-2 flex items-center gap-2.5 min-w-0 focus-within:border-[#0284C7] focus-within:bg-[#FFFFFF] transition-colors">
                  <Camera className="w-4 h-4 text-[#0284C7] shrink-0" />
                  <div className="min-w-0 flex-1">
                    <span className="block text-[10px] font-semibold uppercase tracking-wide text-[#334155]">
                      Camera
                    </span>
                    <select
                      aria-label="Select camera"
                      value={selectedVideoDeviceId}
                      onChange={(e) => void selectVideoDevice(e.target.value)}
                      disabled={videoInputs.length === 0}
                      className="w-full bg-transparent text-xs font-medium text-[#0F172A] truncate focus:outline-none disabled:opacity-60 cursor-pointer"
                    >
                      {videoInputs.length === 0 ? (
                        <option value="">No Camera</option>
                      ) : (
                        videoInputs.map((device, idx) => (
                          <option
                            key={`${device.deviceId || 'empty'}-${idx}`}
                            value={device.deviceId}
                          >
                            {device.label || `Camera ${idx + 1}`}
                          </option>
                        ))
                      )}
                    </select>
                  </div>
                </label>
              </div>

              <button
                type="button"
                data-join-room-btn
                onClick={handleJoinRoom}
                className="w-full inline-flex items-center justify-center gap-2 py-3 px-4 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] text-white font-display text-sm font-semibold shadow-sm transition-colors cursor-pointer"
              >
                <Video className="w-4 h-4" />
                <span>Join Meeting</span>
              </button>
            </div>
          </div>
        </main>

        {diagnosticsModal}
      </div>
    );
  }

  // =========================================================================
  // STAGE 2: FULL-SCREEN LIVE MEETING ROOM
  // =========================================================================
  const effectiveParticipantCount = participants.length > 0 ? participants.length : 1;

  return (
    <div
      data-live-meeting-room
      className="h-dvh w-full overflow-hidden flex flex-col bg-[#F0F9FF] text-[#0F172A]"
    >
      {/* Compact Live Room Top Bar */}
      <header className="h-14 sm:h-[60px] shrink-0 bg-[#FFFFFF] border-b border-[#E2E8F0] px-2.5 sm:px-4 flex items-center justify-between gap-2 sm:gap-3 z-30">
        <div className="flex items-center gap-2 sm:gap-3 min-w-0">
          <span className="sm:hidden shrink-0">
            <SynoraLogo size="sm" showWordmark={false} />
          </span>
          <span className="hidden sm:inline-flex shrink-0">
            <SynoraLogo size="sm" subtitle="Virtual Collaboration" />
          </span>
          <span className="hidden sm:block h-7 w-px bg-[#E2E8F0] shrink-0" aria-hidden="true" />

          <div ref={infoPopoverRef} className="relative min-w-0">
            <div className="flex items-center gap-1.5 min-w-0">
              <h1 className="font-display text-xs sm:text-sm font-bold text-[#0F172A] truncate">
                {meetingRecord.title}
              </h1>
              <button
                type="button"
                onClick={() => setShowMeetingInfo((prev) => !prev)}
                aria-expanded={showMeetingInfo}
                aria-label="Meeting details"
                title="Meeting details"
                className="inline-flex items-center justify-center w-5 h-5 rounded-full text-[#334155] hover:text-[#0F172A] hover:bg-[#F0F9FF] shrink-0 cursor-pointer transition-colors"
              >
                <Info className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="flex items-center gap-1.5 text-[10px] sm:text-[11px] text-[#334155]">
              <button
                type="button"
                onClick={() => void handleCopyCode()}
                title={copiedCode ? 'Copied code' : 'Copy meeting code'}
                className="inline-flex items-center gap-1 font-mono hover:text-[#0F172A] cursor-pointer truncate"
              >
                <span className="hidden sm:inline font-sans">Code:</span>
                <span className="font-semibold text-[#0F172A] uppercase">
                  {meetingRecord.meetingCode}
                </span>
                {copiedCode ? (
                  <Check className="w-3 h-3 text-[#0284C7] shrink-0" />
                ) : (
                  <Copy className="w-3 h-3 text-[#334155] shrink-0" />
                )}
              </button>
              {isMeetingLocked && !isBlockedState && (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-amber-50 border border-amber-200 text-amber-800 text-[10px] font-semibold leading-none shrink-0">
                  <Lock className="w-2.5 h-2.5" />
                  <span>Locked</span>
                </span>
              )}
              {roomStatus !== 'joined' && !isBlockedState && (
                <span className="hidden md:inline text-[#0284C7] font-medium shrink-0">
                  · {ROOM_STATUS_LABELS[roomStatus]}
                </span>
              )}
            </div>

            {showMeetingInfo && (
              <div
                role="dialog"
                aria-label="Meeting information"
                className="absolute left-0 top-full mt-2 w-72 rounded-xl bg-[#FFFFFF] border border-[#E2E8F0] shadow-xl p-3.5 z-50 text-xs space-y-2"
              >
                <div className="font-display font-bold text-[#0F172A]">{meetingRecord.title}</div>
                <dl className="space-y-1.5 text-[11px] text-[#334155]">
                  <div className="flex justify-between gap-2">
                    <dt className="text-[#334155]">Code</dt>
                    <dd className="font-mono font-semibold text-[#0F172A] uppercase">
                      {meetingRecord.meetingCode}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-[#334155]">Host</dt>
                    <dd className="font-mono text-[#0F172A]">@{meetingRecord.hostUsername}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-[#334155]">Your role</dt>
                    <dd className="capitalize font-medium text-[#0F172A]">{role}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-[#334155]">Connection</dt>
                    <dd className="font-medium text-[#0284C7]">
                      {ROOM_STATUS_LABELS[roomStatus]} · {turnConfigured ? 'STUN/TURN' : 'STUN'}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-[#334155]">Access</dt>
                    <dd>{isMeetingLocked ? 'Locked (no new joins)' : 'Invited users only'}</dd>
                  </div>
                </dl>
              </div>
            )}
          </div>
        </div>

        {/* Top-Right Status & Actions */}
        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          {!isBlockedState && (
            <>
              <button
                type="button"
                data-participants-toggle="header"
                onClick={handleToggleParticipants}
                aria-pressed={isParticipantsOpen}
                aria-label={`Participants (${effectiveParticipantCount})`}
                className={`inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-xl border text-xs font-medium whitespace-nowrap cursor-pointer transition-colors ${
                  isParticipantsOpen
                    ? 'bg-[#F0F9FF] border-[#38BDF8]/55 text-[#0F172A]'
                    : 'bg-[#FFFFFF] border-[#E2E8F0] hover:bg-[#F0F9FF] text-[#0F172A]'
                }`}
              >
                <Users className="w-3.5 h-3.5 text-[#0284C7] shrink-0" />
                <span className="tabular-nums">
                  {effectiveParticipantCount}
                  <span className="hidden md:inline">
                    {' '}
                    {effectiveParticipantCount === 1 ? 'Participant' : 'Participants'}
                  </span>
                </span>
                {raisedHandQueue.length > 0 && (
                  <span
                    data-raised-hand-count={raisedHandQueue.length}
                    className="inline-flex items-center gap-0.5 min-w-[18px] h-4 px-1 rounded-full bg-amber-500 text-white text-[10px] font-mono font-semibold tabular-nums leading-none"
                  >
                    <Hand className="w-2.5 h-2.5" />
                    <span>{raisedHandQueue.length}</span>
                  </span>
                )}
              </button>

              {/* Real live elapsed timer (Clock icon — no fake recording dot) */}
              <div
                title="Elapsed time in meeting"
                aria-label={`Elapsed time ${formatElapsed(elapsedSeconds)}`}
                className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-xs font-mono font-medium text-[#0F172A] tabular-nums"
              >
                <Clock className="w-3.5 h-3.5 text-[#0284C7]" />
                <span>{formatElapsed(elapsedSeconds)}</span>
              </div>

              <button
                type="button"
                data-summary-toggle="header"
                onClick={() =>
                  setActiveSidePanel((prev) => (prev === 'summary' ? null : 'summary'))
                }
                aria-pressed={isSummaryOpen}
                aria-label="Transcript & Summary"
                title="Meeting Transcription & Summary"
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-xs font-medium whitespace-nowrap cursor-pointer transition-colors ${
                  isSummaryOpen
                    ? 'bg-[#F0F9FF] border-[#38BDF8]/55 text-[#0F172A]'
                    : 'bg-[#FFFFFF] border-[#E2E8F0] hover:bg-[#F0F9FF] text-[#0F172A]'
                }`}
              >
                <FileText className="w-3.5 h-3.5 text-[#0284C7] shrink-0" />
                <span className="hidden sm:inline">
                  {meetingTranscriptionEnabled && transcriptionConsent === 'accepted'
                    ? 'Transcribing'
                    : 'Summary'}
                </span>
                {meetingTranscriptionEnabled && (
                  <span
                    aria-hidden="true"
                    className={`w-2 h-2 rounded-full ${
                      moderationAvailability.whisperOnly === false
                        ? 'bg-rose-500'
                        : transcriptionConsent === 'accepted' && audioEnabled
                          ? 'bg-[#0284C7]'
                          : 'bg-amber-400'
                    }`}
                  />
                )}
              </button>

              <button
                type="button"
                data-ai-toggle="header"
                data-ai-inline-indicator={faceDetection.uiState}
                onClick={handleToggleAiPanel}
                aria-pressed={isAiPanelOpen}
                aria-label={`Face visibility: ${getFaceVisibilityShortLabel(faceDetection.uiState, faceDetection.lastResult?.faceCount)}`}
                title="Face Visibility (Phase 4.1)"
                className={`hidden md:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-xs font-medium whitespace-nowrap cursor-pointer transition-colors ${
                  isAiPanelOpen
                    ? 'bg-[#F0F9FF] border-[#38BDF8]/55 text-[#0F172A]'
                    : 'bg-[#FFFFFF] border-[#E2E8F0] hover:bg-[#F0F9FF] text-[#0F172A]'
                }`}
              >
                <ScanFace className="w-3.5 h-3.5 text-[#0284C7] shrink-0" />
                <span>Face AI</span>
                <span
                  aria-hidden="true"
                  className={`w-2 h-2 rounded-full ${getFaceVisibilityDotClass(faceDetection.uiState)}`}
                />
              </button>

              {role === 'host' && (
                <>
                  <button
                    type="button"
                    data-host-engagement-toggle="header"
                    onClick={() => {
                      setShowHostAttendanceDashboard(false);
                      setShowHostEngagementDashboard((prev) => !prev);
                    }}
                    aria-pressed={showHostEngagementDashboard}
                    aria-label="Open Host Engagement Dashboard"
                    title="Host Engagement Dashboard"
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-xs font-medium whitespace-nowrap cursor-pointer transition-colors ${
                      showHostEngagementDashboard
                        ? 'bg-[#F0F9FF] border-[#38BDF8]/55 text-[#0F172A]'
                        : 'bg-[#FFFFFF] border-[#E2E8F0] hover:bg-[#F0F9FF] text-[#0F172A]'
                    }`}
                  >
                    <Activity className="w-3.5 h-3.5 text-[#0284C7] shrink-0" />
                    <span className="hidden md:inline">Engagement</span>
                  </button>
                  <button
                    type="button"
                    data-host-attendance-toggle="header"
                    onClick={() => {
                      setShowHostEngagementDashboard(false);
                      setShowHostAttendanceDashboard((prev) => !prev);
                    }}
                    aria-pressed={showHostAttendanceDashboard}
                    aria-label="Open Live Attendance and Analytics"
                    title="Live Attendance and Analytics"
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-xs font-medium whitespace-nowrap cursor-pointer transition-colors ${
                      showHostAttendanceDashboard
                        ? 'bg-[#F0F9FF] border-[#38BDF8]/55 text-[#0F172A]'
                        : 'bg-[#FFFFFF] border-[#E2E8F0] hover:bg-[#F0F9FF] text-[#0F172A]'
                    }`}
                  >
                    <ClipboardCheck className="w-3.5 h-3.5 text-[#0284C7] shrink-0" />
                    <span className="hidden md:inline">Attendance</span>
                  </button>
                </>
              )}

              {/* Compact settings button on mobile */}
              <button
                type="button"
                onClick={() => setShowMediaDiagnostics(true)}
                aria-label="Audio, video and diagnostics"
                title="Media Diagnostics"
                className="sm:hidden inline-flex items-center justify-center w-8 h-8 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-[#334155] cursor-pointer"
              >
                <Settings className="w-3.5 h-3.5" />
              </button>

              <button
                type="button"
                onClick={() => void handleToggleFullscreen()}
                aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
                title={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
                className="hidden sm:inline-flex items-center justify-center w-8 h-8 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[#334155] hover:text-[#0F172A] cursor-pointer transition-colors"
              >
                {isFullscreen ? (
                  <Minimize2 className="w-3.5 h-3.5" />
                ) : (
                  <Maximize2 className="w-3.5 h-3.5" />
                )}
              </button>
            </>
          )}

          <button
            type="button"
            onClick={() => handleLeave('dashboard')}
            aria-label="Close and leave meeting"
            title="Leave meeting"
            className="inline-flex items-center justify-center w-8 h-8 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-rose-50 hover:border-rose-200 text-[#334155] hover:text-rose-600 cursor-pointer transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* Main Split Body: Video Stage + Docked Right Side Panel */}
      <div className="flex-1 min-h-0 flex overflow-hidden relative">
        <div
          key="meeting-media-area"
          className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden"
        >
          {/* Transient Banner Strip */}
          {!isBlockedState &&
            (isMeetingLocked ||
              (meetingTranscriptionEnabled && transcriptionConsent === 'pending') ||
              (pendingMuteRequest && audioEnabled) ||
              moderationState.activeWarningBanner ||
              (role === 'host' && moderationState.activeHostAlert) ||
              hostFeedback ||
              roomAutoplayBlocked ||
              screenShareError ||
              engagementError ||
              hasMediaWarning) && (
              <div className="shrink-0 px-2.5 sm:px-4 pt-2.5 space-y-2 max-w-[1320px] w-full mx-auto">
                {meetingTranscriptionEnabled && transcriptionConsent === 'pending' && (
                  <div
                    role="dialog"
                    aria-modal="false"
                    aria-label="Live transcription consent"
                    data-transcription-consent-prompt
                    className="px-4 py-2.5 rounded-xl bg-[#FFFFFF] border border-[#38BDF8]/55 shadow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
                  >
                    <div className="flex items-start gap-2.5 min-w-0">
                      <span className="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-[#F0F9FF] border border-[#38BDF8]/55 text-[#0284C7] shrink-0">
                        <FileText className="w-4 h-4" />
                      </span>
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-[#0F172A]">
                          Live Meeting Transcription Is Active — Consent Required
                        </div>
                        <p className="text-[11px] text-[#334155] leading-snug">
                          Raw audio is never saved. Accept to transcribe your voice using local Whisper ASR, or decline to stay unrecorded.
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        data-decline-transcription-btn
                        onClick={handleDeclineTranscriptionConsent}
                        className="px-3 py-1.5 rounded-lg bg-[#FFFFFF] border border-[#E2E8F0] hover:bg-[#FFFFFF] text-xs font-medium text-[#0F172A] whitespace-nowrap cursor-pointer"
                      >
                        Decline
                      </button>
                      <button
                        type="button"
                        data-accept-transcription-btn
                        disabled={moderationAvailability.whisperOnly === false}
                        onClick={handleAcceptTranscriptionConsent}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-50 text-xs font-semibold text-white whitespace-nowrap cursor-pointer"
                      >
                        <Check className="w-3.5 h-3.5" />
                        <span>Accept &amp; Enable</span>
                      </button>
                    </div>
                  </div>
                )}
                {moderationState.activeWarningBanner && (
                  <div
                    role="alert"
                    data-moderation-private-warning
                    className={`px-3.5 py-2.5 rounded-xl border shadow-sm flex items-start justify-between gap-2.5 text-xs ${
                      moderationState.activeWarningBanner.isFinalWarning ||
                      moderationState.activeWarningBanner.isSevereEscalation
                        ? 'bg-rose-50 border-rose-300 text-rose-900'
                        : 'bg-amber-50 border-amber-300 text-amber-900'
                    }`}
                  >
                    <div className="flex items-start gap-2 min-w-0">
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                      <div className="min-w-0 space-y-0.5">
                        <div className="font-semibold">
                          {moderationState.activeWarningBanner.isSevereEscalation
                            ? 'Private Safety Notice — Flagged for Host Review'
                            : moderationState.activeWarningBanner.action === 'host_exempt_review'
                              ? 'Threshold Reached — Host Exempt from Auto-Removal'
                              : moderationState.activeWarningBanner.action === 'threshold_reached_review'
                                ? 'Threshold Reached — Auto-Removal Disabled'
                                : moderationState.activeWarningBanner.isFinalWarning
                                  ? 'Final Moderation Warning'
                                  : 'Private Moderation Warning'}
                        </div>
                        <p className="text-[11px] leading-snug">
                          {moderationState.activeWarningBanner.message}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => setActiveSidePanel('insights')}
                        className="px-2 py-1 rounded-lg bg-white border border-current/20 text-[10.5px] font-semibold cursor-pointer"
                      >
                        Review
                      </button>
                      <button
                        type="button"
                        onClick={moderationState.dismissWarningBanner}
                        aria-label="Dismiss moderation warning"
                        className="p-1 rounded-lg hover:bg-black/5 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                )}

                {role === 'host' && moderationState.activeHostAlert && (
                  <div
                    role="status"
                    data-moderation-host-alert
                    className="px-3.5 py-2 rounded-xl bg-[#FFFFFF] border border-[#38BDF8]/55 shadow-sm flex items-start justify-between gap-2.5 text-xs text-[#0F172A]"
                  >
                    <div className="flex items-start gap-2 min-w-0">
                      <Shield className="w-4 h-4 text-[#0284C7] shrink-0 mt-0.5" />
                      <div className="min-w-0">
                        <span className="font-semibold">Host Moderation Alert: </span>
                        <span>{moderationState.activeHostAlert.message}</span>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => setActiveSidePanel('insights')}
                        className="px-2 py-1 rounded-lg bg-[#F0F9FF] border border-[#38BDF8]/55 text-[10.5px] font-semibold cursor-pointer"
                      >
                        Manage
                      </button>
                      <button
                        type="button"
                        onClick={moderationState.dismissHostAlert}
                        aria-label="Dismiss host alert"
                        className="p-1 rounded-lg hover:bg-black/5 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                )}

                {isMeetingLocked && (
                  <div
                    data-meeting-locked-banner
                    className="px-3.5 py-2 rounded-xl bg-amber-50 border border-amber-200 flex items-center gap-2 text-xs text-amber-900"
                  >
                    <Lock className="w-3.5 h-3.5 text-amber-700 shrink-0" />
                    <span>
                      <strong>Meeting locked:</strong> New join requests are currently rejected. Existing participants remain connected.
                    </span>
                  </div>
                )}

                {pollsQa.unvotedActivePoll && !isPollsOpen && (
                  <div
                    role="status"
                    data-active-poll-banner={pollsQa.unvotedActivePoll.pollId}
                    className="px-4 py-2.5 rounded-xl bg-[#FFFFFF] border border-[#38BDF8]/55 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
                  >
                    <div className="flex items-start gap-2.5 min-w-0">
                      <span className="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-[#0284C7] text-white shrink-0">
                        <BarChart3 className="w-4 h-4" />
                      </span>
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-[#0F172A] truncate">
                          Live Poll: {pollsQa.unvotedActivePoll.title}
                        </div>
                        <p className="text-[11px] text-[#334155]">
                          The host opened a poll · cast your vote when ready.
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => pollsQa.dismissPollPrompt(pollsQa.unvotedActivePoll!.pollId)}
                        className="px-3 py-1.5 rounded-lg bg-[#FFFFFF] border border-[#E2E8F0] hover:bg-[#FFFFFF] text-xs font-medium text-[#0F172A] cursor-pointer"
                      >
                        Dismiss
                      </button>
                      <button
                        type="button"
                        onClick={() => setActiveSidePanel('polls')}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0284C7] hover:bg-[#0369A1] text-xs font-medium text-white cursor-pointer"
                      >
                        <BarChart3 className="w-3.5 h-3.5" />
                        <span>Vote Now</span>
                      </button>
                    </div>
                  </div>
                )}

                {pendingMuteRequest && audioEnabled && (
                  <div
                    role="alertdialog"
                    aria-modal="false"
                    aria-labelledby="mute-request-title"
                    data-mute-request-prompt
                    className="px-4 py-2.5 rounded-xl bg-[#FFFFFF] border border-[#38BDF8]/55 shadow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
                  >
                    <div className="flex items-start gap-2.5 min-w-0">
                      <span className="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-[#0284C7] text-white shrink-0">
                        <MicOff className="w-4 h-4" />
                      </span>
                      <div className="min-w-0">
                        <div
                          id="mute-request-title"
                          className="text-xs font-semibold text-[#0F172A]"
                        >
                          {pendingMuteRequest.hostDisplayName} (@{pendingMuteRequest.hostUsername})
                          is asking you to mute your microphone.
                        </div>
                        <p className="text-[11px] text-[#334155]">
                          Your microphone stays on unless you choose to mute it.
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        data-dismiss-mute-btn
                        onClick={dismissMuteRequest}
                        className="px-3 py-1.5 rounded-lg bg-[#FFFFFF] border border-[#E2E8F0] hover:bg-[#FFFFFF] text-xs font-medium text-[#0F172A] whitespace-nowrap cursor-pointer"
                      >
                        Stay Unmuted
                      </button>
                      <button
                        type="button"
                        data-accept-mute-btn
                        onClick={() => void acceptMuteRequest()}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0284C7] hover:bg-[#0369A1] text-xs font-medium text-white whitespace-nowrap cursor-pointer"
                      >
                        <MicOff className="w-3.5 h-3.5" />
                        <span>Mute Microphone</span>
                      </button>
                    </div>
                  </div>
                )}

                {hostFeedback && (
                  <div
                    role={hostFeedback.tone === 'error' ? 'alert' : 'status'}
                    data-host-feedback={hostFeedback.tone}
                    className={`px-3.5 py-2 rounded-xl border text-xs flex items-center justify-between gap-3 ${
                      hostFeedback.tone === 'error'
                        ? 'bg-rose-50 border-rose-200 text-rose-900'
                        : 'bg-[#FFFFFF] border-[#38BDF8]/55 text-[#0F172A]'
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {hostFeedback.tone === 'error' ? (
                        <AlertTriangle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                      ) : (
                        <CheckCircle2 className="w-3.5 h-3.5 text-[#0284C7] shrink-0" />
                      )}
                      <span className="leading-snug">{hostFeedback.message}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setHostFeedback(null)}
                      aria-label="Dismiss notification"
                      className="text-[#334155] hover:text-[#0F172A] shrink-0 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}

                {roomAutoplayBlocked && (
                  <div className="px-3.5 py-2 rounded-xl bg-amber-50 border border-amber-300 text-amber-950 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2">
                      <VolumeX className="w-4 h-4 text-amber-600 shrink-0" />
                      <span>Remote audio is blocked by your browser. Click to enable sound.</span>
                    </div>
                    <button
                      type="button"
                      onClick={handleUnlockAllAudio}
                      className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-semibold cursor-pointer"
                    >
                      <Volume2 className="w-3.5 h-3.5" />
                      <span>Enable Audio</span>
                    </button>
                  </div>
                )}

                {screenShareError && (
                  <div
                    role="alert"
                    className="px-3.5 py-2 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs flex flex-wrap items-center justify-between gap-2"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                      <span>{screenShareError}</span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {screenShareIframeBlocked && directMeetingUrl && (
                        <a
                          href={directMeetingUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#0F172A] text-white font-medium"
                        >
                          <ExternalLink className="w-3 h-3" />
                          <span>Open in New Tab</span>
                        </a>
                      )}
                      <button
                        type="button"
                        onClick={dismissScreenShareError}
                        aria-label="Dismiss screen share notice"
                        className="text-amber-800 hover:text-amber-950 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                )}

                {engagementError && (
                  <div
                    role="alert"
                    className="px-3.5 py-2 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs flex items-center justify-between gap-2"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                      <span className="truncate">{engagementError}</span>
                    </div>
                    <button
                      type="button"
                      onClick={dismissEngagementError}
                      aria-label="Dismiss engagement notice"
                      className="text-amber-800 hover:text-amber-950 shrink-0 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}

                {hasMediaWarning && (
                  <div className="px-3.5 py-2 rounded-xl bg-amber-50/90 border border-amber-200 text-amber-950 text-xs flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                      <span className="truncate">
                        {isIframeBlocked
                          ? 'Media access is blocked in the embedded preview.'
                          : `${cameraStatusLabel} · ${micStatusLabel}`}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => void retryMediaAccess()}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#FFFFFF] border border-amber-300 hover:bg-amber-100 font-medium cursor-pointer"
                      >
                        <RefreshCw className="w-3 h-3" />
                        <span>Retry</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowMediaDiagnostics(true)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#FFFFFF] border border-amber-300 hover:bg-amber-100 font-medium cursor-pointer"
                      >
                        <Terminal className="w-3 h-3 text-[#0284C7]" />
                        <span>Diagnostics</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

          {/* Blocked / Ended State OR Adaptive Video Grid */}
          {isBlockedState ? (
            roomStatus === 'revoked' ? (
              <MeetingRemovalScreen
                initialStatus={
                  removalStatus ?? {
                    meetingCode: meetingRecord.meetingCode,
                    meetingTitle: meetingRecord.title,
                    meetingStatus: meetingRecord.status,
                    removed: true,
                    removedByAutoModeration: Boolean(
                      roomError?.toLowerCase().includes('removed automatically'),
                    ),
                    removalReason:
                      roomError ||
                      'Your access to this meeting has been restricted pending host review.',
                    activeViolationCount: moderationState.myState?.activeViolationCount ?? 0,
                    violationThreshold: moderationState.policy.violationThreshold,
                    rollingWindowMinutes: moderationState.policy.rollingWindowMinutes,
                    removedAt: moderationState.myState?.removedAt ?? new Date().toISOString(),
                    rejoinStatus: 'restricted',
                    reentryRequested: false,
                    reentryRequestedAt: null,
                    reentryNote: null,
                  }
                }
                token={token}
                socket={socket}
                onReturnToDashboard={() => handleLeave('dashboard')}
                onRejoinApprovedMeeting={(code) => {
                  if (onRejoinApprovedMeeting) {
                    onRejoinApprovedMeeting(code);
                  } else {
                    handleLeave('dashboard');
                  }
                }}
              />
            ) : (
              <div className="flex-1 flex items-center justify-center p-4">
                <div className="max-w-md w-full rounded-2xl bg-[#FFFFFF] border border-[#E2E8F0] shadow-lg p-6 text-center space-y-4">
                  <div className="w-12 h-12 rounded-2xl bg-rose-50 border border-rose-200 text-rose-600 flex items-center justify-center mx-auto">
                    <AlertTriangle className="w-6 h-6" />
                  </div>
                  <div>
                    <h2 className="font-display text-lg font-bold text-[#0F172A]">
                      {ROOM_STATUS_LABELS[roomStatus]}
                    </h2>
                    <p className="mt-1.5 text-sm text-[#334155] leading-relaxed">
                      {roomError || 'This meeting session is no longer active.'}
                    </p>
                  </div>
                  <div className="space-y-2">
                    {roomStatus === 'ended' && onOpenSummary && (
                      <button
                        type="button"
                        data-ended-view-summary-btn
                        onClick={() => {
                          leaveMeeting();
                          onOpenSummary(meetingRecord.meetingCode);
                        }}
                        className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border border-[#38BDF8]/55 bg-[#F0F9FF] hover:bg-[#E0F2FE] text-[#0F172A] text-sm font-semibold cursor-pointer transition-colors"
                      >
                        <FileText className="w-4 h-4 text-[#0284C7]" />
                        <span>View Meeting Summary</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleLeave('dashboard')}
                      className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] text-white text-sm font-semibold cursor-pointer transition-colors"
                    >
                      <ArrowLeft className="w-4 h-4" />
                      <span>Return to Dashboard</span>
                    </button>
                  </div>
                </div>
              </div>
            )
          ) : (
            <div
              ref={stageContainerRef}
              className="flex-1 min-h-0 p-2.5 sm:p-4 overflow-y-auto synora-scroll flex flex-col justify-center"
            >
              {isPresentationActive && (
                <div className="mb-3 bg-[#FFFFFF] border border-[#38BDF8]/55 rounded-xl px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0 max-w-[1320px] w-full mx-auto">
                  <div className="flex items-center gap-2 min-w-0">
                    <MonitorUp className="w-4 h-4 text-[#0284C7] shrink-0" />
                    <span className="font-semibold text-[#0F172A] truncate">
                      {isScreenSharing
                        ? 'You are sharing your screen'
                        : `${remoteSharer?.displayName ?? 'Participant'} is sharing their screen`}
                    </span>
                    {isScreenSharing && isScreenAudioShared && (
                      <span className="hidden sm:inline text-[#334155]">
                        · System audio included
                      </span>
                    )}
                  </div>
                  {isScreenSharing && (
                    <button
                      type="button"
                      onClick={() => void stopScreenShare()}
                      className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-medium cursor-pointer"
                    >
                      <MonitorOff className="w-3.5 h-3.5" />
                      <span>Stop Sharing</span>
                    </button>
                  )}
                </div>
              )}

              <div
                className={
                  isPresentationActive
                    ? isSidePanelOpen
                      ? 'grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_220px] gap-3 items-start max-w-[1320px] w-full mx-auto'
                      : 'grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_248px] gap-3 items-start max-w-[1320px] w-full mx-auto'
                    : 'w-full h-full flex items-center justify-center min-h-0'
                }
              >
                {isPresentationActive && (
                  <div key="screen-share-stage" className="min-w-0">
                    <ScreenShareStage
                      stream={
                        isScreenSharing
                          ? screenStream
                          : (remoteSharerPeer?.remoteStream ?? null)
                      }
                      presenterName={
                        isScreenSharing
                          ? resolvedLocalName
                          : (remoteSharer?.displayName ?? 'Participant')
                      }
                      presenterUsername={
                        isScreenSharing
                          ? lobbyAccess.verifiedUsername
                          : (remoteSharer?.username ?? '')
                      }
                      isLocalPresenter={isScreenSharing}
                      screenLabel={isScreenSharing ? screenShareLabel : 'Shared Screen'}
                      onStopSharing={
                        isScreenSharing ? () => void stopScreenShare() : undefined
                      }
                    />
                  </div>
                )}

                <div
                  key="participant-tiles"
                  className={
                    isPresentationActive
                      ? isSidePanelOpen
                        ? 'grid grid-cols-2 sm:grid-cols-3 xl:flex xl:flex-col gap-2.5 xl:max-h-[calc(100dvh-13rem)] xl:overflow-y-auto synora-scroll'
                        : 'grid grid-cols-2 sm:grid-cols-3 lg:flex lg:flex-col gap-2.5 lg:max-h-[calc(100dvh-13rem)] lg:overflow-y-auto synora-scroll'
                      : gridClassName
                  }
                >
                  {(() => {
                    const effectiveSelfId = selfSocketId || socket?.id || null;
                    const localHand = getHandState(effectiveSelfId);
                    return (
                      <VideoTile
                        key="local-tile"
                        displayName={resolvedLocalName}
                        username={lobbyAccess.verifiedUsername}
                        role={role}
                        isLocal
                        stream={localStream}
                        audioEnabled={audioEnabled}
                        videoEnabled={videoEnabled}
                        isScreenSharing={isScreenSharing}
                        compact={isPresentationActive}
                        fillHeight={useFillHeight}
                        handRaised={localHand.raised}
                        handQueuePosition={localHand.queuePosition}
                        reactions={getTileReactions(effectiveSelfId)}
                        isActiveSpeaker={activeSpeakerSocketId === effectiveSelfId}
                        connectionState="local"
                      />
                    );
                  })()}

                  {remoteParticipants.map((participant) => {
                    const peer = peerMap.get(participant.socketId);
                    const peerIsSharing = Boolean(
                      peer?.screenShareEnabled ?? participant.screenShareEnabled,
                    );
                    const remoteHand = getHandState(participant.socketId);
                    return (
                      <VideoTile
                        key={participant.socketId}
                        displayName={participant.displayName}
                        username={participant.username}
                        role={participant.role}
                        isLocal={false}
                        stream={peer?.remoteStream ?? null}
                        audioEnabled={
                          peer ? peer.audioEnabled : Boolean(participant.audioEnabled)
                        }
                        videoEnabled={
                          peer ? peer.videoEnabled : Boolean(participant.videoEnabled)
                        }
                        isScreenSharing={peerIsSharing}
                        hideVideoForPresentation={peerIsSharing}
                        compact={isPresentationActive}
                        fillHeight={useFillHeight}
                        handRaised={remoteHand.raised}
                        handQueuePosition={remoteHand.queuePosition}
                        reactions={getTileReactions(participant.socketId)}
                        isActiveSpeaker={activeSpeakerSocketId === participant.socketId}
                        connectionState={peer?.connectionState ?? 'connecting'}
                        onAudioPlaybackChange={getAudioPlaybackCallback(participant.socketId)}
                      />
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Docked Tabbed Right Side Panel */}
        {isSidePanelOpen && !isBlockedState && (
          <>
            <div
              aria-hidden="true"
              onClick={() => setActiveSidePanel(null)}
              className="fixed inset-0 z-40 bg-[#0F172A]/30 lg:hidden"
            />
            <aside
              key="meeting-side-panel"
              aria-label="Meeting panel"
              className="fixed inset-y-0 right-0 z-50 w-full max-w-[340px] lg:static lg:z-auto lg:w-[336px] xl:w-[348px] shrink-0 bg-[#FFFFFF] border-l border-[#E2E8F0] flex flex-col min-h-0 shadow-2xl lg:shadow-none"
            >
              {/* Tab Bar */}
              <div className="h-12 shrink-0 px-2 border-b border-[#E2E8F0] bg-[#F0F9FF] flex items-center justify-between gap-1">
                <div role="tablist" aria-label="Meeting panels" className="flex items-stretch h-full flex-1 min-w-0 overflow-x-auto synora-scroll">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isParticipantsOpen}
                    onClick={() => setActiveSidePanel('participants')}
                    className={`inline-flex items-center justify-center gap-1 px-2 text-[11px] font-semibold border-b-2 transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                      isParticipantsOpen
                        ? 'border-[#0284C7] text-[#0F172A]'
                        : 'border-transparent text-[#334155] hover:text-[#0F172A]'
                    }`}
                  >
                    <span className="tabular-nums">
                      People ({effectiveParticipantCount})
                    </span>
                    {raisedHandQueue.length > 0 && !isParticipantsOpen && (
                      <span className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0" />
                    )}
                  </button>

                  <button
                    type="button"
                    role="tab"
                    data-chat-toggle="header"
                    aria-selected={isChatOpen}
                    onClick={() => setActiveSidePanel('chat')}
                    className={`inline-flex items-center justify-center gap-1 px-2 text-[11px] font-semibold border-b-2 transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                      isChatOpen
                        ? 'border-[#0284C7] text-[#0F172A]'
                        : 'border-transparent text-[#334155] hover:text-[#0F172A]'
                    }`}
                  >
                    <span>Chat</span>
                    {!isChatOpen && unreadChatCount > 0 && (
                      <span
                        data-unread-count={unreadChatCount}
                        className="inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full bg-[#0284C7] text-white text-[10px] font-mono font-semibold tabular-nums leading-none"
                      >
                        {unreadChatCount > 99 ? '99+' : unreadChatCount}
                      </span>
                    )}
                  </button>

                  <button
                    type="button"
                    role="tab"
                    data-polls-tab-btn
                    aria-selected={isPollsOpen}
                    onClick={() => setActiveSidePanel('polls')}
                    className={`inline-flex items-center justify-center gap-1 px-2 text-[11px] font-semibold border-b-2 transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                      isPollsOpen
                        ? 'border-[#0284C7] text-[#0F172A]'
                        : 'border-transparent text-[#334155] hover:text-[#0F172A]'
                    }`}
                  >
                    <span>Polls</span>
                    {pollsQa.activePollsCount > 0 && (
                      <span className="inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full bg-[#0284C7] text-white text-[10px] font-mono font-semibold tabular-nums leading-none">
                        {pollsQa.activePollsCount}
                      </span>
                    )}
                  </button>

                  <button
                    type="button"
                    role="tab"
                    data-qa-tab-btn
                    aria-selected={isQaOpen}
                    onClick={() => setActiveSidePanel('qa')}
                    className={`inline-flex items-center justify-center gap-1 px-2 text-[11px] font-semibold border-b-2 transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                      isQaOpen
                        ? 'border-[#0284C7] text-[#0F172A]'
                        : 'border-transparent text-[#334155] hover:text-[#0F172A]'
                    }`}
                  >
                    <span>Q&amp;A</span>
                    {(role === 'host'
                      ? pollsQa.pendingQuestionsCount + pollsQa.unansweredPublicQuestionsCount
                      : pollsQa.unansweredPublicQuestionsCount) > 0 && (
                      <span className="inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full bg-[#0F172A] text-white text-[10px] font-mono font-semibold tabular-nums leading-none">
                        {role === 'host'
                          ? pollsQa.pendingQuestionsCount + pollsQa.unansweredPublicQuestionsCount
                          : pollsQa.unansweredPublicQuestionsCount}
                      </span>
                    )}
                  </button>

                  <button
                    type="button"
                    role="tab"
                    aria-selected={isAiPanelOpen}
                    onClick={() => setActiveSidePanel('ai')}
                    className={`inline-flex items-center justify-center gap-1 px-2 text-[11px] font-semibold border-b-2 transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                      isAiPanelOpen
                        ? 'border-[#0284C7] text-[#0F172A]'
                        : 'border-transparent text-[#334155] hover:text-[#0F172A]'
                    }`}
                  >
                    <span>Face AI</span>
                    <span
                      aria-hidden="true"
                      className={`w-1.5 h-1.5 rounded-full ${getFaceVisibilityDotClass(faceDetection.uiState)}`}
                    />
                  </button>

                  <button
                    type="button"
                    role="tab"
                    data-insights-toggle="header"
                    aria-selected={isInsightsOpen}
                    onClick={() => setActiveSidePanel('insights')}
                    className={`inline-flex items-center justify-center gap-1 px-1.5 text-[11px] font-semibold border-b-2 transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                      isInsightsOpen
                        ? 'border-[#0284C7] text-[#0F172A]'
                        : 'border-transparent text-[#334155] hover:text-[#0F172A]'
                    }`}
                  >
                    <span>Insights</span>
                    <span
                      aria-hidden="true"
                      className={`w-1.5 h-1.5 rounded-full ${
                        speechModeration.displayStatus === 'Operational'
                          ? 'bg-[#0284C7]'
                          : speechModeration.displayStatus === 'Starting' ||
                              speechModeration.displayStatus === 'Paused'
                            ? 'bg-amber-400'
                            : speechModeration.displayStatus === 'Error' ||
                                speechModeration.displayStatus === 'Unavailable'
                              ? 'bg-rose-500'
                              : 'bg-[#CBD5E1]'
                      }`}
                    />
                  </button>

                  <button
                    type="button"
                    role="tab"
                    data-summary-tab-btn
                    aria-selected={isSummaryOpen}
                    onClick={() => setActiveSidePanel('summary')}
                    className={`inline-flex items-center justify-center gap-1 px-1.5 text-[11px] font-semibold border-b-2 transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                      isSummaryOpen
                        ? 'border-[#0284C7] text-[#0F172A]'
                        : 'border-transparent text-[#334155] hover:text-[#0F172A]'
                    }`}
                  >
                    <span>Summary</span>
                    {meetingTranscriptionEnabled && (
                      <span
                        aria-hidden="true"
                        className={`w-1.5 h-1.5 rounded-full ${
                          moderationAvailability.whisperOnly === false
                            ? 'bg-rose-500'
                            : transcriptionConsent === 'accepted'
                              ? 'bg-[#0284C7]'
                              : 'bg-amber-400'
                        }`}
                      />
                    )}
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => setActiveSidePanel(null)}
                  aria-label="Close side panel"
                  className="inline-flex items-center justify-center w-7 h-7 rounded-lg hover:bg-[#F0F9FF] text-[#334155] hover:text-[#0F172A] shrink-0 cursor-pointer transition-colors"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>

              <div className="flex-1 min-h-0 flex flex-col">
                {isParticipantsOpen && (
                  <ParticipantsPanel
                    key="meeting-participants-panel"
                    embedded
                    meeting={meetingRecord}
                    viewerRole={role}
                    participants={participants}
                    selfSocketId={selfSocketId}
                    peerMap={peerMap}
                    localAudioEnabled={audioEnabled}
                    localVideoEnabled={videoEnabled}
                    localScreenSharing={isScreenSharing}
                    turnConfigured={turnConfigured}
                    mediaPermission={mediaPermission}
                    raisedHandQueue={raisedHandQueue}
                    getHandState={getHandState}
                    activeSpeakerSocketId={activeSpeakerSocketId}
                    reinvitingUsername={reinvitingUsername}
                    roomJoined={roomStatus === 'joined'}
                    isMeetingLocked={isMeetingLocked}
                    isLockingMeeting={isLockingMeeting}
                    onToggleLockMeeting={
                      role === 'host' ? () => void handleToggleLockMeeting() : undefined
                    }
                    onOpenEndMeetingModal={
                      role === 'host' ? () => setShowEndMeetingModal(true) : undefined
                    }
                    onHostRequestMute={
                      role === 'host' ? (p) => void handleHostRequestMute(p) : undefined
                    }
                    onRequestRemoveParticipant={
                      role === 'host' ? setParticipantToRemove : undefined
                    }
                    onReinviteParticipant={
                      role === 'host' ? (u) => void handleReinviteParticipant(u) : undefined
                    }
                    onClose={() => setActiveSidePanel(null)}
                  />
                )}

                {isChatOpen && (
                  <MeetingChatPanel
                    key="meeting-chat-panel"
                    embedded
                    messages={chatMessages}
                    currentUsername={lobbyAccess.verifiedUsername}
                    isLoadingHistory={isLoadingChatHistory}
                    historyError={chatHistoryError}
                    isSending={isSendingChat}
                    sendError={chatSendError}
                    maxMessageLength={maxChatMessageLength}
                    disabled={roomStatus !== 'joined'}
                    token={token}
                    meetingCode={meeting.meetingCode}
                    meetingToxicityEnabled={meetingToxicityEnabled}
                    userConsentOptIn={voiceModerationOptIn}
                    chatServiceAvailable={moderationAvailability.chat}
                    onSendMessage={sendChatMessage}
                    onReloadHistory={() => void reloadChatHistory()}
                    onDismissSendError={dismissChatSendError}
                    onClose={() => setActiveSidePanel(null)}
                  />
                )}

                {isPollsOpen && (
                  <PollsPanel
                    key="meeting-polls-panel"
                    role={role}
                    roomJoined={roomStatus === 'joined'}
                    polls={pollsQa.polls}
                    isLoading={pollsQa.isLoading}
                    loadError={pollsQa.loadError}
                    actionError={pollsQa.actionError}
                    busyPollId={pollsQa.busyPollId}
                    isCreatingPoll={pollsQa.isCreatingPoll}
                    onReload={() => void pollsQa.reloadState()}
                    onCreatePoll={pollsQa.createPoll}
                    onStartPoll={pollsQa.startPoll}
                    onPausePoll={pollsQa.pausePoll}
                    onClosePoll={pollsQa.closePoll}
                    onReopenPoll={pollsQa.reopenPoll}
                    onDeleteDraftPoll={pollsQa.deleteDraftPoll}
                    onVote={pollsQa.vote}
                    onClearError={pollsQa.clearActionError}
                  />
                )}

                {isQaOpen && (
                  <QaPanel
                    key="meeting-qa-panel"
                    role={role}
                    roomJoined={roomStatus === 'joined'}
                    questions={pollsQa.questions}
                    qaModerationRequired={pollsQa.qaModerationRequired}
                    anonymousQaEnabled={pollsQa.anonymousQaEnabled}
                    isLoading={pollsQa.isLoading}
                    loadError={pollsQa.loadError}
                    actionError={pollsQa.actionError}
                    busyQuestionId={pollsQa.busyQuestionId}
                    isSubmittingQuestion={pollsQa.isSubmittingQuestion}
                    onReload={() => void pollsQa.reloadState()}
                    onSubmitQuestion={pollsQa.submitQuestion}
                    onEditQuestion={pollsQa.editQuestion}
                    onDeleteQuestion={pollsQa.deleteQuestion}
                    onModerateQuestion={pollsQa.moderateQuestion}
                    onToggleUpvote={pollsQa.toggleUpvote}
                    onUpdateQaSettings={pollsQa.updateQaSettings}
                    onClearError={pollsQa.clearActionError}
                  />
                )}

                {isAiPanelOpen && (
                  <AIVisibilityPanel
                    key="meeting-ai-visibility-panel"
                    embedded
                    uiState={faceDetection.uiState}
                    isMonitoring={faceDetection.isMonitoring}
                    intervalMs={faceDetection.intervalMs}
                    onChangeInterval={faceDetection.setIntervalMs}
                    serviceAvailable={faceDetection.serviceAvailable}
                    detectorMeta={faceDetection.detectorMeta}
                    attentionMeta={faceDetection.attentionMeta}
                    isCheckingStatus={faceDetection.isCheckingStatus}
                    isCheckingFrame={faceDetection.isCheckingFrame}
                    lastResult={faceDetection.lastResult}
                    lastAttentionResult={faceDetection.lastAttentionResult}
                    smoothedOrientation={faceDetection.smoothedOrientation}
                    maskAngles={faceDetection.maskAngles}
                    onToggleMaskAngles={faceDetection.toggleMaskAngles}
                    lastError={faceDetection.lastError}
                    statusMessage={faceDetection.statusMessage}
                    blockedReason={faceDetection.blockedReason}
                    videoEnabled={videoEnabled}
                    roomJoined={roomStatus === 'joined'}
                    analyzedParticipantName={resolvedLocalName}
                    onToggleMonitoring={faceDetection.toggleMonitoring}
                    onCheckOnce={() => void faceDetection.checkOnce()}
                    onRefreshStatus={() => void faceDetection.refreshStatus()}
                    onClose={() => setActiveSidePanel(null)}
                  />
                )}

                {isInsightsOpen && (
                  <EngagementInsightsPanel
                    key="meeting-engagement-insights-panel"
                    evaluation={engagementInsights.evaluation}
                    participantName={resolvedLocalName}
                    role={role}
                    hostAggregate={engagementInsights.hostAggregate}
                    isLoadingAggregate={engagementInsights.isLoadingAggregate}
                    aggregateError={engagementInsights.aggregateError}
                    onRefreshAggregate={() => void engagementInsights.refreshHostAggregate()}
                    onOpenHostDashboard={
                      role === 'host' ? () => setShowHostEngagementDashboard(true) : undefined
                    }
                    moderationSlot={
                      <ModerationStatusCard
                        role={role}
                        meetingToxicityEnabled={meetingToxicityEnabled}
                        meetingChatToxicityEnabled={moderationState.enableChatToxicity && meetingChatToxicityEnabled}
                        meetingSpokenToxicityEnabled={moderationState.enableSpokenToxicity && meetingSpokenToxicityEnabled}
                        userConsentOptIn={voiceModerationOptIn}
                        chatServiceAvailable={moderationAvailability.chat}
                        speechServiceAvailable={moderationAvailability.speech}
                        speechEngineName={moderationAvailability.speechEngine}
                        speechState={speechModeration.uiState}
                        speechDisplayStatus={speechModeration.displayStatus}
                        speechEnabledByUser={speechModeration.isEnabledByUser}
                        speechPaused={speechModeration.isPaused}
                        speechConsentedThisMeeting={speechModeration.hasConsentedThisMeeting}
                        speechLanguageHint={speechModeration.languageHint}
                        speechDiagnostics={speechModeration.diagnostics}
                        speechLastResult={speechModeration.lastResult}
                        speechStatusMessage={speechModeration.lastStatusMessage}
                        speechError={speechModeration.lastError}
                        onToggleSpeech={speechModeration.toggleEnabled}
                        onToggleSpeechPause={speechModeration.togglePause}
                        onToggleSpeechConsent={speechModeration.toggleConsent}
                        onChangeLanguageHint={speechModeration.setLanguageHint}
                        onClearSpeechResult={speechModeration.clearLastResult}
                        policy={moderationState.policy}
                        myState={moderationState.myState}
                        hostSummary={moderationState.hostSummary}
                        isSavingPolicy={moderationState.isSavingPolicy}
                        actionFeedback={moderationState.actionFeedback}
                        actionError={moderationState.actionError}
                        onRefreshModeration={() => {
                          void moderationState.refresh();
                          void refreshModerationAvailability();
                        }}
                        onUpdatePolicy={moderationState.updatePolicy}
                        onDismissViolations={moderationState.dismissViolations}
                        onAllowRejoin={moderationState.allowRejoin}
                        pendingRejoinRequests={moderationState.pendingRejoinRequests}
                        resolvingRejoinRequestId={moderationState.resolvingRequestId}
                        onApproveRejoinRequest={moderationState.approveRejoinRequest}
                        onRejectRejoinRequest={moderationState.rejectRejoinRequest}
                        onSubmitAppeal={moderationState.submitAppeal}
                        onManualRemoveParticipant={
                          role === 'host'
                            ? (username) => {
                                const target = participants.find((p) => p.username === username);
                                setParticipantToRemove({
                                  username,
                                  displayName: target?.displayName || username,
                                });
                              }
                            : undefined
                        }
                      />
                    }
                  />
                )}

                {isSummaryOpen && (
                  <MeetingSummaryPanel
                    key="meeting-summary-panel"
                    role={role}
                    meetingTranscriptionEnabled={meetingTranscriptionEnabled}
                    retainMeetingTranscript={retainMeetingTranscript}
                    consentDecision={transcriptionConsent}
                    whisperAvailable={moderationAvailability.whisperOnly}
                    audioEnabled={audioEnabled}
                    roomJoined={roomStatus === 'joined'}
                    isTranscribingSegment={isTranscribingSegment}
                    transcriptionError={transcriptionError}
                    summary={summaryRecord}
                    isLoadingSummary={isLoadingSummary}
                    isGeneratingSummary={isGeneratingSummary}
                    isSavingHostSetting={isSavingTranscriptionSetting}
                    summaryError={summaryError}
                    togglingItemId={togglingActionItemId}
                    onAcceptConsent={handleAcceptTranscriptionConsent}
                    onDeclineConsent={handleDeclineTranscriptionConsent}
                    onRevokeConsent={handleRevokeTranscriptionConsent}
                    onHostToggleTranscription={handleHostToggleTranscription}
                    onHostToggleRetention={handleHostToggleRetention}
                    onGenerateSummary={handleGenerateMeetingSummary}
                    onToggleActionItem={handleToggleSummaryActionItem}
                    onRefreshSummary={() => void refreshMeetingSummary()}
                    onOpenFullDashboard={
                      onOpenSummary
                        ? () => {
                            if (document.fullscreenElement) {
                              void document.exitFullscreen().catch(() => {});
                            }
                            leaveMeeting();
                            onOpenSummary(meetingRecord.meetingCode);
                          }
                        : undefined
                    }
                  />
                )}
              </div>
            </aside>
          </>
        )}
      </div>

      {/* Sleek Bottom Meeting Control Bar */}
      {!isBlockedState && (
        <section
          aria-label="Meeting controls"
          className="shrink-0 bg-[#FFFFFF] border-t border-[#E2E8F0] px-2 sm:px-4 py-1.5 sm:py-2 z-30 shadow-[0_-4px_16px_rgba(15,23,42,0.04)]"
        >
          <div className="max-w-[1440px] mx-auto grid grid-cols-7 gap-1 sm:flex sm:items-center sm:justify-between sm:gap-2">
            {/* Left: Devices / Diagnostics shortcut (sm+) */}
            <button
              type="button"
              onClick={() => setShowMediaDiagnostics(true)}
              aria-label="Audio, video and diagnostics"
              title="Audio, video & media diagnostics"
              className="hidden sm:inline-flex items-center justify-center w-10 h-10 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[#334155] hover:text-[#0F172A] shrink-0 cursor-pointer transition-colors"
            >
              <ChevronUp className="w-4 h-4" />
            </button>

            {/* Center: Primary Meeting Actions (contents on mobile so grid-cols-7 aligns evenly) */}
            <div className="contents sm:flex sm:items-center sm:justify-center sm:gap-1.5 md:gap-2">
              <button
                type="button"
                onClick={() => void toggleAudio()}
                aria-pressed={audioEnabled}
                aria-label={
                  audioEnabled
                    ? 'Mute Mic'
                    : micStatus === 'permission_required'
                      ? 'Allow Mic'
                      : 'Unmute Mic'
                }
                title={audioEnabled ? 'Mute microphone' : 'Unmute microphone'}
                className={`inline-flex flex-col items-center justify-center gap-0.5 sm:gap-1 py-1.5 px-1 sm:px-2.5 sm:min-w-[58px] md:min-w-[70px] rounded-xl border text-[10px] sm:text-[11px] font-medium leading-none transition-colors cursor-pointer ${
                  audioEnabled
                    ? 'bg-[#FFFFFF] border-[#E2E8F0] text-[#0F172A] hover:bg-[#F0F9FF]'
                    : micStatus === 'permission_required'
                      ? 'bg-amber-500 border-amber-500 text-white hover:bg-amber-600'
                      : 'bg-rose-600 border-rose-600 text-white hover:bg-rose-700'
                }`}
              >
                {audioEnabled ? (
                  <Mic className="w-4 h-4 sm:w-[18px] sm:h-[18px] shrink-0" />
                ) : (
                  <MicOff className="w-4 h-4 sm:w-[18px] sm:h-[18px] shrink-0" />
                )}
                <span>{audioEnabled ? 'Mic' : 'Muted'}</span>
              </button>

              <button
                type="button"
                onClick={() => void toggleVideo()}
                aria-pressed={videoEnabled}
                aria-label={
                  videoEnabled
                    ? 'Turn Camera Off'
                    : cameraStatus === 'permission_required'
                      ? 'Allow Camera'
                      : 'Turn Camera On'
                }
                title={videoEnabled ? 'Turn camera off' : 'Turn camera on'}
                className={`inline-flex flex-col items-center justify-center gap-0.5 sm:gap-1 py-1.5 px-1 sm:px-2.5 sm:min-w-[58px] md:min-w-[70px] rounded-xl border text-[10px] sm:text-[11px] font-medium leading-none transition-colors cursor-pointer ${
                  videoEnabled
                    ? 'bg-[#FFFFFF] border-[#E2E8F0] text-[#0F172A] hover:bg-[#F0F9FF]'
                    : cameraStatus === 'permission_required'
                      ? 'bg-amber-500 border-amber-500 text-white hover:bg-amber-600'
                      : 'bg-rose-600 border-rose-600 text-white hover:bg-rose-700'
                }`}
              >
                {videoEnabled ? (
                  <Video className="w-4 h-4 sm:w-[18px] sm:h-[18px] shrink-0" />
                ) : (
                  <VideoOff className="w-4 h-4 sm:w-[18px] sm:h-[18px] shrink-0" />
                )}
                <span>{videoEnabled ? 'Camera' : 'Cam Off'}</span>
              </button>

              <button
                type="button"
                onClick={() =>
                  void (isScreenSharing ? stopScreenShare() : startScreenShare())
                }
                aria-pressed={isScreenSharing}
                aria-label={
                  isScreenSharing
                    ? 'Stop Sharing'
                    : isStartingScreenShare
                      ? 'Starting Share'
                      : !screenShareSupported
                        ? 'Share Unavailable'
                        : 'Share Screen'
                }
                disabled={
                  !isScreenSharing &&
                  (isStartingScreenShare ||
                    !screenShareSupported ||
                    anotherUserSharing ||
                    roomStatus !== 'joined')
                }
                title={
                  isScreenSharing
                    ? 'Stop sharing your screen'
                    : anotherUserSharing
                      ? `${remoteSharer?.displayName ?? 'Another participant'} is sharing`
                      : 'Share your screen'
                }
                className={`inline-flex flex-col items-center justify-center gap-0.5 sm:gap-1 py-1.5 px-1 sm:px-2.5 sm:min-w-[58px] md:min-w-[78px] rounded-xl border text-[10px] sm:text-[11px] font-medium leading-none transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                  isScreenSharing
                    ? 'bg-[#0284C7] border-[#0284C7] text-white hover:bg-[#0369A1]'
                    : 'bg-[#FFFFFF] border-[#E2E8F0] text-[#0F172A] hover:bg-[#F0F9FF]'
                }`}
              >
                {isScreenSharing ? (
                  <MonitorOff className="w-4 h-4 sm:w-[18px] sm:h-[18px] shrink-0" />
                ) : (
                  <MonitorUp className="w-4 h-4 sm:w-[18px] sm:h-[18px] shrink-0" />
                )}
                <span className="md:hidden">{isScreenSharing ? 'Stop' : 'Share'}</span>
                <span className="hidden md:inline whitespace-nowrap">
                  {isScreenSharing ? 'Stop Share' : 'Screen Share'}
                </span>
              </button>

              {/* Participants button (sm+; mobile accesses via top bar pill) */}
              <button
                type="button"
                data-participants-toggle="controls"
                onClick={handleToggleParticipants}
                aria-pressed={isParticipantsOpen}
                aria-label={`Participants (${effectiveParticipantCount})`}
                title="Toggle participants panel"
                className={`hidden sm:inline-flex relative flex-col items-center justify-center gap-1 py-1.5 px-2.5 min-w-[60px] md:min-w-[74px] rounded-xl border text-[11px] font-medium leading-none transition-colors cursor-pointer ${
                  isParticipantsOpen
                    ? 'bg-[#F0F9FF] border-[#38BDF8]/55 text-[#0F172A]'
                    : 'bg-[#FFFFFF] border-[#E2E8F0] text-[#0F172A] hover:bg-[#F0F9FF]'
                }`}
              >
                <Users className="w-[18px] h-[18px] shrink-0" />
                <span className="hidden md:inline">Participants</span>
                <span className="md:hidden">People</span>
                <span className="absolute -top-1.5 -right-1 inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-[#0F172A] text-white text-[10px] font-mono font-semibold tabular-nums leading-none">
                  {effectiveParticipantCount}
                </span>
              </button>

              <button
                type="button"
                data-chat-toggle="controls"
                onClick={handleToggleChat}
                aria-pressed={isChatOpen}
                aria-label={
                  unreadChatCount > 0 && !isChatOpen
                    ? `Chat, ${unreadChatCount} unread ${unreadChatCount === 1 ? 'message' : 'messages'}`
                    : 'Chat'
                }
                title="Toggle meeting chat"
                className={`relative inline-flex flex-col items-center justify-center gap-0.5 sm:gap-1 py-1.5 px-1 sm:px-2.5 sm:min-w-[58px] md:min-w-[68px] rounded-xl border text-[10px] sm:text-[11px] font-medium leading-none transition-colors cursor-pointer ${
                  isChatOpen
                    ? 'bg-[#F0F9FF] border-[#38BDF8]/55 text-[#0F172A]'
                    : 'bg-[#FFFFFF] border-[#E2E8F0] text-[#0F172A] hover:bg-[#F0F9FF]'
                }`}
              >
                <MessageSquare className="w-4 h-4 sm:w-[18px] sm:h-[18px] shrink-0" />
                <span>Chat</span>
                {!isChatOpen && unreadChatCount > 0 && (
                  <span
                    data-unread-count={unreadChatCount}
                    className="absolute -top-1 -right-0.5 sm:-top-1.5 sm:-right-1 inline-flex items-center justify-center min-w-[16px] sm:min-w-[18px] h-4 sm:h-[18px] px-1 rounded-full bg-[#0284C7] text-white text-[10px] font-mono font-semibold tabular-nums leading-none"
                  >
                    {unreadChatCount > 99 ? '99+' : unreadChatCount}
                  </span>
                )}
              </button>

              <button
                type="button"
                data-polls-toggle="controls"
                onClick={() => setActiveSidePanel((prev) => (prev === 'polls' ? null : 'polls'))}
                aria-pressed={isPollsOpen}
                aria-label="Live Polls"
                title="Toggle live polls"
                className={`hidden sm:inline-flex relative flex-col items-center justify-center gap-1 py-1.5 px-2.5 min-w-[54px] md:min-w-[64px] rounded-xl border text-[11px] font-medium leading-none transition-colors cursor-pointer ${
                  isPollsOpen
                    ? 'bg-[#F0F9FF] border-[#38BDF8]/55 text-[#0F172A]'
                    : 'bg-[#FFFFFF] border-[#E2E8F0] text-[#0F172A] hover:bg-[#F0F9FF]'
                }`}
              >
                <BarChart3 className="w-[18px] h-[18px] shrink-0" />
                <span>Polls</span>
                {pollsQa.activePollsCount > 0 && (
                  <span className="absolute -top-1.5 -right-1 inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-[#0284C7] text-white text-[10px] font-mono font-semibold tabular-nums leading-none">
                    {pollsQa.activePollsCount}
                  </span>
                )}
              </button>

              <button
                type="button"
                data-qa-toggle="controls"
                onClick={() => setActiveSidePanel((prev) => (prev === 'qa' ? null : 'qa'))}
                aria-pressed={isQaOpen}
                aria-label="Meeting Q&A"
                title="Toggle Q&A panel"
                className={`hidden sm:inline-flex relative flex-col items-center justify-center gap-1 py-1.5 px-2.5 min-w-[54px] md:min-w-[64px] rounded-xl border text-[11px] font-medium leading-none transition-colors cursor-pointer ${
                  isQaOpen
                    ? 'bg-[#F0F9FF] border-[#38BDF8]/55 text-[#0F172A]'
                    : 'bg-[#FFFFFF] border-[#E2E8F0] text-[#0F172A] hover:bg-[#F0F9FF]'
                }`}
              >
                <MessageCircleQuestion className="w-[18px] h-[18px] shrink-0" />
                <span>Q&amp;A</span>
                {(role === 'host'
                  ? pollsQa.pendingQuestionsCount + pollsQa.unansweredPublicQuestionsCount
                  : pollsQa.unansweredPublicQuestionsCount) > 0 && (
                  <span className="absolute -top-1.5 -right-1 inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-[#0F172A] text-white text-[10px] font-mono font-semibold tabular-nums leading-none">
                    {role === 'host'
                      ? pollsQa.pendingQuestionsCount + pollsQa.unansweredPublicQuestionsCount
                      : pollsQa.unansweredPublicQuestionsCount}
                  </span>
                )}
              </button>

              {/* Reactions button with picker (beside Chat & Share Screen, always visible desktop & mobile) */}
              <div ref={reactionsPickerRef} className="relative w-full sm:w-auto">
                <button
                  type="button"
                  data-reactions-btn
                  onClick={() => {
                    setIsMoreOpen(false);
                    setIsReactionsOpen((prev) => !prev);
                  }}
                  aria-expanded={isReactionsOpen}
                  aria-haspopup="true"
                  aria-label="Reactions"
                  title={
                    roomStatus !== 'joined'
                      ? 'Connect to send reactions'
                      : 'Send a live emoji reaction'
                  }
                  disabled={roomStatus !== 'joined'}
                  className={`w-full sm:w-auto inline-flex flex-col items-center justify-center gap-0.5 sm:gap-1 py-1.5 px-1 sm:px-2.5 sm:min-w-[58px] md:min-w-[70px] rounded-xl border text-[10px] sm:text-[11px] font-medium leading-none transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                    isReactionsOpen
                      ? 'bg-[#0284C7] border-[#0284C7] text-white hover:bg-[#0369A1]'
                      : 'bg-[#FFFFFF] border-[#E2E8F0] text-[#0F172A] hover:bg-[#F0F9FF]'
                  }`}
                >
                  <Smile
                    className={`w-4 h-4 sm:w-[18px] sm:h-[18px] shrink-0 ${
                      isReactionsOpen ? 'text-white' : 'text-[#0284C7]'
                    }`}
                  />
                  <span className="sm:hidden">React</span>
                  <span className="hidden sm:inline">Reactions</span>
                </button>

                {isReactionsOpen && (
                  <div
                    role="menu"
                    aria-label="Emoji reactions"
                    className="absolute bottom-full right-0 sm:left-1/2 sm:right-auto sm:-translate-x-1/2 mb-2.5 z-50 grid grid-cols-4 w-max sm:flex sm:items-center gap-1 p-1.5 rounded-2xl bg-[#FFFFFF] border border-[#E2E8F0] ring-1 ring-[#0284C7]/10 shadow-xl"
                  >
                    {REACTION_OPTIONS.map((option) => (
                      <button
                        key={option.emoji}
                        type="button"
                        role="menuitem"
                        data-reaction-pick={option.emoji}
                        aria-label={option.label}
                        title={option.label}
                        onClick={() => void handlePickReaction(option.emoji)}
                        className="inline-flex items-center justify-center w-10 h-10 sm:w-9 sm:h-9 rounded-xl text-xl hover:bg-[#F0F9FF] hover:ring-1 hover:ring-[#38BDF8]/60 active:scale-95 transition-transform duration-150 hover:scale-110 cursor-pointer"
                      >
                        {option.emoji}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <button
                type="button"
                data-raise-hand-btn
                onClick={() => void toggleRaiseHand()}
                aria-pressed={isLocalHandRaised}
                aria-label={isLocalHandRaised ? 'Lower Hand' : 'Raise Hand'}
                disabled={roomStatus !== 'joined' || isTogglingHand}
                title={isLocalHandRaised ? 'Lower your hand' : 'Raise your hand'}
                className={`inline-flex flex-col items-center justify-center gap-0.5 sm:gap-1 py-1.5 px-1 sm:px-2.5 sm:min-w-[54px] md:min-w-[68px] rounded-xl border text-[10px] sm:text-[11px] font-medium leading-none transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                  isLocalHandRaised
                    ? 'bg-amber-500 border-amber-500 text-white hover:bg-amber-600'
                    : 'bg-[#FFFFFF] border-[#E2E8F0] text-[#0F172A] hover:bg-[#F0F9FF]'
                }`}
              >
                <Hand className="w-4 h-4 sm:w-[18px] sm:h-[18px] shrink-0" />
                <span className="md:hidden">{isLocalHandRaised ? 'Lower' : 'Hand'}</span>
                <span className="hidden md:inline whitespace-nowrap">
                  {isLocalHandRaised ? 'Lower Hand' : 'Raise Hand'}
                </span>
              </button>

              {/* More menu (sm+) */}
              <div ref={moreMenuRef} className="hidden sm:block relative">
                <button
                  type="button"
                  data-more-menu-btn
                  onClick={() => {
                    setIsReactionsOpen(false);
                    setIsMoreOpen((prev) => !prev);
                  }}
                  aria-expanded={isMoreOpen}
                  aria-haspopup="true"
                  aria-label="More options"
                  className={`inline-flex flex-col items-center justify-center gap-1 py-1.5 px-2.5 min-w-[54px] md:min-w-[64px] rounded-xl border text-[11px] font-medium leading-none transition-colors cursor-pointer ${
                    isMoreOpen
                      ? 'bg-[#F0F9FF] border-[#38BDF8]/55 text-[#0F172A]'
                      : 'bg-[#FFFFFF] border-[#E2E8F0] text-[#0F172A] hover:bg-[#F0F9FF]'
                  }`}
                >
                  <MoreHorizontal className="w-[18px] h-[18px] shrink-0" />
                  <span>More</span>
                </button>

                {isMoreOpen && (
                  <div
                    role="menu"
                    aria-label="More meeting controls"
                    className="absolute bottom-full right-0 mb-2.5 w-56 rounded-xl bg-[#FFFFFF] border border-[#E2E8F0] shadow-xl p-1.5 z-50 text-xs space-y-0.5"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setIsMoreOpen(false);
                        setActiveSidePanel('polls');
                      }}
                      className="w-full px-3 py-2 rounded-lg hover:bg-[#FFFFFF] flex items-center justify-between gap-2 text-[#0F172A] font-medium cursor-pointer"
                    >
                      <span className="inline-flex items-center gap-2">
                        <BarChart3 className="w-4 h-4 text-[#0284C7]" />
                        <span>Live Polls</span>
                      </span>
                      {pollsQa.activePollsCount > 0 && (
                        <span className="text-[11px] font-mono font-semibold text-[#0284C7] tabular-nums">
                          {pollsQa.activePollsCount}
                        </span>
                      )}
                    </button>

                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setIsMoreOpen(false);
                        setActiveSidePanel('qa');
                      }}
                      className="w-full px-3 py-2 rounded-lg hover:bg-[#FFFFFF] flex items-center justify-between gap-2 text-[#0F172A] font-medium cursor-pointer"
                    >
                      <span className="inline-flex items-center gap-2">
                        <MessageCircleQuestion className="w-4 h-4 text-[#0284C7]" />
                        <span>Q&amp;A Board</span>
                      </span>
                      {pollsQa.unansweredPublicQuestionsCount > 0 && (
                        <span className="text-[11px] font-mono font-semibold text-[#0F172A] tabular-nums">
                          {pollsQa.unansweredPublicQuestionsCount}
                        </span>
                      )}
                    </button>

                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setIsMoreOpen(false);
                        setActiveSidePanel('ai');
                      }}
                      className="w-full px-3 py-2 rounded-lg hover:bg-[#FFFFFF] flex items-center justify-between gap-2 text-[#0F172A] font-medium cursor-pointer"
                    >
                      <span className="inline-flex items-center gap-2">
                        <ScanFace className="w-4 h-4 text-[#0284C7]" />
                        <span>Face AI Visibility</span>
                      </span>
                      <span
                        className={`w-2 h-2 rounded-full ${getFaceVisibilityDotClass(faceDetection.uiState)}`}
                      />
                    </button>

                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setIsMoreOpen(false);
                        setShowMediaDiagnostics(true);
                      }}
                      className="w-full px-3 py-2 rounded-lg hover:bg-[#FFFFFF] flex items-center gap-2 text-[#0F172A] font-medium cursor-pointer"
                    >
                      <Terminal className="w-4 h-4 text-[#0284C7]" />
                      <span>Media Diagnostics</span>
                    </button>

                    {role === 'host' && (
                      <>
                        <div className="my-1 border-t border-[#E0F2FE]" />
                        <button
                          type="button"
                          role="menuitem"
                          data-more-lock-btn
                          disabled={isLockingMeeting || roomStatus !== 'joined'}
                          onClick={() => {
                            setIsMoreOpen(false);
                            void handleToggleLockMeeting();
                          }}
                          className="w-full px-3 py-2 rounded-lg hover:bg-[#FFFFFF] flex items-center gap-2 text-[#0F172A] font-medium cursor-pointer disabled:opacity-50"
                        >
                          {isMeetingLocked ? (
                            <Unlock className="w-4 h-4 text-amber-600" />
                          ) : (
                            <Lock className="w-4 h-4 text-[#0284C7]" />
                          )}
                          <span>{isMeetingLocked ? 'Unlock Meeting' : 'Lock Meeting'}</span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          data-more-end-btn
                          disabled={roomStatus !== 'joined'}
                          onClick={() => {
                            setIsMoreOpen(false);
                            setShowEndMeetingModal(true);
                          }}
                          className="w-full px-3 py-2 rounded-lg hover:bg-rose-50 flex items-center gap-2 text-rose-600 font-semibold cursor-pointer disabled:opacity-50"
                        >
                          <StopCircle className="w-4 h-4" />
                          <span>End Meeting for Everyone</span>
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Right: Solid Rose Leave Meeting Button */}
            <button
              type="button"
              onClick={() => handleLeave('dashboard')}
              aria-label="Leave Meeting"
              title="Leave Meeting"
              className="inline-flex flex-col sm:flex-row items-center justify-center gap-0.5 sm:gap-2 py-1.5 px-1 sm:px-3.5 md:px-4 sm:py-2.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-[10px] sm:text-xs font-semibold leading-none sm:leading-normal shadow-xs transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <PhoneOff className="w-4 h-4 shrink-0" />
              <span className="md:hidden">Leave</span>
              <span className="hidden md:inline">Leave Meeting</span>
            </button>
          </div>
        </section>
      )}

      {/* Diagnostics & Devices Modal */}
      {diagnosticsModal}

      {/* Remove Participant Confirmation Modal */}
      {participantToRemove && !isBlockedState && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="remove-participant-title"
          data-remove-confirm-modal
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#0F172A]/35 backdrop-blur-xs"
        >
          <div className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-6 max-w-md w-full shadow-2xl space-y-5">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-rose-50 border border-rose-200 flex items-center justify-center text-rose-600 shrink-0">
                  <UserX className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <h3
                    id="remove-participant-title"
                    className="font-display text-base font-bold text-[#0F172A]"
                  >
                    Remove {participantToRemove.displayName}?
                  </h3>
                  <p className="mt-1.5 text-xs text-[#334155] leading-relaxed">
                    @{participantToRemove.username} will be disconnected immediately and cannot rejoin this active meeting unless you explicitly re-invite them.
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={isRemovingParticipant}
                onClick={() => setParticipantToRemove(null)}
                aria-label="Close dialog"
                className="text-[#334155] hover:text-[#0F172A] cursor-pointer disabled:opacity-50"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex items-center justify-end gap-2.5">
              <button
                type="button"
                data-cancel-remove-btn
                disabled={isRemovingParticipant}
                onClick={() => setParticipantToRemove(null)}
                className="px-4 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[#0F172A] text-xs font-semibold cursor-pointer disabled:opacity-60 transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                data-confirm-remove-btn
                disabled={isRemovingParticipant}
                onClick={() => void handleConfirmRemoveParticipant()}
                className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 disabled:opacity-60 text-white text-xs font-semibold cursor-pointer transition-colors"
              >
                {isRemovingParticipant ? 'Removing…' : 'Remove Participant'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* End Meeting for Everyone Confirmation Modal */}
      {showEndMeetingModal && !isBlockedState && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="end-meeting-title"
          data-end-confirm-modal
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#0F172A]/35 backdrop-blur-xs"
        >
          <div className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-6 max-w-md w-full shadow-2xl space-y-5">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3">
                <div className="w-10 h-10 rounded-xl bg-rose-50 border border-rose-200 flex items-center justify-center text-rose-600 shrink-0">
                  <Users className="w-5 h-5" />
                </div>
                <div>
                  <h3
                    id="end-meeting-title"
                    className="font-display text-base font-bold text-[#0F172A]"
                  >
                    End Meeting for Everyone?
                  </h3>
                  <p className="mt-1.5 text-xs text-[#334155] leading-relaxed">
                    This will end the meeting for all participants. They will be disconnected and won&apos;t be able to rejoin. Meeting history and chat records remain preserved.
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={isEndingMeeting}
                onClick={() => setShowEndMeetingModal(false)}
                aria-label="Close dialog"
                className="text-[#334155] hover:text-[#0F172A] cursor-pointer disabled:opacity-50"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex items-center justify-end gap-2.5">
              <button
                type="button"
                data-cancel-end-btn
                disabled={isEndingMeeting}
                onClick={() => setShowEndMeetingModal(false)}
                className="px-4 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[#0F172A] text-xs font-semibold cursor-pointer disabled:opacity-60 transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                data-confirm-end-btn
                disabled={isEndingMeeting}
                onClick={() => void handleConfirmEndMeeting()}
                className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 disabled:opacity-60 text-white text-xs font-semibold cursor-pointer transition-colors"
              >
                {isEndingMeeting ? 'Ending…' : 'End Meeting'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Phase 5 Host-Only Participant Engagement Dashboard overlay (WebRTC stays live underneath) */}
      {role === 'host' && hasEnteredRoom && !isBlockedState && showHostEngagementDashboard && (
        <HostEngagementDashboard
          meetingCode={meetingRecord.meetingCode}
          meetingTitle={meetingRecord.title}
          data={hostEngagementDashboard.data}
          isLoading={hostEngagementDashboard.isLoading}
          isRefreshing={hostEngagementDashboard.isRefreshing}
          error={hostEngagementDashboard.error}
          lastFetchedAt={hostEngagementDashboard.lastFetchedAt}
          onRefresh={hostEngagementDashboard.refresh}
          onClose={() => setShowHostEngagementDashboard(false)}
        />
      )}

      {/* Phase 8 Host-Only Live Attendance & Analytics overlay (WebRTC stays live underneath) */}
      {role === 'host' &&
        hasEnteredRoom &&
        !isBlockedState &&
        showHostAttendanceDashboard &&
        user &&
        token && (
          <AttendanceAnalyticsView
            user={user}
            token={token}
            socket={socket}
            liveOverlayMeetingCode={meetingRecord.meetingCode}
            onCloseLiveOverlay={() => setShowHostAttendanceDashboard(false)}
          />
        )}
    </div>
  );
}
