import React, { useCallback, useEffect, useState } from 'react';
import {
  BarChart3,
  CheckCircle2,
  MessageCircleQuestion,
  Pin,
  RefreshCw,
  ThumbsUp,
} from 'lucide-react';
import { fetchMeetingPollQaReport, type MeetingPollQaReport } from '../services/apiClient';

interface PollsQaReportSectionProps {
  token: string;
  meetingCode: string;
}

export const PollsQaReportSection: React.FC<PollsQaReportSectionProps> = ({
  token,
  meetingCode,
}) => {
  const [report, setReport] = useState<MeetingPollQaReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadReport = useCallback(
    async (signal?: AbortSignal) => {
      if (!token || !meetingCode) return;
      setLoading(true);
      setError(null);
      try {
        const res = await fetchMeetingPollQaReport(meetingCode, token, signal);
        setReport(res.report);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : 'Unable to load Polls & Q&A report.');
      } finally {
        setLoading(false);
      }
    },
    [meetingCode, token],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadReport(controller.signal);
    return () => controller.abort();
  }, [loadReport]);

  return (
    <section
      data-polls-qa-report-section
      className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-5 space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h4 className="font-display text-base font-semibold text-[#0F172A] inline-flex items-center gap-2">
            <BarChart3 className="w-4 h-4 text-[#0284C7]" />
            <span>Polls &amp; Q&amp;A Report</span>
          </h4>
          <p className="text-xs text-[#334155] mt-0.5">
            Final poll vote distributions, participation rates, and Q&amp;A outcomes saved for this session.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void loadReport()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-xs font-semibold text-[#0F172A] cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-800">
          {error}
        </div>
      )}

      {loading && !report ? (
        <div className="py-6 text-center text-xs text-[#334155]">
          Loading Polls &amp; Q&amp;A results…
        </div>
      ) : !report ? null : (
        <>
          {/* Summary KPI Row */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
            <div className="p-3 rounded-xl bg-[#FFFFFF] border border-[#E0F2FE]">
              <div className="text-[#334155]">Polls Conducted</div>
              <div className="mt-1 font-mono text-lg font-bold text-[#0F172A] tabular-nums">
                {report.summaryStats.totalPolls}
              </div>
              <div className="text-[11px] text-[#334155] tabular-nums">
                {report.summaryStats.closedPolls} finalized
              </div>
            </div>

            <div className="p-3 rounded-xl bg-[#FFFFFF] border border-[#E0F2FE]">
              <div className="text-[#334155]">Poll Participation</div>
              <div className="mt-1 font-mono text-lg font-bold text-[#0F172A] tabular-nums">
                {report.summaryStats.averagePollParticipationRate}%
              </div>
              <div className="text-[11px] text-[#334155] tabular-nums">
                {report.summaryStats.totalPollVotesSubmitted} selections submitted
              </div>
            </div>

            <div className="p-3 rounded-xl bg-[#FFFFFF] border border-[#E0F2FE]">
              <div className="text-[#334155]">Q&amp;A Questions</div>
              <div className="mt-1 font-mono text-lg font-bold text-[#0F172A] tabular-nums">
                {report.summaryStats.approvedOrAnsweredQuestions}
              </div>
              <div className="text-[11px] text-[#334155] tabular-nums">
                {report.summaryStats.answeredQuestions} answered ·{' '}
                {report.summaryStats.unansweredQuestions} open
              </div>
            </div>

            <div className="p-3 rounded-xl bg-[#FFFFFF] border border-[#E0F2FE]">
              <div className="text-[#334155]">Total Upvotes</div>
              <div className="mt-1 font-mono text-lg font-bold text-[#0F172A] tabular-nums">
                {report.summaryStats.totalQuestionUpvotes}
              </div>
              <div className="text-[11px] text-[#334155]">Across public Q&amp;A items</div>
            </div>
          </div>

          {report.polls.length === 0 && report.questions.length === 0 ? (
            <div className="py-6 text-center text-xs text-[#334155] border border-dashed border-[#E2E8F0] rounded-xl bg-[#FFFFFF]">
              No polls or Q&amp;A questions were recorded during this meeting.
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
              {/* Polls Breakdown */}
              <div className="space-y-3">
                <h5 className="font-display text-xs font-semibold uppercase tracking-wide text-[#334155] flex items-center gap-1.5">
                  <BarChart3 className="w-3.5 h-3.5 text-[#0284C7]" />
                  <span>Poll Results ({report.polls.length})</span>
                </h5>
                {report.polls.length === 0 ? (
                  <p className="text-xs text-[#334155]">No polls conducted.</p>
                ) : (
                  <div className="space-y-2.5">
                    {report.polls.map((p) => (
                      <div
                        key={p.pollId}
                        className="rounded-xl border border-[#E0F2FE] bg-[#FFFFFF] p-3.5 space-y-2.5"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="text-sm font-semibold text-[#0F172A] break-words">
                              {p.title}
                            </div>
                            <div className="text-[11px] text-[#334155] tabular-nums">
                              {p.status} · {p.totalVotersCount}/{p.eligibleVotersCount} voted (
                              {p.participationRate}%) ·{' '}
                              {p.isAnonymous ? 'Anonymous' : 'Named'}
                            </div>
                          </div>
                        </div>

                        <div className="space-y-1.5">
                          {p.options.map((opt) => (
                            <div key={opt.optionId} className="space-y-1">
                              <div className="flex items-center justify-between gap-2 text-xs">
                                <span className="text-[#0F172A] break-words">{opt.text}</span>
                                <span className="font-mono font-semibold text-[#0F172A] tabular-nums shrink-0">
                                  {opt.voteCount} ({opt.percentage}%)
                                </span>
                              </div>
                              <div className="h-1.5 rounded-full bg-[#E2E8F0] overflow-hidden">
                                <div
                                  className="h-full rounded-full bg-[#0284C7]"
                                  style={{ width: `${Math.min(100, Math.max(0, opt.percentage))}%` }}
                                />
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Q&A Summary */}
              <div className="space-y-3">
                <h5 className="font-display text-xs font-semibold uppercase tracking-wide text-[#334155] flex items-center gap-1.5">
                  <MessageCircleQuestion className="w-3.5 h-3.5 text-[#0284C7]" />
                  <span>Q&amp;A Questions ({report.questions.length})</span>
                </h5>
                {report.questions.length === 0 ? (
                  <p className="text-xs text-[#334155]">No questions submitted.</p>
                ) : (
                  <div className="space-y-2.5">
                    {[...report.questions]
                      .sort((a, b) => b.upvoteCount - a.upvoteCount)
                      .map((q) => (
                        <div
                          key={q.questionId}
                          className="rounded-xl border border-[#E0F2FE] bg-[#FFFFFF] p-3.5 space-y-1.5"
                        >
                          <div className="flex items-center justify-between gap-2 text-[11px] text-[#334155]">
                            <span className="font-semibold text-[#0F172A] inline-flex items-center gap-1.5">
                              {q.isPinned && <Pin className="w-3 h-3 text-[#0284C7]" />}
                              <span>{q.authorDisplayName}</span>
                              <span>·</span>
                              <span
                                className={
                                  q.status === 'answered'
                                    ? 'text-[#0284C7]'
                                    : q.status === 'pending'
                                      ? 'text-amber-700'
                                      : 'text-[#334155]'
                                }
                              >
                                {q.status === 'answered' ? 'Answered' : q.status}
                              </span>
                            </span>
                            <span className="inline-flex items-center gap-1 font-mono font-semibold text-[#0F172A] tabular-nums">
                              <ThumbsUp className="w-3 h-3 text-[#0284C7]" />
                              {q.upvoteCount}
                            </span>
                          </div>

                          <p className="text-xs text-[#0F172A] leading-relaxed">{q.text}</p>

                          {q.answerText && (
                            <div className="rounded-lg border border-[#CBD5E1] bg-[#F0F9FF] px-2.5 py-1.5 text-xs text-[#0F172A]">
                              <span className="font-semibold inline-flex items-center gap-1 mr-1.5">
                                <CheckCircle2 className="w-3 h-3 text-[#0284C7]" />
                                Answer:
                              </span>
                              <span>{q.answerText}</span>
                            </div>
                          )}
                        </div>
                      ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
};
