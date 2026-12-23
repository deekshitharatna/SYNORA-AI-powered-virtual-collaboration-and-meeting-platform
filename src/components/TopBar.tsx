import { ExternalLink, Menu, Plus } from 'lucide-react';
import { SynoraLogo } from './SynoraLogo';

interface TopBarProps {
  sectionTitle: string;
  sectionSubtitle?: string;
  standaloneUrl?: string;
  isIframe?: boolean;
  onCreateMeetingClick: () => void;
  onOpenMobileMenu?: () => void;
}

export function TopBar({
  sectionTitle,
  standaloneUrl,
  isIframe,
  onCreateMeetingClick,
  onOpenMobileMenu,
}: TopBarProps) {
  return (
    <header className="sticky top-0 z-20 bg-[#FFFFFF]/95 backdrop-blur-sm border-b border-[#E2E8F0] px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-4 shrink-0">
      <div className="flex items-center gap-3 min-w-0">
        {onOpenMobileMenu && (
          <button
            type="button"
            onClick={onOpenMobileMenu}
            data-mobile-menu-btn
            aria-label="Open navigation menu"
            className="lg:hidden inline-flex items-center justify-center w-9 h-9 rounded-xl border border-[#E2E8F0] bg-[#F0F9FF] hover:bg-[#E0F2FE]/70 text-[#0F172A] transition-colors shrink-0 cursor-pointer"
          >
            <Menu className="w-4 h-4" />
          </button>
        )}

        <span className="lg:hidden shrink-0">
          <SynoraLogo size="sm" showWordmark={false} />
        </span>

        <h1 className="font-display font-bold text-[#0F172A] text-base sm:text-lg tracking-tight truncate">
          {sectionTitle}
        </h1>
      </div>

      <div className="flex items-center gap-2.5 shrink-0">
        {isIframe && standaloneUrl && (
          <a
            href={standaloneUrl}
            target="_blank"
            rel="noopener noreferrer"
            title="Open SYNORA in a standalone browser tab for camera and microphone access"
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-[#E2E8F0] bg-[#F0F9FF] hover:bg-[#E0F2FE]/70 text-xs font-medium text-[#0F172A] transition-colors whitespace-nowrap shrink-0"
          >
            <ExternalLink className="w-3.5 h-3.5 shrink-0" />
            <span className="hidden md:inline">Open in New Tab</span>
          </a>
        )}

        <button
          type="button"
          onClick={onCreateMeetingClick}
          className="inline-flex items-center gap-1.5 px-3.5 sm:px-4 py-2 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] text-white text-xs sm:text-sm font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer shadow-[0_2px_8px_rgba(2,132,199,0.24)]"
        >
          <Plus className="w-4 h-4 shrink-0" />
          <span className="sm:hidden">New</span>
          <span className="hidden sm:inline">Create Meeting</span>
        </button>
      </div>
    </header>
  );
}
