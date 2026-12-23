import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Socket } from 'socket.io-client';
import type { RoomParticipant } from '../services/apiClient';
import type { SignalingRoomStatus } from './useWebRTC';

export const REACTION_OPTIONS = [
  { emoji: '👍', label: 'Thumbs up' },
  { emoji: '❤️', label: 'Heart' },
  { emoji: '😂', label: 'Laugh' },
  { emoji: '👏', label: 'Clap' },
  { emoji: '🎉', label: 'Celebrate' },
  { emoji: '😮', label: 'Surprised' },
  { emoji: '😢', label: 'Sad' },
  { emoji: '🔥', label: 'Fire' },
] as const;

export type ReactionEmoji = (typeof REACTION_OPTIONS)[number]['emoji'];

const ALLOWED_EMOJIS = new Set<string>(REACTION_OPTIONS.map((opt) => opt.emoji));
const REACTION_TTL_MS = 3000;
const MAX_TOTAL_REACTIONS = 24;
const MAX_REACTIONS_PER_TILE = 6;
const REACTION_COOLDOWN_MS = 200;
const ACK_TIMEOUT_MS = 5000;

export interface HandRaiseRecord {
  socketId: string;
  username: string;
  displayName: string;
  role: 'host' | 'participant';
  raisedAt: string;
  order: number;
}

export interface LiveReaction {
  id: string;
  meetingCode: string;
  socketId: string;
  username: string;
  displayName: string;
  role: 'host' | 'participant';
  emoji: ReactionEmoji;
  createdAt: string;
  lane: 0 | 1 | 2;
}

interface UseMeetingEngagementParams {
  socket: Socket | null;
  meetingCode: string;
  roomStatus: SignalingRoomStatus;
  participants: RoomParticipant[];
  selfSocketId: string | null;
}

interface HandStateEntry {
  raisedAt: string;
  order: number;
  username: string;
  displayName: string;
  role: 'host' | 'participant';
}

export function useMeetingEngagement({
  socket,
  meetingCode,
  roomStatus,
  participants,
  selfSocketId,
}: UseMeetingEngagementParams) {
  const normalizedCode = meetingCode.trim().toLowerCase();

  const [raisedHandsBySocket, setRaisedHandsBySocket] = useState<Record<string, HandStateEntry>>(
    {},
  );
  const [activeReactions, setActiveReactions] = useState<LiveReaction[]>([]);
  const [isTogglingHand, setIsTogglingHand] = useState(false);
  const [engagementError, setEngagementError] = useState<string | null>(null);

  const isMountedRef = useRef(true);
  const activeCodeRef = useRef(normalizedCode);
  const togglingHandRef = useRef(false);
  const lastReactionAtRef = useRef(0);
  const laneCounterRef = useRef(0);
  const seenReactionIdsRef = useRef<Set<string>>(new Set());
  const reactionTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const pendingAckTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const seededSocketsRef = useRef<Set<string>>(new Set());

  const clearAllReactionTimers = useCallback(() => {
    for (const timer of reactionTimersRef.current.values()) {
      clearTimeout(timer);
    }
    reactionTimersRef.current.clear();
    for (const timer of pendingAckTimersRef.current.values()) {
      clearTimeout(timer);
    }
    pendingAckTimersRef.current.clear();
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      clearAllReactionTimers();
    };
  }, [clearAllReactionTimers]);

  // Reset all ephemeral engagement state when switching meetings
  useEffect(() => {
    activeCodeRef.current = normalizedCode;
    clearAllReactionTimers();
    seenReactionIdsRef.current.clear();
    seededSocketsRef.current.clear();
    setRaisedHandsBySocket({});
    setActiveReactions([]);
    setEngagementError(null);
    setIsTogglingHand(false);
    togglingHandRef.current = false;
  }, [normalizedCode, clearAllReactionTimers]);

  // Clear state if evicted, ended, or disconnected back to idle
  useEffect(() => {
    if (roomStatus === 'revoked' || roomStatus === 'ended' || roomStatus === 'idle') {
      clearAllReactionTimers();
      seenReactionIdsRef.current.clear();
      seededSocketsRef.current.clear();
      setRaisedHandsBySocket({});
      setActiveReactions([]);
      setEngagementError(null);
    }
  }, [roomStatus, clearAllReactionTimers]);

  // Seed initial hand state once per newly-seen socketId (in case meeting:participants fired before mount)
  // and prune any socketId that is no longer present in the live participant list.
  useEffect(() => {
    const activeIds = new Set(participants.map((p) => p.socketId));
    setRaisedHandsBySocket((prev) => {
      let changed = false;
      const next: Record<string, HandStateEntry> = {};

      for (const [sockId, entry] of Object.entries(prev)) {
        if (activeIds.has(sockId)) {
          next[sockId] = entry;
        } else {
          seededSocketsRef.current.delete(sockId);
          changed = true;
        }
      }

      for (const p of participants) {
        if (!seededSocketsRef.current.has(p.socketId)) {
          seededSocketsRef.current.add(p.socketId);
          if (p.handRaised && !next[p.socketId]) {
            next[p.socketId] = {
              raisedAt: p.handRaisedAt || p.joinedAt || new Date().toISOString(),
              order: typeof p.handRaisedOrder === 'number' ? p.handRaisedOrder : Number.MAX_SAFE_INTEGER,
              username: p.username,
              displayName: p.displayName,
              role: p.role,
            };
            changed = true;
          }
        }
      }

      return changed ? next : prev;
    });
  }, [participants]);

  const applyReaction = useCallback(
    (incoming: {
      id?: string;
      meetingCode?: string;
      socketId?: string;
      username?: string;
      displayName?: string;
      role?: 'host' | 'participant';
      emoji?: string;
      createdAt?: string;
    }) => {
      if (!incoming?.id || !incoming.socketId || !incoming.emoji) return;
      if (incoming.meetingCode?.trim().toLowerCase() !== activeCodeRef.current) return;
      if (!ALLOWED_EMOJIS.has(incoming.emoji)) return;
      if (seenReactionIdsRef.current.has(incoming.id)) return;

      seenReactionIdsRef.current.add(incoming.id);
      if (seenReactionIdsRef.current.size > 200) {
        const first = seenReactionIdsRef.current.values().next().value;
        if (first) seenReactionIdsRef.current.delete(first);
      }

      const lane = (laneCounterRef.current++ % 3) as 0 | 1 | 2;
      const item: LiveReaction = {
        id: incoming.id,
        meetingCode: activeCodeRef.current,
        socketId: incoming.socketId,
        username: incoming.username || '',
        displayName: incoming.displayName || 'Participant',
        role: incoming.role === 'host' ? 'host' : 'participant',
        emoji: incoming.emoji as ReactionEmoji,
        createdAt: incoming.createdAt || new Date().toISOString(),
        lane,
      };

      setActiveReactions((prev) => {
        const sameTile = prev.filter((r) => r.socketId === item.socketId);
        let filtered = prev;
        if (sameTile.length >= MAX_REACTIONS_PER_TILE) {
          const dropId = sameTile[0].id;
          const oldTimer = reactionTimersRef.current.get(dropId);
          if (oldTimer) {
            clearTimeout(oldTimer);
            reactionTimersRef.current.delete(dropId);
          }
          filtered = filtered.filter((r) => r.id !== dropId);
        }
        const combined = [...filtered, item];
        if (combined.length > MAX_TOTAL_REACTIONS) {
          const overflow = combined.slice(0, combined.length - MAX_TOTAL_REACTIONS);
          for (const dropped of overflow) {
            const oldTimer = reactionTimersRef.current.get(dropped.id);
            if (oldTimer) {
              clearTimeout(oldTimer);
              reactionTimersRef.current.delete(dropped.id);
            }
          }
          return combined.slice(combined.length - MAX_TOTAL_REACTIONS);
        }
        return combined;
      });

      const timer = setTimeout(() => {
        reactionTimersRef.current.delete(item.id);
        if (!isMountedRef.current) return;
        setActiveReactions((prev) => prev.filter((r) => r.id !== item.id));
      }, REACTION_TTL_MS);
      reactionTimersRef.current.set(item.id, timer);
    },
    [],
  );

  // Subscribe to real-time room engagement and roster snapshot events
  useEffect(() => {
    if (!socket || !normalizedCode) return;

    const handleMeetingParticipants = (payload: {
      meetingCode?: string;
      participants?: RoomParticipant[];
    }) => {
      if (payload?.meetingCode?.trim().toLowerCase() !== activeCodeRef.current) return;
      const list = Array.isArray(payload.participants) ? payload.participants : [];
      const next: Record<string, HandStateEntry> = {};
      seededSocketsRef.current.clear();
      for (const p of list) {
        seededSocketsRef.current.add(p.socketId);
        if (p.handRaised) {
          next[p.socketId] = {
            raisedAt: p.handRaisedAt || p.joinedAt || new Date().toISOString(),
            order: typeof p.handRaisedOrder === 'number' ? p.handRaisedOrder : Number.MAX_SAFE_INTEGER,
            username: p.username,
            displayName: p.displayName,
            role: p.role,
          };
        }
      }
      setRaisedHandsBySocket(next);
    };

    const handleParticipantJoined = (payload: {
      meetingCode?: string;
      participant?: RoomParticipant;
    }) => {
      if (payload?.meetingCode?.trim().toLowerCase() !== activeCodeRef.current) return;
      const p = payload.participant;
      if (!p?.socketId) return;
      seededSocketsRef.current.add(p.socketId);
      setRaisedHandsBySocket((prev) => {
        const next = { ...prev };
        // Remove any prior socket entry belonging to the same username (e.g. replaced session)
        for (const [sockId, entry] of Object.entries(next)) {
          if (entry.username === p.username && sockId !== p.socketId) {
            delete next[sockId];
            seededSocketsRef.current.delete(sockId);
          }
        }
        if (p.handRaised) {
          next[p.socketId] = {
            raisedAt: p.handRaisedAt || p.joinedAt || new Date().toISOString(),
            order: typeof p.handRaisedOrder === 'number' ? p.handRaisedOrder : Number.MAX_SAFE_INTEGER,
            username: p.username,
            displayName: p.displayName,
            role: p.role,
          };
        } else {
          delete next[p.socketId];
        }
        return next;
      });
    };

    const handleParticipantLeft = (payload: { meetingCode?: string; socketId?: string }) => {
      if (payload?.meetingCode?.trim().toLowerCase() !== activeCodeRef.current) return;
      const sockId = payload.socketId;
      if (!sockId) return;
      seededSocketsRef.current.delete(sockId);
      setRaisedHandsBySocket((prev) => {
        if (!(sockId in prev)) return prev;
        const next = { ...prev };
        delete next[sockId];
        return next;
      });
      setActiveReactions((prev) => {
        let changed = false;
        const remaining: LiveReaction[] = [];
        for (const r of prev) {
          if (r.socketId === sockId) {
            const oldTimer = reactionTimersRef.current.get(r.id);
            if (oldTimer) {
              clearTimeout(oldTimer);
              reactionTimersRef.current.delete(r.id);
            }
            changed = true;
          } else {
            remaining.push(r);
          }
        }
        return changed ? remaining : prev;
      });
    };

    const handleHandUpdated = (payload: {
      meetingCode?: string;
      socketId?: string;
      username?: string;
      displayName?: string;
      role?: 'host' | 'participant';
      handRaised?: boolean;
      handRaisedAt?: string | null;
      handRaisedOrder?: number | null;
    }) => {
      if (payload?.meetingCode?.trim().toLowerCase() !== activeCodeRef.current) return;
      if (!payload.socketId) return;
      const sockId = payload.socketId;
      seededSocketsRef.current.add(sockId);
      setRaisedHandsBySocket((prev) => {
        if (payload.handRaised) {
          return {
            ...prev,
            [sockId]: {
              raisedAt: payload.handRaisedAt || new Date().toISOString(),
              order:
                typeof payload.handRaisedOrder === 'number'
                  ? payload.handRaisedOrder
                  : Number.MAX_SAFE_INTEGER,
              username: payload.username || prev[sockId]?.username || '',
              displayName: payload.displayName || prev[sockId]?.displayName || 'Participant',
              role: payload.role === 'host' ? 'host' : 'participant',
            },
          };
        }
        if (!(sockId in prev)) return prev;
        const next = { ...prev };
        delete next[sockId];
        return next;
      });
    };

    const handleReaction = (payload: LiveReaction) => {
      if (!isMountedRef.current) return;
      applyReaction(payload);
    };

    socket.on('meeting:participants', handleMeetingParticipants);
    socket.on('participant:joined', handleParticipantJoined);
    socket.on('participant:left', handleParticipantLeft);
    socket.on('engagement:hand-updated', handleHandUpdated);
    socket.on('engagement:reaction', handleReaction);

    return () => {
      socket.off('meeting:participants', handleMeetingParticipants);
      socket.off('participant:joined', handleParticipantJoined);
      socket.off('participant:left', handleParticipantLeft);
      socket.off('engagement:hand-updated', handleHandUpdated);
      socket.off('engagement:reaction', handleReaction);
    };
  }, [socket, normalizedCode, applyReaction]);

  const effectiveSelfSocketId = selfSocketId || socket?.id || null;

  const isLocalHandRaised = Boolean(
    effectiveSelfSocketId && raisedHandsBySocket[effectiveSelfSocketId],
  );

  // Ordered FIFO queue of everyone currently raising their hand
  const raisedHandQueue = useMemo<HandRaiseRecord[]>(() => {
    const participantBySocket = new Map(participants.map((p) => [p.socketId, p]));
    return Object.entries(raisedHandsBySocket)
      .map(([socketId, entry]) => {
        const live = participantBySocket.get(socketId);
        return {
          socketId,
          username: live?.username ?? entry.username,
          displayName: live?.displayName ?? entry.displayName,
          role: live?.role ?? entry.role,
          raisedAt: entry.raisedAt,
          order: entry.order,
        };
      })
      .sort((a, b) => {
        if (a.order !== b.order) return a.order - b.order;
        const timeDiff = Date.parse(a.raisedAt) - Date.parse(b.raisedAt);
        if (timeDiff !== 0 && Number.isFinite(timeDiff)) return timeDiff;
        return a.socketId.localeCompare(b.socketId);
      });
  }, [raisedHandsBySocket, participants]);

  const handPositionBySocket = useMemo(() => {
    const map = new Map<string, number>();
    raisedHandQueue.forEach((item, idx) => {
      map.set(item.socketId, idx + 1);
    });
    return map;
  }, [raisedHandQueue]);

  const getHandState = useCallback(
    (socketId: string | null) => {
      if (!socketId || !raisedHandsBySocket[socketId]) {
        return { raised: false, queuePosition: null as number | null, raisedAt: null as string | null };
      }
      return {
        raised: true,
        queuePosition: handPositionBySocket.get(socketId) ?? null,
        raisedAt: raisedHandsBySocket[socketId].raisedAt,
      };
    },
    [raisedHandsBySocket, handPositionBySocket],
  );

  const getTileReactions = useCallback(
    (socketId: string | null) => {
      if (!socketId) return [] as LiveReaction[];
      return activeReactions.filter((r) => r.socketId === socketId);
    },
    [activeReactions],
  );

  const toggleRaiseHand = useCallback(async (): Promise<boolean> => {
    if (togglingHandRef.current) return false;
    if (!socket || !socket.connected || roomStatus !== 'joined' || !normalizedCode) {
      setEngagementError('Connect to the meeting room before raising your hand.');
      return false;
    }

    const desired = !isLocalHandRaised;
    togglingHandRef.current = true;
    setIsTogglingHand(true);
    setEngagementError(null);

    try {
      const ack = await new Promise<{
        ok?: boolean;
        error?: string;
        handRaised?: boolean;
        handRaisedAt?: string | null;
        handRaisedOrder?: number | null;
      }>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            resolve({ ok: false, error: 'Unable to update hand status. Please try again.' });
          }
        }, ACK_TIMEOUT_MS);

        socket.emit(
          'engagement:raise-hand',
          { meetingCode: normalizedCode, raised: desired },
          (res: { ok?: boolean; error?: string; handRaised?: boolean; handRaisedAt?: string | null; handRaisedOrder?: number | null } | undefined) => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve(res ?? { ok: false, error: 'Invalid response from server.' });
            }
          },
        );
      });

      if (!isMountedRef.current) return false;
      if (!ack.ok) {
        setEngagementError(ack.error || 'Unable to update hand status.');
        return false;
      }

      const selfId = effectiveSelfSocketId || socket.id;
      if (selfId) {
        const selfP = participants.find((p) => p.socketId === selfId);
        seededSocketsRef.current.add(selfId);
        setRaisedHandsBySocket((prev) => {
          if (ack.handRaised) {
            return {
              ...prev,
              [selfId]: {
                raisedAt: ack.handRaisedAt || new Date().toISOString(),
                order:
                  typeof ack.handRaisedOrder === 'number'
                    ? ack.handRaisedOrder
                    : Number.MAX_SAFE_INTEGER,
                username: selfP?.username ?? prev[selfId]?.username ?? '',
                displayName: selfP?.displayName ?? prev[selfId]?.displayName ?? 'You',
                role: selfP?.role ?? prev[selfId]?.role ?? 'participant',
              },
            };
          }
          if (!(selfId in prev)) return prev;
          const next = { ...prev };
          delete next[selfId];
          return next;
        });
      }
      return true;
    } finally {
      togglingHandRef.current = false;
      if (isMountedRef.current) {
        setIsTogglingHand(false);
      }
    }
  }, [socket, roomStatus, normalizedCode, isLocalHandRaised, effectiveSelfSocketId, participants]);

  const sendReaction = useCallback(
    async (emoji: ReactionEmoji): Promise<boolean> => {
      if (!ALLOWED_EMOJIS.has(emoji)) return false;
      if (!socket || !socket.connected || roomStatus !== 'joined' || !normalizedCode) {
        setEngagementError('Connect to the meeting room before sending reactions.');
        return false;
      }

      const now = Date.now();
      if (now - lastReactionAtRef.current < REACTION_COOLDOWN_MS) {
        return false;
      }
      lastReactionAtRef.current = now;
      setEngagementError(null);

      const ack = await new Promise<{ ok?: boolean; error?: string; reaction?: LiveReaction }>(
        (resolve) => {
          let settled = false;
          const timer = setTimeout(() => {
            pendingAckTimersRef.current.delete(timer);
            if (!settled) {
              settled = true;
              resolve({ ok: false, error: 'Reaction timed out. Please try again.' });
            }
          }, ACK_TIMEOUT_MS);
          pendingAckTimersRef.current.add(timer);

          socket.emit(
            'engagement:reaction',
            { meetingCode: normalizedCode, emoji },
            (res: { ok?: boolean; error?: string; reaction?: LiveReaction } | undefined) => {
              if (!settled) {
                settled = true;
                clearTimeout(timer);
                pendingAckTimersRef.current.delete(timer);
                resolve(res ?? { ok: false, error: 'Invalid response from server.' });
              }
            },
          );
        },
      );

      if (!isMountedRef.current) return false;
      if (!ack.ok || !ack.reaction) {
        setEngagementError(ack.error || 'Unable to send reaction.');
        return false;
      }

      applyReaction(ack.reaction);
      return true;
    },
    [socket, roomStatus, normalizedCode, applyReaction],
  );

  const dismissEngagementError = useCallback(() => {
    setEngagementError(null);
  }, []);

  return {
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
  };
}
