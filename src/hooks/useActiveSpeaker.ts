import { useEffect, useRef, useState } from 'react';
import type { RoomParticipant } from '../services/apiClient';
import type { PeerConnectionSnapshot } from './useWebRTC';

interface UseActiveSpeakerParams {
  selfSocketId: string | null;
  localStream: MediaStream | null;
  localAudioEnabled: boolean;
  participants: RoomParticipant[];
  peerMap: Map<string, PeerConnectionSnapshot>;
}

interface AudioMonitorEntry {
  socketId: string;
  stream: MediaStream;
  trackId: string;
  sourceNode: MediaStreamAudioSourceNode;
  analyserNode: AnalyserNode;
  dataArray: Uint8Array<ArrayBuffer>;
}

// Time-domain RMS threshold (0..1): distinguishes speech & test tones from low background hum
const RMS_SPEECH_THRESHOLD = 0.015;
// Hold speaking highlight briefly between words to avoid rapid flickering
const HANGOVER_MS = 650;
const SAMPLE_INTERVAL_MS = 80;

function setsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function disconnectMonitor(monitor: AudioMonitorEntry): void {
  try {
    monitor.sourceNode.disconnect();
  } catch {
    // Ignore already disconnected node
  }
  try {
    monitor.analyserNode.disconnect();
  } catch {
    // Ignore already disconnected node
  }
}

export function useActiveSpeaker({
  selfSocketId,
  localStream,
  localAudioEnabled,
  participants,
  peerMap,
}: UseActiveSpeakerParams): {
  activeSpeakerSocketId: string | null;
  speakingSocketIds: Set<string>;
} {
  const [activeSpeakerSocketId, setActiveSpeakerSocketId] = useState<string | null>(null);
  const [speakingSocketIds, setSpeakingSocketIds] = useState<Set<string>>(() => new Set());
  const [trackRevision, setTrackRevision] = useState(0);

  const audioContextRef = useRef<AudioContext | null>(null);
  const monitorsRef = useRef<Map<string, AudioMonitorEntry>>(new Map());
  const lastSpokeTimeRef = useRef<Map<string, number>>(new Map());
  const activeSpeakerRef = useRef<string | null>(null);
  const speakingIdsRef = useRef<Set<string>>(new Set());

  const getOrCreateAudioContext = (): AudioContext | null => {
    if (typeof window === 'undefined') return null;
    const AudioContextClass =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextClass) return null;

    if (!audioContextRef.current || audioContextRef.current.state === 'closed') {
      try {
        audioContextRef.current = new AudioContextClass();
      } catch {
        return null;
      }
    }

    const ctx = audioContextRef.current;
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
    return ctx;
  };

  // Resume a browser-suspended AudioContext on the next user interaction
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const resumeIfSuspended = () => {
      const ctx = audioContextRef.current;
      if (ctx && ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }
    };
    window.addEventListener('pointerdown', resumeIfSuspended, { passive: true });
    window.addEventListener('keydown', resumeIfSuspended, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', resumeIfSuspended);
      window.removeEventListener('keydown', resumeIfSuspended);
    };
  }, []);

  // Re-bind monitors if an existing MediaStream adds or removes an audio track
  useEffect(() => {
    const streams = new Set<MediaStream>();
    if (localStream) streams.add(localStream);
    for (const peer of peerMap.values()) {
      if (peer.remoteStream) streams.add(peer.remoteStream);
    }
    if (streams.size === 0) return;

    const handleTrackChange = (event: MediaStreamTrackEvent) => {
      if (event.track.kind === 'audio') {
        setTrackRevision((prev) => prev + 1);
      }
    };

    for (const stream of streams) {
      stream.addEventListener('addtrack', handleTrackChange);
      stream.addEventListener('removetrack', handleTrackChange);
    }
    return () => {
      for (const stream of streams) {
        stream.removeEventListener('addtrack', handleTrackChange);
        stream.removeEventListener('removetrack', handleTrackChange);
      }
    };
  }, [localStream, peerMap]);

  // Synchronize Web Audio AnalyserNodes with active unmuted participant streams
  useEffect(() => {
    const currentMonitors = monitorsRef.current;
    const desired = new Map<string, { stream: MediaStream; trackId: string }>();

    if (selfSocketId && localStream && localAudioEnabled) {
      const audioTrack = localStream
        .getAudioTracks()
        .find((track) => track.readyState === 'live' && track.enabled);
      if (audioTrack) {
        desired.set(selfSocketId, { stream: localStream, trackId: audioTrack.id });
      }
    }

    for (const participant of participants) {
      if (participant.socketId === selfSocketId) continue;
      const peer = peerMap.get(participant.socketId);
      const stream = peer?.remoteStream;
      const isMicOn = Boolean(peer?.audioEnabled ?? participant.audioEnabled);
      if (!stream || !isMicOn) continue;

      const audioTrack = stream
        .getAudioTracks()
        .find((track) => track.readyState === 'live' && track.enabled);
      if (audioTrack) {
        desired.set(participant.socketId, { stream, trackId: audioTrack.id });
      }
    }

    // Remove monitors for departed or muted participants immediately
    let droppedSpeaking = false;
    for (const [socketId, monitor] of Array.from(currentMonitors.entries())) {
      if (!desired.has(socketId)) {
        disconnectMonitor(monitor);
        currentMonitors.delete(socketId);
        if (lastSpokeTimeRef.current.delete(socketId) || speakingIdsRef.current.has(socketId)) {
          droppedSpeaking = true;
        }
      }
    }

    if (droppedSpeaking) {
      const nextSpeaking = new Set<string>();
      for (const id of speakingIdsRef.current) {
        if (desired.has(id)) nextSpeaking.add(id);
      }
      if (!setsEqual(nextSpeaking, speakingIdsRef.current)) {
        speakingIdsRef.current = nextSpeaking;
        setSpeakingSocketIds(nextSpeaking);
      }
      if (activeSpeakerRef.current && !desired.has(activeSpeakerRef.current)) {
        const nextTop = nextSpeaking.size > 0 ? Array.from(nextSpeaking)[0] : null;
        activeSpeakerRef.current = nextTop;
        setActiveSpeakerSocketId(nextTop);
      }
    }

    if (desired.size === 0) return;

    const ctx = getOrCreateAudioContext();
    if (!ctx) return;

    for (const [socketId, target] of desired.entries()) {
      const existing = currentMonitors.get(socketId);
      if (existing && existing.stream === target.stream && existing.trackId === target.trackId) {
        continue;
      }
      if (existing) {
        disconnectMonitor(existing);
        currentMonitors.delete(socketId);
      }
      try {
        // Deliberately do NOT connect analyserNode to ctx.destination to avoid local audio echo
        const sourceNode = ctx.createMediaStreamSource(target.stream);
        const analyserNode = ctx.createAnalyser();
        analyserNode.fftSize = 256;
        analyserNode.smoothingTimeConstant = 0.4;
        sourceNode.connect(analyserNode);
        const dataArray = new Uint8Array(new ArrayBuffer(analyserNode.fftSize));
        currentMonitors.set(socketId, {
          socketId,
          stream: target.stream,
          trackId: target.trackId,
          sourceNode,
          analyserNode,
          dataArray,
        });
      } catch {
        // Ignore streams rejected by createMediaStreamSource (e.g. transiently empty)
      }
    }
  }, [selfSocketId, localStream, localAudioEnabled, participants, peerMap, trackRevision]);

  // Periodic RMS sampling loop; only triggers React state updates when values actually change
  useEffect(() => {
    const checkAudioLevels = () => {
      const monitors = monitorsRef.current;
      const lastSpoke = lastSpokeTimeRef.current;
      const ctx = audioContextRef.current;

      if (monitors.size === 0 && lastSpoke.size === 0 && activeSpeakerRef.current === null) {
        return;
      }

      if (ctx && ctx.state === 'suspended' && monitors.size > 0) {
        void ctx.resume().catch(() => {});
      }

      const now = Date.now();
      let loudestId: string | null = null;
      let loudestRms = 0;

      if (ctx && ctx.state === 'running') {
        for (const [socketId, monitor] of monitors.entries()) {
          try {
            monitor.analyserNode.getByteTimeDomainData(monitor.dataArray);
            const len = monitor.dataArray.length;
            let sumSquares = 0;
            for (let i = 0; i < len; i += 1) {
              const normalized = (monitor.dataArray[i] - 128) / 128;
              sumSquares += normalized * normalized;
            }
            const rms = len > 0 ? Math.sqrt(sumSquares / len) : 0;

            if (rms >= RMS_SPEECH_THRESHOLD) {
              lastSpoke.set(socketId, now);
              if (rms > loudestRms) {
                loudestRms = rms;
                loudestId = socketId;
              }
            }
          } catch {
            // Ignore transient read errors
          }
        }
      }

      const nextSpeaking = new Set<string>();
      for (const [socketId, spokeAt] of Array.from(lastSpoke.entries())) {
        if (monitors.has(socketId) && now - spokeAt <= HANGOVER_MS) {
          nextSpeaking.add(socketId);
        } else {
          lastSpoke.delete(socketId);
        }
      }

      let nextActive: string | null = loudestId;
      if (!nextActive && nextSpeaking.size > 0) {
        // Keep the current active speaker during brief pauses to prevent UI flicker
        if (activeSpeakerRef.current && nextSpeaking.has(activeSpeakerRef.current)) {
          nextActive = activeSpeakerRef.current;
        } else {
          let mostRecentId: string | null = null;
          let mostRecentTime = -1;
          for (const socketId of nextSpeaking) {
            const ts = lastSpoke.get(socketId) ?? 0;
            if (ts > mostRecentTime) {
              mostRecentTime = ts;
              mostRecentId = socketId;
            }
          }
          nextActive = mostRecentId;
        }
      }

      if (nextActive !== activeSpeakerRef.current) {
        activeSpeakerRef.current = nextActive;
        setActiveSpeakerSocketId(nextActive);
      }

      if (!setsEqual(nextSpeaking, speakingIdsRef.current)) {
        speakingIdsRef.current = nextSpeaking;
        setSpeakingSocketIds(nextSpeaking);
      }
    };

    const intervalId = window.setInterval(checkAudioLevels, SAMPLE_INTERVAL_MS);
    return () => {
      window.clearInterval(intervalId);
    };
  }, []);

  // Full cleanup on unmount
  useEffect(() => {
    const monitors = monitorsRef.current;
    const lastSpoke = lastSpokeTimeRef.current;
    return () => {
      for (const monitor of monitors.values()) {
        disconnectMonitor(monitor);
      }
      monitors.clear();
      lastSpoke.clear();

      if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
        void audioContextRef.current.close().catch(() => {});
        audioContextRef.current = null;
      }
    };
  }, []);

  return { activeSpeakerSocketId, speakingSocketIds };
}
