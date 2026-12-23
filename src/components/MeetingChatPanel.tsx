import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  Loader2,
  MessageSquare,
  RefreshCw,
  Send,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  analyzeChatToxicity,
  type ChatMessage,
  type ToxicityAnalysisResponse,
} from '../services/apiClient';

interface MeetingChatPanelProps {
  messages: ChatMessage[];
  currentUsername: string;
  isLoadingHistory: boolean;
  historyError: string | null;
  isSending: boolean;
  sendError: string | null;
  maxMessageLength: number;
  disabled: boolean;
  onSendMessage: (content: string) => Promise<boolean>;
  onReloadHistory: () => void;
  onDismissSendError: () => void;
  onClose: () => void;
  embedded?: boolean;
  token?: string | null;
  meetingCode?: string;
  meetingToxicityEnabled?: boolean;
  userConsentOptIn?: boolean;
  chatServiceAvailable?: boolean | null;
}

function formatMessageTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';

  const now = new Date();
  const isSameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (isSameDay) return time;

  const day = date.toLocaleDateString([], { month: 'short', day: 'numeric' });
  return `${day}, ${time}`;
}

export function MeetingChatPanel({
  messages,
  currentUsername,
  isLoadingHistory,
  historyError,
  isSending,
  sendError,
  maxMessageLength,
  disabled,
  onSendMessage,
  onReloadHistory,
  onDismissSendError,
  onClose,
  embedded = false,
  token = null,
  meetingCode = '',
  meetingToxicityEnabled = true,
  userConsentOptIn = true,
  chatServiceAvailable = null,
}: MeetingChatPanelProps) {
  const [draft, setDraft] = useState('');
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const [isCheckingModeration, setIsCheckingModeration] = useState(false);
  const [moderationWarning, setModerationWarning] = useState<ToxicityAnalysisResponse | null>(null);
  const [moderationStatusNote, setModerationStatusNote] = useState<string | null>(null);

  const listRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const isNearBottomRef = useRef(true);
  const prevCountRef = useRef(0);

  const normalizedSelf = currentUsername.trim().toLowerCase();

  const scrollToBottom = (behavior: ScrollBehavior = 'auto') => {
    const el = listRef.current;
    if (el) {
      el.scrollTo({ top: el.scrollHeight, behavior });
    }
    setShowJumpToLatest(false);
    isNearBottomRef.current = true;
  };

  // Focus composer when opening on desktop
  useEffect(() => {
    scrollToBottom('auto');
    if (window.innerWidth >= 1024) {
      inputRef.current?.focus();
    }
  }, []);

  // Smart auto-scroll when new messages arrive
  useEffect(() => {
    const prevCount = prevCountRef.current;
    prevCountRef.current = messages.length;
    if (messages.length === 0) return;

    const latest = messages[messages.length - 1];
    const isFromSelf = latest?.senderUsername?.trim().toLowerCase() === normalizedSelf;

    if (prevCount === 0 || isNearBottomRef.current || isFromSelf) {
      scrollToBottom(prevCount === 0 ? 'auto' : 'smooth');
    } else if (messages.length > prevCount) {
      setShowJumpToLatest(true);
    }
  }, [messages, normalizedSelf]);

  const handleScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= 80;
    isNearBottomRef.current = nearBottom;
    if (nearBottom) {
      setShowJumpToLatest(false);
    }
  };

  const canRunChatCheck =
    Boolean(token) &&
    Boolean(meetingCode) &&
    meetingToxicityEnabled &&
    userConsentOptIn &&
    chatServiceAvailable !== false;

  const deliverMessage = async (textToSend: string) => {
    const ok = await onSendMessage(textToSend);
    if (ok) {
      setDraft('');
      setModerationWarning(null);
      inputRef.current?.focus();
    }
  };

  const submitDraft = async (bypassWarning = false) => {
    const trimmed = draft.trim();
    if (!trimmed || isSending || isCheckingModeration || disabled) return;

    if (!bypassWarning && canRunChatCheck && token && meetingCode) {
      setIsCheckingModeration(true);
      setModerationStatusNote(null);
      try {
        const result = await analyzeChatToxicity(
          { meetingCode, text: trimmed, channel: 'chat' },
          token,
        );
        if (result.ok) {
          if (result.data.needsReview) {
            setModerationWarning(result.data);
            return;
          }
          if (result.data.language.support !== 'full' && result.data.language.note) {
            setModerationStatusNote(result.data.language.note);
          }
        } else if (result.error.code === 'ai_service_unavailable' || result.error.code === 'toxicity_unavailable') {
          setModerationStatusNote('Local chat safety check unavailable — message sent normally.');
        }
      } catch {
        // Fail open gracefully so normal SYNORA chat never breaks if the AI service is offline
        setModerationStatusNote('Local chat safety check unavailable — message sent normally.');
      } finally {
        setIsCheckingModeration(false);
      }
    }

    await deliverMessage(draft);
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submitDraft(false);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submitDraft(false);
    }
  };

  const trimmedLength = draft.trim().length;
  const canSend =
    trimmedLength > 0 &&
    draft.length <= maxMessageLength &&
    !isSending &&
    !isCheckingModeration &&
    !disabled;

  const chatBody = (
    <>
      {/* Message List */}
      <div className="relative flex-1 min-h-0">
        <div
          ref={listRef}
          onScroll={handleScroll}
          role="log"
          aria-live="polite"
          aria-relevant="additions"
          className="h-full overflow-y-auto synora-scroll px-4 py-4 space-y-3"
        >
            {isLoadingHistory && messages.length === 0 && (
              <div className="h-full flex flex-col items-center justify-center gap-2 text-xs text-[#334155]">
                <Loader2 className="w-4 h-4 text-[#0284C7] animate-spin" />
                <span>Loading messages...</span>
              </div>
            )}

            {!isLoadingHistory && historyError && messages.length === 0 && (
              <div className="h-full flex flex-col items-center justify-center text-center px-4 gap-3">
                <AlertTriangle className="w-5 h-5 text-amber-600" />
                <p className="text-xs text-[#334155]">{historyError}</p>
                <button
                  type="button"
                  onClick={onReloadHistory}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#E2E8F0] hover:bg-[#F0F9FF] text-xs font-medium text-[#0F172A] cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Retry</span>
                </button>
              </div>
            )}

            {!isLoadingHistory && !historyError && messages.length === 0 && (
              <div className="h-full flex flex-col items-center justify-center text-center px-6">
                <MessageSquare className="w-6 h-6 text-[#E0F2FE]" />
                <p className="mt-2 text-sm font-medium text-[#0F172A]">No messages yet</p>
                <p className="mt-1 text-xs text-[#334155] leading-relaxed">
                  Messages are shared only with authorized participants in this meeting.
                </p>
              </div>
            )}

            {historyError && messages.length > 0 && (
              <div className="px-3 py-2 rounded-lg bg-amber-50 border border-amber-200 text-[11px] text-amber-900 flex items-center justify-between gap-2">
                <span className="truncate">{historyError}</span>
                <button
                  type="button"
                  onClick={onReloadHistory}
                  className="font-medium underline shrink-0 cursor-pointer"
                >
                  Retry
                </button>
              </div>
            )}

            {messages.map((msg) => {
              const isOwn = msg.senderUsername.trim().toLowerCase() === normalizedSelf;
              return (
                <div
                  key={msg.id}
                  data-chat-message-id={msg.id}
                  data-chat-own={isOwn ? 'true' : 'false'}
                  className={`flex flex-col ${isOwn ? 'items-end' : 'items-start'}`}
                >
                  <div
                    className={`mb-1 flex items-center gap-1.5 text-[11px] text-[#334155] max-w-[90%] ${
                      isOwn ? 'justify-end' : 'justify-start'
                    }`}
                  >
                    <span className="font-medium text-[#0F172A] truncate">
                      {isOwn ? 'You' : msg.senderDisplayName}
                    </span>
                    {!isOwn && msg.senderRole === 'host' && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="text-[#0284C7] font-medium shrink-0">Host</span>
                      </>
                    )}
                    <span aria-hidden="true">·</span>
                    <time
                      dateTime={msg.createdAt}
                      className="font-mono tabular-nums text-[10px] text-[#334155] shrink-0"
                    >
                      {formatMessageTimestamp(msg.createdAt)}
                    </time>
                  </div>

                  <div
                    className={`max-w-[85%] rounded-xl px-3.5 py-2 text-sm leading-relaxed ${
                      isOwn
                        ? 'bg-[#0284C7] text-white rounded-br-sm'
                        : 'bg-[#F0F9FF] border border-[#E2E8F0] text-[#0F172A] rounded-bl-sm'
                    }`}
                  >
                    <p className="whitespace-pre-wrap break-words">{msg.content}</p>
                  </div>
                </div>
              );
            })}

            <div ref={bottomRef} />
          </div>

          {showJumpToLatest && (
            <div className="absolute inset-x-0 bottom-3 flex justify-center pointer-events-none">
              <button
                type="button"
                onClick={() => scrollToBottom('smooth')}
                className="pointer-events-auto inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0F172A] hover:bg-[#1E293B] text-white text-xs font-medium shadow-sm cursor-pointer transition-colors"
              >
                <ArrowDown className="w-3.5 h-3.5" />
                <span>Jump to latest</span>
              </button>
            </div>
          )}
        </div>

        {/* Composer */}
        <form
          onSubmit={handleSubmit}
          className="border-t border-[#E2E8F0] p-3 bg-[#F0F9FF] shrink-0 space-y-2"
        >
          {sendError && (
            <div
              role="alert"
              className="px-2.5 py-1.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-[11px] flex items-center justify-between gap-2"
            >
              <span>{sendError}</span>
              <button
                type="button"
                onClick={onDismissSendError}
                aria-label="Dismiss chat error"
                className="text-rose-700 hover:text-rose-900 shrink-0 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Non-punitive Phase 4.4 pre-send warning banner */}
          {moderationWarning && (
            <div
              role="alert"
              data-chat-moderation-warning
              data-chat-moderation-severity={moderationWarning.severity}
              className="rounded-xl bg-amber-50 border border-amber-300 p-2.5 space-y-2 text-[11px] text-amber-950"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-start gap-1.5 min-w-0">
                  <ShieldAlert className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                  <div className="min-w-0 space-y-0.5">
                    <div className="font-semibold">
                      {moderationWarning.severity === 'uncertain'
                        ? 'Possible tone sensitivity detected'
                        : 'Potential harmful language detected'}
                    </div>
                    <p className="text-[10.5px] text-amber-900 leading-snug">
                      Flagged signals:{' '}
                      <strong>
                        {moderationWarning.flaggedCategories.map((c) => c.label).join(', ') ||
                          'General Toxicity'}
                      </strong>{' '}
                      · <span className="capitalize">{moderationWarning.uncertainty} uncertainty</span>
                    </p>
                    {moderationWarning.uncertaintyReasons.map((reason, idx) => (
                      <p key={idx} className="text-[10px] text-amber-900/90 leading-snug">
                        • {reason}
                      </p>
                    ))}
                    <p className="text-[10px] text-amber-800 pt-0.5">
                      Local automated check cannot judge intent or sarcasm. You may edit or send anyway.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setModerationWarning(null)}
                  aria-label="Dismiss moderation warning"
                  className="text-amber-800 hover:text-amber-950 shrink-0 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-chat-moderation-edit
                  onClick={() => {
                    setModerationWarning(null);
                    inputRef.current?.focus();
                  }}
                  className="flex-1 px-2.5 py-1.5 rounded-lg border border-amber-300 bg-[#FFFFFF] hover:bg-amber-100/60 text-amber-950 text-[11px] font-semibold cursor-pointer"
                >
                  Edit Message
                </button>
                <button
                  type="button"
                  data-chat-moderation-send-anyway
                  onClick={() => void submitDraft(true)}
                  disabled={isSending}
                  className="flex-1 px-2.5 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                >
                  Send Anyway
                </button>
              </div>
            </div>
          )}

          {moderationStatusNote && !moderationWarning && (
            <div className="px-2.5 py-1 rounded-lg bg-[#F0F9FF] border border-[#E2E8F0] text-[10px] text-[#334155] flex items-center justify-between gap-2">
              <span className="truncate">{moderationStatusNote}</span>
              <button
                type="button"
                onClick={() => setModerationStatusNote(null)}
                aria-label="Dismiss note"
                className="text-[#334155] hover:text-[#0F172A] shrink-0 cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          )}

          <div className="flex items-end gap-2">
            <textarea
              ref={inputRef}
              rows={1}
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                if (sendError) onDismissSendError();
                if (moderationWarning) setModerationWarning(null);
              }}
              onKeyDown={handleKeyDown}
              maxLength={maxMessageLength}
              disabled={disabled || isSending || isCheckingModeration}
              placeholder={disabled ? 'Connecting to room...' : 'Write a message...'}
              aria-label="Chat message"
              className="flex-1 min-w-0 max-h-24 resize-none rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] px-3 py-2 text-sm text-[#0F172A] placeholder:text-[#334155]/70 focus:outline-none focus:border-[#0284C7] disabled:opacity-60"
            />
            <button
              type="submit"
              disabled={!canSend}
              aria-label="Send message"
              className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#0284C7] hover:bg-[#0369A1] text-white text-sm font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isSending || isCheckingModeration ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Send className="w-4 h-4" />
              )}
              <span>{isCheckingModeration ? 'Check…' : 'Send'}</span>
            </button>
          </div>

          <div className="flex items-center justify-between gap-2 text-[10.5px] text-[#334155]">
            <span className="inline-flex items-center gap-1 truncate">
              <ShieldCheck className="w-3 h-3 text-[#0284C7] shrink-0" />
              <span>
                {!meetingToxicityEnabled
                  ? 'Safety check off (host)'
                  : !userConsentOptIn
                    ? 'Safety check off (privacy)'
                    : chatServiceAvailable === false
                      ? 'Safety check offline'
                      : 'Local pre-send safety check'}
              </span>
            </span>
            {draft.length > Math.floor(maxMessageLength * 0.7) && (
              <span className="font-mono tabular-nums text-[#334155]">
                {draft.length}/{maxMessageLength}
              </span>
            )}
          </div>
        </form>
    </>
  );

  if (embedded) {
    return (
      <div aria-label="Meeting chat" className="flex flex-col h-full min-h-0 bg-[#FFFFFF]">
        {chatBody}
      </div>
    );
  }

  return (
    <>
      <div
        aria-hidden="true"
        onClick={onClose}
        className="fixed inset-0 z-40 bg-[#0F172A]/30 lg:hidden"
      />
      <aside
        aria-label="Meeting chat"
        className="fixed inset-y-0 right-0 z-50 w-full max-w-sm lg:static lg:z-auto lg:w-auto lg:max-w-none flex flex-col bg-[#FFFFFF] border-l lg:border border-[#E2E8F0] lg:rounded-2xl overflow-hidden h-full"
      >
        <div className="px-4 py-3 border-b border-[#E2E8F0] bg-gradient-to-r from-[#F0F9FF] to-[#FFFFFF] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <MessageSquare className="w-4 h-4 text-[#0284C7] shrink-0" />
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-[#0F172A] truncate">Meeting Chat</h3>
              <p className="text-[11px] text-[#334155] tabular-nums">
                {messages.length === 1 ? '1 message' : `${messages.length} messages`}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close chat"
            className="inline-flex items-center justify-center w-8 h-8 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[#334155] hover:text-[#0F172A] transition-colors shrink-0 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        {chatBody}
      </aside>
    </>
  );
}
