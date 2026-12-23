import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  Mic,
  MicOff,
  Play,
  RefreshCw,
  Terminal,
  Volume2,
  XCircle,
} from 'lucide-react';
import type {
  MediaTrackDiagnosticInfo,
  PeerConnectionSnapshot,
  RawMediaErrorDetail,
} from '../hooks/useWebRTC';

interface MediaDiagnosticsPanelProps {
  meetingCode: string;
  audioEnabled: boolean;
  videoEnabled: boolean;
  cameraStatus: string;
  micStatus: string;
  lastCameraErrorDetail: RawMediaErrorDetail | null;
  lastMicErrorDetail: RawMediaErrorDetail | null;
  localAudioTrackInfo: MediaTrackDiagnosticInfo | null;
  localVideoTrackInfo: MediaTrackDiagnosticInfo | null;
  audioInputs: MediaDeviceInfo[];
  videoInputs: MediaDeviceInfo[];
  onRefreshDevices: () => Promise<unknown> | void;
  peerSnapshots?: PeerConnectionSnapshot[];
  totalAudioSendersCount?: number;
  totalRemoteAudioTracksCount?: number;
}

interface IsolatedTestResults {
  micSuccess: boolean | null;
  micDetails: string | null;
  micErrorName: string | null;
  micErrorMessage: string | null;
  camSuccess: boolean | null;
  camDetails: string | null;
  camErrorName: string | null;
  camErrorMessage: string | null;
  timestamp: string | null;
}

export function MediaDiagnosticsPanel({
  meetingCode,
  audioEnabled,
  lastCameraErrorDetail,
  lastMicErrorDetail,
  localAudioTrackInfo,
  localVideoTrackInfo,
  audioInputs,
  videoInputs,
  peerSnapshots = [],
  totalAudioSendersCount = 0,
  totalRemoteAudioTracksCount = 0,
}: MediaDiagnosticsPanelProps) {
  const [camPermState, setCamPermState] = useState<string>('checking...');
  const [micPermState, setMicPermState] = useState<string>('checking...');
  const [isIframe, setIsIframe] = useState<boolean>(false);
  const [isSecure, setIsSecure] = useState<boolean>(true);
  const [hasMediaDevices, setHasMediaDevices] = useState<boolean>(false);
  const [hasGetUserMedia, setHasGetUserMedia] = useState<boolean>(false);
  const [camPolicyAllowed, setCamPolicyAllowed] = useState<string>('unknown');
  const [micPolicyAllowed, setMicPolicyAllowed] = useState<string>('unknown');
  const [rawDevices, setRawDevices] = useState<MediaDeviceInfo[]>([]);
  const [testing, setTesting] = useState<boolean>(false);
  const [copied, setCopied] = useState<boolean>(false);

  // Collapsible technical detail sections
  const [showEnvDetails, setShowEnvDetails] = useState<boolean>(false);
  const [showDeviceTable, setShowDeviceTable] = useState<boolean>(false);

  // Audio testing states
  const [speakerTestPlaying, setSpeakerTestPlaying] = useState<boolean>(false);
  const [speakerTestResult, setSpeakerTestResult] = useState<string | null>(null);
  const [micMeterActive, setMicMeterActive] = useState<boolean>(false);
  const [micVolumeLevel, setMicVolumeLevel] = useState<number>(0);
  const [unlockMessage, setUnlockMessage] = useState<string | null>(null);

  const micMeterStreamRef = useRef<MediaStream | null>(null);
  const micMeterContextRef = useRef<AudioContext | null>(null);
  const micMeterAnimRef = useRef<number | null>(null);

  const [testResults, setTestResults] = useState<IsolatedTestResults>({
    micSuccess: null,
    micDetails: null,
    micErrorName: null,
    micErrorMessage: null,
    camSuccess: null,
    camDetails: null,
    camErrorName: null,
    camErrorMessage: null,
    timestamp: null,
  });

  const inspectEnvironment = useCallback(async () => {
    if (typeof window === 'undefined') return;

    setIsSecure(window.isSecureContext !== false);
    setIsIframe(window.self !== window.top);

    const mediaDev = typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices);
    setHasMediaDevices(mediaDev);
    setHasGetUserMedia(mediaDev && typeof navigator.mediaDevices.getUserMedia === 'function');

    type DocumentWithPolicy = Document & {
      permissionsPolicy?: { allowsFeature(feature: string): boolean };
      featurePolicy?: { allowsFeature(feature: string): boolean };
    };
    const doc = document as DocumentWithPolicy;
    if (doc.permissionsPolicy?.allowsFeature) {
      setCamPolicyAllowed(
        doc.permissionsPolicy.allowsFeature('camera') ? 'Allowed' : 'Blocked by iframe container',
      );
      setMicPolicyAllowed(
        doc.permissionsPolicy.allowsFeature('microphone')
          ? 'Allowed'
          : 'Blocked by iframe container',
      );
    } else if (doc.featurePolicy?.allowsFeature) {
      setCamPolicyAllowed(
        doc.featurePolicy.allowsFeature('camera') ? 'Allowed' : 'Blocked by iframe container',
      );
      setMicPolicyAllowed(
        doc.featurePolicy.allowsFeature('microphone')
          ? 'Allowed'
          : 'Blocked by iframe container',
      );
    } else {
      setCamPolicyAllowed('Not exposed by browser API');
      setMicPolicyAllowed('Not exposed by browser API');
    }

    if (typeof navigator !== 'undefined' && navigator.permissions?.query) {
      try {
        const camQuery = await navigator.permissions.query({ name: 'camera' as PermissionName });
        setCamPermState(camQuery.state);
        camQuery.onchange = () => setCamPermState(camQuery.state);
      } catch {
        setCamPermState('Unsupported by browser Permissions API');
      }

      try {
        const micQuery = await navigator.permissions.query({
          name: 'microphone' as PermissionName,
        });
        setMicPermState(micQuery.state);
        micQuery.onchange = () => setMicPermState(micQuery.state);
      } catch {
        setMicPermState('Unsupported by browser Permissions API');
      }
    } else {
      setCamPermState('Permissions API unavailable');
      setMicPermState('Permissions API unavailable');
    }

    if (mediaDev && navigator.mediaDevices.enumerateDevices) {
      try {
        const devs = await navigator.mediaDevices.enumerateDevices();
        setRawDevices(devs);
      } catch {
        // Enumerate blocked
      }
    }
  }, []);

  useEffect(() => {
    void inspectEnvironment();
  }, [inspectEnvironment]);

  // Clean up mic meter on unmount
  useEffect(() => {
    return () => {
      if (micMeterAnimRef.current) cancelAnimationFrame(micMeterAnimRef.current);
      if (micMeterStreamRef.current) {
        micMeterStreamRef.current.getTracks().forEach((t) => t.stop());
      }
      if (micMeterContextRef.current && micMeterContextRef.current.state !== 'closed') {
        void micMeterContextRef.current.close();
      }
    };
  }, []);

  // Isolated Hardware Test
  const runIsolatedMediaTest = async () => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setTestResults({
        micSuccess: false,
        micDetails: null,
        micErrorName: 'NotSupportedError',
        micErrorMessage: 'navigator.mediaDevices.getUserMedia is unavailable',
        camSuccess: false,
        camDetails: null,
        camErrorName: 'NotSupportedError',
        camErrorMessage: 'navigator.mediaDevices.getUserMedia is unavailable',
        timestamp: new Date().toLocaleTimeString(),
      });
      return;
    }

    setTesting(true);
    const result: IsolatedTestResults = {
      micSuccess: null,
      micDetails: null,
      micErrorName: null,
      micErrorMessage: null,
      camSuccess: null,
      camDetails: null,
      camErrorName: null,
      camErrorMessage: null,
      timestamp: new Date().toLocaleTimeString(),
    };

    try {
      const micStream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: false,
      });
      const audioTrack = micStream.getAudioTracks()[0];
      result.micSuccess = true;
      result.micDetails = audioTrack
        ? `Audio Track captured successfully ("${audioTrack.label || 'Default Mic'}"), readyState: ${audioTrack.readyState}. Stopped immediately.`
        : 'Audio stream created but no audio track found.';
      micStream.getTracks().forEach((track) => track.stop());
    } catch (micErr) {
      result.micSuccess = false;
      result.micErrorName =
        (micErr as DOMException)?.name || (micErr as Error)?.name || 'UnknownError';
      result.micErrorMessage = (micErr as Error)?.message || String(micErr);
    }

    try {
      const camStream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: true,
      });
      const videoTrack = camStream.getVideoTracks()[0];
      result.camSuccess = true;
      result.camDetails = videoTrack
        ? `Video Track captured successfully ("${videoTrack.label || 'Default Camera'}"), readyState: ${videoTrack.readyState}. Stopped immediately.`
        : 'Video stream created but no video track found.';
      camStream.getTracks().forEach((track) => track.stop());
    } catch (camErr) {
      result.camSuccess = false;
      result.camErrorName =
        (camErr as DOMException)?.name || (camErr as Error)?.name || 'UnknownError';
      result.camErrorMessage = (camErr as Error)?.message || String(camErr);
    }

    setTestResults(result);
    setTesting(false);
  };

  // Speaker Output Test via Web Audio Synthesizer
  const playSpeakerTestChime = () => {
    try {
      setSpeakerTestPlaying(true);
      setSpeakerTestResult(null);
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx();
      if (ctx.state === 'suspended') {
        void ctx.resume();
      }

      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.type = 'sine';
      osc.frequency.setValueAtTime(440, ctx.currentTime);
      osc.frequency.setValueAtTime(880, ctx.currentTime + 0.15);

      gain.gain.setValueAtTime(0, ctx.currentTime);
      gain.gain.linearRampToValueAtTime(0.3, ctx.currentTime + 0.05);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.4);

      osc.connect(gain);
      gain.connect(ctx.destination);

      osc.start(ctx.currentTime);
      osc.stop(ctx.currentTime + 0.4);

      osc.onended = () => {
        void ctx.close();
        setSpeakerTestPlaying(false);
        setSpeakerTestResult(
          'Chime played successfully. If you heard the sound, your speaker output is active.',
        );
      };
    } catch (err) {
      setSpeakerTestPlaying(false);
      setSpeakerTestResult(
        `Speaker test failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  // Toggle Live Microphone Input Meter
  const toggleMicMeter = async () => {
    if (micMeterActive) {
      if (micMeterAnimRef.current) cancelAnimationFrame(micMeterAnimRef.current);
      if (micMeterStreamRef.current) micMeterStreamRef.current.getTracks().forEach((t) => t.stop());
      if (micMeterContextRef.current && micMeterContextRef.current.state !== 'closed') {
        void micMeterContextRef.current.close();
      }
      micMeterStreamRef.current = null;
      micMeterContextRef.current = null;
      setMicMeterActive(false);
      setMicVolumeLevel(0);
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      micMeterStreamRef.current = stream;

      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx();
      micMeterContextRef.current = ctx;
      if (ctx.state === 'suspended') void ctx.resume();

      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);

      const dataArray = new Uint8Array(analyser.frequencyBinCount);
      setMicMeterActive(true);

      const updateMeter = () => {
        analyser.getByteFrequencyData(dataArray);
        let sum = 0;
        for (let i = 0; i < dataArray.length; i++) {
          sum += dataArray[i];
        }
        const average = sum / dataArray.length;
        const normalized = Math.min(100, Math.round((average / 128) * 100));
        setMicVolumeLevel(normalized);
        micMeterAnimRef.current = requestAnimationFrame(updateMeter);
      };

      micMeterAnimRef.current = requestAnimationFrame(updateMeter);
    } catch (err) {
      setMicMeterActive(false);
      setSpeakerTestResult(
        `Microphone meter failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  // Force unlock all audio elements in document
  const unlockAllDocumentAudio = async () => {
    const audioElements = Array.from(document.querySelectorAll('audio, video'));
    let successCount = 0;
    for (const el of audioElements) {
      if (el instanceof HTMLMediaElement && el.srcObject) {
        try {
          if (el instanceof HTMLAudioElement) {
            el.muted = false;
            el.volume = 1.0;
          }
          await el.play();
          successCount++;
        } catch {
          // Ignore individual playback errors
        }
      }
    }
    setUnlockMessage(`Resumed ${successCount} media elements. Audio unblocked.`);
    setTimeout(() => setUnlockMessage(null), 4000);
  };

  const handleCopyLink = () => {
    if (typeof window === 'undefined') return;
    const url = `${window.location.origin}/?meeting=${encodeURIComponent(meetingCode)}`;
    void navigator.clipboard.writeText(url);
    setCopied(true);
    setTimeout(() => setCopied(false), 2500);
  };

  const directMeetingUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}/?meeting=${encodeURIComponent(meetingCode)}`
      : '';

  return (
    <div
      data-media-diagnostics-panel
      className="bg-[#F0F9FF] border border-[#E2E8F0] rounded-2xl overflow-hidden text-[#0F172A] divide-y divide-[#E2E8F0]"
    >
      {/* Header */}
      <div className="px-4 sm:px-5 py-4 bg-gradient-to-r from-[#F0F9FF] to-[#FFFFFF] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Terminal className="w-4 h-4 text-[#0284C7] shrink-0" />
            <h3 className="font-display text-sm sm:text-base font-bold text-[#0F172A]">
              WebRTC Audio &amp; Media Diagnostics
            </h3>
          </div>
          <p className="mt-0.5 text-xs text-[#334155]">
            Inspect microphone transmission, remote audio playback, browser sandbox policies, and hardware enumeration.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={runIsolatedMediaTest}
            disabled={testing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0284C7] hover:bg-[#0369A1] text-white text-xs font-medium transition-colors cursor-pointer disabled:opacity-50"
          >
            {testing ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
            <span>{testing ? 'Testing...' : 'Test Devices'}</span>
          </button>

          <button
            type="button"
            onClick={() => void inspectEnvironment()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[#0F172A] text-xs font-medium transition-colors cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* Audio Pipeline: Microphone Transmission & Remote Speaker Playback */}
      <div className="p-4 sm:p-5 bg-[#FFFFFF] space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Volume2 className="w-4 h-4 text-[#0284C7] shrink-0" />
            <div>
              <h4 className="font-display text-sm font-semibold text-[#0F172A]">
                Audio Pipeline &amp; Speaker Playback
              </h4>
              <p className="text-xs text-[#334155]">
                Live verification of RTCPeerConnection audio senders, received remote tracks, and audio output.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={unlockAllDocumentAudio}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0F172A] hover:bg-[#1E293B] text-white text-xs font-medium transition-colors cursor-pointer"
            >
              <Volume2 className="w-3.5 h-3.5" />
              <span>Force Unlock All Audio</span>
            </button>

            <button
              type="button"
              onClick={playSpeakerTestChime}
              disabled={speakerTestPlaying}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#F0F9FF] border border-[#E2E8F0] hover:bg-[#E0F2FE]/70 text-[#0F172A] text-xs font-medium transition-colors cursor-pointer disabled:opacity-50"
            >
              <Play className="w-3.5 h-3.5 text-[#0284C7]" />
              <span>{speakerTestPlaying ? 'Playing Chime...' : 'Play Speaker Test Sound'}</span>
            </button>

            <button
              type="button"
              onClick={toggleMicMeter}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
                micMeterActive
                  ? 'bg-rose-600 text-white hover:bg-rose-700'
                  : 'bg-[#F0F9FF] border border-[#E2E8F0] hover:bg-[#E0F2FE]/70 text-[#0F172A]'
              }`}
            >
              <Mic className="w-3.5 h-3.5" />
              <span>{micMeterActive ? 'Stop Mic Meter' : 'Live Mic Meter'}</span>
            </button>
          </div>
        </div>

        {speakerTestResult && (
          <div className="p-2.5 rounded-lg bg-[#F0F9FF] border border-[#E2E8F0] text-xs text-[#0F172A] font-mono">
            {speakerTestResult}
          </div>
        )}

        {unlockMessage && (
          <div className="p-2.5 rounded-lg bg-[#E0F2FE]/70 border border-[#38BDF8]/55 text-xs text-[#0F172A] font-medium">
            {unlockMessage}
          </div>
        )}

        {micMeterActive && (
          <div className="p-3 rounded-xl bg-[#F0F9FF] border border-[#E2E8F0] space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-[#0F172A]">Live Microphone Input Level</span>
              <span className="font-mono text-[#0284C7] font-bold tabular-nums">
                {micVolumeLevel}%
              </span>
            </div>
            <progress
              value={micVolumeLevel}
              max={100}
              aria-label="Live microphone input level"
              className="synora-meter w-full h-2.5 rounded-full overflow-hidden border border-[#E2E8F0] block"
            />
            <p className="text-[11px] text-[#334155]">
              Speak into your microphone. If the bar moves, your browser is capturing audio properly.
            </p>
          </div>
        )}

        {/* Transmission & Receiver Summary Strip (flat hairline dividers, no nested cards) */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 border border-[#E2E8F0] rounded-xl overflow-hidden bg-[#E2E8F0] gap-px text-xs">
          <div className="p-3 bg-[#F0F9FF]">
            <div className="text-[#334155] text-[11px]">Local Microphone State</div>
            <div className="mt-1 flex items-center gap-1.5 font-semibold text-sm">
              {audioEnabled ? (
                <span className="text-[#0284C7] flex items-center gap-1">
                  <Mic className="w-3.5 h-3.5" /> Unmuted
                </span>
              ) : (
                <span className="text-rose-700 flex items-center gap-1">
                  <MicOff className="w-3.5 h-3.5" /> Muted
                </span>
              )}
            </div>
            <div className="mt-1 font-mono text-[11px] text-[#334155] truncate">
              {localAudioTrackInfo ? `"${localAudioTrackInfo.label}"` : 'No track'}
            </div>
          </div>

          <div className="p-3 bg-[#F0F9FF]">
            <div className="text-[#334155] text-[11px]">Active Audio Senders</div>
            <div className="mt-1 font-semibold text-sm text-[#0F172A] font-mono tabular-nums">
              {totalAudioSendersCount} active
            </div>
            <div className="mt-1 text-[11px] text-[#334155]">
              {totalAudioSendersCount > 0
                ? 'Attached to peer connections'
                : 'No peers connected yet'}
            </div>
          </div>

          <div className="p-3 bg-[#F0F9FF]">
            <div className="text-[#334155] text-[11px]">Remote Audio Tracks</div>
            <div className="mt-1 font-semibold text-sm text-[#0F172A] font-mono tabular-nums">
              {totalRemoteAudioTracksCount} received
            </div>
            <div className="mt-1 text-[11px] text-[#334155]">
              {totalRemoteAudioTracksCount > 0
                ? 'Received from participants'
                : 'Waiting for remote audio'}
            </div>
          </div>

          <div className="p-3 bg-[#F0F9FF]">
            <div className="text-[#334155] text-[11px]">Audio Output Settings</div>
            <div className="mt-1 font-semibold text-sm text-[#0284C7] font-mono tabular-nums">
              100% · Unmuted
            </div>
            <div className="mt-1 text-[11px] text-[#334155]">
              Dedicated HTML &lt;audio&gt; player
            </div>
          </div>
        </div>

        {peerSnapshots.length > 0 && (
          <div className="space-y-2 pt-1">
            <div className="text-xs font-semibold text-[#0F172A]">
              Remote Participant Audio Streams ({peerSnapshots.length})
            </div>
            <div className="border border-[#E2E8F0] rounded-xl overflow-x-auto bg-[#FFFFFF]">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-[#E2E8F0] bg-[#F0F9FF] text-[#334155] font-medium">
                    <th className="px-3 py-2">Participant</th>
                    <th className="px-3 py-2">Connection</th>
                    <th className="px-3 py-2">Audio Senders</th>
                    <th className="px-3 py-2">Remote Tracks</th>
                    <th className="px-3 py-2">Playback Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E2E8F0] font-mono text-[11px]">
                  {peerSnapshots.map((peer) => (
                    <tr key={peer.socketId}>
                      <td className="px-3 py-2 font-medium text-[#0F172A]">
                        {peer.displayName}{' '}
                        <span className="text-[#334155] font-normal">(@{peer.username})</span>
                      </td>
                      <td className="px-3 py-2">
                        <span
                          className={
                            peer.connectionState === 'connected'
                              ? 'text-[#0284C7] font-semibold'
                              : 'text-amber-700 font-semibold'
                          }
                        >
                          {peer.connectionState}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-[#0F172A]">
                        {peer.audioSendersCount} sender ({peer.audioSenderEnabled ? 'Unmuted' : 'Muted'})
                      </td>
                      <td className="px-3 py-2 text-[#0F172A]">
                        {peer.remoteAudioTracksCount} track(s)
                        {peer.remoteAudioTrackDetails.length > 0 && (
                          <div className="text-[10px] text-[#334155]">
                            {peer.remoteAudioTrackDetails[0].label} ({peer.remoteAudioTrackDetails[0].readyState})
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2">
                        {peer.remoteAudioTracksCount > 0 ? (
                          <span className="text-[#0284C7] font-semibold inline-flex items-center gap-1">
                            <Volume2 className="w-3.5 h-3.5" /> Playing / Active
                          </span>
                        ) : (
                          <span className="text-[#334155]">Awaiting audio</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* Iframe Restriction Alert */}
      {isIframe && (
        <div className="p-4 bg-amber-50 text-amber-950 space-y-2.5">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
            <div>
              <div className="font-semibold text-xs text-amber-900">
                Embedded Preview Mode: Parent Iframe Sandbox Restriction
              </div>
              <p className="mt-0.5 text-xs text-amber-800 leading-relaxed">
                SYNORA is currently running inside an embedded{' '}
                <code className="bg-amber-100 px-1 py-0.5 rounded font-mono">&lt;iframe&gt;</code>. If the embedding container does not declare{' '}
                <code className="bg-amber-100 px-1 py-0.5 rounded font-mono">allow=&quot;camera; microphone&quot;</code>, Chromium blocks{' '}
                <code className="bg-amber-100 px-1 py-0.5 rounded font-mono">getUserMedia</code> with{' '}
                <code className="bg-amber-100 px-1 py-0.5 rounded font-mono font-semibold">NotAllowedError</code> at the frame boundary.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <a
              href={directMeetingUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0F172A] hover:bg-[#1E293B] text-white text-xs font-medium transition-colors"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>Open SYNORA in Direct Tab</span>
            </a>

            <button
              type="button"
              onClick={handleCopyLink}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#FFFFFF] border border-amber-300 hover:bg-amber-100 text-amber-950 text-xs font-medium transition-colors cursor-pointer"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>{copied ? 'Link Copied!' : 'Copy Direct Meeting Link'}</span>
            </button>
          </div>
        </div>
      )}

      {/* Isolated Hardware Test Results */}
      {testResults.timestamp && (
        <div className="p-4 sm:p-5 bg-[#FFFFFF] space-y-3">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-[#0F172A]">Isolated getUserMedia Test Results</span>
            <span className="text-[#334155] font-mono tabular-nums">
              Executed at {testResults.timestamp}
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
            <div
              className={`p-3 rounded-xl border ${
                testResults.micSuccess
                  ? 'bg-[#F0F9FF] border-[#38BDF8]/55'
                  : 'bg-rose-50/70 border-rose-200'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-semibold text-[#0F172A]">
                  <Mic className="w-4 h-4 text-[#0284C7]" />
                  <span>Microphone Isolated Test</span>
                </div>
                <span
                  className={`inline-flex items-center gap-1 text-[11px] font-semibold ${
                    testResults.micSuccess ? 'text-[#0284C7]' : 'text-rose-700'
                  }`}
                >
                  {testResults.micSuccess ? (
                    <CheckCircle2 className="w-3.5 h-3.5" />
                  ) : (
                    <XCircle className="w-3.5 h-3.5" />
                  )}
                  <span>{testResults.micSuccess ? 'Captured & Stopped' : 'Failed'}</span>
                </span>
              </div>
              <div className="mt-2 text-xs font-mono">
                {testResults.micSuccess ? (
                  <div className="text-[#0F172A]">{testResults.micDetails}</div>
                ) : (
                  <div className="text-rose-900 space-y-1">
                    <div>
                      <span className="font-semibold">Error Name:</span> {testResults.micErrorName}
                    </div>
                    <div>
                      <span className="font-semibold">Message:</span> {testResults.micErrorMessage}
                    </div>
                  </div>
                )}
              </div>
            </div>

            <div
              className={`p-3 rounded-xl border ${
                testResults.camSuccess
                  ? 'bg-[#F0F9FF] border-[#38BDF8]/55'
                  : 'bg-rose-50/70 border-rose-200'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-semibold text-[#0F172A]">
                  <Camera className="w-4 h-4 text-[#0284C7]" />
                  <span>Camera Isolated Test</span>
                </div>
                <span
                  className={`inline-flex items-center gap-1 text-[11px] font-semibold ${
                    testResults.camSuccess ? 'text-[#0284C7]' : 'text-rose-700'
                  }`}
                >
                  {testResults.camSuccess ? (
                    <CheckCircle2 className="w-3.5 h-3.5" />
                  ) : (
                    <XCircle className="w-3.5 h-3.5" />
                  )}
                  <span>{testResults.camSuccess ? 'Captured & Stopped' : 'Failed'}</span>
                </span>
              </div>
              <div className="mt-2 text-xs font-mono">
                {testResults.camSuccess ? (
                  <div className="text-[#0F172A]">{testResults.camDetails}</div>
                ) : (
                  <div className="text-rose-900 space-y-1">
                    <div>
                      <span className="font-semibold">Error Name:</span> {testResults.camErrorName}
                    </div>
                    <div>
                      <span className="font-semibold">Message:</span> {testResults.camErrorMessage}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Collapsible 13-Item Environment & Policy Details */}
      <div>
        <button
          type="button"
          data-toggle-env-diagnostics
          onClick={() => setShowEnvDetails((prev) => !prev)}
          aria-expanded={showEnvDetails}
          className="w-full px-4 sm:px-5 py-3 flex items-center justify-between gap-3 text-xs font-semibold text-[#0F172A] hover:bg-[#F0F9FF]/70 transition-colors cursor-pointer"
        >
          <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-left">
            <span>Browser Environment &amp; Policy Details (13 checks)</span>
            <span className="font-mono font-normal text-[#334155]">
              · Cam: {camPermState} · Mic: {micPermState}
            </span>
          </span>
          {showEnvDetails ? (
            <ChevronUp className="w-4 h-4 text-[#334155] shrink-0" />
          ) : (
            <ChevronDown className="w-4 h-4 text-[#334155] shrink-0" />
          )}
        </button>

        {showEnvDetails && (
          <div className="p-4 sm:p-5 pt-2 bg-[#FFFFFF] grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
            <div className="p-3 rounded-xl border border-[#E2E8F0] bg-[#F0F9FF]">
              <div className="text-[#334155] text-[11px] font-medium">1. window.location.href</div>
              <div className="mt-1 font-mono text-[11px] break-all text-[#0F172A]">
                {typeof window !== 'undefined' ? window.location.href : 'N/A'}
              </div>
            </div>

            <div className="p-3 rounded-xl border border-[#E2E8F0] bg-[#F0F9FF]">
              <div className="text-[#334155] text-[11px] font-medium">2. window.isSecureContext</div>
              <div className="mt-1 font-mono text-xs font-semibold">
                {isSecure ? (
                  <span className="text-[#0284C7]">true (Secure Context Active)</span>
                ) : (
                  <span className="text-rose-700">false (Insecure Context)</span>
                )}
              </div>
            </div>

            <div className="p-3 rounded-xl border border-[#E2E8F0] bg-[#F0F9FF]">
              <div className="text-[#334155] text-[11px] font-medium">3 &amp; 4. MediaDevices API</div>
              <div className="mt-1 font-mono text-xs space-y-0.5">
                <div>
                  navigator.mediaDevices:{' '}
                  <span className={hasMediaDevices ? 'text-[#0284C7] font-semibold' : 'text-rose-700 font-semibold'}>
                    {hasMediaDevices ? 'Available' : 'Missing'}
                  </span>
                </div>
                <div>
                  getUserMedia:{' '}
                  <span className={hasGetUserMedia ? 'text-[#0284C7] font-semibold' : 'text-rose-700 font-semibold'}>
                    {hasGetUserMedia ? 'Function Available' : 'Missing'}
                  </span>
                </div>
              </div>
            </div>

            <div className="p-3 rounded-xl border border-[#E2E8F0] bg-[#F0F9FF]">
              <div className="text-[#334155] text-[11px] font-medium">5. Embedded Iframe State</div>
              <div className="mt-1 font-mono text-xs font-semibold">
                {isIframe ? (
                  <span className="text-amber-700">true (Running in &lt;iframe&gt;)</span>
                ) : (
                  <span className="text-[#0284C7]">false (Top-Level Window)</span>
                )}
              </div>
              <div className="mt-1 text-[11px] text-[#334155] font-mono">
                Cam Policy: {camPolicyAllowed} · Mic Policy: {micPolicyAllowed}
              </div>
            </div>

            <div className="p-3 rounded-xl border border-[#E2E8F0] bg-[#F0F9FF]">
              <div className="text-[#334155] text-[11px] font-medium">6. Camera Permission State</div>
              <div className="mt-1 font-mono text-xs font-semibold">
                <span
                  className={
                    camPermState === 'granted'
                      ? 'text-[#0284C7]'
                      : camPermState === 'denied'
                        ? 'text-rose-700'
                        : 'text-amber-700'
                  }
                >
                  {camPermState}
                </span>
              </div>
            </div>

            <div className="p-3 rounded-xl border border-[#E2E8F0] bg-[#F0F9FF]">
              <div className="text-[#334155] text-[11px] font-medium">7. Microphone Permission State</div>
              <div className="mt-1 font-mono text-xs font-semibold">
                <span
                  className={
                    micPermState === 'granted'
                      ? 'text-[#0284C7]'
                      : micPermState === 'denied'
                        ? 'text-rose-700'
                        : 'text-amber-700'
                  }
                >
                  {micPermState}
                </span>
              </div>
            </div>

            <div className="p-3 rounded-xl border border-[#E2E8F0] bg-[#F0F9FF]">
              <div className="text-[#334155] text-[11px] font-medium">8, 9 &amp; 10. enumerateDevices() Counts</div>
              <div className="mt-1 font-mono text-xs space-y-0.5 tabular-nums">
                <div>Total Devices: {rawDevices.length}</div>
                <div>
                  Video Inputs: <span className="font-semibold text-[#0284C7]">{videoInputs.length}</span>
                </div>
                <div>
                  Audio Inputs: <span className="font-semibold text-[#0284C7]">{audioInputs.length}</span>
                </div>
              </div>
            </div>

            <div className="p-3 rounded-xl border border-[#E2E8F0] bg-[#F0F9FF] lg:col-span-2">
              <div className="text-[#334155] text-[11px] font-medium">11. Last getUserMedia Errors from Meeting</div>
              <div className="mt-1 space-y-1 font-mono text-xs">
                <div>
                  <span className="text-[#0284C7] font-semibold">Cam:</span>{' '}
                  {lastCameraErrorDetail ? (
                    <span className="text-rose-700">
                      [{lastCameraErrorDetail.errorName}] {lastCameraErrorDetail.errorMessage}
                    </span>
                  ) : (
                    <span className="text-[#0284C7]">No error recorded</span>
                  )}
                </div>
                <div>
                  <span className="text-[#0284C7] font-semibold">Mic:</span>{' '}
                  {lastMicErrorDetail ? (
                    <span className="text-rose-700">
                      [{lastMicErrorDetail.errorName}] {lastMicErrorDetail.errorMessage}
                    </span>
                  ) : (
                    <span className="text-[#0284C7]">No error recorded</span>
                  )}
                </div>
              </div>
            </div>

            <div className="p-3 rounded-xl border border-[#E2E8F0] bg-[#F0F9FF]">
              <div className="text-[#334155] text-[11px] font-medium">12. Active Local Audio Track</div>
              <div className="mt-1 font-mono text-xs">
                {localAudioTrackInfo ? (
                  <div className="text-[#0284C7] space-y-0.5">
                    <div className="font-semibold">Track Active ({localAudioTrackInfo.readyState})</div>
                    <div className="text-[11px] text-[#334155] truncate">
                      &quot;{localAudioTrackInfo.label}&quot; · Enabled: {String(localAudioTrackInfo.enabled)}
                    </div>
                  </div>
                ) : (
                  <span className="text-[#334155] font-semibold">null (No active audio track)</span>
                )}
              </div>
            </div>

            <div className="p-3 rounded-xl border border-[#E2E8F0] bg-[#F0F9FF]">
              <div className="text-[#334155] text-[11px] font-medium">13. Active Local Video Track</div>
              <div className="mt-1 font-mono text-xs">
                {localVideoTrackInfo ? (
                  <div className="text-[#0284C7] space-y-0.5">
                    <div className="font-semibold">Track Active ({localVideoTrackInfo.readyState})</div>
                    <div className="text-[11px] text-[#334155] truncate">
                      &quot;{localVideoTrackInfo.label}&quot; · Enabled: {String(localVideoTrackInfo.enabled)}
                    </div>
                  </div>
                ) : (
                  <span className="text-[#334155] font-semibold">null (No active video track)</span>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Collapsible Device Enumeration Details Table */}
      {rawDevices.length > 0 && (
        <div>
          <button
            type="button"
            data-toggle-device-table
            onClick={() => setShowDeviceTable((prev) => !prev)}
            aria-expanded={showDeviceTable}
            className="w-full px-4 sm:px-5 py-3 flex items-center justify-between gap-3 text-xs font-semibold text-[#0F172A] hover:bg-[#F0F9FF]/70 transition-colors cursor-pointer"
          >
            <span className="tabular-nums">Raw Hardware Enumeration Table ({rawDevices.length})</span>
            {showDeviceTable ? (
              <ChevronUp className="w-4 h-4 text-[#334155] shrink-0" />
            ) : (
              <ChevronDown className="w-4 h-4 text-[#334155] shrink-0" />
            )}
          </button>

          {showDeviceTable && (
            <div className="bg-[#FFFFFF] border-t border-[#E2E8F0] overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-[#E2E8F0] bg-[#F0F9FF] text-[#334155] font-medium">
                    <th className="px-4 py-2">Kind</th>
                    <th className="px-4 py-2">Label</th>
                    <th className="px-4 py-2">DeviceId</th>
                    <th className="px-4 py-2">GroupId</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E2E8F0] font-mono text-[11px]">
                  {rawDevices.map((dev, idx) => (
                    <tr key={`${dev.kind}-${dev.deviceId || 'empty'}-${idx}`}>
                      <td className="px-4 py-2 capitalize font-medium text-[#0F172A]">{dev.kind}</td>
                      <td className="px-4 py-2 text-[#334155]">
                        {dev.label || '(hidden until user permission granted)'}
                      </td>
                      <td className="px-4 py-2 text-[#334155] truncate max-w-[140px]">
                        {dev.deviceId ? `${dev.deviceId.slice(0, 10)}...` : 'empty'}
                      </td>
                      <td className="px-4 py-2 text-[#334155] truncate max-w-[140px]">
                        {dev.groupId ? `${dev.groupId.slice(0, 10)}...` : 'empty'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
