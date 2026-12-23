import { useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ExternalLink,
  Eye,
  EyeOff,
  Lock,
  Mail,
  ShieldCheck,
  User,
  Users,
  Video,
} from 'lucide-react';
import {
  checkUsernameAvailability,
  loginAccount,
  registerAccount,
  type PublicUser,
} from '../services/apiClient';
import { SynoraLogo } from './SynoraLogo';

interface AuthPanelProps {
  onAuthenticated: (user: PublicUser, token: string) => void;
  pendingMeetingCode?: string | null;
  standaloneUrl?: string;
  isIframe?: boolean;
}

export function AuthPanel({
  onAuthenticated,
  pendingMeetingCode,
  standaloneUrl,
  isIframe,
}: AuthPanelProps) {
  const [mode, setMode] = useState<'login' | 'register'>('login');

  // Login state
  const [identifier, setIdentifier] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [showLoginPassword, setShowLoginPassword] = useState(false);

  // Register state
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [registerPassword, setRegisterPassword] = useState('');
  const [showRegisterPassword, setShowRegisterPassword] = useState(false);
  const [attentionOptIn, setAttentionOptIn] = useState(true);
  const [voiceOptIn, setVoiceOptIn] = useState(true);

  const [usernameStatus, setUsernameStatus] = useState<{
    checking: boolean;
    valid: boolean;
    available: boolean;
    reason: string | null;
  } | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (mode !== 'register') return;
    const clean = username.trim().toLowerCase().replace(/^@+/, '');
    if (!clean) {
      setUsernameStatus(null);
      return;
    }

    let cancelled = false;
    setUsernameStatus({ checking: true, valid: true, available: false, reason: null });

    const timer = setTimeout(async () => {
      try {
        const res = await checkUsernameAvailability(clean);
        if (!cancelled) {
          setUsernameStatus({
            checking: false,
            valid: res.valid,
            available: res.available,
            reason: res.reason,
          });
        }
      } catch {
        if (!cancelled) {
          setUsernameStatus(null);
        }
      }
    }, 300);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [username, mode]);

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const normalizedIdentifier = identifier.trim().replace(/^@+/, '');
      const res = await loginAccount({
        identifier: normalizedIdentifier,
        password: loginPassword,
      });
      onAuthenticated(res.user, res.token);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sign in');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRegisterSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await registerAccount({
        username: username.trim().replace(/^@+/, ''),
        displayName: displayName.trim(),
        email: email.trim(),
        password: registerPassword,
        privacyConsent: {
          attentionAnalyticsOptIn: attentionOptIn,
          voiceModerationOptIn: voiceOptIn,
        },
      });
      onAuthenticated(res.user, res.token);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create account');
    } finally {
      setSubmitting(false);
    }
  };

  const inputBase =
    'w-full py-2.5 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] text-sm text-[#0F172A] placeholder:text-[#334155]/75 focus:outline-none focus:bg-[#FFFFFF] focus:ring-2 focus:ring-[#0284C7]/20 focus:border-[#0284C7] transition-colors';

  return (
    <div className="relative min-h-dvh w-full overflow-hidden bg-gradient-to-br from-[#F0F9FF] via-[#FFFFFF] to-[#E0F2FE] flex flex-col">
      {/* Subtle mint radial ambiance */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -top-32 -left-24 w-[520px] h-[520px] rounded-full bg-[#E0F2FE] blur-3xl"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute bottom-0 right-0 w-[460px] h-[460px] rounded-full bg-[#E0F2FE]/45 blur-3xl"
      />

      {/* Flowing geometric wave accent echoing the reference hero */}
      <svg
        aria-hidden="true"
        viewBox="0 0 1440 260"
        preserveAspectRatio="none"
        className="pointer-events-none absolute inset-x-0 bottom-0 w-full h-44 sm:h-56 text-[#0284C7]"
      >
        <path
          d="M0 190 C 210 70, 420 250, 680 155 C 930 65, 1170 195, 1440 120"
          fill="none"
          stroke="currentColor"
          strokeOpacity="0.16"
          strokeWidth="1.5"
        />
        <path
          d="M0 208 C 230 92, 430 262, 700 168 C 950 82, 1190 212, 1440 138"
          fill="none"
          stroke="currentColor"
          strokeOpacity="0.12"
          strokeWidth="1.25"
          strokeDasharray="3 6"
        />
        <path
          d="M0 226 C 250 116, 445 272, 720 182 C 970 100, 1210 228, 1440 156"
          fill="none"
          stroke="currentColor"
          strokeOpacity="0.1"
          strokeWidth="1"
          strokeDasharray="2 7"
        />
        <path
          d="M0 172 C 190 52, 405 236, 660 140 C 910 48, 1150 178, 1440 102"
          fill="none"
          stroke="#38BDF8"
          strokeOpacity="0.14"
          strokeWidth="1.25"
          strokeDasharray="2 5"
        />
        <path
          d="M0 260 L0 215 C 240 120, 460 255, 730 185 C 980 120, 1210 230, 1440 165 L1440 260 Z"
          fill="#0284C7"
          fillOpacity="0.045"
        />
      </svg>

      <main className="relative z-10 flex-1 w-full max-w-[1160px] mx-auto px-5 sm:px-8 lg:px-10 py-8 sm:py-12 grid grid-cols-1 lg:grid-cols-12 gap-10 lg:gap-12 items-center">
        {/* Left column: SYNORA brand & product positioning */}
        <section className="lg:col-span-6 xl:col-span-7 space-y-6">
          <SynoraLogo size="lg" />

          <div className="space-y-3.5">
            <h1 className="font-display text-4xl sm:text-5xl xl:text-[52px] font-bold tracking-tight text-[#0F172A] leading-[1.08] max-w-xl">
              AI-Powered Virtual Collaboration
            </h1>
            <p className="text-base sm:text-lg font-medium text-[#334155] tracking-tight">
              Meet &bull; Collaborate &bull; Analyze &bull; Stay Safe
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 pt-1">
            <div className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-[#FFFFFF]/85 border border-[#E2E8F0] text-[13px] font-medium text-[#0F172A] shadow-[0_2px_8px_rgba(15,23,42,0.04)] whitespace-nowrap">
              <Video className="w-4 h-4 text-[#0284C7] shrink-0" />
              <span>HD Meetings</span>
            </div>
            <div className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-[#FFFFFF]/85 border border-[#E2E8F0] text-[13px] font-medium text-[#0F172A] shadow-[0_2px_8px_rgba(15,23,42,0.04)] whitespace-nowrap">
              <Users className="w-4 h-4 text-[#0284C7] shrink-0" />
              <span>Smart Engagement</span>
            </div>
            <div className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-[#FFFFFF]/85 border border-[#E2E8F0] text-[13px] font-medium text-[#0F172A] shadow-[0_2px_8px_rgba(15,23,42,0.04)] whitespace-nowrap">
              <ShieldCheck className="w-4 h-4 text-[#0284C7] shrink-0" />
              <span>Toxicity Mitigation</span>
            </div>
          </div>

          <p className="text-sm text-[#334155] leading-relaxed max-w-md pt-1">
            Host invite-only video rooms protected by verified{' '}
            <span className="font-mono text-xs font-medium text-[#0F172A]">@username</span>{' '}
            access, real-time host moderation, and privacy-first face visibility checks.
          </p>
        </section>

        {/* Right column: Elevated Login / Register card */}
        <section className="lg:col-span-6 xl:col-span-5 xl:col-start-8 w-full max-w-[460px] mx-auto lg:max-w-none">
          <div className="bg-[#FFFFFF]/95 backdrop-blur-sm border border-[#E2E8F0] rounded-3xl p-6 sm:p-8 shadow-[0_20px_50px_rgba(15,23,42,0.09)]">
            {/* Segmented Login / Register switcher */}
            <div
              role="tablist"
              aria-label="Authentication mode"
              className="grid grid-cols-2 p-1 rounded-full bg-[#F0F9FF] border border-[#E2E8F0] mb-6"
            >
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'login'}
                onClick={() => {
                  setMode('login');
                  setError(null);
                }}
                className={`py-2 text-sm font-semibold rounded-full transition-all cursor-pointer whitespace-nowrap ${
                  mode === 'login'
                    ? 'bg-[#0284C7] text-white shadow-[0_2px_8px_rgba(2,132,199,0.3)]'
                    : 'text-[#334155] hover:text-[#0F172A]'
                }`}
              >
                Login
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'register'}
                onClick={() => {
                  setMode('register');
                  setError(null);
                }}
                className={`py-2 text-sm font-semibold rounded-full transition-all cursor-pointer whitespace-nowrap ${
                  mode === 'register'
                    ? 'bg-[#0284C7] text-white shadow-[0_2px_8px_rgba(2,132,199,0.3)]'
                    : 'text-[#334155] hover:text-[#0F172A]'
                }`}
              >
                Register
              </button>
            </div>

            <div className="text-center mb-6">
              <h2 className="font-display text-2xl font-bold tracking-tight text-[#0F172A]">
                {mode === 'login' ? 'Welcome Back to SYNORA' : 'Create Your Account'}
              </h2>
              <p className="mt-1.5 text-sm text-[#334155]">
                {mode === 'login'
                  ? 'Sign in to continue your collaborative workspaces'
                  : 'Register a unique @username to join or host meetings'}
              </p>
            </div>

            {pendingMeetingCode && (
              <div className="mb-5 p-3.5 rounded-2xl bg-[#F0F9FF] border border-[#38BDF8]/55 text-[#0F172A] flex items-start gap-2.5">
                <CheckCircle2 className="w-4 h-4 text-[#0284C7] mt-0.5 shrink-0" />
                <div className="text-xs leading-relaxed">
                  <span className="font-semibold">Meeting invitation ready:</span> Sign in to open{' '}
                  <code className="font-mono font-semibold bg-[#E0F2FE] px-1.5 py-0.5 rounded">
                    {pendingMeetingCode}
                  </code>
                  .
                </div>
              </div>
            )}

            {isIframe && standaloneUrl && (
              <div className="mb-5 p-3.5 rounded-2xl bg-amber-50 border border-amber-200 text-amber-950 flex flex-col gap-2.5 text-xs">
                <div className="flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-amber-600 mt-0.5 shrink-0" />
                  <span className="leading-relaxed">
                    Open SYNORA in a standalone browser tab for uninterrupted camera and microphone
                    access.
                  </span>
                </div>
                <a
                  href={standaloneUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-[#0F172A] hover:bg-[#1E293B] text-white font-medium text-xs transition-colors"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>Open in New Tab</span>
                </a>
              </div>
            )}

            {error && (
              <div
                role="alert"
                className="mb-5 p-3.5 rounded-2xl bg-rose-50 border border-rose-200 flex items-start gap-2.5 text-sm text-rose-800"
              >
                <AlertCircle className="w-4 h-4 mt-0.5 text-rose-600 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            {mode === 'login' ? (
              <form key="login-form" onSubmit={handleLoginSubmit} className="space-y-4">
                <div>
                  <label htmlFor="synora-login-identifier" className="sr-only">
                    Username or Email
                  </label>
                  <div className="relative">
                    <Mail className="w-4 h-4 text-[#334155] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      id="synora-login-identifier"
                      name="identifier"
                      type="text"
                      autoComplete="username"
                      required
                      value={identifier}
                      onChange={(e) => setIdentifier(e.target.value)}
                      placeholder="Username or email address"
                      className={`${inputBase} pl-10 pr-4`}
                    />
                  </div>
                </div>

                <div>
                  <label htmlFor="synora-login-password" className="sr-only">
                    Password
                  </label>
                  <div className="relative">
                    <Lock className="w-4 h-4 text-[#334155] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      id="synora-login-password"
                      name="password"
                      type={showLoginPassword ? 'text' : 'password'}
                      autoComplete="current-password"
                      required
                      value={loginPassword}
                      onChange={(e) => setLoginPassword(e.target.value)}
                      placeholder="Password"
                      className={`${inputBase} pl-10 pr-10`}
                    />
                    <button
                      type="button"
                      onClick={() => setShowLoginPassword((prev) => !prev)}
                      aria-label={showLoginPassword ? 'Hide password' : 'Show password'}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 rounded-lg text-[#334155] hover:text-[#0F172A] hover:bg-[#F0F9FF] transition-colors cursor-pointer"
                    >
                      {showLoginPassword ? (
                        <EyeOff className="w-4 h-4" />
                      ) : (
                        <Eye className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                </div>

                <div className="pt-2">
                  <button
                    type="submit"
                    disabled={submitting}
                    className="w-full inline-flex items-center justify-center gap-2 px-5 py-3 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-60 text-white text-sm font-semibold transition-all shadow-[0_6px_18px_rgba(2,132,199,0.28)] cursor-pointer"
                  >
                    <span>{submitting ? 'Signing In...' : 'Log In'}</span>
                    {!submitting && <ArrowRight className="w-4 h-4" />}
                  </button>
                </div>

                <p className="text-center text-xs text-[#334155] pt-1">
                  New to SYNORA?{' '}
                  <button
                    type="button"
                    onClick={() => {
                      setMode('register');
                      setError(null);
                    }}
                    className="font-semibold text-[#0284C7] hover:text-[#0369A1] cursor-pointer"
                  >
                    Create an account
                  </button>
                </p>
              </form>
            ) : (
              <form key="register-form" onSubmit={handleRegisterSubmit} className="space-y-3.5">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="synora-reg-username" className="block text-xs font-medium text-[#334155] mb-1">
                      Username
                    </label>
                    <div className="relative">
                      <span
                        aria-hidden="true"
                        className="absolute left-3.5 top-1/2 -translate-y-1/2 font-mono text-sm text-[#334155]"
                      >
                        @
                      </span>
                      <input
                        id="synora-reg-username"
                        name="username"
                        type="text"
                        autoComplete="username"
                        required
                        value={username}
                        onChange={(e) => setUsername(e.target.value)}
                        placeholder="username"
                        className={`${inputBase} pl-8 pr-3 font-mono`}
                      />
                    </div>
                  </div>

                  <div>
                    <label htmlFor="synora-reg-displayname" className="block text-xs font-medium text-[#334155] mb-1">
                      Display Name
                    </label>
                    <div className="relative">
                      <User className="w-4 h-4 text-[#334155] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        id="synora-reg-displayname"
                        name="displayName"
                        type="text"
                        autoComplete="name"
                        required
                        value={displayName}
                        onChange={(e) => setDisplayName(e.target.value)}
                        placeholder="Your full name"
                        className={`${inputBase} pl-9 pr-3`}
                      />
                    </div>
                  </div>
                </div>

                {usernameStatus && (
                  <div className="text-xs flex items-center gap-1.5 -mt-1">
                    {usernameStatus.checking ? (
                      <span className="text-[#334155]">Checking username availability...</span>
                    ) : usernameStatus.valid && usernameStatus.available ? (
                      <span className="inline-flex items-center gap-1 text-[#0284C7] font-medium">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>
                          @{username.trim().toLowerCase().replace(/^@+/, '')} is available
                        </span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-rose-600 font-medium">
                        <AlertCircle className="w-3.5 h-3.5" />
                        <span>{usernameStatus.reason ?? 'Unavailable username'}</span>
                      </span>
                    )}
                  </div>
                )}

                <div>
                  <label htmlFor="synora-reg-email" className="block text-xs font-medium text-[#334155] mb-1">
                    Email Address
                  </label>
                  <div className="relative">
                    <Mail className="w-4 h-4 text-[#334155] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      id="synora-reg-email"
                      name="email"
                      type="email"
                      autoComplete="email"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="name@example.com"
                      className={`${inputBase} pl-10 pr-4`}
                    />
                  </div>
                </div>

                <div>
                  <label htmlFor="synora-reg-password" className="block text-xs font-medium text-[#334155] mb-1">
                    Password (minimum 8 characters)
                  </label>
                  <div className="relative">
                    <Lock className="w-4 h-4 text-[#334155] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      id="synora-reg-password"
                      name="newPassword"
                      type={showRegisterPassword ? 'text' : 'password'}
                      autoComplete="new-password"
                      required
                      minLength={8}
                      value={registerPassword}
                      onChange={(e) => setRegisterPassword(e.target.value)}
                      placeholder="Create a strong password"
                      className={`${inputBase} pl-10 pr-10`}
                    />
                    <button
                      type="button"
                      onClick={() => setShowRegisterPassword((prev) => !prev)}
                      aria-label={showRegisterPassword ? 'Hide password' : 'Show password'}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 rounded-lg text-[#334155] hover:text-[#0F172A] hover:bg-[#F0F9FF] transition-colors cursor-pointer"
                    >
                      {showRegisterPassword ? (
                        <EyeOff className="w-4 h-4" />
                      ) : (
                        <Eye className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                </div>

                <div className="pt-2.5 border-t border-[#E0F2FE] space-y-2">
                  <div className="text-xs font-medium text-[#334155]">Privacy preferences</div>
                  <label className="flex items-start gap-2.5 text-xs text-[#334155] cursor-pointer leading-relaxed">
                    <input
                      type="checkbox"
                      checked={attentionOptIn}
                      onChange={(e) => setAttentionOptIn(e.target.checked)}
                      className="mt-0.5 rounded border-[#E2E8F0] accent-[#0284C7]"
                    />
                    <span>Allow optional face visibility &amp; attention checks during meetings</span>
                  </label>
                  <label className="flex items-start gap-2.5 text-xs text-[#334155] cursor-pointer leading-relaxed">
                    <input
                      type="checkbox"
                      checked={voiceOptIn}
                      onChange={(e) => setVoiceOptIn(e.target.checked)}
                      className="mt-0.5 rounded border-[#E2E8F0] accent-[#0284C7]"
                    />
                    <span>Allow optional safety moderation when enabled by a host</span>
                  </label>
                </div>

                <div className="pt-1">
                  <button
                    type="submit"
                    disabled={submitting || Boolean(usernameStatus && !usernameStatus.available)}
                    className="w-full inline-flex items-center justify-center gap-2 px-5 py-3 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-60 text-white text-sm font-semibold transition-all shadow-[0_6px_18px_rgba(2,132,199,0.28)] cursor-pointer"
                  >
                    <span>{submitting ? 'Creating Account...' : 'Create Account'}</span>
                    {!submitting && <ArrowRight className="w-4 h-4" />}
                  </button>
                </div>
              </form>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}
