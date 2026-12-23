import { useCallback, useEffect, useRef, useState } from 'react';
import type { Socket } from 'socket.io-client';
import { fetchMeetingMessages, type ChatMessage } from '../services/apiClient';
import type { SignalingRoomStatus } from './useWebRTC';

interface UseMeetingChatParams {
  socket: Socket | null;
  token: string | null;
  meetingCode: string;
  roomStatus: SignalingRoomStatus;
  currentUsername: string;
  isChatOpen: boolean;
}

const MAX_MESSAGE_LENGTH = 1000;
const SEND_COOLDOWN_MS = 350;
const SEND_ACK_TIMEOUT_MS = 6000;
const HISTORY_LIMIT = 100;

function sortMessagesChronologically(list: ChatMessage[]): ChatMessage[] {
  return [...list].sort((a, b) => {
    const timeDiff = Date.parse(a.createdAt) - Date.parse(b.createdAt);
    if (timeDiff !== 0 && Number.isFinite(timeDiff)) return timeDiff;
    return a.id.localeCompare(b.id);
  });
}

export function useMeetingChat({
  socket,
  token,
  meetingCode,
  roomStatus,
  currentUsername,
  isChatOpen,
}: UseMeetingChatParams) {
  const normalizedCode = meetingCode.trim().toLowerCase();
  const normalizedUsername = currentUsername.trim().toLowerCase();

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [isSending, setIsSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [unreadCount, setUnreadCount] = useState(0);

  const isChatOpenRef = useRef(isChatOpen);
  const seenIdsRef = useRef<Set<string>>(new Set());
  const sendingRef = useRef(false);
  const lastSendAtRef = useRef(0);
  const isMountedRef = useRef(true);
  const activeCodeRef = useRef(normalizedCode);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    isChatOpenRef.current = isChatOpen;
    if (isChatOpen) {
      setUnreadCount(0);
    }
  }, [isChatOpen]);

  // Reset all chat state when switching meetings so history never leaks across rooms
  useEffect(() => {
    activeCodeRef.current = normalizedCode;
    seenIdsRef.current.clear();
    setMessages([]);
    setUnreadCount(0);
    setHistoryError(null);
    setSendError(null);
    setIsLoadingHistory(false);
  }, [normalizedCode]);

  const appendMessageIdempotent = useCallback(
    (incoming: ChatMessage, countAsUnreadIfClosed: boolean) => {
      if (!incoming || !incoming.id) return;
      if (incoming.meetingCode?.trim().toLowerCase() !== activeCodeRef.current) return;
      if (seenIdsRef.current.has(incoming.id)) return;

      seenIdsRef.current.add(incoming.id);
      setMessages((prev) => {
        if (prev.some((m) => m.id === incoming.id)) return prev;
        return sortMessagesChronologically([...prev, incoming]);
      });

      const isFromSelf = incoming.senderUsername?.trim().toLowerCase() === normalizedUsername;
      if (countAsUnreadIfClosed && !isChatOpenRef.current && !isFromSelf) {
        setUnreadCount((prev) => prev + 1);
      }
    },
    [normalizedUsername],
  );

  const loadHistory = useCallback(async () => {
    if (!token || !normalizedCode) return;
    const requestedCode = normalizedCode;
    setIsLoadingHistory(true);
    setHistoryError(null);

    try {
      const response = await fetchMeetingMessages(requestedCode, token, HISTORY_LIMIT);
      if (!isMountedRef.current || activeCodeRef.current !== requestedCode) return;

      const fetched = Array.isArray(response.messages) ? response.messages : [];
      for (const msg of fetched) {
        if (msg?.id) seenIdsRef.current.add(msg.id);
      }

      setMessages((prev) => {
        const merged = new Map<string, ChatMessage>();
        for (const msg of fetched) {
          if (msg?.id && msg.meetingCode?.trim().toLowerCase() === requestedCode) {
            merged.set(msg.id, msg);
          }
        }
        for (const msg of prev) {
          if (msg?.id && !merged.has(msg.id)) {
            merged.set(msg.id, msg);
          }
        }
        return sortMessagesChronologically(Array.from(merged.values()));
      });
    } catch (err) {
      if (!isMountedRef.current || activeCodeRef.current !== requestedCode) return;
      setHistoryError(
        err instanceof Error ? err.message : 'Unable to load recent chat messages.',
      );
    } finally {
      if (isMountedRef.current && activeCodeRef.current === requestedCode) {
        setIsLoadingHistory(false);
      }
    }
  }, [normalizedCode, token]);

  // Fetch recent history on initial join and automatically after reconnect
  useEffect(() => {
    if (roomStatus === 'joined') {
      void loadHistory();
    }
  }, [roomStatus, loadHistory]);

  // Subscribe to real-time room messages on the shared authenticated Socket.IO connection
  useEffect(() => {
    if (!socket || !normalizedCode) return;

    const handleChatMessage = (message: ChatMessage) => {
      if (!isMountedRef.current) return;
      appendMessageIdempotent(message, true);
    };

    socket.on('chat:message', handleChatMessage);
    return () => {
      socket.off('chat:message', handleChatMessage);
    };
  }, [socket, normalizedCode, appendMessageIdempotent]);

  const sendMessage = useCallback(
    async (rawContent: string): Promise<boolean> => {
      const trimmed = rawContent.replace(/\r\n?/g, '\n').trim();
      if (!trimmed) {
        return false;
      }
      if (trimmed.length > MAX_MESSAGE_LENGTH) {
        setSendError(`Message must be ${MAX_MESSAGE_LENGTH} characters or fewer.`);
        return false;
      }
      if (sendingRef.current) {
        return false;
      }
      if (!socket || !socket.connected || roomStatus !== 'joined') {
        setSendError('Connect to the meeting room before sending messages.');
        return false;
      }

      const now = Date.now();
      if (now - lastSendAtRef.current < SEND_COOLDOWN_MS) {
        setSendError('Please wait a moment before sending another message.');
        return false;
      }

      sendingRef.current = true;
      lastSendAtRef.current = now;
      setIsSending(true);
      setSendError(null);

      try {
        const ack = await new Promise<{ ok?: boolean; error?: string; message?: ChatMessage }>(
          (resolve) => {
            let settled = false;
            const timer = setTimeout(() => {
              if (!settled) {
                settled = true;
                resolve({ ok: false, error: 'Message delivery timed out. Please try again.' });
              }
            }, SEND_ACK_TIMEOUT_MS);

            socket.emit(
              'chat:send',
              { meetingCode: normalizedCode, content: trimmed },
              (res: { ok?: boolean; error?: string; message?: ChatMessage } | undefined) => {
                if (!settled) {
                  settled = true;
                  clearTimeout(timer);
                  resolve(res ?? { ok: false, error: 'Invalid response from chat server.' });
                }
              },
            );
          },
        );

        if (!isMountedRef.current) return false;

        if (!ack.ok || !ack.message) {
          setSendError(ack.error || 'Unable to send message.');
          return false;
        }

        appendMessageIdempotent(ack.message, false);
        return true;
      } finally {
        sendingRef.current = false;
        if (isMountedRef.current) {
          setIsSending(false);
        }
      }
    },
    [appendMessageIdempotent, normalizedCode, roomStatus, socket],
  );

  const dismissSendError = useCallback(() => {
    setSendError(null);
  }, []);

  return {
    messages,
    isLoadingHistory,
    historyError,
    isSending,
    sendError,
    unreadCount,
    maxMessageLength: MAX_MESSAGE_LENGTH,
    sendMessage,
    reloadHistory: loadHistory,
    dismissSendError,
  };
}
