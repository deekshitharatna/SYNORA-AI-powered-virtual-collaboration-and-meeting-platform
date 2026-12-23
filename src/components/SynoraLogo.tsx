interface SynoraLogoProps {
  size?: 'sm' | 'md' | 'lg';
  showWordmark?: boolean;
  subtitle?: string;
  className?: string;
}

const MARK_SIZES = {
  sm: 'w-8 h-8',
  md: 'w-9 h-9',
  lg: 'w-11 h-11',
} as const;

const TEXT_SIZES = {
  sm: 'text-base',
  md: 'text-lg',
  lg: 'text-2xl',
} as const;

export function SynoraLogo({
  size = 'md',
  showWordmark = true,
  subtitle,
  className = '',
}: SynoraLogoProps) {
  return (
    <span className={`inline-flex items-center gap-2.5 select-none shrink-0 ${className}`}>
      <img
        src="/assets/aistudio/image_f52f414e.png"
        alt={showWordmark ? '' : 'SYNORA'}
        aria-hidden={showWordmark ? true : undefined}
        className={`${MARK_SIZES[size]} shrink-0 object-contain rounded-xl`}
        draggable={false}
      />

      {showWordmark && (
        <span className="min-w-0 leading-none">
          <span
            className={`font-display font-bold tracking-tight text-[#0F172A] block whitespace-nowrap ${TEXT_SIZES[size]}`}
          >
            SYNORA
          </span>
          {subtitle && (
            <span className="mt-1 block text-[11px] font-medium text-[#334155] truncate">
              {subtitle}
            </span>
          )}
        </span>
      )}
    </span>
  );
}
