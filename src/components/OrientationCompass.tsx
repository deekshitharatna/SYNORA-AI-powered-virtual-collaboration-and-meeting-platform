import { Compass, Eye, EyeOff } from 'lucide-react';
import type {
  HeadOrientationAngles,
  OrientationAlignment,
  OrientationThresholds,
} from '../services/apiClient';

interface OrientationCompassProps {
  alignment: OrientationAlignment;
  orientation: HeadOrientationAngles | null;
  maskAngles: boolean;
  onToggleMaskAngles: () => void;
  diagnostics?: {
    headTurn: string;
    verticalTilt: string;
    reprojectionErrorPx?: number;
    coordinateFrame?: string;
  } | null;
  thresholds?: OrientationThresholds | null;
  poseSupported: boolean;
}

const ALIGNMENT_META: Record<
  OrientationAlignment,
  {
    label: string;
    sublabel: string;
    badgeClass: string;
    dotColor: string;
  }
> = {
  camera_aligned: {
    label: 'Camera-Aligned',
    sublabel: 'Head faces near the camera axis',
    badgeClass: 'bg-[#F0F9FF] border-[#38BDF8]/50 text-[#0F172A]',
    dotColor: '#0284C7',
  },
  tilted_downward: {
    label: 'Tilted Downward',
    sublabel: 'Head pitched down from camera axis',
    badgeClass: 'bg-[#F0F9FF] border-[#E2E8F0] text-[#0F172A]',
    dotColor: '#0284C7',
  },
  off_axis: {
    label: 'Off-Axis Orientation',
    sublabel: 'Head turned or tilted from center axis',
    badgeClass: 'bg-[#F0F9FF] border-[#E2E8F0] text-[#0F172A]',
    dotColor: '#0284C7',
  },
  turned_away: {
    label: 'Turned Away',
    sublabel: 'Head angle far from camera axis',
    badgeClass: 'bg-amber-50 border-amber-200 text-amber-900',
    dotColor: '#D97706',
  },
  multiple_faces: {
    label: 'Multiple Faces Visible',
    sublabel: 'Not attributed to one participant',
    badgeClass: 'bg-amber-50 border-amber-200 text-amber-900',
    dotColor: '#D97706',
  },
  insufficient_data: {
    label: 'Insufficient Visibility',
    sublabel: 'Pose cannot be estimated right now',
    badgeClass: 'bg-[#F0F9FF] border-[#E2E8F0] text-[#334155]',
    dotColor: '#334155',
  },
};

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function formatDeg(val: number): string {
  const rounded = Math.round(val);
  return `${rounded > 0 ? '+' : ''}${rounded}°`;
}

function formatHeadTurn(turn: string): string {
  if (turn === 'left') return 'Camera left';
  if (turn === 'right') return 'Camera right';
  if (turn === 'frontal') return 'Frontal';
  return turn;
}

function formatVerticalTilt(tilt: string): string {
  if (tilt === 'downward') return 'Downward';
  if (tilt === 'upward') return 'Upward';
  if (tilt === 'level') return 'Level';
  return tilt;
}

export function OrientationCompass({
  alignment,
  orientation,
  maskAngles,
  onToggleMaskAngles,
  diagnostics,
  thresholds,
  poseSupported,
}: OrientationCompassProps) {
  const meta = ALIGNMENT_META[alignment] ?? ALIGNMENT_META.insufficient_data;
  const hasPose = Boolean(orientation && poseSupported);

  // Map yaw/pitch ([-45°, +45°]) into SVG radar coordinates inside r=34 around (50, 50)
  const cx = 50;
  const cy = 50;
  const maxAngleDeg = 45;
  const maxRadius = 34;
  const alignedDeg = thresholds?.yawAlignedMaxDeg ?? 15;
  const awayDeg = thresholds?.yawAwayMinDeg ?? 40;
  const alignedRadius = clamp((alignedDeg / maxAngleDeg) * maxRadius, 8, maxRadius - 6);
  const awayRadius = clamp((awayDeg / maxAngleDeg) * maxRadius, alignedRadius + 4, 38);

  const rawX =
    hasPose && orientation ? (clamp(orientation.yaw, -maxAngleDeg, maxAngleDeg) / maxAngleDeg) * maxRadius : 0;
  // Positive pitch tilts nose up -> move indicator up (negative SVG Y)
  const rawY =
    hasPose && orientation ? (-clamp(orientation.pitch, -maxAngleDeg, maxAngleDeg) / maxAngleDeg) * maxRadius : 0;
  const dist = Math.hypot(rawX, rawY);
  const clampedScale = dist > maxRadius ? maxRadius / dist : 1;
  const dotX = cx + rawX * clampedScale;
  const dotY = cy + rawY * clampedScale;
  const rollDeg = hasPose && orientation ? clamp(orientation.roll, -35, 35) : 0;

  return (
    <div
      data-ai-orientation-card
      data-ai-alignment={alignment}
      className="rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] p-3 space-y-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <Compass className="w-3.5 h-3.5 text-[#0284C7] shrink-0" />
          <span className="text-xs font-semibold text-[#0F172A] truncate">Head Orientation</span>
        </div>
        {hasPose && (
          <button
            type="button"
            data-ai-mask-angles-btn
            onClick={onToggleMaskAngles}
            aria-pressed={maskAngles}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-[#E2E8F0] bg-[#F0F9FF] hover:bg-[#E0F2FE] text-[10px] font-medium text-[#334155] hover:text-[#0F172A] transition-colors cursor-pointer shrink-0"
          >
            {maskAngles ? (
              <>
                <Eye className="w-3 h-3" />
                <span>Show °</span>
              </>
            ) : (
              <>
                <EyeOff className="w-3 h-3" />
                <span>Hide °</span>
              </>
            )}
          </button>
        )}
      </div>

      <div className="flex items-center gap-3">
        {/* Vector Pitch/Yaw Orientation Radar (unmirrored camera frame) */}
        <svg
          viewBox="0 0 100 100"
          role="img"
          aria-label={`Head orientation radar in unmirrored camera coordinates: ${meta.label}`}
          className="w-20 h-20 shrink-0 rounded-full bg-[#F0F9FF] border border-[#E2E8F0]"
        >
          {/* Outer away threshold ring */}
          <circle cx="50" cy="50" r={awayRadius} fill="none" stroke="#E2E8F0" strokeWidth="1" />
          {/* Mid guide ring */}
          <circle
            cx="50"
            cy="50"
            r={(alignedRadius + awayRadius) / 2}
            fill="none"
            stroke="#E2E8F0"
            strokeWidth="1"
            strokeDasharray="2 2"
          />
          {/* Camera-aligned threshold zone */}
          <circle
            cx="50"
            cy="50"
            r={alignedRadius}
            fill="#F0F9FF"
            stroke="#38BDF8"
            strokeWidth="1"
          />
          {/* Crosshair axes */}
          <line x1="14" y1="50" x2="86" y2="50" stroke="#E2E8F0" strokeWidth="1" />
          <line x1="50" y1="14" x2="50" y2="86" stroke="#E2E8F0" strokeWidth="1" />

          {/* Subtle cardinal labels (unmirrored camera frame) */}
          <text x="50" y="10" textAnchor="middle" fill="#334155" fontSize="6.5" fontWeight="600">
            U
          </text>
          <text x="50" y="95" textAnchor="middle" fill="#334155" fontSize="6.5" fontWeight="600">
            D
          </text>
          <text x="8" y="52.2" textAnchor="middle" fill="#334155" fontSize="6.5" fontWeight="600">
            L
          </text>
          <text x="92" y="52.2" textAnchor="middle" fill="#334155" fontSize="6.5" fontWeight="600">
            R
          </text>

          {/* Roll horizon bar */}
          {hasPose && (
            <line
              x1="40"
              y1="50"
              x2="60"
              y2="50"
              stroke={meta.dotColor}
              strokeWidth="1.5"
              strokeLinecap="round"
              opacity="0.45"
              transform={`rotate(${-rollDeg} 50 50)`}
            />
          )}

          {/* Active head direction vector */}
          {hasPose && (
            <line
              x1="50"
              y1="50"
              x2={dotX}
              y2={dotY}
              stroke={meta.dotColor}
              strokeWidth="1.75"
              strokeLinecap="round"
              className="transition-all duration-300 ease-out"
            />
          )}

          {/* Pose indicator dot */}
          <circle
            cx={dotX}
            cy={dotY}
            r={hasPose ? 5 : 3.5}
            fill={hasPose ? meta.dotColor : '#94A3B8'}
            className="transition-all duration-300 ease-out"
          />
          {hasPose && (
            <circle
              cx={dotX}
              cy={dotY}
              r="8"
              fill={meta.dotColor}
              opacity="0.18"
              className="transition-all duration-300 ease-out"
            />
          )}
        </svg>

        <div className="min-w-0 flex-1 space-y-1.5">
          <div className={`rounded-lg border px-2 py-1 text-[11px] font-semibold ${meta.badgeClass}`}>
            {meta.label}
          </div>
          <p className="text-[11px] text-[#334155] leading-snug">{meta.sublabel}</p>
          {hasPose && diagnostics && (
            <div className="text-[10px] text-[#334155]">
              Turn: {formatHeadTurn(diagnostics.headTurn)} · Tilt:{' '}
              {formatVerticalTilt(diagnostics.verticalTilt)}
            </div>
          )}
        </div>
      </div>

      {/* Optional angle readouts (privacy-maskable to qualitative badge only) */}
      {hasPose && orientation && !maskAngles && (
        <dl className="grid grid-cols-3 gap-1.5 pt-1 border-t border-[#E2E8F0] text-center">
          <div className="rounded-lg bg-[#F0F9FF] border border-[#E2E8F0] px-1.5 py-1">
            <dt className="text-[10px] text-[#334155]">Yaw</dt>
            <dd data-ai-yaw className="text-[11px] font-mono font-semibold text-[#0F172A] tabular-nums">
              {formatDeg(orientation.yaw)}
            </dd>
          </div>
          <div className="rounded-lg bg-[#F0F9FF] border border-[#E2E8F0] px-1.5 py-1">
            <dt className="text-[10px] text-[#334155]">Pitch</dt>
            <dd data-ai-pitch className="text-[11px] font-mono font-semibold text-[#0F172A] tabular-nums">
              {formatDeg(orientation.pitch)}
            </dd>
          </div>
          <div className="rounded-lg bg-[#F0F9FF] border border-[#E2E8F0] px-1.5 py-1">
            <dt className="text-[10px] text-[#334155]">Roll</dt>
            <dd data-ai-roll className="text-[11px] font-mono font-semibold text-[#0F172A] tabular-nums">
              {formatDeg(orientation.roll)}
            </dd>
          </div>
        </dl>
      )}

      {hasPose && maskAngles && (
        <p className="text-[10px] text-[#334155] pt-1 border-t border-[#E2E8F0]">
          Exact angles hidden (qualitative indicator only).
        </p>
      )}

      <p className="text-[10px] text-[#334155] leading-snug">
        Unmirrored camera coordinates (same left/right as remote viewers; selfie preview is mirrored).
      </p>
    </div>
  );
}
