import { useMemo, useState } from 'react';
import { Filter, Info, Lock, RefreshCw, ShieldCheck, Users } from 'lucide-react';
import type {
  HostCategoryDistribution,
  HostCategoryDistributionSegment,
  HostParticipantClassificationStatus,
} from '../../shared/engagementEngine';

interface LiveEngagementDonutChartProps {
  distribution: HostCategoryDistribution | null;
  meetingStatus?: string;
  meetingAiEnabled?: boolean;
  isLoading: boolean;
  isRefreshing: boolean;
  lastUpdatedAt?: string | null;
  activeStatusFilter?: 'all' | HostParticipantClassificationStatus;
  onSelectStatusFilter?: (status: 'all' | HostParticipantClassificationStatus) => void;
  onRefresh: () => void;
}

interface ChartArcSegment {
  key: string;
  status: HostParticipantClassificationStatus | 'privacy_gated_cohort';
  label: string;
  shortLabel: string;
  description: string;
  count: number;
  percentage: number;
  color: string;
  dashLength: number;
  dashOffset: number;
  interactiveFilterable: boolean;
}

const RADIUS = 82;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

const DONUT_THEME_COLORS: Record<string, string> = {
  multiple_signals_available: '#0F172A', // Dark Navy
  interaction_observed: '#0284C7',       // Ocean Blue (Primary)
  visual_signals_available: '#38BDF8',   // Sky Blue Accent
  limited_signals: '#334155',            // Secondary Slate
  insufficient_data: '#94A3B8',          // Cool Slate Muted
  visual_signals_unavailable: '#D97706', // Semantic Warning Amber
  participant_opted_out: '#CBD5E1',      // Soft Cool Divider
  disconnected: '#64748B',               // Muted Slate
  privacy_gated_cohort: '#38BDF8',       // Sky Blue Accent
};

function getThemeSegmentColor(status: string, fallback: string): string {
  return DONUT_THEME_COLORS[status] ?? fallback;
}

function formatClock(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatPct(pct: number | null): string {
  if (pct === null || !Number.isFinite(pct)) return '—';
  return Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`;
}

export default function LiveEngagementDonutChart({
  distribution,
  meetingStatus,
  meetingAiEnabled = true,
  isLoading,
  isRefreshing,
  lastUpdatedAt,
  activeStatusFilter = 'all',
  onSelectStatusFilter,
  onRefresh,
}: LiveEngagementDonutChartProps) {
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const isEnded = meetingStatus === 'ended';

  const arcSegments = useMemo<ChartArcSegment[]>(() => {
    if (!distribution || distribution.totalParticipants === 0 || isEnded) {
      return [];
    }

    const total = distribution.totalParticipants;
    const rawItems: Array<{
      key: string;
      status: HostParticipantClassificationStatus | 'privacy_gated_cohort';
      label: string;
      shortLabel: string;
      description: string;
      count: number;
      percentage: number;
      color: string;
      interactiveFilterable: boolean;
    }> = [];

    if (!distribution.cohortMet) {
      if (distribution.gatedOptedInCount > 0) {
        const pct = Math.round(((distribution.gatedOptedInCount / total) * 100) * 10) / 10;
        rawItems.push({
          key: 'privacy_gated_cohort',
          status: 'privacy_gated_cohort',
          label: `Connected Opted-In Cohort (Privacy Gate Active)`,
          shortLabel: 'Privacy Gate',
          description: `Granular behavioral categories unlock once at least ${distribution.minCohortRequired} opted-in participants are connected (${distribution.gatedOptedInCount}/${distribution.minCohortRequired} currently connected).`,
          count: distribution.gatedOptedInCount,
          percentage: pct,
          color: getThemeSegmentColor('privacy_gated_cohort', '#38BDF8'),
          interactiveFilterable: false,
        });
      }
      for (const cat of distribution.categories) {
        if (!cat.gated && (cat.count ?? 0) > 0) {
          rawItems.push({
            key: cat.status,
            status: cat.status,
            label: cat.label,
            shortLabel: cat.shortLabel,
            description: cat.description,
            count: cat.count ?? 0,
            percentage: cat.percentage ?? 0,
            color: getThemeSegmentColor(cat.status, cat.color),
            interactiveFilterable: true,
          });
        }
      }
    } else {
      for (const cat of distribution.categories) {
        if ((cat.count ?? 0) > 0) {
          rawItems.push({
            key: cat.status,
            status: cat.status,
            label: cat.label,
            shortLabel: cat.shortLabel,
            description: cat.description,
            count: cat.count ?? 0,
            percentage: cat.percentage ?? 0,
            color: getThemeSegmentColor(cat.status, cat.color),
            interactiveFilterable: true,
          });
        }
      }
    }

    const totalCount = rawItems.reduce((sum, item) => sum + item.count, 0);
    if (totalCount === 0) return [];

    let cumulativeLength = 0;
    return rawItems.map((item) => {
      const fraction = item.count / totalCount;
      const dashLength = fraction * CIRCUMFERENCE;
      const dashOffset = -cumulativeLength;
      cumulativeLength += dashLength;
      return {
        ...item,
        dashLength,
        dashOffset,
      };
    });
  }, [distribution, isEnded]);

  const focusedKey = hoveredKey ?? selectedKey;

  const focusedDetail = useMemo<{
    key: string;
    status: HostParticipantClassificationStatus | 'privacy_gated_cohort';
    label: string;
    shortLabel: string;
    description: string;
    count: number | null;
    percentage: number | null;
    color: string;
    gated: boolean;
    interactiveFilterable: boolean;
  } | null>(() => {
    if (!distribution) return null;
    if (!focusedKey) return null;

    if (focusedKey === 'privacy_gated_cohort') {
      const total = distribution.totalParticipants;
      return {
        key: 'privacy_gated_cohort',
        status: 'privacy_gated_cohort',
        label: 'Connected Opted-In Cohort (Privacy Gate Active)',
        shortLabel: 'Privacy Gate',
        description: `Minimum cohort of ${distribution.minCohortRequired} connected opted-in participants is required before displaying aggregate behavioral category splits.`,
        count: distribution.gatedOptedInCount,
        percentage:
          total > 0
            ? Math.round(((distribution.gatedOptedInCount / total) * 100) * 10) / 10
            : 0,
        color: getThemeSegmentColor('privacy_gated_cohort', '#38BDF8'),
        gated: false,
        interactiveFilterable: false,
      };
    }

    const found = distribution.categories.find((c) => c.status === focusedKey);
    if (!found) return null;
    return {
      key: found.status,
      status: found.status,
      label: found.label,
      shortLabel: found.shortLabel,
      description: found.description,
      count: found.count,
      percentage: found.percentage,
      color: getThemeSegmentColor(found.status, found.color),
      gated: found.gated,
      interactiveFilterable: true,
    };
  }, [distribution, focusedKey]);

  const handleToggleSelect = (key: string) => {
    setSelectedKey((prev) => (prev === key ? null : key));
  };

  if (isLoading && !distribution) {
    return (
      <section
        data-live-engagement-graph
        aria-label="Live Participation Distribution Chart"
        className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] p-5"
      >
        <div className="flex items-center justify-between gap-3 mb-4">
          <div className="space-y-1.5">
            <div className="h-4 w-56 rounded bg-[#E0F2FE] animate-pulse" />
            <div className="h-3 w-80 rounded bg-[#FFFFFF] animate-pulse" />
          </div>
          <div className="h-8 w-20 rounded-lg bg-[#E0F2FE] animate-pulse" />
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-center">
          <div className="lg:col-span-5 flex justify-center py-4">
            <div className="w-52 h-52 rounded-full border-[18px] border-[#E0F2FE] animate-pulse" />
          </div>
          <div className="lg:col-span-7 space-y-2.5">
            {Array.from({ length: 7 }).map((_, i) => (
              <div key={i} className="h-8 rounded-lg bg-[#FFFFFF] animate-pulse" />
            ))}
          </div>
        </div>
      </section>
    );
  }

  const totalParticipants = distribution?.totalParticipants ?? 0;
  const cohortMet = Boolean(distribution?.cohortMet);
  const categories: HostCategoryDistributionSegment[] = distribution?.categories ?? [];

  return (
    <section
      data-live-engagement-graph
      aria-label="Live Participation Distribution Chart"
      className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] p-5 space-y-4"
    >
      {/* Header Row */}
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <h3 className="text-sm font-semibold text-[#0F172A] tracking-tight">
              Live Participation Category Distribution
            </h3>
            <span className="text-[11px] text-[#334155] font-mono tabular-nums">
              {totalParticipants} participant{totalParticipants === 1 ? '' : 's'} ·{' '}
              {cohortMet
                ? 'Cohort unlocked'
                : totalParticipants > 0
                  ? `${distribution?.optedInParticipants ?? 0}/${distribution?.minCohortRequired ?? 3} opted in`
                  : 'Awaiting room activity'}
            </span>
          </div>
          <p className="text-xs text-[#334155] mt-0.5 leading-snug">
            Mutually exclusive distribution of observable participation and signal availability across the meeting cohort.
            {!meetingAiEnabled && !isEnded && (
              <span className="text-[#334155]"> Visual orientation analytics are currently off in host settings.</span>
            )}
          </p>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          {lastUpdatedAt && (
            <span className="text-[11px] text-[#334155] font-mono tabular-nums whitespace-nowrap">
              Synced {formatClock(lastUpdatedAt)}
            </span>
          )}
          <button
            type="button"
            data-graph-refresh-btn
            onClick={onRefresh}
            disabled={isRefreshing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#E0F2FE] text-xs font-medium text-[#0F172A] disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
            {isRefreshing ? 'Syncing…' : 'Refresh'}
          </button>
        </div>
      </div>

      {/* Ended / Empty States */}
      {isEnded ? (
        <div
          data-graph-ended-state
          className="rounded-lg border border-[#E2E8F0] bg-[#F0F9FF] p-6 flex flex-col sm:flex-row items-center gap-5"
        >
          <div className="w-24 h-24 rounded-full border-[10px] border-dashed border-[#CBD5E1] flex items-center justify-center shrink-0">
            <span className="font-mono text-sm font-semibold text-[#334155] tabular-nums">0</span>
          </div>
          <div className="space-y-1 text-center sm:text-left">
            <p className="text-sm font-semibold text-[#0F172A]">
              Live graph unavailable for ended meeting
            </p>
            <p className="text-xs text-[#334155] leading-relaxed">
              This meeting has ended and transient real-time participation signals were cleared. Open the Attendance tab to review post-meeting attendance records.
            </p>
          </div>
        </div>
      ) : totalParticipants === 0 ? (
        <div
          data-graph-empty-state
          className="rounded-lg border border-[#E2E8F0] bg-[#F0F9FF] p-6 flex flex-col sm:flex-row items-center gap-5"
        >
          <div className="w-28 h-28 rounded-full border-[12px] border-dashed border-[#E2E8F0] flex flex-col items-center justify-center shrink-0">
            <Users className="w-4 h-4 text-[#64748B] mb-0.5" />
            <span className="font-mono text-lg font-semibold text-[#0F172A] tabular-nums">0</span>
          </div>
          <div className="space-y-1.5 text-center sm:text-left">
            <p className="text-sm font-semibold text-[#0F172A]">
              No participants in the room yet
            </p>
            <p className="text-xs text-[#334155] leading-relaxed max-w-xl">
              As participants join the live room, their mutually exclusive participation and signal availability categories will plot here automatically.
            </p>
          </div>
        </div>
      ) : (
        /* Populated or Privacy-Gated Interactive Donut Chart + Legend */
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-center">
          {/* Left: SVG Donut Ring + Center Readout */}
          <div className="lg:col-span-5 flex flex-col items-center justify-center">
            <div className="relative w-56 h-56 sm:w-60 sm:h-60 flex items-center justify-center">
              <svg
                viewBox="0 0 220 220"
                className="w-full h-full -rotate-90 overflow-visible"
                role="img"
                aria-label={`Live participation distribution donut chart across ${totalParticipants} participants`}
              >
                {/* Base Ring */}
                <circle
                  cx="110"
                  cy="110"
                  r={RADIUS}
                  fill="none"
                  stroke="#E0F2FE"
                  strokeWidth="26"
                />

                {arcSegments.map((seg) => {
                  const isFocused = focusedKey === seg.key;
                  const isDimmed = Boolean(focusedKey && focusedKey !== seg.key);
                  return (
                    <circle
                      key={seg.key}
                      data-donut-segment={seg.status}
                      cx="110"
                      cy="110"
                      r={RADIUS}
                      fill="none"
                      stroke={seg.color}
                      strokeWidth={isFocused ? 30 : 26}
                      strokeDasharray={`${Math.max(0, seg.dashLength - (arcSegments.length > 1 ? 1.5 : 0))} ${CIRCUMFERENCE}`}
                      strokeDashoffset={seg.dashOffset}
                      strokeLinecap="butt"
                      opacity={isDimmed ? 0.35 : 1}
                      tabIndex={0}
                      role="button"
                      aria-label={`${seg.label}: ${seg.count} participants (${formatPct(seg.percentage)})`}
                      className="cursor-pointer transition-all duration-200 ease-out outline-none focus:opacity-100 motion-reduce:transition-none"
                      onMouseEnter={() => setHoveredKey(seg.key)}
                      onMouseLeave={() => setHoveredKey(null)}
                      onFocus={() => setHoveredKey(seg.key)}
                      onBlur={() => setHoveredKey(null)}
                      onClick={() => handleToggleSelect(seg.key)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          handleToggleSelect(seg.key);
                        }
                      }}
                    />
                  );
                })}
              </svg>

              {/* Center Metric Display */}
              <div className="absolute inset-0 flex flex-col items-center justify-center text-center pointer-events-none px-7">
                {focusedDetail && focusedDetail.count !== null ? (
                  <>
                    <span className="text-[11px] font-medium text-[#334155] leading-tight line-clamp-2">
                      {focusedDetail.shortLabel}
                    </span>
                    <span
                      data-donut-center-value
                      className="mt-1 font-mono text-3xl font-semibold text-[#0F172A] tabular-nums leading-none"
                    >
                      {focusedDetail.count}
                    </span>
                    <span className="mt-1 font-mono text-xs font-medium text-[#0284C7] tabular-nums">
                      {formatPct(focusedDetail.percentage)}
                    </span>
                  </>
                ) : (
                  <>
                    <span className="text-[11px] font-medium text-[#334155] leading-tight">
                      Total Cohort
                    </span>
                    <span
                      data-donut-center-total
                      className="mt-1 font-mono text-3xl font-semibold text-[#0F172A] tabular-nums leading-none"
                    >
                      {totalParticipants}
                    </span>
                    <span className="mt-1 text-[11px] font-mono text-[#334155] tabular-nums">
                      {cohortMet
                        ? `${distribution?.connectedParticipants ?? 0} live`
                        : `Min ${distribution?.minCohortRequired ?? 3} opted in`}
                    </span>
                  </>
                )}
              </div>
            </div>

            {/* Cohort Privacy Gate Callout when k < 3 */}
            {!cohortMet && (
              <div
                data-graph-privacy-gate
                className="mt-2 w-full rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] px-3 py-2 text-[11px] text-[#0F172A] flex items-start gap-2"
              >
                <Lock className="w-3.5 h-3.5 text-[#0284C7] shrink-0 mt-0.5" />
                <span className="leading-snug">
                  Privacy gate active: behavioral breakdown unlocks once{' '}
                  <strong className="font-mono tabular-nums">
                    {distribution?.minCohortRequired ?? 3}
                  </strong>{' '}
                  opted-in participants connect (currently{' '}
                  <strong className="font-mono tabular-nums">
                    {distribution?.optedInParticipants ?? 0}/{distribution?.minCohortRequired ?? 3}
                  </strong>
                  ).
                </span>
              </div>
            )}
          </div>

          {/* Right: Interactive Legend & Selected Category Detail */}
          <div className="lg:col-span-7 space-y-3">
            <div className="divide-y divide-[#E2E8F0] rounded-lg border border-[#E2E8F0] bg-[#FFFFFF]">
              {categories.map((cat) => {
                const isSelected = selectedKey === cat.status;
                const isHovered = hoveredKey === cat.status;
                const isRosterFilterActive = activeStatusFilter === cat.status;
                const pctText = cat.gated ? 'Protected' : formatPct(cat.percentage);
                const countText = cat.gated ? '—' : String(cat.count ?? 0);

                return (
                  <button
                    key={cat.status}
                    type="button"
                    data-legend-category={cat.status}
                    onMouseEnter={() => setHoveredKey(cat.status)}
                    onMouseLeave={() => setHoveredKey(null)}
                    onFocus={() => setHoveredKey(cat.status)}
                    onBlur={() => setHoveredKey(null)}
                    onClick={() => handleToggleSelect(cat.status)}
                    className={`w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-left transition-colors cursor-pointer ${
                      isSelected || isHovered
                        ? 'bg-[#FFFFFF]'
                        : 'bg-[#FFFFFF] hover:bg-[#F0F9FF]'
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span
                        className="w-3 h-3 rounded-sm shrink-0 border border-black/10"
                        style={{ backgroundColor: getThemeSegmentColor(cat.status, cat.color) }}
                        aria-hidden="true"
                      />
                      <span className="text-xs font-medium text-[#0F172A] truncate">
                        {cat.label}
                      </span>
                      {isRosterFilterActive && (
                        <span className="text-[10px] font-medium text-[#0284C7] whitespace-nowrap shrink-0">
                          · Filtered
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-3 shrink-0 font-mono text-xs tabular-nums">
                      <span
                        data-legend-count={cat.status}
                        className="font-semibold text-[#0F172A] min-w-[2ch] text-right"
                      >
                        {countText}
                      </span>
                      <span
                        data-legend-pct={cat.status}
                        className={`min-w-[5.5ch] text-right ${
                          cat.gated ? 'text-[#334155] font-sans text-[11px]' : 'text-[#334155]'
                        }`}
                      >
                        {pctText}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Interactive Detail Panel for Clicked or Hovered Category */}
            {focusedDetail ? (
              <div
                data-graph-detail-panel
                className="rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] px-3.5 py-2.5 space-y-1.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className="w-2.5 h-2.5 rounded-sm shrink-0"
                      style={{ backgroundColor: focusedDetail.color }}
                      aria-hidden="true"
                    />
                    <span className="text-xs font-semibold text-[#0F172A]">
                      {focusedDetail.label}
                    </span>
                  </div>
                  <span className="font-mono text-xs font-semibold text-[#0F172A] tabular-nums">
                    {focusedDetail.gated
                      ? 'Withheld until k ≥ 3'
                      : `${focusedDetail.count ?? 0} participant${focusedDetail.count === 1 ? '' : 's'} · ${formatPct(focusedDetail.percentage)}`}
                  </span>
                </div>
                <p className="text-[11px] text-[#334155] leading-relaxed">
                  {focusedDetail.description}
                </p>
                {onSelectStatusFilter &&
                  focusedDetail.interactiveFilterable &&
                  focusedDetail.status !== 'privacy_gated_cohort' && (
                    <div className="pt-0.5 flex items-center gap-3">
                      <button
                        type="button"
                        data-graph-filter-roster-btn
                        onClick={() => {
                          const target = focusedDetail.status as HostParticipantClassificationStatus;
                          onSelectStatusFilter(activeStatusFilter === target ? 'all' : target);
                        }}
                        className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[#0284C7] hover:text-[#0F172A] cursor-pointer"
                      >
                        <Filter className="w-3 h-3" />
                        {activeStatusFilter === focusedDetail.status
                          ? 'Show all participants in roster'
                          : 'Filter participant roster to this category'}
                      </button>
                    </div>
                  )}
              </div>
            ) : (
              <div className="flex items-start gap-2 text-[11px] text-[#334155] px-1">
                <Info className="w-3.5 h-3.5 text-[#0284C7] shrink-0 mt-0.5" />
                <span>
                  Hover or click any segment or category row for definitions and cohort counts. Camera off, muted microphones, and quiet participation never count as disengagement.
                </span>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Privacy Guarantee Footer Line */}
      <div className="pt-2 border-t border-[#E2E8F0] flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#334155]">
        <span className="inline-flex items-center gap-1.5">
          <ShieldCheck className="w-3.5 h-3.5 text-[#0284C7] shrink-0" />
          Aggregate observable signal availability only · No cognitive focus labels, message text, or raw media exposed
        </span>
        {distribution && (
          <span className="font-mono tabular-nums">
            Connected: {distribution.connectedParticipants} · Opted out: {distribution.optedOutParticipants} · Disconnected: {distribution.disconnectedParticipants}
          </span>
        )}
      </div>
    </section>
  );
}
