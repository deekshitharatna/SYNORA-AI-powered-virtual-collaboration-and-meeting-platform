import { useState } from 'react';
import { BookOpen, Loader2, LogOut, Mail, ShieldCheck, User } from 'lucide-react';
import { updatePrivacyConsent, type PublicUser } from '../services/apiClient';

interface SettingsViewProps {
  user: PublicUser;
  token?: string | null;
  onUserUpdated?: (user: PublicUser) => void;
  onLogout: () => void;
  onOpenTechnicalDocs: () => void;
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'SY';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export function SettingsView({
  user,
  token = null,
  onUserUpdated,
  onLogout,
  onOpenTechnicalDocs,
}: SettingsViewProps) {
  const [savingKey, setSavingKey] = useState<'attention' | 'moderation' | null>(null);
  const [consentFeedback, setConsentFeedback] = useState<string | null>(null);
  const [consentError, setConsentError] = useState<string | null>(null);

  const handleToggleConsent = async (key: 'attention' | 'moderation') => {
    if (!token || savingKey) return;
    setSavingKey(key);
    setConsentFeedback(null);
    setConsentError(null);
    try {
      const payload =
        key === 'attention'
          ? { attentionAnalyticsOptIn: !user.privacyConsent.attentionAnalyticsOptIn }
          : { voiceModerationOptIn: !user.privacyConsent.voiceModerationOptIn };
      const res = await updatePrivacyConsent(payload, token);
      onUserUpdated?.(res.user);
      setConsentFeedback('Privacy preference saved.');
    } catch (err) {
      setConsentError(
        err instanceof Error ? err.message : 'Unable to update privacy preference right now.',
      );
    } finally {
      setSavingKey(null);
    }
  };

  return (
    <div className="space-y-6 max-w-[820px]">
      <div>
        <h2 className="font-display text-2xl font-bold tracking-tight text-[#0F172A]">
          Settings &amp; Profile
        </h2>
        <p className="mt-1 text-sm text-[#334155]">
          Review your SYNORA account information and privacy preferences.
        </p>
      </div>

      {/* Profile Card */}
      <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
        <div className="px-6 py-5 border-b border-[#E2E8F0] bg-gradient-to-r from-[#F0F9FF] to-[#FFFFFF] flex items-center gap-4">
          <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-[#0284C7] to-[#0F172A] text-white font-display font-bold text-lg flex items-center justify-center shrink-0">
            {getInitials(user.displayName)}
          </div>
          <div className="min-w-0">
            <h3 className="font-display text-lg font-bold text-[#0F172A] truncate">
              {user.displayName}
            </h3>
            <p className="font-mono text-xs text-[#0284C7] font-medium">@{user.username}</p>
          </div>
        </div>

        <div className="divide-y divide-[#E2E8F0] text-sm">
          <div className="px-6 py-4 flex items-center justify-between gap-4">
            <span className="inline-flex items-center gap-2 text-[#334155]">
              <User className="w-4 h-4 text-[#0284C7]" />
              <span>Display Name</span>
            </span>
            <span className="font-medium text-[#0F172A]">{user.displayName}</span>
          </div>
          <div className="px-6 py-4 flex items-center justify-between gap-4">
            <span className="inline-flex items-center gap-2 text-[#334155]">
              <span className="w-4 text-center font-mono text-[#0284C7] font-semibold">@</span>
              <span>Username</span>
            </span>
            <span className="font-mono text-xs font-medium text-[#0F172A]">@{user.username}</span>
          </div>
          <div className="px-6 py-4 flex items-center justify-between gap-4">
            <span className="inline-flex items-center gap-2 text-[#334155]">
              <Mail className="w-4 h-4 text-[#0284C7]" />
              <span>Email Address</span>
            </span>
            <span className="font-medium text-[#0F172A] truncate">{user.email}</span>
          </div>
          <div className="px-6 py-4 flex items-center justify-between gap-4">
            <span className="inline-flex items-center gap-2 text-[#334155]">
              <ShieldCheck className="w-4 h-4 text-[#0284C7]" />
              <span>Account Role</span>
            </span>
            <span className="font-medium text-[#0F172A] capitalize">{user.role}</span>
          </div>
        </div>
      </section>

      {/* Privacy Preferences */}
      <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
        <div className="px-6 py-4 border-b border-[#E2E8F0]">
          <h3 className="font-display text-base font-semibold text-[#0F172A]">
            Privacy Preferences
          </h3>
          <p className="mt-0.5 text-xs text-[#334155]">
            Update your consent anytime. Changes apply immediately to meeting AI checks.
          </p>
        </div>
        <div className="divide-y divide-[#E2E8F0] text-sm">
          <div className="px-6 py-4 flex items-center justify-between gap-4">
            <div>
              <div className="font-medium text-[#0F172A]">Face Visibility &amp; Attention Checks</div>
              <div className="text-xs text-[#334155]">
                Controls whether you can run optional face visibility and head orientation checks during live meetings.
              </div>
            </div>
            <button
              type="button"
              data-consent-toggle="attention"
              disabled={!token || savingKey !== null}
              onClick={() => void handleToggleConsent('attention')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-semibold shrink-0 cursor-pointer transition-colors disabled:opacity-60 ${
                user.privacyConsent.attentionAnalyticsOptIn
                  ? 'bg-[#F0F9FF] border-[#38BDF8]/55 text-[#0284C7] hover:bg-[#E0F2FE]'
                  : 'bg-[#F0F9FF] border-[#E2E8F0] text-[#334155] hover:bg-[#F0F9FF]'
              }`}
            >
              {savingKey === 'attention' && <Loader2 className="w-3 h-3 animate-spin" />}
              {user.privacyConsent.attentionAnalyticsOptIn ? 'Opted In' : 'Opted Out'}
            </button>
          </div>
          <div className="px-6 py-4 flex items-center justify-between gap-4">
            <div>
              <div className="font-medium text-[#0F172A]">Safety &amp; Moderation Checks</div>
              <div className="text-xs text-[#334155]">
                Controls participation in optional local chat warnings and opt-in spoken language checks. No audio or transcripts are saved.
              </div>
            </div>
            <button
              type="button"
              data-consent-toggle="moderation"
              disabled={!token || savingKey !== null}
              onClick={() => void handleToggleConsent('moderation')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-semibold shrink-0 cursor-pointer transition-colors disabled:opacity-60 ${
                user.privacyConsent.voiceModerationOptIn
                  ? 'bg-[#F0F9FF] border-[#38BDF8]/55 text-[#0284C7] hover:bg-[#E0F2FE]'
                  : 'bg-[#F0F9FF] border-[#E2E8F0] text-[#334155] hover:bg-[#F0F9FF]'
              }`}
            >
              {savingKey === 'moderation' && <Loader2 className="w-3 h-3 animate-spin" />}
              {user.privacyConsent.voiceModerationOptIn ? 'Opted In' : 'Opted Out'}
            </button>
          </div>
        </div>
        {(consentFeedback || consentError) && (
          <div
            className={`px-6 py-2.5 border-t text-xs ${
              consentError
                ? 'border-rose-200 bg-rose-50 text-rose-800'
                : 'border-[#E2E8F0] bg-[#F0F9FF] text-[#0F172A]'
            }`}
          >
            {consentError || consentFeedback}
          </div>
        )}
      </section>

      {/* Session & Discreet Project Docs */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-5 flex items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="text-sm font-semibold text-[#0F172A]">Session</div>
            <div className="text-xs text-[#334155] mt-0.5">Sign out on this browser</div>
          </div>
          <button
            type="button"
            onClick={onLogout}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-semibold whitespace-nowrap cursor-pointer transition-colors"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Sign Out</span>
          </button>
        </section>

        <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-5 flex items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="text-sm font-semibold text-[#0F172A]">Project Documentation</div>
            <div className="text-xs text-[#334155] mt-0.5">
              Architecture, schema &amp; connection tests
            </div>
          </div>
          <button
            type="button"
            data-open-tech-docs
            onClick={onOpenTechnicalDocs}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-[#E2E8F0] bg-[#F0F9FF] hover:bg-[#E0F2FE]/70 text-[#0F172A] text-xs font-semibold whitespace-nowrap cursor-pointer transition-colors"
          >
            <BookOpen className="w-3.5 h-3.5" />
            <span>Open Docs</span>
          </button>
        </section>
      </div>
    </div>
  );
}
