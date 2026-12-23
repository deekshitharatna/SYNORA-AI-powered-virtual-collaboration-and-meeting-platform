import { useEffect, useRef, useState } from 'react';
import { Maximize2, Minimize2, MonitorOff, MonitorUp } from 'lucide-react';

interface ScreenShareStageProps {
  stream: MediaStream | null;
  presenterName: string;
  presenterUsername: string;
  isLocalPresenter: boolean;
  screenLabel?: string | null;
  onStopSharing?: () => void;
}

export function ScreenShareStage({
  stream,
  presenterName,
  presenterUsername,
  isLocalPresenter,
  screenLabel,
  onStopSharing,
}: ScreenShareStageProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    const videoEl = videoRef.current;
    if (!videoEl) return;

    if (videoEl.srcObject !== stream) {
      videoEl.srcObject = stream;
    }

    if (stream) {
      void videoEl.play().catch(() => {
        // Video element is muted so playback normally succeeds immediately
      });
    }
  }, [stream]);

  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsFullscreen(document.fullscreenElement === containerRef.current);
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
    };
  }, []);

  const toggleFullscreen = async () => {
    const container = containerRef.current;
    if (!container) return;
    try {
      if (document.fullscreenElement === container) {
        await document.exitFullscreen();
      } else if (typeof container.requestFullscreen === 'function') {
        await container.requestFullscreen();
      }
    } catch {
      // Fullscreen unavailable in restricted environments
    }
  };

  const hasLiveVideoTrack = Boolean(
    stream && stream.getVideoTracks().some((track) => track.readyState === 'live'),
  );

  return (
    <div
      ref={containerRef}
      className="relative aspect-video w-full rounded-2xl border border-[#E2E8F0] bg-[#0F172A] overflow-hidden select-none"
    >
      {/* Shared screen is never mirrored and uses object-contain so content is never cropped */}
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        aria-label={
          isLocalPresenter ? 'Your shared screen' : `Shared screen from ${presenterName}`
        }
        className={`w-full h-full object-contain transition-opacity duration-200 ${
          hasLiveVideoTrack ? 'opacity-100' : 'opacity-0'
        }`}
      />

      {!hasLiveVideoTrack && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#0F172A] px-6 text-center">
          <MonitorUp className="w-8 h-8 text-[#38BDF8]" />
          <div className="mt-3 text-sm font-medium text-white">
            Connecting shared screen...
          </div>
          <div className="mt-1 text-xs text-[#E0F2FE]">
            Waiting for video frames from {presenterName}
          </div>
        </div>
      )}

      {/* Measured contrast scrim with presenter identity and fullscreen/stop actions */}
      <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-[#0F172A]/88 via-[#0F172A]/40 to-transparent px-4 pt-10 pb-3 flex items-end justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-sm font-semibold text-white truncate">
            <MonitorUp className="w-4 h-4 text-[#38BDF8] shrink-0" />
            <span className="truncate">
              {isLocalPresenter
                ? 'You are presenting'
                : `${presenterName} is presenting`}
            </span>
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-xs text-[#E0F2FE]/85 font-mono truncate">
            <span>@{presenterUsername}</span>
            <span aria-hidden="true">·</span>
            <span className="truncate">{screenLabel || 'Shared Screen'}</span>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {isLocalPresenter && onStopSharing && (
            <button
              type="button"
              onClick={onStopSharing}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <MonitorOff className="w-3.5 h-3.5" />
              <span>Stop Sharing</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => void toggleFullscreen()}
            title={isFullscreen ? 'Exit fullscreen' : 'View fullscreen'}
            aria-label={isFullscreen ? 'Exit fullscreen' : 'View fullscreen'}
            className="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-[#0F172A]/60 hover:bg-[#0F172A]/80 border border-white/20 text-white transition-colors shrink-0 cursor-pointer"
          >
            {isFullscreen ? (
              <Minimize2 className="w-4 h-4" />
            ) : (
              <Maximize2 className="w-4 h-4" />
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
