import {
  ClipboardCheck,
  FileText,
  LayoutDashboard,
  LogOut,
  Mail,
  Radio,
  ScanFace,
  Settings,
  Users,
  Video,
  X,
} from 'lucide-react';
import type { PublicUser } from '../services/apiClient';
import { SynoraLogo } from './SynoraLogo';

export type WorkspaceSection =
  | 'dashboard'
  | 'meetings'
  | 'summaries'
  | 'attendance'
  | 'invitations'
  | 'participants'
  | 'ai'
  | 'settings'
  | 'lobby'
  | 'docs';

interface SidebarProps {
  activeSection: WorkspaceSection;
  onSelectSection: (section: WorkspaceSection) => void;
  user: PublicUser;
  hasActiveLobby: boolean;
  pendingInvitesCount?: number;
  onLogout: () => void;
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'SY';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export function Sidebar({
  activeSection,
  onSelectSection,
  user,
  hasActiveLobby,
  pendingInvitesCount = 0,
  onLogout,
  mobileOpen = false,
  onCloseMobile,
}: SidebarProps) {
  const navItems: Array<{
    id: WorkspaceSection;
    label: string;
    icon: typeof LayoutDashboard;
    count?: number;
  }> = [
    { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
    { id: 'meetings', label: 'Meetings', icon: Video },
    { id: 'summaries', label: 'Summaries', icon: FileText },
    { id: 'attendance', label: 'Attendance', icon: ClipboardCheck },
    {
      id: 'invitations',
      label: 'Invitations',
      icon: Mail,
      count: pendingInvitesCount > 0 ? pendingInvitesCount : undefined,
    },
    { id: 'participants', label: 'Participants', icon: Users },
    { id: 'ai', label: 'AI Insights', icon: ScanFace },
    { id: 'settings', label: 'Settings', icon: Settings },
  ];

  const handleNavigate = (section: WorkspaceSection) => {
    onSelectSection(section);
    onCloseMobile?.();
  };

  const renderContent = (isDrawer: boolean) => (
    <>
      <div className="min-h-0 flex-1 flex flex-col">
        <div className="px-5 py-4 border-b border-[#E2E8F0] flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => handleNavigate('dashboard')}
            className="text-left cursor-pointer"
          >
            <SynoraLogo size="md" />
          </button>

          {isDrawer && onCloseMobile && (
            <button
              type="button"
              onClick={onCloseMobile}
              aria-label="Close navigation menu"
              className="inline-flex items-center justify-center w-8 h-8 rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#E0F2FE]/50 text-[#0F172A] transition-colors shrink-0 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        <nav
          className="p-3.5 flex-1 overflow-y-auto synora-scroll space-y-1"
          aria-label={isDrawer ? 'Mobile navigation' : 'Primary navigation'}
        >
          {hasActiveLobby && (
            <button
              type="button"
              onClick={() => handleNavigate('lobby')}
              className="w-full mb-2.5 flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl bg-[#E0F2FE] hover:border-[#38BDF8] hover:bg-[#F0F9FF] border border-[#38BDF8]/55 text-[#0F172A] text-sm font-semibold transition-colors whitespace-nowrap text-left cursor-pointer"
            >
              <Radio className="w-4 h-4 text-[#0284C7] shrink-0" />
              <span className="truncate">Return to Meeting</span>
            </button>
          )}

          {navItems.map((item) => {
            const Icon = item.icon;
            const isActive = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleNavigate(item.id)}
                aria-current={isActive ? 'page' : undefined}
                className={`w-full flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl text-sm font-medium transition-colors whitespace-nowrap text-left cursor-pointer ${
                  isActive
                    ? 'bg-[#0284C7] text-white shadow-[0_2px_8px_rgba(2,132,199,0.28)]'
                    : 'text-[#334155] hover:bg-[#E0F2FE] hover:text-[#0F172A]'
                }`}
              >
                <span className="inline-flex items-center gap-3 min-w-0">
                  <Icon
                    className={`w-4 h-4 shrink-0 ${isActive ? 'text-white' : 'text-[#334155]'}`}
                  />
                  <span className="truncate">{item.label}</span>
                </span>
                {typeof item.count === 'number' && (
                  <span
                    className={`text-xs font-mono font-semibold tabular-nums px-1.5 py-0.5 rounded-md ${
                      isActive
                        ? 'bg-white/20 text-white'
                        : 'bg-[#E0F2FE] text-[#0F172A]'
                    }`}
                  >
                    {item.count}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
      </div>

      {/* Clean User Profile & Sign Out footer */}
      <div className="p-3.5 border-t border-[#E2E8F0] bg-[#E0F2FE]/65 shrink-0">
        <div className="p-2.5 rounded-2xl bg-[#FFFFFF] border border-[#E2E8F0] flex items-center justify-between gap-2.5">
          <button
            type="button"
            onClick={() => handleNavigate('settings')}
            className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
          >
            <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-[#0284C7] to-[#0F172A] text-white font-display font-semibold text-xs flex items-center justify-center shrink-0">
              {getInitials(user.displayName)}
            </div>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-[#0F172A] truncate leading-tight">
                {user.displayName}
              </div>
              <div className="font-mono text-[11px] text-[#334155] truncate mt-0.5">
                @{user.username}
              </div>
            </div>
          </button>
          <button
            type="button"
            onClick={() => {
              onCloseMobile?.();
              onLogout();
            }}
            title="Sign out"
            aria-label="Sign out"
            className="p-2 rounded-xl border border-[#E2E8F0] hover:bg-rose-50 hover:border-rose-200 hover:text-rose-600 text-[#334155] transition-colors shrink-0 cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </>
  );

  return (
    <>
      <aside className="hidden lg:flex lg:flex-col lg:w-64 lg:sticky lg:top-0 lg:h-dvh shrink-0 bg-[#F0F9FF] border-r border-[#E2E8F0]">
        {renderContent(false)}
      </aside>

      {mobileOpen && (
        <div
          className="fixed inset-0 z-50 lg:hidden flex"
          role="dialog"
          aria-modal="true"
          aria-label="Navigation menu"
        >
          <div
            aria-hidden="true"
            onClick={onCloseMobile}
            className="fixed inset-0 bg-[#0F172A]/35 backdrop-blur-[1px]"
          />
          <aside className="relative z-10 w-72 max-w-[85vw] h-full bg-[#F0F9FF] border-r border-[#E2E8F0] shadow-2xl flex flex-col">
            {renderContent(true)}
          </aside>
        </div>
      )}
    </>
  );
}
