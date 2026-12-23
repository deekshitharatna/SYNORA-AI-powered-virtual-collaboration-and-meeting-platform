import { useCallback, useEffect, useRef, useState } from 'react';
import type { Socket } from 'socket.io-client';
import { fetchIceServers, type RoomParticipant } from '../services/apiClient';

export type SignalingRoomStatus =
  | 'idle'
  | 'joining'
  | 'joined'
  | 'reconnecting'
  | 'revoked'
  | 'ended'
  | 'error';

export type MediaPermissionStatus =
  | 'idle'
  | 'requesting'
  | 'granted'
  | 'partial'
  | 'denied'
  | 'unavailable'
  | 'unsupported'
  | 'iframe_blocked';

export type DeviceMediaStatus =
  | 'idle'
  | 'ready'
  | 'muted'
  | 'permission_required'
  | 'not_detected'
  | 'in_use'
  | 'unsupported'
  | 'iframe_blocked';

export interface PeerConnectionSnapshot {
  socketId: string;
  username: string;
  displayName: string;
  role: 'host' | 'participant';
  connectionState: RTCPeerConnectionState;
  iceConnectionState: RTCIceConnectionState;
  signalingState: RTCSignalingState;
  audioEnabled: boolean;
  videoEnabled: boolean;
  screenShareEnabled: boolean;
  remoteStream: MediaStream | null;
  audioSendersCount: number;
  videoSendersCount: number;
  audioSenderTrackId: string | null;
  audioSenderEnabled: boolean;
  remoteAudioTracksCount: number;
  remoteAudioTrackDetails: MediaTrackDiagnosticInfo[];
}

export interface RawMediaErrorDetail {
  kind: 'camera' | 'microphone';
  errorName: string;
  errorMessage: string;
  timestamp: string;
  constraint?: string;
  stack?: string;
}

export interface MediaTrackDiagnosticInfo {
  id: string;
  kind: 'audio' | 'video';
  label: string;
  enabled: boolean;
  muted: boolean;
  readyState: MediaStreamTrackState;
}

interface ManagedPeer {
  participant: RoomParticipant;
  pc: RTCPeerConnection;
  isInitiator: boolean;
  readyToNegotiate: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  isSettingRemoteAnswerPending: boolean;
  iceRestartAttempted: boolean;
  negotiationNeededPending: boolean;
  pendingIceCandidates: RTCIceCandidateInit[];
  syncChain: Promise<void>;
  senders: {
    audio?: RTCRtpSender;
    video?: RTCRtpSender;
  };
}

export interface HostMuteRequest {
  meetingCode: string;
  hostUsername: string;
  hostDisplayName: string;
  requestedAt: number;
}

interface UseWebRTCParams {
  socket: Socket | null;
  token: string | null;
  meetingCode: string | null;
  initialIsLocked?: boolean;
  joinEnabled?: boolean;
}

interface ParsedMediaDeviceError {
  status: DeviceMediaStatus;
  label: string;
  message: string;
  isIframeBlocked: boolean;
}

function checkIsSecureContext(): boolean {
  if (typeof window === 'undefined') return true;
  return window.isSecureContext !== false;
}

function checkIsMediaSupported(): boolean {
  if (typeof navigator === 'undefined') return false;
  return Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function');
}

function checkIsScreenShareSupported(): boolean {
  if (typeof navigator === 'undefined') return false;
  return Boolean(
    navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function',
  );
}

function checkDisplayCapturePolicyAllowed(): boolean | null {
  if (typeof document === 'undefined') return null;
  const doc = document as Document & {
    permissionsPolicy?: { allowsFeature(feature: string): boolean };
    featurePolicy?: { allowsFeature(feature: string): boolean };
  };
  if (doc.permissionsPolicy?.allowsFeature) {
    try {
      return doc.permissionsPolicy.allowsFeature('display-capture');
    } catch {
      return null;
    }
  }
  if (doc.featurePolicy?.allowsFeature) {
    try {
      return doc.featurePolicy.allowsFeature('display-capture');
    } catch {
      return null;
    }
  }
  return null;
}

function checkIsInIframe(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

async function queryDevicePermission(
  kind: 'camera' | 'microphone',
): Promise<PermissionState | 'unsupported'> {
  if (typeof navigator === 'undefined' || !navigator.permissions?.query) {
    return 'unsupported';
  }
  try {
    const status = await navigator.permissions.query({ name: kind as PermissionName });
    return status.state;
  } catch {
    return 'unsupported';
  }
}

function parseMediaDeviceError(
  err: unknown,
  kind: 'camera' | 'microphone',
  permState?: PermissionState | 'unsupported',
): ParsedMediaDeviceError {
  if (!checkIsSecureContext()) {
    return {
      status: 'unsupported',
      label: 'Browser does not support media capture.',
      message: 'Camera and microphone capture requires a secure context (HTTPS or localhost).',
      isIframeBlocked: false,
    };
  }

  if (!checkIsMediaSupported()) {
    return {
      status: 'unsupported',
      label: 'Browser does not support media capture.',
      message: 'This browser environment does not support navigator.mediaDevices.getUserMedia().',
      isIframeBlocked: false,
    };
  }

  const name = err instanceof DOMException ? err.name : (err as { name?: string })?.name;
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
  const inIframe = checkIsInIframe();

  const iframeRestrictedKeywords = [
    'permission policy',
    'permissions policy',
    'feature policy',
    'denied by system',
    'in the current context',
    'failed to execute',
    'not allowed by the user agent',
  ];
  const looksLikeIframeBlock =
    inIframe &&
    (permState === 'prompt' ||
      permState === 'unsupported' ||
      iframeRestrictedKeywords.some((kw) => msg.includes(kw)));

  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError': {
      if (inIframe) {
        return {
          status: 'iframe_blocked',
          label: `Embedded Preview: ${kind === 'camera' ? 'Camera' : 'Microphone'} restricted by container iframe.`,
          message:
            `The Google AI Studio preview iframe does not delegate ${kind} access (W3C Permissions Policy). Browser site settings cannot override an iframe sandbox. Open SYNORA in a standalone tab.`,
          isIframeBlocked: true,
        };
      }
      return {
        status: 'permission_required',
        label: `${kind === 'camera' ? 'Camera' : 'Microphone'} permission denied in browser site settings.`,
        message: `${kind === 'camera' ? 'Camera' : 'Microphone'} permission was denied in your browser site settings. Click the address bar icon to allow access.`,
        isIframeBlocked: false,
      };
    }

    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return {
        status: 'not_detected',
        label: kind === 'camera' ? 'No camera detected.' : 'No microphone detected.',
        message: `No ${kind === 'camera' ? 'camera' : 'microphone'} hardware was found on your system. Connect a device and retry.`,
        isIframeBlocked: false,
      };

    case 'NotReadableError':
    case 'TrackStartError':
      return {
        status: 'in_use',
        label: `${kind === 'camera' ? 'Camera' : 'Microphone'} is in use.`,
        message: `${kind === 'camera' ? 'Camera' : 'Microphone'} is already in use by another application or browser tab.`,
        isIframeBlocked: false,
      };

    case 'OverconstrainedError':
    case 'ConstraintNotSatisfiedError':
      return {
        status: 'not_detected',
        label: `Requested ${kind} device unavailable.`,
        message: `The selected ${kind} device could not satisfy requested constraints.`,
        isIframeBlocked: false,
      };

    case 'SecurityError': {
      if (inIframe) {
        return {
          status: 'iframe_blocked',
          label: 'Embedded Preview: Access blocked by container security policy.',
          message: 'The Google AI Studio iframe security policy prevented media device access. Open SYNORA in a standalone tab.',
          isIframeBlocked: true,
        };
      }
      return {
        status: 'unsupported',
        label: 'Browser does not support media capture.',
        message: 'Camera and microphone access blocked by security policy.',
        isIframeBlocked: false,
      };
    }

    case 'TypeError':
      return {
        status: 'unsupported',
        label: 'Browser does not support media capture.',
        message: 'Invalid media capture constraints.',
        isIframeBlocked: false,
      };

    default:
      return {
        status: 'not_detected',
        label: `Unable to access ${kind}.`,
        message: err instanceof Error ? err.message : `Unable to access ${kind}.`,
        isIframeBlocked: false,
      };
  }
}

export function useWebRTC({
  socket,
  token,
  meetingCode,
  initialIsLocked = false,
  joinEnabled = true,
}: UseWebRTCParams) {
  const [roomStatus, setRoomStatus] = useState<SignalingRoomStatus>('idle');
  const [roomError, setRoomError] = useState<string | null>(null);
  const [selfSocketId, setSelfSocketId] = useState<string | null>(null);
  const [participants, setParticipants] = useState<RoomParticipant[]>([]);
  const [peerSnapshots, setPeerSnapshots] = useState<PeerConnectionSnapshot[]>([]);
  const [turnConfigured, setTurnConfigured] = useState<boolean>(false);

  const joinEnabledRef = useRef<boolean>(joinEnabled);
  const mediaInitializedRef = useRef<boolean>(false);
  const emitMeetingJoinRef = useRef<(() => Promise<void>) | null>(null);

  useEffect(() => {
    joinEnabledRef.current = joinEnabled;
    if (joinEnabled && mediaInitializedRef.current && roomStatus === 'idle' && emitMeetingJoinRef.current) {
      void emitMeetingJoinRef.current();
    }
  }, [joinEnabled, roomStatus]);

  // Milestone 3.2 Media State
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [audioEnabled, setAudioEnabled] = useState<boolean>(false);
  const [videoEnabled, setVideoEnabled] = useState<boolean>(false);

  // Phase 3.3 Screen Sharing State
  const [screenStream, setScreenStream] = useState<MediaStream | null>(null);
  const [isScreenSharing, setIsScreenSharing] = useState<boolean>(false);
  const [isStartingScreenShare, setIsStartingScreenShare] = useState<boolean>(false);
  const [screenShareError, setScreenShareError] = useState<string | null>(null);
  const [screenShareIframeBlocked, setScreenShareIframeBlocked] = useState<boolean>(false);
  const [screenShareLabel, setScreenShareLabel] = useState<string | null>(null);
  const [isScreenAudioShared, setIsScreenAudioShared] = useState<boolean>(false);
  const screenShareSupported = checkIsScreenShareSupported();

  // Phase 3.5 Host & Participant Management State
  const [isMeetingLocked, setIsMeetingLocked] = useState<boolean>(Boolean(initialIsLocked));
  const [pendingMuteRequest, setPendingMuteRequest] = useState<HostMuteRequest | null>(null);

  // Granular Media Device Status & Error States
  const [mediaPermission, setMediaPermission] = useState<MediaPermissionStatus>('idle');
  const [mediaError, setMediaError] = useState<string | null>(null);

  const [cameraStatus, setCameraStatus] = useState<DeviceMediaStatus>('idle');
  const [micStatus, setMicStatus] = useState<DeviceMediaStatus>('idle');
  const [cameraStatusLabel, setCameraStatusLabel] = useState<string>('Camera off.');
  const [micStatusLabel, setMicStatusLabel] = useState<string>('Microphone muted.');
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [micError, setMicError] = useState<string | null>(null);
  const [lastCameraErrorDetail, setLastCameraErrorDetail] = useState<RawMediaErrorDetail | null>(null);
  const [lastMicErrorDetail, setLastMicErrorDetail] = useState<RawMediaErrorDetail | null>(null);
  const [isIframeBlocked, setIsIframeBlocked] = useState<boolean>(false);

  const [audioInputs, setAudioInputs] = useState<MediaDeviceInfo[]>([]);
  const [videoInputs, setVideoInputs] = useState<MediaDeviceInfo[]>([]);
  const [selectedAudioDeviceId, setSelectedAudioDeviceId] = useState<string>('');
  const [selectedVideoDeviceId, setSelectedVideoDeviceId] = useState<string>('');

  const peersRef = useRef<Map<string, ManagedPeer>>(new Map());
  const remoteStreamsRef = useRef<Map<string, MediaStream>>(new Map());
  const localStreamRef = useRef<MediaStream | null>(null);
  const screenStreamRef = useRef<MediaStream | null>(null);
  const isScreenSharingRef = useRef<boolean>(false);
  const startingScreenShareRef = useRef<boolean>(false);
  const stoppingScreenShareRef = useRef<boolean>(false);
  const stopScreenShareRef = useRef<() => Promise<void>>(async () => {});
  const audioMixContextRef = useRef<AudioContext | null>(null);
  const audioMixMicGainRef = useRef<GainNode | null>(null);
  const mixedAudioTrackRef = useRef<MediaStreamTrack | null>(null);
  const mixedAudioKeyRef = useRef<string | null>(null);
  const mediaInFlightRef = useRef<Promise<MediaStream | null> | null>(null);
  const audioEnabledRef = useRef<boolean>(false);
  const videoEnabledRef = useRef<boolean>(false);
  const iceServersRef = useRef<RTCIceServer[]>([
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  ]);
  const selfSocketIdRef = useRef<string | null>(null);
  const isMountedRef = useRef<boolean>(true);

  // Synchronized refs to avoid re-triggering connection effects
  const socketRef = useRef<Socket | null>(socket);
  socketRef.current = socket;
  const tokenRef = useRef<string | null>(token);
  tokenRef.current = token;
  const meetingCodeRef = useRef<string | null>(meetingCode);
  meetingCodeRef.current = meetingCode;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const refreshMediaDevices = useCallback(async () => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
      return;
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      if (!isMountedRef.current) return;
      const mics = devices.filter((d) => d.kind === 'audioinput');
      const cams = devices.filter((d) => d.kind === 'videoinput');
      setAudioInputs(mics);
      setVideoInputs(cams);

      const currentAudioId = localStreamRef.current
        ?.getAudioTracks()[0]
        ?.getSettings().deviceId;
      const currentVideoId = localStreamRef.current
        ?.getVideoTracks()[0]
        ?.getSettings().deviceId;

      if (currentAudioId) setSelectedAudioDeviceId(currentAudioId);
      else if (mics[0]?.deviceId) setSelectedAudioDeviceId((prev) => prev || mics[0].deviceId);

      if (currentVideoId) setSelectedVideoDeviceId(currentVideoId);
      else if (cams[0]?.deviceId) setSelectedVideoDeviceId((prev) => prev || cams[0].deviceId);
    } catch {
      // Ignore enumeration failure when blocked
    }
  }, []);

  const syncPeerSnapshots = useCallback(() => {
    const snapshots: PeerConnectionSnapshot[] = [];
    for (const entry of peersRef.current.values()) {
      const remoteStream = remoteStreamsRef.current.get(entry.participant.socketId) ?? null;
      const senders = entry.pc.getSenders();
      const audioSenders = senders.filter((s) => s.track?.kind === 'audio');
      const videoSenders = senders.filter((s) => s.track?.kind === 'video');
      const activeAudioSender = audioSenders[0] ?? entry.senders.audio;

      const remoteAudioTracks = remoteStream ? remoteStream.getAudioTracks() : [];
      const remoteAudioTrackDetails: MediaTrackDiagnosticInfo[] = remoteAudioTracks.map((t) => ({
        id: t.id,
        kind: 'audio',
        label: t.label || 'Remote Audio Track',
        enabled: t.enabled,
        muted: t.muted,
        readyState: t.readyState,
      }));

      snapshots.push({
        socketId: entry.participant.socketId,
        username: entry.participant.username,
        displayName: entry.participant.displayName,
        role: entry.participant.role,
        connectionState: entry.pc.connectionState,
        iceConnectionState: entry.pc.iceConnectionState,
        signalingState: entry.pc.signalingState,
        audioEnabled: Boolean(entry.participant.audioEnabled),
        videoEnabled: Boolean(entry.participant.videoEnabled),
        screenShareEnabled: Boolean(entry.participant.screenShareEnabled),
        remoteStream,
        audioSendersCount: audioSenders.length,
        videoSendersCount: videoSenders.length,
        audioSenderTrackId: activeAudioSender?.track?.id ?? null,
        audioSenderEnabled: activeAudioSender?.track ? activeAudioSender.track.enabled : false,
        remoteAudioTracksCount: remoteAudioTracks.length,
        remoteAudioTrackDetails,
      });
    }
    setPeerSnapshots(snapshots);
  }, []);

  const emitMediaState = useCallback(
    (
      nextAudio: boolean,
      nextVideo: boolean,
      nextScreenShare: boolean = isScreenSharingRef.current,
      ack?: (res: { ok?: boolean; error?: string; screenShareEnabled?: boolean }) => void,
    ) => {
      const activeSock = socketRef.current;
      const activeCode = meetingCodeRef.current;
      if (!activeSock || !activeSock.connected || !activeCode) {
        ack?.({ ok: false, error: 'Not connected to the meeting room.' });
        return;
      }
      const payload = {
        meetingCode: activeCode.trim().toLowerCase(),
        audioEnabled: nextAudio,
        videoEnabled: nextVideo,
        screenShareEnabled: nextScreenShare,
      };
      if (ack) {
        activeSock.emit('media:state', payload, ack);
      } else {
        activeSock.emit('media:state', payload);
      }
    },
    [],
  );

  const closeAudioMixer = useCallback(() => {
    const mixed = mixedAudioTrackRef.current;
    if (mixed) {
      mixed.stop();
      mixedAudioTrackRef.current = null;
    }
    audioMixMicGainRef.current = null;
    mixedAudioKeyRef.current = null;
    const ctx = audioMixContextRef.current;
    if (ctx) {
      audioMixContextRef.current = null;
      if (ctx.state !== 'closed') {
        void ctx.close().catch(() => {});
      }
    }
  }, []);

  // Combines microphone + optional shared system audio into one track so only a single audio sender is ever used
  const resolveOutboundAudioTrack = useCallback(
    (micTrack: MediaStreamTrack | null, screenAudioTrack: MediaStreamTrack | null): MediaStreamTrack | null => {
      const liveMic = micTrack && micTrack.readyState === 'live' ? micTrack : null;
      const liveSys =
        screenAudioTrack && screenAudioTrack.readyState === 'live' ? screenAudioTrack : null;

      if (!liveSys) {
        closeAudioMixer();
        return liveMic;
      }
      if (!liveMic) {
        closeAudioMixer();
        return liveSys;
      }

      const key = `${liveMic.id}:${liveSys.id}`;
      if (
        mixedAudioKeyRef.current === key &&
        mixedAudioTrackRef.current &&
        mixedAudioTrackRef.current.readyState === 'live' &&
        audioMixContextRef.current &&
        audioMixContextRef.current.state !== 'closed'
      ) {
        if (audioMixMicGainRef.current) {
          audioMixMicGainRef.current.gain.value = audioEnabledRef.current ? 1 : 0;
        }
        return mixedAudioTrackRef.current;
      }

      closeAudioMixer();
      try {
        const AudioCtx =
          typeof window !== 'undefined'
            ? window.AudioContext ||
              (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
            : undefined;
        if (!AudioCtx) return liveMic;

        const ctx = new AudioCtx();
        if (ctx.state === 'suspended') {
          void ctx.resume().catch(() => {});
        }
        const dest = ctx.createMediaStreamDestination();

        const micSource = ctx.createMediaStreamSource(new MediaStream([liveMic]));
        const micGain = ctx.createGain();
        micGain.gain.value = audioEnabledRef.current ? 1 : 0;
        micSource.connect(micGain);
        micGain.connect(dest);

        const sysSource = ctx.createMediaStreamSource(new MediaStream([liveSys]));
        const sysGain = ctx.createGain();
        sysGain.gain.value = 1;
        sysSource.connect(sysGain);
        sysGain.connect(dest);

        const mixed = dest.stream.getAudioTracks()[0] ?? null;
        if (!mixed) {
          void ctx.close().catch(() => {});
          return liveMic;
        }

        audioMixContextRef.current = ctx;
        audioMixMicGainRef.current = micGain;
        mixedAudioTrackRef.current = mixed;
        mixedAudioKeyRef.current = key;
        return mixed;
      } catch {
        // Fallback safely to raw microphone track if Web Audio mixing is unavailable
        closeAudioMixer();
        return liveMic;
      }
    },
    [closeAudioMixer],
  );

  const syncTracksToPeer = useCallback(
    (entry: ManagedPeer, stream: MediaStream | null, addMissingTransceivers: boolean): Promise<void> => {
      const run = async () => {
        const pc = entry.pc;
        if (pc.signalingState === 'closed') return;

        // Avoid firing an unrequested offer from a callee before it receives the joiner's initial offer
        if (
          !entry.isInitiator &&
          !addMissingTransceivers &&
          !pc.remoteDescription &&
          !pc.localDescription
        ) {
          return;
        }

        const isActiveTransceiver = (t: RTCRtpTransceiver) =>
          t.direction !== 'stopped' && t.currentDirection !== 'stopped';

        const micTrack = stream?.getAudioTracks().find((t) => t.readyState === 'live') ?? null;
        const activeScreenAudioTrack = isScreenSharingRef.current
          ? (screenStreamRef.current?.getAudioTracks().find((t) => t.readyState === 'live') ?? null)
          : null;
        const audioTrack = resolveOutboundAudioTrack(micTrack, activeScreenAudioTrack);

        const activeScreenTrack = isScreenSharingRef.current
          ? (screenStreamRef.current?.getVideoTracks().find((t) => t.readyState === 'live') ?? null)
          : null;
        const cameraTrack = stream?.getVideoTracks().find((t) => t.readyState === 'live') ?? null;
        const videoTrack = activeScreenTrack ?? cameraTrack;
        const outboundStream = stream ?? screenStreamRef.current;

        const syncKind = async (kind: 'audio' | 'video', track: MediaStreamTrack | null) => {
          if (pc.signalingState === 'closed') return;

          const activeTransceivers = pc.getTransceivers().filter(isActiveTransceiver);
          let sender = entry.senders[kind];
          if (sender && !activeTransceivers.some((t) => t.sender === sender)) {
            sender = undefined;
            delete entry.senders[kind];
          }
          if (!sender) {
            const matchingTransceiver = activeTransceivers.find(
              (t) => t.sender.track?.kind === kind || t.receiver.track?.kind === kind,
            );
            if (matchingTransceiver) {
              sender = matchingTransceiver.sender;
              entry.senders[kind] = sender;
            }
          }

          if (sender) {
            if (sender.track !== track) {
              await sender.replaceTrack(track);
            }
            if (outboundStream && typeof sender.setStreams === 'function') {
              try {
                sender.setStreams(outboundStream);
              } catch {
                // Ignore if setStreams not supported in browser
              }
            }
            const transceiver = activeTransceivers.find((t) => t.sender === sender);
            if (transceiver && isActiveTransceiver(transceiver)) {
              const desiredDirection = track ? 'sendrecv' : 'recvonly';
              if (transceiver.direction !== desiredDirection) {
                transceiver.direction = desiredDirection;
              }
            }
            return;
          }

          if (track && outboundStream) {
            const existingSender = pc
              .getSenders()
              .find(
                (s) =>
                  (s.track === track || s.track?.kind === kind) &&
                  activeTransceivers.some((t) => t.sender === s),
              );
            if (existingSender) {
              entry.senders[kind] = existingSender;
              if (existingSender.track !== track) {
                await existingSender.replaceTrack(track);
              }
              if (typeof existingSender.setStreams === 'function') {
                try {
                  existingSender.setStreams(outboundStream);
                } catch {
                  // Ignore
                }
              }
            } else {
              entry.senders[kind] = pc.addTrack(track, outboundStream);
            }
          } else if (addMissingTransceivers) {
            const existingTransceiver = activeTransceivers.find(
              (t) => t.receiver.track?.kind === kind || t.sender.track?.kind === kind,
            );
            if (existingTransceiver) {
              entry.senders[kind] = existingTransceiver.sender;
              if (track) {
                await existingTransceiver.sender.replaceTrack(track);
              }
              existingTransceiver.direction = track ? 'sendrecv' : 'recvonly';
            } else {
              const transceiver = pc.addTransceiver(kind, {
                direction: track ? 'sendrecv' : 'recvonly',
                streams: outboundStream ? [outboundStream] : [],
              });
              entry.senders[kind] = transceiver.sender;
              if (track) {
                await transceiver.sender.replaceTrack(track);
              }
            }
          }
        };

        await syncKind('audio', audioTrack);
        await syncKind('video', videoTrack);
      };

      const next = entry.syncChain.then(run, run);
      entry.syncChain = next.catch(() => {});
      return next;
    },
    [resolveOutboundAudioTrack],
  );

  const syncLocalStreamToAllPeers = useCallback(
    async (stream: MediaStream | null) => {
      const tasks: Array<Promise<void>> = [];
      for (const entry of peersRef.current.values()) {
        tasks.push(syncTracksToPeer(entry, stream, false));
      }
      await Promise.allSettled(tasks);
      if (isMountedRef.current) {
        syncPeerSnapshots();
      }
    },
    [syncPeerSnapshots, syncTracksToPeer],
  );

  const clearScreenShareTracks = useCallback(() => {
    closeAudioMixer();
    const activeScreen = screenStreamRef.current;
    if (activeScreen) {
      for (const track of activeScreen.getTracks()) {
        track.onended = null;
        track.stop();
      }
      screenStreamRef.current = null;
    }
    isScreenSharingRef.current = false;
    setScreenStream(null);
    setIsScreenSharing(false);
    setIsScreenAudioShared(false);
    setScreenShareLabel(null);
  }, [closeAudioMixer]);

  const stopLocalMedia = useCallback(() => {
    clearScreenShareTracks();
    setScreenShareError(null);
    setScreenShareIframeBlocked(false);

    const current = localStreamRef.current;
    if (current) {
      for (const track of current.getTracks()) {
        track.stop();
      }
      localStreamRef.current = null;
    }
    audioEnabledRef.current = false;
    videoEnabledRef.current = false;
    setLocalStream(null);
    setAudioEnabled(false);
    setVideoEnabled(false);
    setCameraStatus('idle');
    setMicStatus('idle');
    setCameraStatusLabel('Camera off.');
    setMicStatusLabel('Microphone muted.');
  }, [clearScreenShareTracks]);

  // Separate Decoupled Audio Acquisition
  const acquireAudioTrack = useCallback(
    async (
      preferredDeviceId?: string,
    ): Promise<{ track: MediaStreamTrack | null; error: ParsedMediaDeviceError | null }> => {
      if (!checkIsSecureContext() || !checkIsMediaSupported()) {
        const err = parseMediaDeviceError(new Error('Media unsupported'), 'microphone');
        return { track: null, error: err };
      }

      const permState = await queryDevicePermission('microphone');
      const constraints: MediaTrackConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      };
      if (preferredDeviceId) {
        constraints.deviceId = { ideal: preferredDeviceId };
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: constraints,
          video: false,
        });
        const track = stream.getAudioTracks()[0] ?? null;
        setLastMicErrorDetail(null);
        return { track, error: null };
      } catch (err) {
        const errName = (err as DOMException)?.name || (err as Error)?.name || 'UnknownError';
        const errMsg = (err as Error)?.message || String(err);
        setLastMicErrorDetail({
          kind: 'microphone',
          errorName: errName,
          errorMessage: errMsg,
          constraint: (err as OverconstrainedError)?.constraint,
          stack: (err as Error)?.stack,
          timestamp: new Date().toLocaleTimeString(),
        });
        if (preferredDeviceId && (err as { name?: string })?.name === 'OverconstrainedError') {
          try {
            const fallbackStream = await navigator.mediaDevices.getUserMedia({
              audio: true,
              video: false,
            });
            const track = fallbackStream.getAudioTracks()[0] ?? null;
            setLastMicErrorDetail(null);
            return { track, error: null };
          } catch (fallbackErr) {
            const parsed = parseMediaDeviceError(fallbackErr, 'microphone', permState);
            return { track: null, error: parsed };
          }
        }
        const parsed = parseMediaDeviceError(err, 'microphone', permState);
        return { track: null, error: parsed };
      }
    },
    [],
  );

  // Separate Decoupled Video Acquisition
  const acquireVideoTrack = useCallback(
    async (
      preferredDeviceId?: string,
    ): Promise<{ track: MediaStreamTrack | null; error: ParsedMediaDeviceError | null }> => {
      if (!checkIsSecureContext() || !checkIsMediaSupported()) {
        const err = parseMediaDeviceError(new Error('Media unsupported'), 'camera');
        return { track: null, error: err };
      }

      const permState = await queryDevicePermission('camera');
      const constraints: MediaTrackConstraints = {
        width: { ideal: 1280, max: 1920 },
        height: { ideal: 720, max: 1080 },
      };
      if (preferredDeviceId) {
        constraints.deviceId = { ideal: preferredDeviceId };
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: constraints,
          audio: false,
        });
        const track = stream.getVideoTracks()[0] ?? null;
        setLastCameraErrorDetail(null);
        return { track, error: null };
      } catch (err) {
        const errName = (err as DOMException)?.name || (err as Error)?.name || 'UnknownError';
        const errMsg = (err as Error)?.message || String(err);
        setLastCameraErrorDetail({
          kind: 'camera',
          errorName: errName,
          errorMessage: errMsg,
          constraint: (err as OverconstrainedError)?.constraint,
          stack: (err as Error)?.stack,
          timestamp: new Date().toLocaleTimeString(),
        });
        if (preferredDeviceId && (err as { name?: string })?.name === 'OverconstrainedError') {
          try {
            const fallbackStream = await navigator.mediaDevices.getUserMedia({
              video: true,
              audio: false,
            });
            const track = fallbackStream.getVideoTracks()[0] ?? null;
            setLastCameraErrorDetail(null);
            return { track, error: null };
          } catch (fallbackErr) {
            const parsed = parseMediaDeviceError(fallbackErr, 'camera', permState);
            return { track: null, error: parsed };
          }
        }
        const parsed = parseMediaDeviceError(err, 'camera', permState);
        return { track: null, error: parsed };
      }
    },
    [],
  );

  // Attaches track without destroying working track of the opposite kind
  const attachTrackToLocalStream = useCallback(
    async (track: MediaStreamTrack, kind: 'audio' | 'video') => {
      const current = localStreamRef.current;
      const remainingTracks: MediaStreamTrack[] = [];
      if (current) {
        for (const t of current.getTracks()) {
          if (t.kind === kind) {
            if (t !== track) t.stop();
          } else {
            remainingTracks.push(t);
          }
        }
      }
      const nextStream = new MediaStream([...remainingTracks, track]);
      localStreamRef.current = nextStream;
      setLocalStream(nextStream);

      if (kind === 'audio') {
        audioEnabledRef.current = track.enabled;
        setAudioEnabled(track.enabled);
        setMicStatus(track.enabled ? 'ready' : 'muted');
        setMicStatusLabel(track.enabled ? 'Microphone ready.' : 'Microphone muted.');
        setMicError(null);
      } else {
        videoEnabledRef.current = track.enabled;
        setVideoEnabled(track.enabled);
        setCameraStatus(track.enabled ? 'ready' : 'muted');
        setCameraStatusLabel(track.enabled ? 'Camera ready.' : 'Camera off.');
        setCameraError(null);
      }

      emitMediaState(
        audioEnabledRef.current,
        videoEnabledRef.current,
        isScreenSharingRef.current,
      );
      await syncLocalStreamToAllPeers(nextStream);
      await refreshMediaDevices();
      return nextStream;
    },
    [emitMediaState, refreshMediaDevices, syncLocalStreamToAllPeers],
  );

  // Decoupled acquire for microphone only
  const acquireAudioOnly = useCallback(
    async (preferredDeviceId?: string): Promise<MediaStreamTrack | null> => {
      setMicStatus('idle');
      setMicError(null);
      const { track, error } = await acquireAudioTrack(preferredDeviceId || selectedAudioDeviceId);
      if (!isMountedRef.current) {
        track?.stop();
        return null;
      }
      if (track) {
        await attachTrackToLocalStream(track, 'audio');
        return track;
      }
      if (error) {
        setMicStatus(error.status);
        setMicStatusLabel(error.label);
        setMicError(error.message);
        if (error.isIframeBlocked) setIsIframeBlocked(true);
      }
      return null;
    },
    [acquireAudioTrack, attachTrackToLocalStream, selectedAudioDeviceId],
  );

  // Decoupled acquire for camera only
  const acquireVideoOnly = useCallback(
    async (preferredDeviceId?: string): Promise<MediaStreamTrack | null> => {
      setCameraStatus('idle');
      setCameraError(null);
      const { track, error } = await acquireVideoTrack(preferredDeviceId || selectedVideoDeviceId);
      if (!isMountedRef.current) {
        track?.stop();
        return null;
      }
      if (track) {
        await attachTrackToLocalStream(track, 'video');
        return track;
      }
      if (error) {
        setCameraStatus(error.status);
        setCameraStatusLabel(error.label);
        setCameraError(error.message);
        if (error.isIframeBlocked) setIsIframeBlocked(true);
      }
      return null;
    },
    [acquireVideoTrack, attachTrackToLocalStream, selectedVideoDeviceId],
  );

  // Full media acquisition with decoupled audio & video fallbacks
  const acquireLocalMedia = useCallback(
    async (opts?: { audioDeviceId?: string; videoDeviceId?: string }): Promise<MediaStream | null> => {
      if (mediaInFlightRef.current) {
        return mediaInFlightRef.current;
      }

      const task = (async (): Promise<MediaStream | null> => {
        setMediaPermission('requesting');
        setMediaError(null);

        if (!checkIsSecureContext()) {
          const msg =
            'Browser does not support media capture: Secure HTTPS or localhost context required.';
          setMediaPermission('unsupported');
          setCameraStatus('unsupported');
          setMicStatus('unsupported');
          setCameraStatusLabel('Browser does not support media capture.');
          setMicStatusLabel('Browser does not support media capture.');
          setCameraError(msg);
          setMicError(msg);
          setMediaError(msg);
          return null;
        }

        if (!checkIsMediaSupported()) {
          const msg =
            'Browser does not support media capture: navigator.mediaDevices.getUserMedia is unavailable.';
          setMediaPermission('unsupported');
          setCameraStatus('unsupported');
          setMicStatus('unsupported');
          setCameraStatusLabel('Browser does not support media capture.');
          setMicStatusLabel('Browser does not support media capture.');
          setCameraError(msg);
          setMicError(msg);
          setMediaError(msg);
          return null;
        }

        // Run audio and video requests independently so one failure never blocks the other
        const [audioResult, videoResult] = await Promise.all([
          acquireAudioTrack(opts?.audioDeviceId || selectedAudioDeviceId),
          acquireVideoTrack(opts?.videoDeviceId || selectedVideoDeviceId),
        ]);

        if (!isMountedRef.current) {
          audioResult.track?.stop();
          videoResult.track?.stop();
          return null;
        }

        const audioTrack = audioResult.track;
        const videoTrack = videoResult.track;

        const acquiredTracks: MediaStreamTrack[] = [];

        if (audioTrack) {
          acquiredTracks.push(audioTrack);
          audioEnabledRef.current = true;
          setAudioEnabled(true);
          setMicStatus('ready');
          setMicStatusLabel('Microphone ready.');
          setMicError(null);
        } else if (audioResult.error) {
          audioEnabledRef.current = false;
          setAudioEnabled(false);
          setMicStatus(audioResult.error.status);
          setMicStatusLabel(audioResult.error.label);
          setMicError(audioResult.error.message);
          if (audioResult.error.isIframeBlocked) setIsIframeBlocked(true);
        }

        if (videoTrack) {
          acquiredTracks.push(videoTrack);
          videoEnabledRef.current = true;
          setVideoEnabled(true);
          setCameraStatus('ready');
          setCameraStatusLabel('Camera ready.');
          setCameraError(null);
        } else if (videoResult.error) {
          videoEnabledRef.current = false;
          setVideoEnabled(false);
          setCameraStatus(videoResult.error.status);
          setCameraStatusLabel(videoResult.error.label);
          setCameraError(videoResult.error.message);
          if (videoResult.error.isIframeBlocked) setIsIframeBlocked(true);
        }

        // Stop previous tracks of corresponding kind
        if (localStreamRef.current) {
          for (const oldT of localStreamRef.current.getTracks()) {
            if (oldT.kind === 'audio' && audioTrack && oldT !== audioTrack) oldT.stop();
            if (oldT.kind === 'video' && videoTrack && oldT !== videoTrack) oldT.stop();
          }
        }

        let newStream: MediaStream | null = null;
        if (acquiredTracks.length > 0) {
          newStream = new MediaStream(acquiredTracks);
          localStreamRef.current = newStream;
          setLocalStream(newStream);
        } else {
          localStreamRef.current = null;
          setLocalStream(null);
        }

        // Derive composite mediaPermission & mediaError
        if (audioTrack && videoTrack) {
          setMediaPermission('granted');
          setMediaError(null);
        } else if (audioTrack && !videoTrack) {
          setMediaPermission('partial');
          setMediaError(
            videoResult.error?.message || 'Camera unavailable — joined with microphone audio only.',
          );
        } else if (!audioTrack && videoTrack) {
          setMediaPermission('partial');
          setMediaError(
            audioResult.error?.message || 'Microphone unavailable — joined with camera video only.',
          );
        } else {
          // Both failed
          if (audioResult.error?.isIframeBlocked || videoResult.error?.isIframeBlocked) {
            setMediaPermission('iframe_blocked');
            setMediaError(
              'Media access unavailable in the current preview environment. Open the meeting directly in a new tab.',
            );
          } else if (
            audioResult.error?.status === 'permission_required' ||
            videoResult.error?.status === 'permission_required'
          ) {
            setMediaPermission('denied');
            setMediaError(
              audioResult.error?.message ||
                videoResult.error?.message ||
                'Camera or microphone permission was denied. Allow access in site settings and click Retry Devices.',
            );
          } else if (
            audioResult.error?.status === 'unsupported' ||
            videoResult.error?.status === 'unsupported'
          ) {
            setMediaPermission('unsupported');
            setMediaError('Browser does not support media capture.');
          } else {
            setMediaPermission('unavailable');
            setMediaError(
              audioResult.error?.message ||
                videoResult.error?.message ||
                'No camera or microphone hardware detected.',
            );
          }
        }

        emitMediaState(Boolean(audioTrack), Boolean(videoTrack));
        await syncLocalStreamToAllPeers(newStream);
        await refreshMediaDevices();

        return newStream;
      })();

      mediaInFlightRef.current = task;
      try {
        return await task;
      } finally {
        if (mediaInFlightRef.current === task) {
          mediaInFlightRef.current = null;
        }
      }
    },
    [
      acquireAudioTrack,
      acquireVideoTrack,
      emitMediaState,
      refreshMediaDevices,
      selectedAudioDeviceId,
      selectedVideoDeviceId,
      syncLocalStreamToAllPeers,
    ],
  );

  const closePeer = useCallback(
    (remoteSocketId: string) => {
      const existing = peersRef.current.get(remoteSocketId);
      if (existing) {
        existing.pc.onicecandidate = null;
        existing.pc.onnegotiationneeded = null;
        existing.pc.onconnectionstatechange = null;
        existing.pc.oniceconnectionstatechange = null;
        existing.pc.onsignalingstatechange = null;
        existing.pc.ontrack = null;
        existing.pc.close();
        peersRef.current.delete(remoteSocketId);
      }
      const stream = remoteStreamsRef.current.get(remoteSocketId);
      if (stream) {
        stream.getTracks().forEach((track) => track.stop());
      }
      remoteStreamsRef.current.delete(remoteSocketId);
      syncPeerSnapshots();
    },
    [syncPeerSnapshots],
  );

  const closeAllPeers = useCallback(() => {
    for (const sockId of Array.from(peersRef.current.keys())) {
      closePeer(sockId);
    }
    for (const stream of remoteStreamsRef.current.values()) {
      stream.getTracks().forEach((track) => track.stop());
    }
    remoteStreamsRef.current.clear();
  }, [closePeer]);

  const createManagedPeer = useCallback(
    (participant: RoomParticipant, activeSocket: Socket, code: string, initiateOffer: boolean) => {
      const existing = peersRef.current.get(participant.socketId);
      if (existing) {
        existing.participant = {
          ...existing.participant,
          ...participant,
          audioEnabled: participant.audioEnabled ?? existing.participant.audioEnabled,
          videoEnabled: participant.videoEnabled ?? existing.participant.videoEnabled,
          screenShareEnabled:
            participant.screenShareEnabled ?? existing.participant.screenShareEnabled,
        };
        return existing;
      }

      const pc = new RTCPeerConnection({
        iceServers: iceServersRef.current,
      });

      const entry: ManagedPeer = {
        participant,
        pc,
        isInitiator: initiateOffer,
        readyToNegotiate: false,
        makingOffer: false,
        ignoreOffer: false,
        isSettingRemoteAnswerPending: false,
        iceRestartAttempted: false,
        negotiationNeededPending: false,
        pendingIceCandidates: [],
        syncChain: Promise.resolve(),
        senders: {},
      };

      peersRef.current.set(participant.socketId, entry);

      pc.ontrack = (event) => {
        let remoteStream = remoteStreamsRef.current.get(participant.socketId);
        if (!remoteStream) {
          remoteStream = new MediaStream();
          remoteStreamsRef.current.set(participant.socketId, remoteStream);
        }

        const incomingTrack = event.track;
        let changed = false;

        const alreadyHas = remoteStream.getTracks().some((t) => t.id === incomingTrack.id);
        if (!alreadyHas) {
          remoteStream.addTrack(incomingTrack);
          changed = true;
        }

        if (event.streams && event.streams[0]) {
          for (const sTrack of event.streams[0].getTracks()) {
            if (!remoteStream.getTracks().some((t) => t.id === sTrack.id)) {
              remoteStream.addTrack(sTrack);
              changed = true;
            }
          }
        }

        incomingTrack.onmute = () => syncPeerSnapshots();
        incomingTrack.onunmute = () => syncPeerSnapshots();
        incomingTrack.onended = () => {
          remoteStream?.removeTrack(incomingTrack);
          syncPeerSnapshots();
        };

        if (changed) {
          remoteStreamsRef.current.set(
            participant.socketId,
            new MediaStream(remoteStream.getTracks()),
          );
        }
        syncPeerSnapshots();
      };

      pc.onicecandidate = (event) => {
        if (event.candidate) {
          activeSocket.emit('webrtc:ice-candidate', {
            meetingCode: code,
            targetSocketId: participant.socketId,
            candidate: event.candidate.toJSON(),
          });
        }
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'connected') {
          entry.iceRestartAttempted = false;
        }
        syncPeerSnapshots();
      };

      pc.oniceconnectionstatechange = () => {
        if (
          pc.iceConnectionState === 'failed' &&
          !entry.iceRestartAttempted &&
          pc.signalingState === 'stable' &&
          typeof pc.restartIce === 'function'
        ) {
          entry.iceRestartAttempted = true;
          pc.restartIce();
        }
        syncPeerSnapshots();
      };

      const triggerNegotiation = async () => {
        if (pc.signalingState === 'closed') return;
        if (!entry.readyToNegotiate || entry.makingOffer || pc.signalingState !== 'stable') {
          entry.negotiationNeededPending = true;
          return;
        }
        try {
          entry.makingOffer = true;
          await pc.setLocalDescription();
          if (pc.localDescription) {
            activeSocket.emit('webrtc:offer', {
              meetingCode: code,
              targetSocketId: participant.socketId,
              sdp: pc.localDescription.toJSON(),
            });
          }
        } catch {
          // Handled gracefully during teardown
        } finally {
          entry.makingOffer = false;
        }
      };

      pc.onsignalingstatechange = () => {
        if (
          entry.readyToNegotiate &&
          pc.signalingState === 'stable' &&
          entry.negotiationNeededPending
        ) {
          entry.negotiationNeededPending = false;
          void triggerNegotiation();
        }
        syncPeerSnapshots();
      };

      pc.onnegotiationneeded = () => {
        void triggerNegotiation();
      };

      if (initiateOffer) {
        // Attach audio/video transceivers and data channel before emitting the initial offer
        void (async () => {
          await syncTracksToPeer(entry, localStreamRef.current, true);
          if (pc.signalingState === 'closed') return;
          pc.createDataChannel('synora-signaling');
          entry.readyToNegotiate = true;
          entry.negotiationNeededPending = false;
          await triggerNegotiation();
        })();
      }

      syncPeerSnapshots();
      return entry;
    },
    [syncPeerSnapshots, syncTracksToPeer],
  );

  const toggleAudio = useCallback(async () => {
    const stream = localStreamRef.current;
    const audioTrack = stream?.getAudioTracks()[0];

    if (!audioTrack) {
      await acquireAudioOnly(selectedAudioDeviceId);
      return;
    }

    const next = !audioTrack.enabled;
    audioTrack.enabled = next;
    if (audioMixMicGainRef.current) {
      audioMixMicGainRef.current.gain.value = next ? 1 : 0;
    }
    audioEnabledRef.current = next;
    setAudioEnabled(next);
    setMicStatus(next ? 'ready' : 'muted');
    setMicStatusLabel(next ? 'Microphone ready.' : 'Microphone muted.');
    emitMediaState(next, videoEnabledRef.current);
  }, [acquireAudioOnly, emitMediaState, selectedAudioDeviceId]);

  const toggleVideo = useCallback(async () => {
    const stream = localStreamRef.current;
    const videoTrack = stream?.getVideoTracks()[0];

    if (!videoTrack) {
      await acquireVideoOnly(selectedVideoDeviceId);
      return;
    }

    const next = !videoTrack.enabled;
    videoTrack.enabled = next;
    videoEnabledRef.current = next;
    setVideoEnabled(next);
    setCameraStatus(next ? 'ready' : 'muted');
    setCameraStatusLabel(next ? 'Camera ready.' : 'Camera off.');
    emitMediaState(audioEnabledRef.current, next, isScreenSharingRef.current);
  }, [acquireVideoOnly, emitMediaState, selectedVideoDeviceId]);

  const stopScreenShare = useCallback(async () => {
    if (stoppingScreenShareRef.current) return;
    if (!isScreenSharingRef.current && !screenStreamRef.current) return;

    stoppingScreenShareRef.current = true;
    try {
      clearScreenShareTracks();
      setScreenShareError(null);
      setScreenShareIframeBlocked(false);

      // Update local self entry in participants list
      const mySocketId = selfSocketIdRef.current;
      if (mySocketId) {
        setParticipants((prev) =>
          prev.map((p) => (p.socketId === mySocketId ? { ...p, screenShareEnabled: false } : p)),
        );
      }

      // Notify room immediately that presentation stopped
      emitMediaState(audioEnabledRef.current, videoEnabledRef.current, false);

      // Restore camera track on existing video sender (re-acquire only if camera was expected on but ended)
      const liveCameraTrack = localStreamRef.current
        ?.getVideoTracks()
        .find((t) => t.readyState === 'live');

      if (liveCameraTrack) {
        await syncLocalStreamToAllPeers(localStreamRef.current);
      } else if (videoEnabledRef.current) {
        const restored = await acquireVideoOnly(selectedVideoDeviceId || undefined);
        if (!restored && isMountedRef.current) {
          videoEnabledRef.current = false;
          setVideoEnabled(false);
          emitMediaState(audioEnabledRef.current, false, false);
          await syncLocalStreamToAllPeers(localStreamRef.current);
        }
      } else {
        await syncLocalStreamToAllPeers(localStreamRef.current);
      }
    } finally {
      stoppingScreenShareRef.current = false;
    }
  }, [
    acquireVideoOnly,
    clearScreenShareTracks,
    emitMediaState,
    selectedVideoDeviceId,
    syncLocalStreamToAllPeers,
  ]);

  stopScreenShareRef.current = stopScreenShare;

  const startScreenShare = useCallback(async () => {
    if (isScreenSharingRef.current || startingScreenShareRef.current) return;

    setScreenShareError(null);
    setScreenShareIframeBlocked(false);

    if (!socketRef.current || !socketRef.current.connected) {
      setScreenShareError('Connect to the meeting room before starting screen sharing.');
      return;
    }

    const otherSharer = Array.from(peersRef.current.values()).find(
      (entry) => entry.participant.screenShareEnabled,
    );
    if (otherSharer) {
      setScreenShareError(
        `${otherSharer.participant.displayName} (@${otherSharer.participant.username}) is already sharing their screen.`,
      );
      return;
    }

    if (!checkIsSecureContext()) {
      setScreenShareError('Screen sharing requires a secure HTTPS or localhost connection.');
      return;
    }

    if (!checkIsScreenShareSupported()) {
      setScreenShareError('Screen sharing is not supported in this browser or device.');
      return;
    }

    const inIframe = checkIsInIframe();
    const policyAllowed = checkDisplayCapturePolicyAllowed();
    if (inIframe && policyAllowed === false) {
      setScreenShareIframeBlocked(true);
      setScreenShareError(
        'Screen sharing is restricted by the embedded preview iframe. Open SYNORA in a new browser tab to share your screen.',
      );
      return;
    }

    const startedForCode = meetingCodeRef.current;
    startingScreenShareRef.current = true;
    setIsStartingScreenShare(true);

    let displayStream: MediaStream | null = null;
    try {
      // Request video capture and optional system/tab audio where supported
      try {
        displayStream = await navigator.mediaDevices.getDisplayMedia({
          video: true,
          audio: true,
        });
      } catch (audioCapErr) {
        const audioErrName =
          (audioCapErr as DOMException)?.name || (audioCapErr as Error)?.name || '';
        if (
          audioErrName === 'TypeError' ||
          audioErrName === 'NotSupportedError' ||
          audioErrName === 'OverconstrainedError'
        ) {
          displayStream = await navigator.mediaDevices.getDisplayMedia({
            video: true,
            audio: false,
          });
        } else {
          throw audioCapErr;
        }
      }
    } catch (err) {
      if (!isMountedRef.current) return;
      const errName = (err as DOMException)?.name || (err as Error)?.name || 'UnknownError';
      const errMsg = ((err as Error)?.message || String(err || '')).toLowerCase();

      if (errName === 'AbortError') {
        // User dismissed the screen picker
        return;
      }

      if (
        inIframe &&
        (errName === 'SecurityError' ||
          errMsg.includes('display-capture') ||
          errMsg.includes('permissions policy') ||
          errMsg.includes('feature policy') ||
          errMsg.includes('disallowed'))
      ) {
        setScreenShareIframeBlocked(true);
        setScreenShareError(
          'Screen sharing is restricted by the embedded preview iframe. Open SYNORA in a new browser tab to share your screen.',
        );
      } else if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') {
        setScreenShareError(
          'Screen sharing was cancelled or denied. If you did not cancel, allow screen sharing in your browser or system privacy settings and try again.',
        );
      } else if (errName === 'NotFoundError') {
        setScreenShareError('No shareable screen, window, or browser tab was found.');
      } else if (errName === 'NotReadableError') {
        setScreenShareError(
          'Unable to capture the selected screen or window. Try choosing a different source.',
        );
      } else if (errName === 'InvalidStateError' || errName === 'SecurityError') {
        setScreenShareError(
          'Screen sharing was blocked by the browser security context. Open SYNORA in a direct tab and try again.',
        );
      } else {
        setScreenShareError(
          err instanceof Error ? err.message : 'Unable to start screen sharing.',
        );
      }
      return;
    } finally {
      startingScreenShareRef.current = false;
      if (isMountedRef.current) {
        setIsStartingScreenShare(false);
      }
    }

    // Abort cleanly if user left the meeting or unmounted while picker was open
    if (
      !displayStream ||
      !isMountedRef.current ||
      meetingCodeRef.current !== startedForCode ||
      !socketRef.current?.connected
    ) {
      displayStream?.getTracks().forEach((t) => t.stop());
      return;
    }

    const screenTrack = displayStream.getVideoTracks()[0];
    if (!screenTrack || screenTrack.readyState !== 'live') {
      displayStream.getTracks().forEach((t) => t.stop());
      setScreenShareError('No active video track was returned for the selected screen.');
      return;
    }

    // Keep optional primary system/tab audio track if provided; stop any extra redundant tracks
    const screenAudioTrack =
      displayStream.getAudioTracks().find((t) => t.readyState === 'live') ?? null;
    for (const extraTrack of displayStream.getTracks()) {
      if (extraTrack !== screenTrack && extraTrack !== screenAudioTrack) {
        extraTrack.stop();
        displayStream.removeTrack(extraTrack);
      }
    }

    // Hint encoder to prioritize crisp text/detail for shared screens
    if ('contentHint' in screenTrack) {
      try {
        screenTrack.contentHint = 'detail';
      } catch {
        // Ignore if read-only in this browser
      }
    }

    // Confirm with server before replacing peer senders (enforces single active presenter)
    const serverAck = await new Promise<{ ok?: boolean; error?: string }>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve({
            ok: false,
            error: 'Timed out waiting for the meeting room to confirm screen sharing. Please try again.',
          });
        }
      }, 5000);

      emitMediaState(audioEnabledRef.current, videoEnabledRef.current, true, (res) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(res ?? { ok: false, error: 'Invalid response from meeting server.' });
        }
      });
    });

    if (
      !isMountedRef.current ||
      meetingCodeRef.current !== startedForCode ||
      screenTrack.readyState !== 'live'
    ) {
      if (serverAck.ok !== false && socketRef.current?.connected && meetingCodeRef.current === startedForCode) {
        emitMediaState(audioEnabledRef.current, videoEnabledRef.current, false);
      }
      displayStream.getTracks().forEach((t) => t.stop());
      return;
    }

    if (serverAck.ok === false) {
      displayStream.getTracks().forEach((t) => t.stop());
      setScreenShareError(serverAck.error || 'Unable to start screen sharing right now.');
      return;
    }

    screenTrack.onended = () => {
      void stopScreenShareRef.current();
    };

    if (screenAudioTrack) {
      screenAudioTrack.onended = () => {
        screenAudioTrack.onended = null;
        if (screenStreamRef.current) {
          screenStreamRef.current.removeTrack(screenAudioTrack);
        }
        closeAudioMixer();
        if (isMountedRef.current) {
          setIsScreenAudioShared(false);
        }
        if (isScreenSharingRef.current) {
          void syncLocalStreamToAllPeers(localStreamRef.current);
        }
      };
    }

    screenStreamRef.current = displayStream;
    isScreenSharingRef.current = true;
    setScreenStream(displayStream);
    setIsScreenSharing(true);
    setIsScreenAudioShared(Boolean(screenAudioTrack));
    setScreenShareLabel(screenTrack.label || 'Shared Screen');
    setScreenShareError(null);

    const mySocketId = selfSocketIdRef.current;
    if (mySocketId) {
      setParticipants((prev) =>
        prev.map((p) => (p.socketId === mySocketId ? { ...p, screenShareEnabled: true } : p)),
      );
    }

    await syncLocalStreamToAllPeers(localStreamRef.current);
  }, [closeAudioMixer, emitMediaState, syncLocalStreamToAllPeers]);

  const dismissScreenShareError = useCallback(() => {
    setScreenShareError(null);
    setScreenShareIframeBlocked(false);
  }, []);

  const switchMediaDevice = useCallback(
    async (kind: 'audio' | 'video', deviceId: string) => {
      if (!deviceId || !navigator.mediaDevices?.getUserMedia) return;
      try {
        const replacement = await navigator.mediaDevices.getUserMedia(
          kind === 'audio'
            ? {
                audio: {
                  deviceId: { ideal: deviceId },
                  echoCancellation: true,
                  noiseSuppression: true,
                },
              }
            : {
                video: {
                  deviceId: { ideal: deviceId },
                  width: { ideal: 1280 },
                  height: { ideal: 720 },
                },
              },
        );

        const newTrack =
          kind === 'audio' ? replacement.getAudioTracks()[0] : replacement.getVideoTracks()[0];
        if (!newTrack) return;

        newTrack.enabled =
          kind === 'audio' ? audioEnabledRef.current : videoEnabledRef.current;

        await attachTrackToLocalStream(newTrack, kind);

        if (kind === 'audio') {
          setSelectedAudioDeviceId(deviceId);
          setMicError(null);
        } else {
          setSelectedVideoDeviceId(deviceId);
          setCameraError(null);
        }
      } catch (err) {
        const info = parseMediaDeviceError(err, kind === 'audio' ? 'microphone' : 'camera');
        if (kind === 'audio') {
          setMicError(info.message);
          setMicStatus(info.status);
          setMicStatusLabel(info.label);
        } else {
          setCameraError(info.message);
          setCameraStatus(info.status);
          setCameraStatusLabel(info.label);
        }
      }
    },
    [attachTrackToLocalStream],
  );

  const selectAudioDevice = useCallback(
    (deviceId: string) => switchMediaDevice('audio', deviceId),
    [switchMediaDevice],
  );

  const selectVideoDevice = useCallback(
    (deviceId: string) => switchMediaDevice('video', deviceId),
    [switchMediaDevice],
  );

  const retryMediaAccess = useCallback(async () => {
    await refreshMediaDevices();
    return acquireLocalMedia({
      audioDeviceId: selectedAudioDeviceId || undefined,
      videoDeviceId: selectedVideoDeviceId || undefined,
    });
  }, [acquireLocalMedia, refreshMediaDevices, selectedAudioDeviceId, selectedVideoDeviceId]);

  const retryCameraAccess = useCallback(async () => {
    await refreshMediaDevices();
    return acquireVideoOnly(selectedVideoDeviceId || undefined);
  }, [acquireVideoOnly, refreshMediaDevices, selectedVideoDeviceId]);

  const retryMicAccess = useCallback(async () => {
    await refreshMediaDevices();
    return acquireAudioOnly(selectedAudioDeviceId || undefined);
  }, [acquireAudioOnly, refreshMediaDevices, selectedAudioDeviceId]);

  const openInNewTab = useCallback(() => {
    if (typeof window !== 'undefined') {
      window.open(window.location.href, '_blank', 'noopener,noreferrer');
    }
  }, []);

  const leaveMeeting = useCallback(() => {
    stopLocalMedia();
    closeAllPeers();
    setParticipants([]);
    setPendingMuteRequest(null);
    setIsMeetingLocked(false);
    const activeSock = socketRef.current;
    if (activeSock && activeSock.connected) {
      activeSock.emit('meeting:leave');
    }
    setRoomStatus('idle');
  }, [closeAllPeers, stopLocalMedia]);

  const markRevokedByModeration = useCallback(
    (reason?: string) => {
      stopLocalMedia();
      closeAllPeers();
      setParticipants([]);
      setPendingMuteRequest(null);
      setIsMeetingLocked(false);
      const activeSock = socketRef.current;
      if (activeSock && activeSock.connected) {
        activeSock.emit('meeting:leave');
      }
      setRoomStatus('revoked');
      if (reason && reason.trim()) {
        setRoomError(reason.trim());
      } else {
        setRoomError((prev) => prev || 'Your invitation was revoked by the host.');
      }
    },
    [closeAllPeers, stopLocalMedia],
  );

  // Clear any pending mute prompt once the participant is already muted
  useEffect(() => {
    if (!audioEnabled) {
      setPendingMuteRequest(null);
    }
  }, [audioEnabled]);

  useEffect(() => {
    setIsMeetingLocked(Boolean(initialIsLocked));
  }, [meetingCode, initialIsLocked]);

  // Explicit participant action: only mutes if currently unmuted, never unmutes
  const acceptMuteRequest = useCallback(async () => {
    setPendingMuteRequest(null);
    if (audioEnabledRef.current) {
      await toggleAudio();
    }
  }, [toggleAudio]);

  const dismissMuteRequest = useCallback(() => {
    setPendingMuteRequest(null);
  }, []);

  const hostRequestMute = useCallback(
    async (targetSocketId: string): Promise<{ alreadyMuted: boolean; targetUsername?: string }> => {
      const activeSock = socketRef.current;
      const activeCode = meetingCodeRef.current;
      if (!activeSock || !activeSock.connected || !activeCode) {
        throw new Error('Not connected to meeting room.');
      }
      return new Promise((resolve, reject) => {
        activeSock.emit(
          'host:request-mute',
          { meetingCode: activeCode.trim().toLowerCase(), targetSocketId },
          (res: {
            ok?: boolean;
            error?: string;
            alreadyMuted?: boolean;
            targetUsername?: string;
          }) => {
            if (res?.ok) {
              resolve({
                alreadyMuted: Boolean(res.alreadyMuted),
                targetUsername: res.targetUsername,
              });
            } else {
              reject(new Error(res?.error || 'Failed to request participant mute.'));
            }
          },
        );
      });
    },
    [],
  );

  const hostRemoveParticipant = useCallback(async (targetUsername: string) => {
    const activeSock = socketRef.current;
    const activeCode = meetingCodeRef.current;
    if (!activeSock || !activeSock.connected || !activeCode) {
      throw new Error('Not connected to meeting room.');
    }
    return new Promise<void>((resolve, reject) => {
      activeSock.emit(
        'host:remove-participant',
        { meetingCode: activeCode.trim().toLowerCase(), targetUsername },
        (res: { ok?: boolean; error?: string }) => {
          if (res?.ok) resolve();
          else reject(new Error(res?.error || 'Failed to remove participant.'));
        },
      );
    });
  }, []);

  const hostLockMeeting = useCallback(async (locked: boolean) => {
    const activeSock = socketRef.current;
    const activeCode = meetingCodeRef.current;
    if (!activeSock || !activeSock.connected || !activeCode) {
      throw new Error('Not connected to meeting room.');
    }
    return new Promise<void>((resolve, reject) => {
      activeSock.emit(
        'host:lock-meeting',
        { meetingCode: activeCode.trim().toLowerCase(), locked },
        (res: { ok?: boolean; error?: string; isLocked?: boolean }) => {
          if (res?.ok) {
            setIsMeetingLocked(Boolean(res.isLocked));
            resolve();
          } else {
            reject(new Error(res?.error || 'Failed to update meeting lock state.'));
          }
        },
      );
    });
  }, []);

  const hostEndMeeting = useCallback(async () => {
    const activeSock = socketRef.current;
    const activeCode = meetingCodeRef.current;
    if (!activeSock || !activeSock.connected || !activeCode) {
      throw new Error('Not connected to meeting room.');
    }
    return new Promise<void>((resolve, reject) => {
      activeSock.emit(
        'host:end-meeting',
        { meetingCode: activeCode.trim().toLowerCase() },
        (res: { ok?: boolean; error?: string }) => {
          if (res?.ok) resolve();
          else reject(new Error(res?.error || 'Failed to end meeting for everyone.'));
        },
      );
    });
  }, []);

  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices) return;
    const handleDeviceChange = () => {
      void refreshMediaDevices();
    };
    navigator.mediaDevices.addEventListener?.('devicechange', handleDeviceChange);
    return () => {
      navigator.mediaDevices.removeEventListener?.('devicechange', handleDeviceChange);
    };
  }, [refreshMediaDevices]);

  useEffect(() => {
    if (!socket || !token || !meetingCode) {
      stopLocalMedia();
      closeAllPeers();
      setParticipants([]);
      setPendingMuteRequest(null);
      setIsMeetingLocked(false);
      setRoomStatus('idle');
      setRoomError(null);
      return;
    }

    let cancelled = false;
    let mediaInitialized = false;
    const normalizedCode = meetingCode.trim().toLowerCase();

    const emitMeetingJoin = async () => {
      if (cancelled || !socket.connected) return;
      setRoomStatus('joining');

      try {
        const iceRes = await fetchIceServers(token);
        if (!cancelled && Array.isArray(iceRes.iceServers) && iceRes.iceServers.length > 0) {
          iceServersRef.current = iceRes.iceServers;
          setTurnConfigured(Boolean(iceRes.turnConfigured));
        }
      } catch {
        // Fallback to STUN servers if fetch fails
      }

      if (cancelled || !socket.connected) return;

      socket.emit(
        'meeting:join',
        {
          meetingCode: normalizedCode,
          audioEnabled: audioEnabledRef.current,
          videoEnabled: videoEnabledRef.current,
          screenShareEnabled: isScreenSharingRef.current,
        },
        (ack: {
          ok?: boolean;
          error?: string;
          self?: RoomParticipant;
          participants?: RoomParticipant[];
          isLocked?: boolean;
        }) => {
          if (cancelled) return;
          if (!ack?.ok || !ack.self) {
            setRoomStatus('error');
            setRoomError(ack?.error || 'Unable to enter signaling room.');
            return;
          }

          // If another participant started sharing while we were reconnecting, stop our local share
          if (isScreenSharingRef.current && !ack.self.screenShareEnabled) {
            clearScreenShareTracks();
            setScreenShareError('Your screen share stopped because another participant is sharing.');
          }

          selfSocketIdRef.current = ack.self.socketId;
          setSelfSocketId(ack.self.socketId);
          setIsMeetingLocked(Boolean(ack.isLocked));
          const list = Array.isArray(ack.participants) ? ack.participants : [];
          setParticipants(list);
          setRoomStatus('joined');

          for (const peer of list) {
            if (peer.socketId !== ack.self.socketId) {
              createManagedPeer(peer, socket, normalizedCode, true);
            }
          }
        },
      );
    };

    const startRoomSession = async () => {
      setRoomStatus(joinEnabledRef.current ? 'joining' : 'idle');
      setRoomError(null);

      // Attempt initial local media acquisition (graceful partial fallback if one fails)
      await acquireLocalMedia();
      if (cancelled) {
        stopLocalMedia();
        return;
      }

      mediaInitialized = true;
      mediaInitializedRef.current = true;
      if (joinEnabledRef.current) {
        await emitMeetingJoin();
      }
    };

    const handleConnect = () => {
      if (!mediaInitialized || !joinEnabledRef.current) return;
      void emitMeetingJoin();
    };

    const handleDisconnect = () => {
      closeAllPeers();
      setRoomStatus((prev) => (prev === 'revoked' || prev === 'ended' ? prev : 'reconnecting'));
    };

    const handleParticipantJoined = (payload: {
      meetingCode: string;
      participant: RoomParticipant;
    }) => {
      if (payload.meetingCode !== normalizedCode) return;
      if (payload.participant.socketId === socket.id) return;

      setParticipants((prev) => {
        const withoutDup = prev.filter(
          (p) =>
            p.socketId !== payload.participant.socketId &&
            p.username !== payload.participant.username,
        );
        return [...withoutDup, payload.participant];
      });

      createManagedPeer(payload.participant, socket, normalizedCode, false);
    };

    const handleParticipantMediaUpdated = (payload: {
      meetingCode: string;
      socketId: string;
      username: string;
      audioEnabled: boolean;
      videoEnabled: boolean;
      screenShareEnabled?: boolean;
    }) => {
      if (payload.meetingCode !== normalizedCode) return;

      setParticipants((prev) =>
        prev.map((p) =>
          p.socketId === payload.socketId
            ? {
                ...p,
                audioEnabled: payload.audioEnabled,
                videoEnabled: payload.videoEnabled,
                screenShareEnabled:
                  typeof payload.screenShareEnabled === 'boolean'
                    ? payload.screenShareEnabled
                    : p.screenShareEnabled,
              }
            : p,
        ),
      );

      const managed = peersRef.current.get(payload.socketId);
      if (managed) {
        managed.participant = {
          ...managed.participant,
          audioEnabled: payload.audioEnabled,
          videoEnabled: payload.videoEnabled,
          screenShareEnabled:
            typeof payload.screenShareEnabled === 'boolean'
              ? payload.screenShareEnabled
              : managed.participant.screenShareEnabled,
        };
        syncPeerSnapshots();
      }
    };

    const handleParticipantLeft = (payload: {
      meetingCode: string;
      socketId: string;
      username: string;
    }) => {
      if (payload.meetingCode !== normalizedCode) return;
      closePeer(payload.socketId);
      setParticipants((prev) => prev.filter((p) => p.socketId !== payload.socketId));
    };

    const handleOffer = async (payload: {
      meetingCode: string;
      fromSocketId: string;
      fromUsername: string;
      fromDisplayName: string;
      fromRole: 'host' | 'participant';
      sdp: RTCSessionDescriptionInit;
    }) => {
      if (payload.meetingCode !== normalizedCode) return;

      const peerEntry = createManagedPeer(
        {
          socketId: payload.fromSocketId,
          userId: '',
          username: payload.fromUsername,
          displayName: payload.fromDisplayName,
          role: payload.fromRole,
          joinedAt: new Date().toISOString(),
        },
        socket,
        normalizedCode,
        false,
      );

      const myId = selfSocketIdRef.current ?? socket.id ?? '';
      const polite = myId.localeCompare(payload.fromSocketId) > 0;
      const readyForOffer =
        !peerEntry.makingOffer &&
        (peerEntry.pc.signalingState === 'stable' || peerEntry.isSettingRemoteAnswerPending);
      const offerCollision = !readyForOffer;

      peerEntry.ignoreOffer = !polite && offerCollision;
      if (peerEntry.ignoreOffer) {
        return;
      }

      const sendAnswerIfNeeded = async () => {
        if (peerEntry.pc.signalingState !== 'have-remote-offer') return;
        const answer = await peerEntry.pc.createAnswer();
        await peerEntry.pc.setLocalDescription(answer);
        peerEntry.readyToNegotiate = true;
        peerEntry.negotiationNeededPending = false;
        if (peerEntry.pc.localDescription) {
          socket.emit('webrtc:answer', {
            meetingCode: normalizedCode,
            targetSocketId: payload.fromSocketId,
            sdp: peerEntry.pc.localDescription.toJSON(),
          });
        }
      };

      try {
        await peerEntry.pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
        while (peerEntry.pendingIceCandidates.length > 0) {
          const candidate = peerEntry.pendingIceCandidates.shift();
          if (candidate) {
            await peerEntry.pc.addIceCandidate(new RTCIceCandidate(candidate));
          }
        }

        await syncTracksToPeer(peerEntry, localStreamRef.current, false);
        await sendAnswerIfNeeded();
      } catch {
        // Recover if peer was left waiting for an answer after a transient track-sync race
        try {
          await sendAnswerIfNeeded();
        } catch {
          // Ignore teardown race conditions
        }
      }
      syncPeerSnapshots();
    };

    const handleAnswer = async (payload: {
      meetingCode: string;
      fromSocketId: string;
      sdp: RTCSessionDescriptionInit;
    }) => {
      if (payload.meetingCode !== normalizedCode) return;
      const peerEntry = peersRef.current.get(payload.fromSocketId);
      if (!peerEntry) return;

      try {
        peerEntry.isSettingRemoteAnswerPending = true;
        await peerEntry.pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
        while (peerEntry.pendingIceCandidates.length > 0) {
          const candidate = peerEntry.pendingIceCandidates.shift();
          if (candidate) {
            await peerEntry.pc.addIceCandidate(new RTCIceCandidate(candidate));
          }
        }
      } catch {
        // Ignore stale answer
      } finally {
        peerEntry.isSettingRemoteAnswerPending = false;
      }
      syncPeerSnapshots();
    };

    const handleIceCandidate = async (payload: {
      meetingCode: string;
      fromSocketId: string;
      candidate: RTCIceCandidateInit;
    }) => {
      if (payload.meetingCode !== normalizedCode) return;
      const peerEntry = peersRef.current.get(payload.fromSocketId);
      if (!peerEntry) return;

      try {
        if (peerEntry.pc.remoteDescription) {
          await peerEntry.pc.addIceCandidate(new RTCIceCandidate(payload.candidate));
        } else {
          peerEntry.pendingIceCandidates.push(payload.candidate);
        }
      } catch {
        if (!peerEntry.ignoreOffer) {
          // Handled non-fatally
        }
      }
    };

    const handleMeetingRevoked = (payload: { meetingCode: string; reason?: string }) => {
      if (payload.meetingCode !== normalizedCode) return;
      stopLocalMedia();
      closeAllPeers();
      setParticipants([]);
      setPendingMuteRequest(null);
      setIsMeetingLocked(false);
      setRoomStatus('revoked');
      setRoomError(payload.reason || 'Your invitation was revoked by the host.');
    };

    const handleMeetingEnded = (payload: { meetingCode: string; reason?: string }) => {
      if (payload.meetingCode !== normalizedCode) return;
      stopLocalMedia();
      closeAllPeers();
      setParticipants([]);
      setPendingMuteRequest(null);
      setIsMeetingLocked(false);
      setRoomStatus('ended');
      setRoomError(payload.reason || 'This meeting has been ended by the host.');
    };

    const handleMeetingReplaced = (payload: { meetingCode: string; reason?: string }) => {
      if (payload.meetingCode !== normalizedCode) return;
      stopLocalMedia();
      closeAllPeers();
      setParticipants([]);
      setPendingMuteRequest(null);
      setIsMeetingLocked(false);
      setRoomStatus('error');
      setRoomError(payload.reason || 'Disconnected because a newer session joined.');
    };

    const handleHostMuteRequest = (payload: {
      meetingCode: string;
      hostUsername?: string;
      hostDisplayName?: string;
      requestedAt?: number;
    }) => {
      if (payload.meetingCode !== normalizedCode) return;
      // Never mute silently — only surface an explicit prompt when the user is currently unmuted
      if (!audioEnabledRef.current) return;
      setPendingMuteRequest({
        meetingCode: payload.meetingCode,
        hostUsername: typeof payload.hostUsername === 'string' ? payload.hostUsername : 'host',
        hostDisplayName:
          typeof payload.hostDisplayName === 'string' && payload.hostDisplayName.trim()
            ? payload.hostDisplayName.trim()
            : 'Meeting Host',
        requestedAt: typeof payload.requestedAt === 'number' ? payload.requestedAt : Date.now(),
      });
    };

    const handleMeetingLockUpdated = (payload: { meetingCode: string; isLocked: boolean }) => {
      if (payload.meetingCode !== normalizedCode) return;
      setIsMeetingLocked(Boolean(payload.isLocked));
    };

    socket.on('connect', handleConnect);
    socket.on('disconnect', handleDisconnect);
    socket.on('participant:joined', handleParticipantJoined);
    socket.on('participant:media-updated', handleParticipantMediaUpdated);
    socket.on('participant:left', handleParticipantLeft);
    socket.on('webrtc:offer', handleOffer);
    socket.on('webrtc:answer', handleAnswer);
    socket.on('webrtc:ice-candidate', handleIceCandidate);
    socket.on('meeting:revoked', handleMeetingRevoked);
    socket.on('meeting:ended', handleMeetingEnded);
    socket.on('meeting:replaced', handleMeetingReplaced);
    socket.on('host:mute-request', handleHostMuteRequest);
    socket.on('meeting:lock-updated', handleMeetingLockUpdated);

    emitMeetingJoinRef.current = emitMeetingJoin;
    void startRoomSession();

    return () => {
      cancelled = true;
      socket.off('connect', handleConnect);
      socket.off('disconnect', handleDisconnect);
      socket.off('participant:joined', handleParticipantJoined);
      socket.off('participant:media-updated', handleParticipantMediaUpdated);
      socket.off('participant:left', handleParticipantLeft);
      socket.off('webrtc:offer', handleOffer);
      socket.off('webrtc:answer', handleAnswer);
      socket.off('webrtc:ice-candidate', handleIceCandidate);
      socket.off('meeting:revoked', handleMeetingRevoked);
      socket.off('meeting:ended', handleMeetingEnded);
      socket.off('meeting:replaced', handleMeetingReplaced);
      socket.off('host:mute-request', handleHostMuteRequest);
      socket.off('meeting:lock-updated', handleMeetingLockUpdated);

      mediaInitializedRef.current = false;
      emitMeetingJoinRef.current = null;
      stopLocalMedia();
      closeAllPeers();
      setParticipants([]);
      setPendingMuteRequest(null);
      setIsMeetingLocked(false);
      if (socket.connected) {
        socket.emit('meeting:leave');
      }
    };
  }, [
    socket,
    token,
    meetingCode,
    acquireLocalMedia,
    clearScreenShareTracks,
    closeAllPeers,
    closePeer,
    createManagedPeer,
    stopLocalMedia,
    syncPeerSnapshots,
    syncTracksToPeer,
  ]);

  const localAudioTrack = localStream?.getAudioTracks()[0] ?? null;
  const localVideoTrack = localStream?.getVideoTracks()[0] ?? null;

  const localAudioTrackInfo: MediaTrackDiagnosticInfo | null = localAudioTrack
    ? {
        id: localAudioTrack.id,
        kind: 'audio',
        label: localAudioTrack.label || 'Default Microphone Track',
        enabled: localAudioTrack.enabled,
        muted: localAudioTrack.muted,
        readyState: localAudioTrack.readyState,
      }
    : null;

  const localVideoTrackInfo: MediaTrackDiagnosticInfo | null = localVideoTrack
    ? {
        id: localVideoTrack.id,
        kind: 'video',
        label: localVideoTrack.label || 'Default Camera Track',
        enabled: localVideoTrack.enabled,
        muted: localVideoTrack.muted,
        readyState: localVideoTrack.readyState,
      }
    : null;

  const totalAudioSendersCount = peerSnapshots.reduce(
    (acc, peer) => acc + (peer.audioSendersCount || 0),
    0,
  );
  const totalRemoteAudioTracksCount = peerSnapshots.reduce(
    (acc, peer) => acc + (peer.remoteAudioTracksCount || 0),
    0,
  );

  return {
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
    retryCameraAccess,
    retryMicAccess,
    openInNewTab,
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
  };
}
