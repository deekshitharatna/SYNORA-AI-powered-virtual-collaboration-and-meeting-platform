import React, { useMemo, useState } from 'react';
import {
  Check,
  CheckCircle2,
  HelpCircle,
  MessageCircleQuestion,
  Pencil,
  Pin,
  PinOff,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  ThumbsUp,
  Trash2,
  X,
} from 'lucide-react';
import type { QuestionView } from '../services/apiClient';

interface QaPanelProps {
  role: 'host' | 'participant';
  roomJoined: boolean;
  questions: QuestionView[];
  qaModerationRequired: boolean;
  anonymousQaEnabled: boolean;
  isLoading: boolean;
  loadError: string | null;
  actionError: string | null;
  busyQuestionId: string | null;
  isSubmittingQuestion: boolean;
  onReload: () => void;
  onSubmitQuestion: (text: string, isAnonymous: boolean) => Promise<QuestionView>;
  onEditQuestion: (questionId: string, text: string) => Promise<QuestionView>;
  onDeleteQuestion: (questionId: string) => Promise<void>;
  onModerateQuestion: (
    questionId: string,
    payload: {
      action: 'approve' | 'reject' | 'pin' | 'unpin' | 'answer';
      answerText?: string;
      moderationNote?: string;
    },
  ) => Promise<QuestionView>;
  onToggleUpvote: (questionId: string) => Promise<QuestionView>;
  onUpdateQaSettings: (payload: {
    qaModerationRequired?: boolean;
    anonymousQaEnabled?: boolean;
  }) => Promise<unknown>;
  onClearError: () => void;
}

type SortMode = 'upvotes' | 'newest';
type HostFilter = 'all' | 'pending' | 'unanswered' | 'answered';

export const QaPanel: React.FC<QaPanelProps> = ({
  role,
  roomJoined,
  questions,
  qaModerationRequired,
  anonymousQaEnabled,
  isLoading,
  loadError,
  actionError,
  busyQuestionId,
  isSubmittingQuestion,
  onReload,
  onSubmitQuestion,
  onEditQuestion,
  onDeleteQuestion,
  onModerateQuestion,
  onToggleUpvote,
  onUpdateQaSettings,
  onClearError,
}) => {
  const [questionText, setQuestionText] = useState('');
  const [askAnonymously, setAskAnonymously] = useState(false);
  const [submitNotice, setSubmitNotice] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [sortMode, setSortMode] = useState<SortMode>('upvotes');
  const [hostFilter, setHostFilter] = useState<HostFilter>('all');

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState('');
  const [answeringId, setAnsweringId] = useState<string | null>(null);
  const [answerDraft, setAnswerDraft] = useState('');

  const filteredQuestions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = questions.filter((item) => {
      if (role !== 'host' && item.status === 'rejected' && !item.isMine) return false;
      if (role === 'host') {
        if (hostFilter === 'pending' && item.status !== 'pending') return false;
        if (hostFilter === 'unanswered' && item.status !== 'approved') return false;
        if (hostFilter === 'answered' && item.status !== 'answered') return false;
      }
      if (q) {
        return (
          item.text.toLowerCase().includes(q) ||
          item.authorDisplayName.toLowerCase().includes(q) ||
          (item.answerText ?? '').toLowerCase().includes(q)
        );
      }
      return true;
    });

    list.sort((a, b) => {
      if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
      if (sortMode === 'upvotes' && a.upvoteCount !== b.upvoteCount) {
        return b.upvoteCount - a.upvoteCount;
      }
      return Date.parse(b.createdAt) - Date.parse(a.createdAt);
    });

    return list;
  }, [hostFilter, questions, role, searchQuery, sortMode]);

  const pendingCount = questions.filter((q) => q.status === 'pending').length;
  const answeredCount = questions.filter((q) => q.status === 'answered').length;
  const openCount = questions.filter((q) => q.status === 'approved').length;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = questionText.trim();
    if (clean.length < 3 || !roomJoined) return;
    setSubmitNotice(null);
    try {
      const created = await onSubmitQuestion(clean, anonymousQaEnabled && askAnonymously);
      setQuestionText('');
      if (created.status === 'pending') {
        setSubmitNotice(
          created.moderationNote || 'Question submitted and awaiting host approval.',
        );
      } else {
        setSubmitNotice('Question posted to Q&A.');
      }
    } catch {
      // Action error displayed via hook
    }
  };

  const handleSaveEdit = async (questionId: string) => {
    if (editingText.trim().length < 3) return;
    try {
      await onEditQuestion(questionId, editingText.trim());
      setEditingId(null);
      setEditingText('');
    } catch {
      // Error surfaced via hook
    }
  };

  const handlePostAnswer = async (questionId: string) => {
    try {
      await onModerateQuestion(questionId, {
        action: 'answer',
        answerText: answerDraft.trim(),
      });
      setAnsweringId(null);
      setAnswerDraft('');
    } catch {
      // Error surfaced via hook
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-[#FFFFFF]" data-qa-panel>
      {/* Header */}
      <div className="px-4 py-3 border-b border-[#E2E8F0] bg-[#FFFFFF] flex items-center justify-between gap-2 shrink-0">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <MessageCircleQuestion className="w-4 h-4 text-[#0284C7] shrink-0" />
            <h3 className="font-display text-sm font-semibold text-[#0F172A] truncate">
              Q&amp;A Board
            </h3>
          </div>
          <p className="text-[11px] text-[#334155] tabular-nums mt-0.5">
            {openCount} open · {answeredCount} answered
            {role === 'host' && pendingCount > 0 ? ` · ${pendingCount} pending review` : ''}
          </p>
        </div>

        <button
          type="button"
          onClick={onReload}
          disabled={isLoading}
          aria-label="Refresh Q&A"
          title="Refresh Q&A"
          className="p-1.5 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[#334155] hover:text-[#0F172A] cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {/* Host Q&A Policy Controls */}
      {role === 'host' && (
        <div className="px-3 py-2 border-b border-[#E2E8F0] bg-[#FFFFFF] flex flex-wrap items-center justify-between gap-2 text-[11px] shrink-0">
          <label className="inline-flex items-center gap-1.5 text-[#0F172A] font-medium cursor-pointer">
            <input
              type="checkbox"
              checked={qaModerationRequired}
              onChange={(e) =>
                void onUpdateQaSettings({ qaModerationRequired: e.target.checked })
              }
              className="accent-[#0284C7]"
            />
            <span>Pre-moderate questions</span>
          </label>
          <label className="inline-flex items-center gap-1.5 text-[#0F172A] font-medium cursor-pointer">
            <input
              type="checkbox"
              checked={anonymousQaEnabled}
              onChange={(e) =>
                void onUpdateQaSettings({ anonymousQaEnabled: e.target.checked })
              }
              className="accent-[#0284C7]"
            />
            <span>Allow anonymous Q&amp;A</span>
          </label>
        </div>
      )}

      {/* Ask Question Form */}
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="p-3 border-b border-[#E2E8F0] space-y-2 shrink-0 bg-[#FFFFFF]"
      >
        <textarea
          rows={2}
          maxLength={500}
          disabled={!roomJoined || isSubmittingQuestion}
          value={questionText}
          onChange={(e) => setQuestionText(e.target.value)}
          placeholder={
            roomJoined
              ? 'Ask a question for the host...'
              : 'Connect to the meeting room to submit questions'
          }
          data-qa-input
          className="w-full px-3 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-xs text-[#0F172A] placeholder:text-[#334155]/70 focus:outline-none focus:bg-white focus:border-[#0284C7] resize-none"
        />

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-3 text-[11px] text-[#334155]">
            {anonymousQaEnabled && (
              <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={askAnonymously}
                  onChange={(e) => setAskAnonymously(e.target.checked)}
                  className="accent-[#0284C7]"
                />
                <span>Ask anonymously</span>
              </label>
            )}
            <span className="font-mono tabular-nums">{questionText.length}/500</span>
          </div>

          <button
            type="submit"
            data-qa-submit-btn
            disabled={!roomJoined || isSubmittingQuestion || questionText.trim().length < 3}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-50 text-white text-xs font-semibold cursor-pointer transition-colors"
          >
            <Send className="w-3 h-3" />
            <span>{isSubmittingQuestion ? 'Sending…' : 'Ask'}</span>
          </button>
        </div>

        {submitNotice && (
          <div className="rounded-lg bg-[#F0F9FF] border border-[#CBD5E1] px-2.5 py-1.5 text-[11px] text-[#0F172A]">
            {submitNotice}
          </div>
        )}
      </form>

      {/* Search & Sort Controls */}
      <div className="px-3 py-2 border-b border-[#E2E8F0] bg-[#FFFFFF] space-y-2 shrink-0">
        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="w-3.5 h-3.5 text-[#334155] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search questions..."
              aria-label="Search Q&A questions"
              className="w-full pl-8 pr-2.5 py-1.5 rounded-lg border border-[#E2E8F0] bg-white text-xs text-[#0F172A] focus:outline-none focus:border-[#0284C7]"
            />
          </div>
          <div className="inline-flex rounded-lg border border-[#E2E8F0] bg-white p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setSortMode('upvotes')}
              className={`px-2 py-1 rounded-md font-medium cursor-pointer ${
                sortMode === 'upvotes' ? 'bg-[#F0F9FF] text-[#0F172A]' : 'text-[#334155]'
              }`}
            >
              Top
            </button>
            <button
              type="button"
              onClick={() => setSortMode('newest')}
              className={`px-2 py-1 rounded-md font-medium cursor-pointer ${
                sortMode === 'newest' ? 'bg-[#F0F9FF] text-[#0F172A]' : 'text-[#334155]'
              }`}
            >
              New
            </button>
          </div>
        </div>

        {role === 'host' && (
          <div className="flex items-center gap-1 overflow-x-auto synora-scroll text-[11px]">
            {(['all', 'pending', 'unanswered', 'answered'] as HostFilter[]).map((key) => (
              <button
                key={key}
                type="button"
                onClick={() => setHostFilter(key)}
                className={`px-2 py-1 rounded-lg font-medium capitalize whitespace-nowrap cursor-pointer ${
                  hostFilter === key
                    ? 'bg-[#0284C7] text-white'
                    : 'bg-white border border-[#E2E8F0] text-[#334155] hover:bg-[#F0F9FF]'
                }`}
              >
                {key === 'pending' && pendingCount > 0 ? `Pending (${pendingCount})` : key}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Error Alert */}
      {(loadError || actionError) && (
        <div
          role="alert"
          className="mx-3 mt-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 flex items-start justify-between gap-2 text-xs text-rose-800 shrink-0"
        >
          <span>{actionError || loadError}</span>
          {actionError && (
            <button
              type="button"
              onClick={onClearError}
              className="text-rose-700 cursor-pointer"
              aria-label="Dismiss Q&A error"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      )}

      {/* Questions Feed */}
      <div className="flex-1 min-h-0 overflow-y-auto synora-scroll p-3 space-y-2.5">
        {isLoading && questions.length === 0 ? (
          <div className="py-10 text-center text-xs text-[#334155]">Loading Q&amp;A…</div>
        ) : filteredQuestions.length === 0 ? (
          <div className="py-10 px-4 text-center space-y-2 border border-dashed border-[#E2E8F0] rounded-2xl bg-[#FFFFFF]">
            <HelpCircle className="w-7 h-7 text-[#0284C7]/65 mx-auto" />
            <div className="text-sm font-semibold text-[#0F172A]">No questions yet</div>
            <p className="text-xs text-[#334155]">
              Participants can submit questions here and upvote topics they want answered.
            </p>
          </div>
        ) : (
          filteredQuestions.map((q) => {
            const isBusy = busyQuestionId === q.questionId;
            const isEditingThis = editingId === q.questionId;
            const isAnsweringThis = answeringId === q.questionId;
            const canUpvote =
              roomJoined && (q.status === 'approved' || q.status === 'answered');

            return (
              <article
                key={q.questionId}
                data-qa-card={q.questionId}
                className={`rounded-2xl border p-3 space-y-2 ${
                  q.isPinned
                    ? 'border-[#0284C7] bg-[#FFFFFF]'
                    : q.status === 'pending'
                      ? 'border-amber-200 bg-amber-50/40'
                      : q.status === 'rejected'
                        ? 'border-rose-200 bg-rose-50/30'
                        : 'border-[#E2E8F0] bg-[#FFFFFF]'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[#334155]">
                      <span className="font-semibold text-[#0F172A]">
                        {q.authorDisplayName}
                      </span>
                      {q.isPinned && (
                        <>
                          <span>·</span>
                          <span className="inline-flex items-center gap-0.5 font-semibold text-[#0284C7]">
                            <Pin className="w-3 h-3" />
                            Pinned
                          </span>
                        </>
                      )}
                      {q.status === 'pending' && (
                        <>
                          <span>·</span>
                          <span className="font-semibold text-amber-700">Pending review</span>
                        </>
                      )}
                      {q.status === 'answered' && (
                        <>
                          <span>·</span>
                          <span className="inline-flex items-center gap-0.5 font-semibold text-[#0284C7]">
                            <CheckCircle2 className="w-3 h-3" />
                            Answered
                          </span>
                        </>
                      )}
                      {q.status === 'rejected' && (
                        <>
                          <span>·</span>
                          <span className="font-semibold text-rose-700">Declined</span>
                        </>
                      )}
                    </div>
                  </div>

                  {/* Upvote Button */}
                  <button
                    type="button"
                    data-qa-upvote-btn={q.questionId}
                    disabled={!canUpvote || isBusy}
                    onClick={() => void onToggleUpvote(q.questionId)}
                    aria-pressed={q.hasUpvoted}
                    title={canUpvote ? 'Upvote question' : 'Only approved questions can be upvoted'}
                    className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-xs font-mono font-semibold tabular-nums shrink-0 transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                      q.hasUpvoted
                        ? 'bg-[#0284C7] border-[#0284C7] text-white'
                        : 'bg-[#FFFFFF] border-[#E2E8F0] hover:bg-[#F0F9FF] text-[#0F172A]'
                    }`}
                  >
                    <ThumbsUp className="w-3 h-3" />
                    <span>{q.upvoteCount}</span>
                  </button>
                </div>

                {/* Question Body / Edit Form */}
                {isEditingThis ? (
                  <div className="space-y-2">
                    <textarea
                      rows={2}
                      maxLength={500}
                      value={editingText}
                      onChange={(e) => setEditingText(e.target.value)}
                      className="w-full px-2.5 py-1.5 rounded-lg border border-[#E2E8F0] bg-white text-xs text-[#0F172A] resize-none focus:outline-none focus:border-[#0284C7]"
                    />
                    <div className="flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => setEditingId(null)}
                        className="px-2 py-1 rounded-lg border border-[#E2E8F0] text-[11px] text-[#334155] cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={isBusy || editingText.trim().length < 3}
                        onClick={() => void handleSaveEdit(q.questionId)}
                        className="px-2.5 py-1 rounded-lg bg-[#0284C7] text-white text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                      >
                        Save
                      </button>
                    </div>
                  </div>
                ) : (
                  <p className="text-xs text-[#0F172A] leading-relaxed whitespace-pre-wrap break-words">
                    {q.text}
                  </p>
                )}

                {q.moderationNote && (q.status === 'pending' || q.status === 'rejected') && (
                  <div className="flex items-start gap-1.5 text-[11px] text-amber-800 bg-amber-50/80 border border-amber-200 rounded-lg px-2.5 py-1.5">
                    <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-600" />
                    <span>{q.moderationNote}</span>
                  </div>
                )}

                {q.answerText && (
                  <div className="rounded-xl border border-[#CBD5E1] bg-[#F0F9FF] px-3 py-2 space-y-0.5">
                    <div className="text-[10px] font-semibold uppercase tracking-wide text-[#0284C7]">
                      Host Answer{q.answeredByUsername ? ` · @${q.answeredByUsername}` : ''}
                    </div>
                    <p className="text-xs text-[#0F172A] leading-relaxed whitespace-pre-wrap break-words">
                      {q.answerText}
                    </p>
                  </div>
                )}

                {/* Host Answer Composer */}
                {isAnsweringThis && role === 'host' && (
                  <div className="space-y-2 pt-1">
                    <textarea
                      rows={2}
                      maxLength={800}
                      value={answerDraft}
                      onChange={(e) => setAnswerDraft(e.target.value)}
                      placeholder="Optional written answer (or leave blank to just mark answered)..."
                      className="w-full px-2.5 py-1.5 rounded-lg border border-[#E2E8F0] bg-white text-xs text-[#0F172A] resize-none focus:outline-none focus:border-[#0284C7]"
                    />
                    <div className="flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => setAnsweringId(null)}
                        className="px-2 py-1 rounded-lg border border-[#E2E8F0] text-[11px] text-[#334155] cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handlePostAnswer(q.questionId)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#0284C7] text-white text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                      >
                        <Check className="w-3 h-3" />
                        <span>Mark Answered</span>
                      </button>
                    </div>
                  </div>
                )}

                {/* Action Footer */}
                {(q.isMine || role === 'host') && (
                  <div className="pt-1.5 border-t border-[#E2E8F0] flex flex-wrap items-center gap-1.5 text-[11px]">
                    {role === 'host' && q.status === 'pending' && (
                      <>
                        <button
                          type="button"
                          data-qa-approve-btn={q.questionId}
                          disabled={isBusy}
                          onClick={() =>
                            void onModerateQuestion(q.questionId, { action: 'approve' })
                          }
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-[#0284C7] hover:bg-[#0369A1] text-white font-semibold cursor-pointer"
                        >
                          <ShieldCheck className="w-3 h-3" />
                          <span>Approve</span>
                        </button>
                        <button
                          type="button"
                          data-qa-reject-btn={q.questionId}
                          disabled={isBusy}
                          onClick={() =>
                            void onModerateQuestion(q.questionId, { action: 'reject' })
                          }
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 font-semibold cursor-pointer"
                        >
                          <X className="w-3 h-3" />
                          <span>Reject</span>
                        </button>
                      </>
                    )}

                    {role === 'host' && q.status !== 'rejected' && (
                      <>
                        <button
                          type="button"
                          data-qa-pin-btn={q.questionId}
                          disabled={isBusy}
                          onClick={() =>
                            void onModerateQuestion(q.questionId, {
                              action: q.isPinned ? 'unpin' : 'pin',
                            })
                          }
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[#E2E8F0] bg-white hover:bg-[#F0F9FF] text-[#0F172A] font-medium cursor-pointer"
                        >
                          {q.isPinned ? <PinOff className="w-3 h-3" /> : <Pin className="w-3 h-3" />}
                          <span>{q.isPinned ? 'Unpin' : 'Pin'}</span>
                        </button>

                        <button
                          type="button"
                          data-qa-answer-btn={q.questionId}
                          disabled={isBusy}
                          onClick={() => {
                            setAnsweringId(q.questionId);
                            setAnswerDraft(q.answerText ?? '');
                          }}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[#E2E8F0] bg-white hover:bg-[#F0F9FF] text-[#0F172A] font-medium cursor-pointer"
                        >
                          <CheckCircle2 className="w-3 h-3 text-[#0284C7]" />
                          <span>{q.status === 'answered' ? 'Update Answer' : 'Answer'}</span>
                        </button>
                      </>
                    )}

                    {q.isMine && q.status !== 'answered' && q.status !== 'rejected' && !isEditingThis && (
                      <button
                        type="button"
                        onClick={() => {
                          setEditingId(q.questionId);
                          setEditingText(q.text);
                        }}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[#334155] hover:bg-[#F0F9FF] font-medium cursor-pointer"
                      >
                        <Pencil className="w-3 h-3" />
                        <span>Edit</span>
                      </button>
                    )}

                    {(q.isMine || role === 'host') && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void onDeleteQuestion(q.questionId)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-rose-700 hover:bg-rose-50 font-medium cursor-pointer ml-auto"
                      >
                        <Trash2 className="w-3 h-3" />
                        <span>Delete</span>
                      </button>
                    )}
                  </div>
                )}
              </article>
            );
          })
        )}
      </div>
    </div>
  );
};
