import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Socket } from 'socket.io-client';
import {
  closeMeetingPoll,
  createMeetingPoll,
  deleteDraftPoll,
  deleteQaQuestion,
  editQaQuestion,
  fetchPollQaState,
  moderateQaQuestion,
  pauseMeetingPoll,
  reopenMeetingPoll,
  startMeetingPoll,
  submitPollVote,
  submitQaQuestion,
  toggleQuestionUpvote,
  updateQaSettings,
  type CreatePollInput,
  type PollView,
  type QuestionView,
} from '../services/apiClient';

interface UsePollsAndQaParams {
  token: string | null;
  meetingCode: string;
  socket: Socket | null;
  hasEnteredRoom: boolean;
  isRoomJoined: boolean;
  role: 'host' | 'participant';
}

function upsertPoll(list: PollView[], incoming: PollView): PollView[] {
  const idx = list.findIndex((p) => p.pollId === incoming.pollId);
  if (idx >= 0) {
    const next = [...list];
    next[idx] = incoming;
    return next;
  }
  return [incoming, ...list];
}

function upsertQuestion(list: QuestionView[], incoming: QuestionView): QuestionView[] {
  const idx = list.findIndex((q) => q.questionId === incoming.questionId);
  if (idx >= 0) {
    const next = [...list];
    next[idx] = incoming;
    return next;
  }
  return [incoming, ...list];
}

export function usePollsAndQa({
  token,
  meetingCode,
  socket,
  hasEnteredRoom,
  isRoomJoined,
  role,
}: UsePollsAndQaParams) {
  const normalizedCode = meetingCode.trim().toLowerCase();
  const [polls, setPolls] = useState<PollView[]>([]);
  const [questions, setQuestions] = useState<QuestionView[]>([]);
  const [qaModerationRequired, setQaModerationRequired] = useState(false);
  const [anonymousQaEnabled, setAnonymousQaEnabled] = useState(true);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyPollId, setBusyPollId] = useState<string | null>(null);
  const [busyQuestionId, setBusyQuestionId] = useState<string | null>(null);
  const [isSubmittingQuestion, setIsSubmittingQuestion] = useState(false);
  const [isCreatingPoll, setIsCreatingPoll] = useState(false);
  const [selfPollResponseTimestampsMs, setSelfPollResponseTimestampsMs] = useState<number[]>([]);
  const [dismissedPollPromptIds, setDismissedPollPromptIds] = useState<string[]>([]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const reloadState = useCallback(async () => {
    if (!token || !normalizedCode || !hasEnteredRoom) return;
    setIsLoading(true);
    setLoadError(null);
    try {
      const state = await fetchPollQaState(normalizedCode, token);
      if (!mountedRef.current) return;
      setPolls(state.polls);
      setQuestions(state.questions);
      setQaModerationRequired(state.qaModerationRequired);
      setAnonymousQaEnabled(state.anonymousQaEnabled);
    } catch (err) {
      if (!mountedRef.current) return;
      setLoadError(err instanceof Error ? err.message : 'Unable to load Polls & Q&A.');
    } finally {
      if (mountedRef.current) {
        setIsLoading(false);
      }
    }
  }, [hasEnteredRoom, normalizedCode, token]);

  useEffect(() => {
    setPolls([]);
    setQuestions([]);
    setLoadError(null);
    setActionError(null);
    setDismissedPollPromptIds([]);
    setSelfPollResponseTimestampsMs([]);
  }, [normalizedCode]);

  useEffect(() => {
    if (!hasEnteredRoom) return;
    void reloadState();
  }, [hasEnteredRoom, reloadState]);

  // Keep real-time Socket.IO events & reconnect/late-joiner recovery in sync
  useEffect(() => {
    if (!socket || !hasEnteredRoom) return;

    const matchesRoom = (payload: { meetingCode?: string } | undefined) =>
      typeof payload?.meetingCode === 'string' &&
      payload.meetingCode.trim().toLowerCase() === normalizedCode;

    const handlePollUpsert = (payload: { meetingCode?: string; poll?: PollView }) => {
      if (!matchesRoom(payload) || !payload.poll) return;
      setPolls((prev) => upsertPoll(prev, payload.poll!));
    };

    const handlePollDeleted = (payload: { meetingCode?: string; pollId?: string }) => {
      if (!matchesRoom(payload) || !payload.pollId) return;
      setPolls((prev) => prev.filter((p) => p.pollId !== payload.pollId));
    };

    const handleQuestionUpsert = (payload: { meetingCode?: string; question?: QuestionView }) => {
      if (!matchesRoom(payload) || !payload.question) return;
      setQuestions((prev) => upsertQuestion(prev, payload.question!));
    };

    const handleQuestionDeleted = (payload: { meetingCode?: string; questionId?: string }) => {
      if (!matchesRoom(payload) || !payload.questionId) return;
      setQuestions((prev) => prev.filter((q) => q.questionId !== payload.questionId));
    };

    const handleQaSettingsUpdated = (payload: {
      meetingCode?: string;
      qaModerationRequired?: boolean;
      anonymousQaEnabled?: boolean;
    }) => {
      if (!matchesRoom(payload)) return;
      if (typeof payload.qaModerationRequired === 'boolean') {
        setQaModerationRequired(payload.qaModerationRequired);
      }
      if (typeof payload.anonymousQaEnabled === 'boolean') {
        setAnonymousQaEnabled(payload.anonymousQaEnabled);
      }
    };

    const handleParticipantsResync = (payload: { meetingCode?: string }) => {
      if (!matchesRoom(payload)) return;
      void reloadState();
    };

    const pollEvents = [
      'poll:created',
      'poll:started',
      'poll:paused',
      'poll:reopened',
      'poll:closed',
      'poll:vote-submitted',
      'poll:vote-updated',
      'poll:results-updated',
    ] as const;

    const qaEvents = [
      'qa:question-submitted',
      'qa:question-updated',
      'qa:question-approved',
      'qa:question-rejected',
      'qa:question-pinned',
      'qa:question-answered',
      'qa:question-upvoted',
    ] as const;

    for (const ev of pollEvents) socket.on(ev, handlePollUpsert);
    for (const ev of qaEvents) socket.on(ev, handleQuestionUpsert);
    socket.on('poll:deleted', handlePollDeleted);
    socket.on('qa:question-deleted', handleQuestionDeleted);
    socket.on('qa:settings-updated', handleQaSettingsUpdated);
    socket.on('meeting:participants', handleParticipantsResync);

    return () => {
      for (const ev of pollEvents) socket.off(ev, handlePollUpsert);
      for (const ev of qaEvents) socket.off(ev, handleQuestionUpsert);
      socket.off('poll:deleted', handlePollDeleted);
      socket.off('qa:question-deleted', handleQuestionDeleted);
      socket.off('qa:settings-updated', handleQaSettingsUpdated);
      socket.off('meeting:participants', handleParticipantsResync);
    };
  }, [hasEnteredRoom, normalizedCode, reloadState, socket]);

  const getAuthToken = useCallback(() => {
    if (!token) throw new Error('Authentication required.');
    return token;
  }, [token]);

  const handleCreatePoll = useCallback(
    async (input: CreatePollInput) => {
      setIsCreatingPoll(true);
      setActionError(null);
      try {
        const res = await createMeetingPoll(normalizedCode, input, getAuthToken());
        setPolls((prev) => upsertPoll(prev, res.poll));
        return res.poll;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to create poll.';
        setActionError(msg);
        throw err;
      } finally {
        setIsCreatingPoll(false);
      }
    },
    [getAuthToken, normalizedCode],
  );

  const runPollAction = useCallback(
    async (
      pollId: string,
      fn: () => Promise<{ ok: true; poll: PollView }>,
    ) => {
      setBusyPollId(pollId);
      setActionError(null);
      try {
        const res = await fn();
        setPolls((prev) => upsertPoll(prev, res.poll));
        return res.poll;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to update poll.';
        setActionError(msg);
        throw err;
      } finally {
        setBusyPollId(null);
      }
    },
    [],
  );

  const handleStartPoll = useCallback(
    (pollId: string) =>
      runPollAction(pollId, () => startMeetingPoll(normalizedCode, pollId, getAuthToken())),
    [getAuthToken, normalizedCode, runPollAction],
  );

  const handlePausePoll = useCallback(
    (pollId: string) =>
      runPollAction(pollId, () => pauseMeetingPoll(normalizedCode, pollId, getAuthToken())),
    [getAuthToken, normalizedCode, runPollAction],
  );

  const handleClosePoll = useCallback(
    (pollId: string) =>
      runPollAction(pollId, () => closeMeetingPoll(normalizedCode, pollId, getAuthToken())),
    [getAuthToken, normalizedCode, runPollAction],
  );

  const handleReopenPoll = useCallback(
    (pollId: string) =>
      runPollAction(pollId, () => reopenMeetingPoll(normalizedCode, pollId, getAuthToken())),
    [getAuthToken, normalizedCode, runPollAction],
  );

  const handleDeleteDraftPoll = useCallback(
    async (pollId: string) => {
      setBusyPollId(pollId);
      setActionError(null);
      try {
        await deleteDraftPoll(normalizedCode, pollId, getAuthToken());
        setPolls((prev) => prev.filter((p) => p.pollId !== pollId));
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to delete draft poll.';
        setActionError(msg);
        throw err;
      } finally {
        setBusyPollId(null);
      }
    },
    [getAuthToken, normalizedCode],
  );

  const handleVote = useCallback(
    async (pollId: string, optionIds: string[]) => {
      setBusyPollId(pollId);
      setActionError(null);
      try {
        const res = await submitPollVote(normalizedCode, pollId, optionIds, getAuthToken());
        setPolls((prev) => upsertPoll(prev, res.poll));
        setSelfPollResponseTimestampsMs((prev) => [...prev.slice(-49), Date.now()]);
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to submit vote.';
        setActionError(msg);
        throw err;
      } finally {
        setBusyPollId(null);
      }
    },
    [getAuthToken, normalizedCode],
  );

  const handleSubmitQuestion = useCallback(
    async (text: string, isAnonymous: boolean) => {
      setIsSubmittingQuestion(true);
      setActionError(null);
      try {
        const res = await submitQaQuestion(normalizedCode, { text, isAnonymous }, getAuthToken());
        setQuestions((prev) => upsertQuestion(prev, res.question));
        setSelfPollResponseTimestampsMs((prev) => [...prev.slice(-49), Date.now()]);
        return res.question;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to submit question.';
        setActionError(msg);
        throw err;
      } finally {
        setIsSubmittingQuestion(false);
      }
    },
    [getAuthToken, normalizedCode],
  );

  const handleEditQuestion = useCallback(
    async (questionId: string, text: string) => {
      setBusyQuestionId(questionId);
      setActionError(null);
      try {
        const res = await editQaQuestion(normalizedCode, questionId, text, getAuthToken());
        setQuestions((prev) => upsertQuestion(prev, res.question));
        return res.question;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to update question.';
        setActionError(msg);
        throw err;
      } finally {
        setBusyQuestionId(null);
      }
    },
    [getAuthToken, normalizedCode],
  );

  const handleDeleteQuestion = useCallback(
    async (questionId: string) => {
      setBusyQuestionId(questionId);
      setActionError(null);
      try {
        await deleteQaQuestion(normalizedCode, questionId, getAuthToken());
        setQuestions((prev) => prev.filter((q) => q.questionId !== questionId));
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to delete question.';
        setActionError(msg);
        throw err;
      } finally {
        setBusyQuestionId(null);
      }
    },
    [getAuthToken, normalizedCode],
  );

  const handleModerateQuestion = useCallback(
    async (
      questionId: string,
      payload: {
        action: 'approve' | 'reject' | 'pin' | 'unpin' | 'answer';
        answerText?: string;
        moderationNote?: string;
      },
    ) => {
      setBusyQuestionId(questionId);
      setActionError(null);
      try {
        const res = await moderateQaQuestion(normalizedCode, questionId, payload, getAuthToken());
        setQuestions((prev) => upsertQuestion(prev, res.question));
        return res.question;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to update question status.';
        setActionError(msg);
        throw err;
      } finally {
        setBusyQuestionId(null);
      }
    },
    [getAuthToken, normalizedCode],
  );

  const handleToggleUpvote = useCallback(
    async (questionId: string) => {
      setBusyQuestionId(questionId);
      setActionError(null);
      try {
        const res = await toggleQuestionUpvote(normalizedCode, questionId, getAuthToken());
        setQuestions((prev) => upsertQuestion(prev, res.question));
        if (res.question.hasUpvoted) {
          setSelfPollResponseTimestampsMs((prev) => [...prev.slice(-49), Date.now()]);
        }
        return res.question;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to update upvote.';
        setActionError(msg);
        throw err;
      } finally {
        setBusyQuestionId(null);
      }
    },
    [getAuthToken, normalizedCode],
  );

  const handleUpdateQaSettings = useCallback(
    async (payload: { qaModerationRequired?: boolean; anonymousQaEnabled?: boolean }) => {
      setActionError(null);
      try {
        const res = await updateQaSettings(normalizedCode, payload, getAuthToken());
        setQaModerationRequired(res.qaModerationRequired);
        setAnonymousQaEnabled(res.anonymousQaEnabled);
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to update Q&A settings.';
        setActionError(msg);
        throw err;
      }
    },
    [getAuthToken, normalizedCode],
  );

  const activePollsCount = useMemo(
    () => polls.filter((p) => p.status === 'active').length,
    [polls],
  );

  const unvotedActivePoll = useMemo(
    () =>
      isRoomJoined && role !== 'host'
        ? polls.find(
            (p) =>
              p.status === 'active' &&
              !p.hasVoted &&
              !dismissedPollPromptIds.includes(p.pollId),
          ) ?? null
        : null,
    [dismissedPollPromptIds, isRoomJoined, polls, role],
  );

  const pendingQuestionsCount = useMemo(
    () => questions.filter((q) => q.status === 'pending').length,
    [questions],
  );

  const unansweredPublicQuestionsCount = useMemo(
    () => questions.filter((q) => q.status === 'approved').length,
    [questions],
  );

  const dismissPollPrompt = useCallback((pollId: string) => {
    setDismissedPollPromptIds((prev) => (prev.includes(pollId) ? prev : [...prev, pollId]));
  }, []);

  return {
    polls,
    questions,
    qaModerationRequired,
    anonymousQaEnabled,
    isLoading,
    loadError,
    actionError,
    clearActionError: () => setActionError(null),
    busyPollId,
    busyQuestionId,
    isSubmittingQuestion,
    isCreatingPoll,
    activePollsCount,
    unvotedActivePoll,
    pendingQuestionsCount,
    unansweredPublicQuestionsCount,
    selfPollResponseTimestampsMs,
    dismissPollPrompt,
    reloadState,
    createPoll: handleCreatePoll,
    startPoll: handleStartPoll,
    pausePoll: handlePausePoll,
    closePoll: handleClosePoll,
    reopenPoll: handleReopenPoll,
    deleteDraftPoll: handleDeleteDraftPoll,
    vote: handleVote,
    submitQuestion: handleSubmitQuestion,
    editQuestion: handleEditQuestion,
    deleteQuestion: handleDeleteQuestion,
    moderateQuestion: handleModerateQuestion,
    toggleUpvote: handleToggleUpvote,
    updateQaSettings: handleUpdateQaSettings,
  };
}
