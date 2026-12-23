import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AudioLines,
  Crown,
  Hand,
  Mic,
  MicOff,
  MonitorUp,
  VideoOff,
  Volume2,
  VolumeX,
} from 'lucide-react';

export interface RemoteAudioPlaybackState {
  isPlaying: boolean;
  isAutoplayBlocked: boolean;
  muted: boolean;
  volume: number;
  error: string | null;
}

export interface TileReactionItem {
  id: string;
  emoji: string;
  username: string;
  displayName: string;
  lane: 0 | 1 | 2;
}

const REACTION_LANE_CLASSES: Record<0 | 1 | 2, string> = {
  0: 'left-3 items-start',
  1: 'left-1/2 -translate-x-1/2 items-center',
  2: 'right-3 items-end',
};

interface VideoTileProps {
  displayName: string;
  username: string;
  role: 'host' | 'participant';
  isLocal: boolean;
  stream: MediaStream | null;
  audioEnabled: boolean;
  videoEnabled: boolean;
  isScreenSharing?: boolean;
  hideVideoForPresentation?: boolean;
  compact?: boolean;
  fillHeight?: boolean;
  handRaised?: boolean;
  handQueuePosition?: number | null;
  reactions?: TileReactionItem[];
  isActiveSpeaker?: boolean;
  connectionState: RTCPeerConnectionState | 'local';
  onAudioPlaybackChange?: (state: RemoteAudioPlaybackState) => void;
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'SY';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function formatConnectionBadge(state: RTCPeerConnectionState | 'local'): {
  label: string;
  toneClass: string;
} | null {
  switch (state) {
    case 'local':
    case 'connected':
      return null;
    case 'connecting':
    case 'new':
      return {
        label: 'Connecting…',
        toneClass: 'bg-[#0F172A]/75 border-white/15 text-[#E0F2FE]',
      };
    case 'disconnected':
      return {
        label: 'Reconnecting…',
        toneClass: 'bg-amber-950/85 border-amber-400/40 text-amber-200',
      };
    case 'failed':
      return {
        label: 'Connection failed',
        toneClass: 'bg-rose-950/85 border-rose-400/40 text-rose-200',
      };
    case 'closed':
      return {
        label: 'Closed',
        toneClass: 'bg-[#0F172A]/75 border-white/15 text-[#E0F2FE]',
      };
    default:
      return null;
  }
}

export function VideoTile({
  displayName,
  username,
  role,
  isLocal,
  stream,
  audioEnabled,
  videoEnabled,
  isScreenSharing = false,
  hideVideoForPresentation = false,
  compact = false,
  fillHeight = false,
  handRaised = false,
  handQueuePosition = null,
  reactions = [],
  isActiveSpeaker = false,
  connectionState,
  onAudioPlaybackChange,
}: VideoTileProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const [isAutoplayBlocked, setIsAutoplayBlocked] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackError, setPlaybackError] = useState<string | null>(null);

  const handleManualAudioPlay = useCallback(async (e?: React.MouseEvent) => {
    e?.stopPropagation();
    const audioEl = audioRef.current;
    if (!audioEl) return;
    try {
      audioEl.muted = false;
      audioEl.volume = 1.0;
      await audioEl.play();
      setIsAutoplayBlocked(false);
      setIsPlaying(true);
      setPlaybackError(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setPlaybackError(msg);
    }
  }, []);

  // Video stream attachment
  useEffect(() => {
    const videoEl = videoRef.current;
    if (!videoEl) return;
    if (videoEl.srcObject !== stream) {
      videoEl.srcObject = stream;
    }
    if (stream) {
      void videoEl.play().catch(() => {
        // Muted video playback rarely fails
      });
    }
  }, [stream]);

  // Remote audio stream attachment and autoplay handling
  useEffect(() => {
    if (isLocal) return;
    const audioEl = audioRef.current;
    if (!audioEl) return;

    audioEl.muted = false;
    audioEl.volume = 1.0;

    if (audioEl.srcObject !== stream) {
      audioEl.srcObject = stream;
    }

    if (!stream || stream.getAudioTracks().length === 0) {
      setIsPlaying(false);
      return;
    }

    const playPromise = audioEl.play();
    if (playPromise !== undefined) {
      playPromise
        .then(() => {
          setIsAutoplayBlocked(false);
          setIsPlaying(true);
          setPlaybackError(null);
        })
        .catch((err: Error) => {
          if (err.name === 'NotAllowedError') {
            setIsAutoplayBlocked(true);
            setIsPlaying(false);
            setPlaybackError('Autoplay blocked by browser policy. Click to enable audio.');
          } else {
            setPlaybackError(err.message);
          }
        });
    }

    const handlePlaying = () => {
      setIsPlaying(true);
      setIsAutoplayBlocked(false);
      setPlaybackError(null);
    };

    const handlePause = () => {
      setIsPlaying(false);
    };

    audioEl.addEventListener('playing', handlePlaying);
    audioEl.addEventListener('pause', handlePause);

    return () => {
      audioEl.removeEventListener('playing', handlePlaying);
      audioEl.removeEventListener('pause', handlePause);
    };
  }, [stream, isLocal]);

  // Global user interaction listener to unblock autoplay
  useEffect(() => {
    if (!isAutoplayBlocked || isLocal) return;

    const onGlobalInteraction = () => {
      const audioEl = audioRef.current;
      if (audioEl && stream && stream.getAudioTracks().length > 0) {
        audioEl.muted = false;
        audioEl.volume = 1.0;
        audioEl
          .play()
          .then(() => {
            setIsAutoplayBlocked(false);
            setIsPlaying(true);
            setPlaybackError(null);
          })
          .catch(() => {
            // Wait for explicit button click if interaction was not sufficient
          });
      }
    };

    window.addEventListener('click', onGlobalInteraction, { once: true });
    window.addEventListener('keydown', onGlobalInteraction, { once: true });

    return () => {
      window.removeEventListener('click', onGlobalInteraction);
      window.removeEventListener('keydown', onGlobalInteraction);
    };
  }, [isAutoplayBlocked, isLocal, stream]);

  // Notify parent component of audio playback diagnostic state
  useEffect(() => {
    if (isLocal) return;
    const audioEl = audioRef.current;
    onAudioPlaybackChange?.({
      isPlaying,
      isAutoplayBlocked,
      muted: audioEl?.muted ?? false,
      volume: audioEl?.volume ?? 1.0,
      error: playbackError,
    });
  }, [isLocal, isPlaying, isAutoplayBlocked, playbackError, onAudioPlaybackChange]);

  const hasLiveVideoTrack = Boolean(
    stream && stream.getVideoTracks().some((track) => track.readyState === 'live'),
  );
  const isRemoteConnecting =
    !isLocal && (connectionState === 'new' || connectionState === 'connecting');
  const showVideo =
    !hideVideoForPresentation && !isRemoteConnecting && videoEnabled && hasLiveVideoTrack;
  const showActiveSpeaker = Boolean(isActiveSpeaker && audioEnabled);
  const connectionBadge = formatConnectionBadge(connectionState);

  return (
    <div
      data-video-tile-username={username}
      data-active-speaker={showActiveSpeaker ? 'true' : 'false'}
      title={`${displayName} (@${username})`}
      className={`@container relative rounded-2xl border bg-[#0F172A] overflow-hidden select-none transition-all duration-150 ${
        fillHeight ? 'w-full h-full min-h-0' : 'aspect-video w-full'
      } ${
        showActiveSpeaker
          ? 'border-[#38BDF8] ring-2 ring-[#38BDF8]/85 shadow-[0_0_20px_rgba(56,189,248,0.26)]'
          : handRaised
            ? 'border-amber-400/90 ring-2 ring-amber-400/40'
            : isScreenSharing
              ? 'border-[#0284C7]'
              : 'border-[#E2E8F0]'
      }`}
    >
      {/* Video is kept muted so it renders video frames without double audio */}
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        className={`w-full h-full object-cover transition-opacity duration-200 ${
          isLocal ? '-scale-x-100' : ''
        } ${showVideo ? 'opacity-100' : 'opacity-0'}`}
      />

      {/* Dedicated unmuted remote audio element */}
      {!isLocal && (
        <audio
          ref={audioRef}
          autoPlay
          playsInline
          aria-label={`Remote audio from ${displayName}`}
        />
      )}

      {/* Top-Left Speaking Pill (matching live room reference) */}
      {(showActiveSpeaker || isScreenSharing) && (
        <div
          className={`pointer-events-none absolute z-20 flex items-center gap-1.5 ${
            compact ? 'top-2 left-2' : 'top-2.5 left-2.5 @[420px]:top-3 @[420px]:left-3'
          }`}
        >
          {showActiveSpeaker && (
            <span
              className={`inline-flex items-center gap-1.5 rounded-full bg-[#0F172A]/85 backdrop-blur-xs border border-[#38BDF8]/60 text-[#E0F2FE] font-semibold shadow-xs ${
                compact
                  ? 'px-2 py-0.5 text-[10px]'
                  : 'px-2.5 py-1 text-[11px] @[420px]:text-xs'
              }`}
            >
              <AudioLines className={compact ? 'w-3 h-3 text-[#38BDF8]' : 'w-3.5 h-3.5 text-[#38BDF8]'} />
              <span>Speaking</span>
            </span>
          )}
          {isScreenSharing && !compact && (
            <span className="inline-flex items-center gap-1 rounded-full bg-[#0F172A]/75 backdrop-blur-xs border border-[#38BDF8]/40 text-[#E0F2FE] font-medium px-2.5 py-1 text-[11px]">
              <MonitorUp className="w-3 h-3 text-[#38BDF8]" />
              <span>Sharing</span>
            </span>
          )}
        </div>
      )}

      {/* Top-Right Status / Circular Raised Hand Badge */}
      {(handRaised || connectionBadge) && (
        <div
          className={`pointer-events-none absolute z-20 flex items-center gap-1.5 ${
            compact ? 'top-2 right-2' : 'top-2.5 right-2.5 @[420px]:top-3 @[420px]:right-3'
          }`}
        >
          {connectionBadge && !compact && (
            <span
              className={`inline-flex items-center rounded-full border backdrop-blur-xs px-2.5 py-0.5 text-[10px] font-medium ${connectionBadge.toneClass}`}
            >
              {connectionBadge.label}
            </span>
          )}
          {handRaised && (
            <div
              data-tile-hand-raised="true"
              aria-label={
                handQueuePosition
                  ? `${displayName} raised hand, number ${handQueuePosition}`
                  : `${displayName} raised hand`
              }
              className={`relative inline-flex items-center justify-center rounded-full bg-[#0F172A]/88 backdrop-blur-xs border border-amber-400/80 text-amber-300 shadow-sm ${
                compact
                  ? 'w-7 h-7'
                  : 'w-8 h-8 @[420px]:w-9 @[420px]:h-9'
              }`}
            >
              <Hand className={compact ? 'w-3.5 h-3.5' : 'w-4 h-4 @[420px]:w-[18px] @[420px]:h-[18px]'} />
              {handQueuePosition !== null && (
                <span className="absolute -bottom-1 -right-1 inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full bg-amber-400 text-[#0F172A] font-mono text-[9px] font-bold tabular-nums leading-none shadow-xs">
                  {handQueuePosition}
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {/* Temporary Floating Emoji Reactions */}
      {reactions.length > 0 && (
        <div
          aria-live="polite"
          className="pointer-events-none absolute inset-x-0 top-3 bottom-14 z-20 overflow-hidden"
        >
          {reactions.map((reaction) => {
            const senderUsername = (reaction.username || username).trim();
            return (
              <div
                key={reaction.id}
                data-reaction-id={reaction.id}
                data-reaction-emoji={reaction.emoji}
                data-reaction-sender={senderUsername}
                aria-label={
                  senderUsername
                    ? `${reaction.displayName} (@${senderUsername}) reacted ${reaction.emoji}`
                    : `${reaction.displayName} reacted ${reaction.emoji}`
                }
                className={`animate-reaction-float absolute bottom-1 inline-flex flex-col gap-0.5 ${
                  compact ? 'max-w-[104px]' : 'max-w-[140px] @[360px]:max-w-[180px]'
                } ${REACTION_LANE_CLASSES[reaction.lane]}`}
              >
                <span
                  className={`leading-none drop-shadow-sm ${
                    compact ? 'text-2xl' : 'text-3xl @[360px]:text-4xl'
                  }`}
                >
                  {reaction.emoji}
                </span>
                {senderUsername && (
                  <span
                    className={`rounded-md bg-[#0F172A]/85 px-1.5 py-0.5 font-mono font-medium text-white leading-tight truncate max-w-full shadow-sm ${
                      compact ? 'text-[9px]' : 'text-[10px]'
                    }`}
                  >
                    @{senderUsername}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Autoplay Blocked Banner Overlay */}
      {!isLocal && isAutoplayBlocked && (
        <div className="absolute top-3 inset-x-3 z-30 flex justify-center">
          <button
            type="button"
            onClick={handleManualAudioPlay}
            className="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-600 text-white font-semibold text-xs shadow-sm transition-colors cursor-pointer"
          >
            <VolumeX className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">
              {compact ? 'Enable Audio' : `Click to Enable Audio (${displayName})`}
            </span>
          </button>
        </div>
      )}

      {/* Placeholder when camera is off or remote participant is presenting on the main stage */}
      {!showVideo && (
        <div
          className={`absolute inset-0 flex flex-col items-center justify-center bg-gradient-to-b from-[#1E293B] via-[#0F172A] to-[#0F172A] px-3 text-center ${
            compact ? 'pb-5' : 'pb-6'
          }`}
        >
          <div
            className={`rounded-full bg-gradient-to-br from-[#0284C7] to-[#0F172A] border border-[#38BDF8]/55 flex items-center justify-center font-display font-bold text-white shadow-md ${
              compact
                ? 'w-10 h-10 text-xs'
                : 'w-12 h-12 text-sm @[340px]:w-16 @[340px]:h-16 @[340px]:text-xl @[480px]:w-20 @[480px]:h-20 @[480px]:text-2xl'
            }`}
          >
            {getInitials(displayName)}
          </div>
          {!compact && (
            <div className="hidden @[380px]:block mt-3 text-sm font-medium text-white truncate max-w-full">
              {displayName}
            </div>
          )}
          <div
            className={`inline-flex items-center gap-1 text-[#E0F2FE] ${
              compact ? 'mt-1 text-[10px]' : 'mt-1 text-[11px] @[360px]:text-xs'
            }`}
          >
            {hideVideoForPresentation ? (
              <>
                <MonitorUp className="w-3.5 h-3.5 text-[#38BDF8] shrink-0" />
                <span>Presenting screen</span>
              </>
            ) : isRemoteConnecting ? (
              <span>Connecting video…</span>
            ) : (
              <>
                <VideoOff className="w-3.5 h-3.5 text-[#E0F2FE] shrink-0" />
                <span>Camera off</span>
              </>
            )}
          </div>
        </div>
      )}

      {/* Bottom Translucent Name Plate (clean, reference-inspired) */}
      <div
        className={`pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-[#0F172A]/80 via-[#0F172A]/20 to-transparent flex items-end justify-between gap-2 ${
          compact ? 'px-2 pt-5 pb-2' : 'px-2.5 pt-6 pb-2.5 @[420px]:px-3 @[420px]:pb-3'
        }`}
      >
        <div
          className={`inline-flex items-center gap-1.5 min-w-0 max-w-full rounded-lg bg-[#0F172A]/75 backdrop-blur-xs border border-white/10 text-white shadow-xs ${
            compact ? 'px-2 py-1 text-[11px]' : 'px-2.5 py-1.5 text-xs @[420px]:text-[13px]'
          }`}
        >
          <span
            title={
              audioEnabled
                ? showActiveSpeaker
                  ? 'Speaking'
                  : 'Microphone active'
                : 'Microphone muted'
            }
            aria-label={audioEnabled ? 'Microphone active' : 'Microphone muted'}
            className={`shrink-0 ${
              audioEnabled
                ? showActiveSpeaker
                  ? 'text-[#38BDF8]'
                  : 'text-white/90'
                : 'text-rose-400'
            }`}
          >
            {audioEnabled ? (
              <Mic className={compact ? 'w-3 h-3' : 'w-3.5 h-3.5'} />
            ) : (
              <MicOff className={compact ? 'w-3 h-3' : 'w-3.5 h-3.5'} />
            )}
          </span>

          {role === 'host' && (
            <Crown
              className={`shrink-0 text-amber-300 ${compact ? 'w-3 h-3' : 'w-3.5 h-3.5'}`}
              aria-hidden="true"
            />
          )}

          <span className="font-medium truncate leading-tight">{displayName}</span>

          {role === 'host' && !compact && (
            <span className="text-[#E0F2FE] text-[11px] font-normal shrink-0">(Host)</span>
          )}

          {isLocal && (
            <span className="text-white/70 text-[11px] font-normal shrink-0">(You)</span>
          )}

          {handRaised && (
            <span
              data-name-hand-raised="true"
              title="Hand raised"
              className="text-amber-300 shrink-0"
            >
              <Hand className="w-3 h-3 inline" />
            </span>
          )}

          {!isLocal && isPlaying && audioEnabled && (
            <span title="Audio output playing" className="text-[#38BDF8] shrink-0">
              <Volume2 className="w-3 h-3 inline" />
            </span>
          )}
        </div>

        {!compact && !videoEnabled && !hideVideoForPresentation && (
          <span
            title="Camera off"
            aria-label="Camera off"
            className="inline-flex items-center justify-center w-7 h-7 rounded-lg bg-[#0F172A]/75 backdrop-blur-xs border border-white/10 text-rose-300 shrink-0"
          >
            <VideoOff className="w-3.5 h-3.5" />
          </span>
        )}
      </div>
    </div>
  );
}
