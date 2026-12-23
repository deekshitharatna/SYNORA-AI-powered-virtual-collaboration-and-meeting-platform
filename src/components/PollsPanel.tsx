import React, { useEffect, useMemo, useState } from 'react';
import {
  BarChart3,
  Check,
  CheckCircle2,
  Clock,
  Eye,
  Lock,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import type { CreatePollInput, PollResultsVisibility, PollView } from '../services/apiClient';

interface PollsPanelProps {
  role: 'host' | 'participant';
  roomJoined: boolean;
  polls: PollView[];
  isLoading: boolean;
  loadError: string | null;
  actionError: string | null;
  busyPollId: string | null;
  isCreatingPoll: boolean;
  onReload: () => void;
  onCreatePoll: (input: CreatePollInput) => Promise<PollView>;
  onStartPoll: (pollId: string) => Promise<PollView>;
  onPausePoll: (pollId: string) => Promise<PollView>;
  onClosePoll: (pollId: string) => Promise<PollView>;
  onReopenPoll: (pollId: string) => Promise<PollView>;
  onDeleteDraftPoll: (pollId: string) => Promise<void>;
  onVote: (pollId: string, optionIds: string[]) => Promise<{ poll: PollView; isUpdate: boolean }>;
  onClearError: () => void;
}

function formatCountdown(closesAtIso: string | null, nowMs: number): string | null {
  if (!closesAtIso) return null;
  const target = Date.parse(closesAtIso);
  if (!Number.isFinite(target)) return null;
  const diffSec = Math.max(0, Math.ceil((target - nowMs) / 1000));
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

const POLL_STATUS_TEXT: Record<PollView['status'], { label: string; dotClass: string; textClass: string }> = {
  active: { label: 'Live', dotClass: 'bg-[#0284C7]', textClass: 'text-[#0284C7]' },
  paused: { label: 'Paused', dotClass: 'bg-amber-500', textClass: 'text-amber-700' },
  draft: { label: 'Draft', dotClass: 'bg-slate-400', textClass: 'text-[#334155]' },
  closed: { label: 'Closed', dotClass: 'bg-slate-500', textClass: 'text-[#334155]' },
};

export const PollsPanel: React.FC<PollsPanelProps> = ({
  role,
  roomJoined,
  polls,
  isLoading,
  loadError,
  actionError,
  busyPollId,
  isCreatingPoll,
  onReload,
  onCreatePoll,
  onStartPoll,
  onPausePoll,
  onClosePoll,
  onReopenPoll,
  onDeleteDraftPoll,
  onVote,
  onClearError,
}) => {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [draftModalOpen, setDraftModalOpen] = useState(false);
  const [modalMode, setModalMode] = useState<'edit' | 'preview'>('edit');

  // Create Poll form state
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [options, setOptions] = useState<string[]>(['', '']);
  const [allowMultipleChoice, setAllowMultipleChoice] = useState(false);
  const [isAnonymous, setIsAnonymous] = useState(true);
  const [allowVoteChange, setAllowVoteChange] = useState(false);
  const [resultsVisibility, setResultsVisibility] = useState<PollResultsVisibility>('live');
  const [durationPreset, setDurationPreset] = useState<string>('none');
  const [customSeconds, setCustomSeconds] = useState<string>('90');
  const [formError, setFormError] = useState<string | null>(null);

  // Per-poll local selection / edit mode state
  const [selectedOptionsByPoll, setSelectedOptionsByPoll] = useState<Record<string, string[]>>({});
  const [editingVotePollIds, setEditingVotePollIds] = useState<Record<string, boolean>>({});
  const [voteFeedbackByPoll, setVoteFeedbackByPoll] = useState<Record<string, string>>({});

  // Live countdown ticker when any active poll has closesAt
  const hasTimedActivePoll = polls.some((p) => p.status === 'active' && p.closesAt);
  useEffect(() => {
    if (!hasTimedActivePoll) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasTimedActivePoll]);

  // Seed selection state with existing votes if user hasn't touched local selection
  useEffect(() => {
    setSelectedOptionsByPoll((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const poll of polls) {
        if (!next[poll.pollId] && poll.mySelectedOptionIds.length > 0) {
          next[poll.pollId] = [...poll.mySelectedOptionIds];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [polls]);

  const sortedPolls = useMemo(() => {
    const rank: Record<PollView['status'], number> = {
      active: 0,
      paused: 1,
      draft: 2,
      closed: 3,
    };
    return [...polls].sort((a, b) => {
      const r = rank[a.status] - rank[b.status];
      if (r !== 0) return r;
      return Date.parse(b.createdAt) - Date.parse(a.createdAt);
    });
  }, [polls]);

  const resetModal = () => {
    setTitle('');
    setDescription('');
    setOptions(['', '']);
    setAllowMultipleChoice(false);
    setIsAnonymous(true);
    setAllowVoteChange(false);
    setResultsVisibility('live');
    setDurationPreset('none');
    setCustomSeconds('90');
    setFormError(null);
    setModalMode('edit');
  };

  const resolvedDurationSeconds = (): number | null | 'invalid' => {
    if (durationPreset === 'none') return null;
    if (durationPreset === 'custom') {
      const parsed = Number(customSeconds);
      if (!Number.isFinite(parsed) || parsed < 15 || parsed > 3600) return 'invalid';
      return Math.round(parsed);
    }
    return Number(durationPreset);
  };

  const validateForm = (): CreatePollInput | null => {
    const cleanTitle = title.trim();
    if (cleanTitle.length < 2) {
      setFormError('Enter a poll question of at least 2 characters.');
      return null;
    }
    const cleanOpts = options.map((o) => o.trim());
    if (cleanOpts.some((o) => o.length === 0)) {
      setFormError('Fill in or remove any blank poll options.');
      return null;
    }
    const seen = new Set<string>();
    for (const opt of cleanOpts) {
      const lower = opt.toLowerCase();
      if (seen.has(lower)) {
        setFormError(`Duplicate option "${opt}" is not allowed.`);
        return null;
      }
      seen.add(lower);
    }
    if (cleanOpts.length < 2) {
      setFormError('Add at least 2 distinct options.');
      return null;
    }
    const dur = resolvedDurationSeconds();
    if (dur === 'invalid') {
      setFormError('Custom duration must be between 15 and 3600 seconds.');
      return null;
    }
    setFormError(null);
    return {
      title: cleanTitle,
      description: description.trim() || undefined,
      options: cleanOpts,
      allowMultipleChoice,
      isAnonymous,
      allowVoteChange,
      resultsVisibility,
      durationSeconds: dur,
    };
  };

  const handleSubmitCreatePoll = async (launchImmediately: boolean) => {
    const payload = validateForm();
    if (!payload) {
      setModalMode('edit');
      return;
    }
    try {
      await onCreatePoll({ ...payload, launchImmediately });
      resetModal();
      setDraftModalOpen(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to save poll.');
    }
  };

  const toggleOptionChoice = (poll: PollView, optionId: string) => {
    setSelectedOptionsByPoll((prev) => {
      const current = prev[poll.pollId] ?? [];
      if (!poll.allowMultipleChoice) {
        return { ...prev, [poll.pollId]: [optionId] };
      }
      if (current.includes(optionId)) {
        return { ...prev, [poll.pollId]: current.filter((id) => id !== optionId) };
      }
      return { ...prev, [poll.pollId]: [...current, optionId] };
    });
  };

  const handleCastVote = async (poll: PollView) => {
    const chosen = selectedOptionsByPoll[poll.pollId] ?? [];
    if (chosen.length === 0) return;
    try {
      const res = await onVote(poll.pollId, chosen);
      setEditingVotePollIds((prev) => ({ ...prev, [poll.pollId]: false }));
      setVoteFeedbackByPoll((prev) => ({
        ...prev,
        [poll.pollId]: res.isUpdate ? 'Your vote was updated.' : 'Your vote was recorded.',
      }));
    } catch {
      // Handled via actionError
    }
  };

  const activeCount = polls.filter((p) => p.status === 'active').length;
  const closedCount = polls.filter((p) => p.status === 'closed').length;

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-[#FFFFFF]" data-polls-panel>
      {/* Panel Subheader */}
      <div className="px-4 py-3 border-b border-[#E2E8F0] bg-[#FFFFFF] flex items-center justify-between gap-2 shrink-0">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <BarChart3 className="w-4 h-4 text-[#0284C7] shrink-0" />
            <h3 className="font-display text-sm font-semibold text-[#0F172A] truncate">
              Live Polls
            </h3>
          </div>
          <p className="text-[11px] text-[#334155] tabular-nums mt-0.5">
            {activeCount} active · {closedCount} closed
          </p>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={onReload}
            disabled={isLoading}
            aria-label="Refresh polls"
            title="Refresh polls"
            className="p-1.5 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-[#334155] hover:text-[#0F172A] cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
          </button>

          {role === 'host' && (
            <button
              type="button"
              data-open-create-poll-btn
              disabled={!roomJoined}
              onClick={() => {
                onClearError();
                resetModal();
                setDraftModalOpen(true);
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-50 text-white text-xs font-semibold cursor-pointer transition-colors"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>New Poll</span>
            </button>
          )}
        </div>
      </div>

      {/* Errors */}
      {(loadError || actionError) && (
        <div
          role="alert"
          className="mx-3 mt-3 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 flex items-start justify-between gap-2 text-xs text-rose-800 shrink-0"
        >
          <span>{actionError || loadError}</span>
          {actionError && (
            <button
              type="button"
              onClick={onClearError}
              className="text-rose-700 hover:text-rose-900 shrink-0 cursor-pointer"
              aria-label="Dismiss poll error"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      )}

      {/* Poll List */}
      <div className="flex-1 min-h-0 overflow-y-auto synora-scroll p-3 space-y-3">
        {isLoading && polls.length === 0 ? (
          <div className="py-10 text-center text-xs text-[#334155]">Loading meeting polls…</div>
        ) : sortedPolls.length === 0 ? (
          <div className="py-10 px-4 text-center space-y-2 border border-dashed border-[#E2E8F0] rounded-2xl bg-[#FFFFFF]">
            <BarChart3 className="w-7 h-7 text-[#0284C7]/65 mx-auto" />
            <div className="text-sm font-semibold text-[#0F172A]">No polls yet</div>
            <p className="text-xs text-[#334155] leading-relaxed">
              {role === 'host'
                ? 'Create a single or multiple-choice poll to gather instant feedback from participants.'
                : 'When the host launches a poll, it will appear here automatically for voting.'}
            </p>
          </div>
        ) : (
          sortedPolls.map((poll) => {
            const statusMeta = POLL_STATUS_TEXT[poll.status];
            const countdown =
              poll.status === 'active' ? formatCountdown(poll.closesAt, nowMs) : null;
            const isBusy = busyPollId === poll.pollId;
            const isEditingVote = Boolean(editingVotePollIds[poll.pollId]);
            const canVoteNow =
              roomJoined &&
              poll.status === 'active' &&
              (!poll.hasVoted || (poll.allowVoteChange && isEditingVote));
            const chosenIds = selectedOptionsByPoll[poll.pollId] ?? poll.mySelectedOptionIds;
            const showResultsBars =
              poll.resultsVisibleToViewer &&
              (role === 'host' || poll.hasVoted || poll.status === 'closed');

            return (
              <article
                key={poll.pollId}
                data-poll-card={poll.pollId}
                className={`rounded-2xl border p-3.5 space-y-3 transition-colors ${
                  poll.status === 'active'
                    ? 'border-[#38BDF8]/55 bg-[#FFFFFF]'
                    : 'border-[#E2E8F0] bg-[#FFFFFF]'
                }`}
              >
                {/* Poll Card Header */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className={`inline-flex items-center gap-1.5 font-semibold ${statusMeta.textClass}`}>
                      <span className={`w-1.5 h-1.5 rounded-full ${statusMeta.dotClass}`} />
                      <span>{statusMeta.label}</span>
                    </span>
                    <div className="flex items-center gap-2 text-[#334155] font-mono tabular-nums">
                      {countdown && (
                        <span className="inline-flex items-center gap-1 text-[#0F172A] font-semibold">
                          <Clock className="w-3 h-3 text-[#0284C7]" />
                          {countdown}
                        </span>
                      )}
                      <span>
                        {poll.totalVotersCount}/{poll.eligibleVotersCount} voted ({poll.participationRate}%)
                      </span>
                    </div>
                  </div>

                  <h4 className="font-display text-sm font-bold text-[#0F172A] leading-snug">
                    {poll.title}
                  </h4>

                  {poll.description && (
                    <p className="text-xs text-[#334155] leading-relaxed">{poll.description}</p>
                  )}

                  <div className="text-[11px] text-[#334155] flex flex-wrap items-center gap-x-1.5">
                    <span>{poll.allowMultipleChoice ? 'Multiple choice' : 'Single choice'}</span>
                    <span>·</span>
                    <span>{poll.isAnonymous ? 'Anonymous votes' : 'Named to host'}</span>
                    {poll.allowVoteChange && (
                      <>
                        <span>·</span>
                        <span>Vote change allowed</span>
                      </>
                    )}
                    {poll.resultsVisibility === 'after_close' && (
                      <>
                        <span>·</span>
                        <span>Results hidden until close</span>
                      </>
                    )}
                  </div>
                </div>

                {/* Voting Inputs OR Result Bars */}
                {canVoteNow ? (
                  <div className="space-y-2">
                    <div className="space-y-1.5">
                      {poll.options.map((opt) => {
                        const checked = chosenIds.includes(opt.optionId);
                        return (
                          <button
                            key={opt.optionId}
                            type="button"
                            data-poll-option={opt.optionId}
                            disabled={isBusy}
                            onClick={() => toggleOptionChoice(poll, opt.optionId)}
                            className={`w-full text-left px-3 py-2 rounded-xl border text-xs flex items-center gap-2.5 transition-colors cursor-pointer disabled:opacity-60 ${
                              checked
                                ? 'border-[#0284C7] bg-[#F0F9FF] text-[#0F172A] font-semibold'
                                : 'border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] hover:border-[#38BDF8]/60 text-[#0F172A]'
                            }`}
                          >
                            <span
                              className={`w-4 h-4 shrink-0 flex items-center justify-center border ${
                                poll.allowMultipleChoice ? 'rounded' : 'rounded-full'
                              } ${
                                checked
                                  ? 'border-[#0284C7] bg-[#0284C7] text-white'
                                  : 'border-[#94A3B8] bg-white'
                              }`}
                            >
                              {checked && <Check className="w-2.5 h-2.5" />}
                            </span>
                            <span className="flex-1 min-w-0 break-words">{opt.text}</span>
                          </button>
                        );
                      })}
                    </div>

                    <div className="flex items-center gap-2 pt-0.5">
                      <button
                        type="button"
                        data-poll-submit-vote={poll.pollId}
                        disabled={isBusy || chosenIds.length === 0}
                        onClick={() => void handleCastVote(poll)}
                        className="flex-1 py-2 px-3 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-50 text-white text-xs font-semibold cursor-pointer transition-colors"
                      >
                        {isBusy
                          ? 'Submitting…'
                          : isEditingVote
                            ? 'Save Updated Vote'
                            : 'Submit Vote'}
                      </button>
                      {isEditingVote && (
                        <button
                          type="button"
                          onClick={() => {
                            setEditingVotePollIds((prev) => ({ ...prev, [poll.pollId]: false }));
                            setSelectedOptionsByPoll((prev) => ({
                              ...prev,
                              [poll.pollId]: [...poll.mySelectedOptionIds],
                            }));
                          }}
                          className="px-3 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-xs font-medium text-[#334155] cursor-pointer"
                        >
                          Cancel
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="space-y-2">
                    {showResultsBars ? (
                      <div className="space-y-2">
                        {poll.options.map((opt) => {
                          const isMine = poll.mySelectedOptionIds.includes(opt.optionId);
                          const pct = opt.percentage ?? 0;
                          const count = opt.voteCount ?? 0;
                          return (
                            <div key={opt.optionId} className="space-y-1">
                              <div className="flex items-center justify-between gap-2 text-xs">
                                <span
                                  className={`min-w-0 break-words flex items-center gap-1 ${
                                    isMine ? 'font-semibold text-[#0F172A]' : 'text-[#0F172A]'
                                  }`}
                                >
                                  {isMine && (
                                    <CheckCircle2 className="w-3.5 h-3.5 text-[#0284C7] shrink-0" />
                                  )}
                                  <span>{opt.text}</span>
                                </span>
                                <span className="font-mono text-[11px] font-semibold text-[#0F172A] tabular-nums shrink-0">
                                  {count} ({pct}%)
                                </span>
                              </div>
                              <div className="h-2 rounded-full bg-[#E2E8F0] overflow-hidden">
                                <div
                                  className={`h-full rounded-full transition-all duration-300 ${
                                    isMine ? 'bg-[#0284C7]' : 'bg-[#38BDF8]'
                                  }`}
                                  style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
                                />
                              </div>
                              {!poll.isAnonymous &&
                                role === 'host' &&
                                opt.voters &&
                                opt.voters.length > 0 && (
                                  <div className="text-[10px] text-[#334155] pl-0.5">
                                    Voted: {opt.voters.map((v) => v.displayName).join(', ')}
                                  </div>
                                )}
                            </div>
                          );
                        })}
                        <div className="text-[11px] text-[#334155] font-mono tabular-nums pt-0.5">
                          Total selections: {poll.totalVotesSubmitted ?? 0} · Participation:{' '}
                          {poll.participationRate}%
                        </div>
                      </div>
                    ) : (
                      <div className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] px-3 py-2.5 text-xs text-[#334155] space-y-1">
                        {poll.hasVoted && (
                          <div className="font-semibold text-[#0284C7] flex items-center gap-1.5">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            <span>Your vote has been recorded.</span>
                          </div>
                        )}
                        <div>
                          {poll.status === 'paused'
                            ? 'This poll is currently paused by the host.'
                            : !poll.resultsVisibleToViewer
                              ? 'Results will appear automatically once the host closes this poll.'
                              : 'Waiting for poll launch.'}
                        </div>
                      </div>
                    )}

                    {/* Feedback & Update Vote trigger */}
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                      {voteFeedbackByPoll[poll.pollId] ? (
                        <span className="text-[#0284C7] font-medium">
                          {voteFeedbackByPoll[poll.pollId]}
                        </span>
                      ) : (
                        <span />
                      )}
                      {poll.status === 'active' &&
                        poll.hasVoted &&
                        poll.allowVoteChange &&
                        roomJoined && (
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedOptionsByPoll((prev) => ({
                                ...prev,
                                [poll.pollId]: [...poll.mySelectedOptionIds],
                              }));
                              setEditingVotePollIds((prev) => ({ ...prev, [poll.pollId]: true }));
                            }}
                            className="text-xs font-semibold text-[#0284C7] hover:text-[#0369A1] cursor-pointer"
                          >
                            Change Vote
                          </button>
                        )}
                    </div>
                  </div>
                )}

                {/* Host Lifecycle Management Controls */}
                {role === 'host' && (
                  <div className="pt-2 border-t border-[#E2E8F0] flex flex-wrap items-center gap-1.5">
                    {(poll.status === 'draft' || poll.status === 'paused') && (
                      <button
                        type="button"
                        data-poll-start-btn={poll.pollId}
                        disabled={isBusy}
                        onClick={() => void onStartPoll(poll.pollId)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-50 text-white text-[11px] font-semibold cursor-pointer"
                      >
                        <Play className="w-3 h-3" />
                        <span>{poll.status === 'paused' ? 'Resume' : 'Launch'}</span>
                      </button>
                    )}

                    {poll.status === 'active' && (
                      <button
                        type="button"
                        data-poll-pause-btn={poll.pollId}
                        disabled={isBusy}
                        onClick={() => void onPausePoll(poll.pollId)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-amber-200 bg-amber-50 hover:bg-amber-100 disabled:opacity-50 text-amber-800 text-[11px] font-semibold cursor-pointer"
                      >
                        <Pause className="w-3 h-3" />
                        <span>Pause</span>
                      </button>
                    )}

                    {(poll.status === 'active' || poll.status === 'paused') && (
                      <button
                        type="button"
                        data-poll-close-btn={poll.pollId}
                        disabled={isBusy}
                        onClick={() => void onClosePoll(poll.pollId)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] hover:border-[#38BDF8]/60 disabled:opacity-50 text-[#0F172A] text-[11px] font-semibold cursor-pointer transition-colors"
                      >
                        <Lock className="w-3 h-3" />
                        <span>Close Poll</span>
                      </button>
                    )}

                    {poll.status === 'closed' && (
                      <button
                        type="button"
                        data-poll-reopen-btn={poll.pollId}
                        disabled={isBusy}
                        onClick={() => void onReopenPoll(poll.pollId)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] disabled:opacity-50 text-[#0F172A] text-[11px] font-semibold cursor-pointer"
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span>Reopen</span>
                      </button>
                    )}

                    {poll.status === 'draft' && (
                      <button
                        type="button"
                        data-poll-delete-draft-btn={poll.pollId}
                        disabled={isBusy}
                        onClick={() => void onDeleteDraftPoll(poll.pollId)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-rose-700 hover:bg-rose-50 text-[11px] font-medium cursor-pointer ml-auto"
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

      {/* Host Poll Builder & Preview Modal */}
      {draftModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="create-poll-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#0F172A]/35 backdrop-blur-xs"
        >
          <div className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl max-w-lg w-full max-h-[90vh] flex flex-col shadow-2xl overflow-hidden">
            <div className="px-5 py-4 border-b border-[#E2E8F0] flex items-center justify-between gap-3">
              <div>
                <h3 id="create-poll-modal-title" className="font-display text-base font-bold text-[#0F172A]">
                  Create Meeting Poll
                </h3>
                <p className="text-xs text-[#334155]">
                  Configure options, anonymity, and visibility before launching.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDraftModalOpen(false)}
                aria-label="Close poll creator"
                className="p-1.5 rounded-lg hover:bg-[#F0F9FF] text-[#334155] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Edit / Preview Switch */}
            <div className="px-5 pt-3 flex items-center gap-2 border-b border-[#E2E8F0]">
              <button
                type="button"
                onClick={() => setModalMode('edit')}
                className={`pb-2 px-1 text-xs font-semibold border-b-2 cursor-pointer ${
                  modalMode === 'edit'
                    ? 'border-[#0284C7] text-[#0F172A]'
                    : 'border-transparent text-[#334155]'
                }`}
              >
                Configure Poll
              </button>
              <button
                type="button"
                onClick={() => {
                  validateForm();
                  setModalMode('preview');
                }}
                className={`pb-2 px-1 inline-flex items-center gap-1 text-xs font-semibold border-b-2 cursor-pointer ${
                  modalMode === 'preview'
                    ? 'border-[#0284C7] text-[#0F172A]'
                    : 'border-transparent text-[#334155]'
                }`}
              >
                <Eye className="w-3.5 h-3.5" />
                <span>Participant Preview</span>
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto synora-scroll p-5 space-y-4">
              {formError && (
                <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
                  {formError}
                </div>
              )}

              {modalMode === 'edit' ? (
                <>
                  <div className="space-y-1">
                    <label className="block text-xs font-semibold text-[#0F172A]">
                      Poll Question
                    </label>
                    <input
                      type="text"
                      maxLength={200}
                      value={title}
                      onChange={(e) => setTitle(e.target.value)}
                      placeholder="e.g., Which topic should we prioritize next?"
                      data-poll-title-input
                      className="w-full px-3 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-sm text-[#0F172A] focus:outline-none focus:bg-white focus:border-[#0284C7]"
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="block text-xs font-semibold text-[#0F172A]">
                      Description (optional)
                    </label>
                    <textarea
                      rows={2}
                      maxLength={500}
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      placeholder="Add brief context for voters..."
                      className="w-full px-3 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-xs text-[#0F172A] focus:outline-none focus:bg-white focus:border-[#0284C7] resize-none"
                    />
                  </div>

                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <label className="text-xs font-semibold text-[#0F172A]">
                        Options ({options.length}/10)
                      </label>
                      {options.length < 10 && (
                        <button
                          type="button"
                          onClick={() => setOptions((prev) => [...prev, ''])}
                          className="inline-flex items-center gap-1 text-xs font-semibold text-[#0284C7] hover:text-[#0369A1] cursor-pointer"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>Add Option</span>
                        </button>
                      )}
                    </div>

                    <div className="space-y-2">
                      {options.map((opt, idx) => (
                        <div key={idx} className="flex items-center gap-2">
                          <input
                            type="text"
                            maxLength={160}
                            value={opt}
                            onChange={(e) =>
                              setOptions((prev) =>
                                prev.map((v, i) => (i === idx ? e.target.value : v)),
                              )
                            }
                            placeholder={`Option ${idx + 1}`}
                            data-poll-option-input={idx}
                            className="flex-1 px-3 py-1.5 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-xs text-[#0F172A] focus:outline-none focus:bg-white focus:border-[#0284C7]"
                          />
                          {options.length > 2 && (
                            <button
                              type="button"
                              onClick={() =>
                                setOptions((prev) => prev.filter((_, i) => i !== idx))
                              }
                              aria-label={`Remove option ${idx + 1}`}
                              className="p-1.5 rounded-lg text-[#334155] hover:text-rose-700 hover:bg-rose-50 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Poll Rules Grid */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                    <label className="flex items-start gap-2 p-2.5 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-xs cursor-pointer">
                      <input
                        type="checkbox"
                        checked={allowMultipleChoice}
                        onChange={(e) => setAllowMultipleChoice(e.target.checked)}
                        className="mt-0.5 accent-[#0284C7]"
                      />
                      <span>
                        <strong className="block text-[#0F172A]">Multiple Choice</strong>
                        <span className="text-[#334155]">Allow selecting multiple options</span>
                      </span>
                    </label>

                    <label className="flex items-start gap-2 p-2.5 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-xs cursor-pointer">
                      <input
                        type="checkbox"
                        checked={isAnonymous}
                        onChange={(e) => setIsAnonymous(e.target.checked)}
                        className="mt-0.5 accent-[#0284C7]"
                      />
                      <span>
                        <strong className="block text-[#0F172A]">Anonymous Votes</strong>
                        <span className="text-[#334155]">Hide voter names from host &amp; peers</span>
                      </span>
                    </label>

                    <label className="flex items-start gap-2 p-2.5 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-xs cursor-pointer">
                      <input
                        type="checkbox"
                        checked={allowVoteChange}
                        onChange={(e) => setAllowVoteChange(e.target.checked)}
                        className="mt-0.5 accent-[#0284C7]"
                      />
                      <span>
                        <strong className="block text-[#0F172A]">Allow Vote Change</strong>
                        <span className="text-[#334155]">Voters can update while active</span>
                      </span>
                    </label>

                    <div className="p-2.5 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-xs space-y-1">
                      <label className="block font-semibold text-[#0F172A]">
                        Results Visibility
                      </label>
                      <select
                        value={resultsVisibility}
                        onChange={(e) =>
                          setResultsVisibility(e.target.value as PollResultsVisibility)
                        }
                        className="w-full px-2 py-1 rounded-lg border border-[#E2E8F0] bg-white text-xs text-[#0F172A]"
                      >
                        <option value="live">Show live after voting</option>
                        <option value="after_close">Reveal only after close</option>
                      </select>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
                    <div className="space-y-1">
                      <label className="block text-xs font-semibold text-[#0F172A]">
                        Auto-Close Timer (optional)
                      </label>
                      <select
                        value={durationPreset}
                        onChange={(e) => setDurationPreset(e.target.value)}
                        className="w-full px-2.5 py-1.5 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-xs text-[#0F172A]"
                      >
                        <option value="none">No automatic timer</option>
                        <option value="30">30 seconds</option>
                        <option value="60">1 minute</option>
                        <option value="120">2 minutes</option>
                        <option value="300">5 minutes</option>
                        <option value="600">10 minutes</option>
                        <option value="custom">Custom seconds…</option>
                      </select>
                    </div>
                    {durationPreset === 'custom' && (
                      <div className="space-y-1">
                        <label className="block text-xs font-semibold text-[#0F172A]">
                          Seconds (15–3600)
                        </label>
                        <input
                          type="number"
                          min={15}
                          max={3600}
                          value={customSeconds}
                          onChange={(e) => setCustomSeconds(e.target.value)}
                          className="w-full px-3 py-1.5 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-xs text-[#0F172A] tabular-nums"
                        />
                      </div>
                    )}
                  </div>
                </>
              ) : (
                /* Participant Preview */
                <div className="rounded-2xl border border-[#38BDF8]/55 bg-[#FFFFFF] p-4 space-y-3">
                  <div className="text-[11px] font-semibold text-[#0284C7]">
                    Live Participant Preview
                  </div>
                  <h4 className="font-display text-sm font-bold text-[#0F172A]">
                    {title.trim() || 'Untitled Poll Question'}
                  </h4>
                  {description.trim() && (
                    <p className="text-xs text-[#334155]">{description.trim()}</p>
                  )}
                  <div className="text-[11px] text-[#334155] flex flex-wrap gap-x-1.5">
                    <span>{allowMultipleChoice ? 'Multiple choice' : 'Single choice'}</span>
                    <span>·</span>
                    <span>{isAnonymous ? 'Anonymous votes' : 'Named to host'}</span>
                    {allowVoteChange && (
                      <>
                        <span>·</span>
                        <span>Editable vote</span>
                      </>
                    )}
                  </div>
                  <div className="space-y-1.5">
                    {options.map((opt, idx) => (
                      <div
                        key={idx}
                        className="px-3 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-xs text-[#0F172A] flex items-center gap-2.5"
                      >
                        <span
                          className={`w-4 h-4 border border-[#94A3B8] shrink-0 ${
                            allowMultipleChoice ? 'rounded' : 'rounded-full'
                          }`}
                        />
                        <span>{opt.trim() || `Option ${idx + 1}`}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="px-5 py-3.5 border-t border-[#E2E8F0] bg-[#FFFFFF] flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setDraftModalOpen(false)}
                className="px-3 py-2 rounded-xl border border-[#E2E8F0] bg-white text-xs font-medium text-[#334155] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                data-save-poll-draft-btn
                disabled={isCreatingPoll}
                onClick={() => void handleSubmitCreatePoll(false)}
                className="px-3.5 py-2 rounded-xl border border-[#E2E8F0] bg-white hover:bg-[#F0F9FF] disabled:opacity-50 text-xs font-semibold text-[#0F172A] cursor-pointer"
              >
                Save Draft
              </button>
              <button
                type="button"
                data-launch-poll-now-btn
                disabled={isCreatingPoll}
                onClick={() => void handleSubmitCreatePoll(true)}
                className="px-4 py-2 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-50 text-white text-xs font-semibold cursor-pointer"
              >
                {isCreatingPoll ? 'Launching…' : 'Launch Poll'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
