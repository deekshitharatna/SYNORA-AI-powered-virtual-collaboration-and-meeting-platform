export type PollStatus = 'draft' | 'active' | 'paused' | 'closed';

export type PollResultsVisibility = 'live' | 'after_close';

export type QuestionStatus = 'pending' | 'approved' | 'rejected' | 'answered';

export interface PollOptionView {
  optionId: string;
  text: string;
  voteCount: number | null;
  percentage: number | null;
  voters?: Array<{
    userId: string;
    username: string;
    displayName: string;
  }>;
}

export interface PollView {
  pollId: string;
  meetingCode: string;
  title: string;
  description: string;
  allowMultipleChoice: boolean;
  isAnonymous: boolean;
  allowVoteChange: boolean;
  resultsVisibility: PollResultsVisibility;
  durationSeconds: number | null;
  status: PollStatus;
  createdByUsername: string;
  createdAt: string;
  startedAt: string | null;
  pausedAt: string | null;
  closesAt: string | null;
  closedAt: string | null;
  totalVotesSubmitted: number | null;
  totalVotersCount: number;
  eligibleVotersCount: number;
  participationRate: number;
  resultsVisibleToViewer: boolean;
  hasVoted: boolean;
  mySelectedOptionIds: string[];
  options: PollOptionView[];
}

export interface CreatePollInput {
  title: string;
  description?: string;
  options: string[];
  allowMultipleChoice?: boolean;
  isAnonymous?: boolean;
  allowVoteChange?: boolean;
  resultsVisibility?: PollResultsVisibility;
  durationSeconds?: number | null;
  launchImmediately?: boolean;
}

export interface QuestionView {
  questionId: string;
  meetingCode: string;
  text: string;
  isAnonymous: boolean;
  authorUsername: string | null;
  authorDisplayName: string;
  status: QuestionStatus;
  isPinned: boolean;
  upvoteCount: number;
  hasUpvoted: boolean;
  isMine: boolean;
  answerText: string | null;
  answeredByUsername: string | null;
  answeredAt: string | null;
  moderatedByUsername: string | null;
  moderationFlagged: boolean;
  moderationNote: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MeetingPollQaReport {
  meetingCode: string;
  meetingTitle: string;
  meetingStatus: string;
  viewerRole: 'host' | 'participant';
  generatedAt: string;
  summaryStats: {
    totalPolls: number;
    closedPolls: number;
    totalPollVotesSubmitted: number;
    averagePollParticipationRate: number;
    totalQuestions: number;
    approvedOrAnsweredQuestions: number;
    answeredQuestions: number;
    unansweredQuestions: number;
    totalQuestionUpvotes: number;
  };
  polls: Array<{
    pollId: string;
    title: string;
    description: string;
    status: PollStatus;
    allowMultipleChoice: boolean;
    isAnonymous: boolean;
    totalVotesSubmitted: number;
    totalVotersCount: number;
    eligibleVotersCount: number;
    participationRate: number;
    createdAt: string;
    startedAt: string | null;
    closedAt: string | null;
    options: Array<{
      optionId: string;
      text: string;
      voteCount: number;
      percentage: number;
    }>;
  }>;
  questions: Array<{
    questionId: string;
    text: string;
    isAnonymous: boolean;
    authorDisplayName: string;
    authorUsername: string | null;
    status: QuestionStatus;
    isPinned: boolean;
    upvoteCount: number;
    answerText: string | null;
    answeredAt: string | null;
    createdAt: string;
  }>;
}

export interface MeetingPollQaStateResponse {
  ok: true;
  meetingCode: string;
  meetingStatus: string;
  viewerRole: 'host' | 'participant';
  qaModerationRequired: boolean;
  anonymousQaEnabled: boolean;
  polls: PollView[];
  questions: QuestionView[];
}
