import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Socket } from 'socket.io-client';
import { AIInsightsView } from './components/AIInsightsView';
import { AttendanceAnalyticsView } from './components/AttendanceAnalyticsView';
import { AuthPanel } from './components/AuthPanel';
import { InvitationsView } from './components/InvitationsView';
import { MeetingDashboard } from './components/MeetingDashboard';
import { MeetingLobby } from './components/MeetingLobby';
import { MeetingRemovalScreen } from './components/MeetingRemovalScreen';
import { ParticipantsDirectoryView } from './components/ParticipantsDirectoryView';
import { SettingsView } from './components/SettingsView';
import { Sidebar, type WorkspaceSection } from './components/Sidebar';
import { SummariesDashboardView } from './components/SummariesDashboardView';
import { TechnicalDocsView } from './components/TechnicalDocsView';
import { TopBar } from './components/TopBar';
import {
  createAuthenticatedSocket,
  createDiagnosticsSocket,
  emitSocketPing,
  fetchCurrentUser,
  fetchMeetings,
  fetchSystemHealth,
  joinMeetingByCode,
  logoutAccount,
  MeetingJoinRestrictedError,
  runRestPing,
  type HealthResponse,
  type JoinLobbyResponse,
  type MeetingRecord,
  type ParticipantRemovalStatus,
  type PingResult,
  type PublicUser,
  type SocketPingResult,
} from './services/apiClient';

const SECTION_TITLES: Record<WorkspaceSection, string> = {
  dashboard: 'Dashboard',
  meetings: 'Meetings',
  summaries: 'Meeting Summaries',
  attendance: 'Attendance & Analytics',
  invitations: 'Invitations',
  participants: 'Participants',
  ai: 'AI Insights',
  settings: 'Settings',
  lobby: 'Meeting Lobby',
  docs: 'Technical Documentation',
};

function readInitialDocsFlag(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const params = new URLSearchParams(window.location.search);
    return params.get('docs') === '1';
  } catch {
    return false;
  }
}

function readPendingMeetingCode(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const params = new URLSearchParams(window.location.search);
    const queryMeeting = params.get('meeting');
    if (queryMeeting) return queryMeeting.trim().toLowerCase();
    if (window.location.hash) {
      const hashClean = window.location.hash.replace(/^#\/?/, '').trim().toLowerCase();
      if (hashClean.startsWith('meeting=')) {
        return hashClean.split('meeting=')[1] || null;
      }
      if (hashClean.startsWith('syn-')) {
        return hashClean;
      }
    }
  } catch {
    // Ignore URL parsing errors
  }
  return null;
}

export default function App() {
  const [activeSection, setActiveSection] = useState<WorkspaceSection>(() =>
    readInitialDocsFlag() ? 'docs' : 'dashboard',
  );
  const [previousSection, setPreviousSection] = useState<WorkspaceSection>('dashboard');

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthLatencyMs, setHealthLatencyMs] = useState<number | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [restPing, setRestPing] = useState<PingResult | null>(null);
  const [diagSocketConnected, setDiagSocketConnected] = useState(false);
  const [diagSocketId, setDiagSocketId] = useState<string | null>(null);
  const [authSocketConnected, setAuthSocketConnected] = useState(false);
  const [authSocketId, setAuthSocketId] = useState<string | null>(null);
  const [socketPing, setSocketPing] = useState<SocketPingResult | null>(null);
  const [isVerifying, setIsVerifying] = useState(false);

  // Auth & shared workspace meeting state
  const [authUser, setAuthUser] = useState<PublicUser | null>(null);
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [authSocket, setAuthSocket] = useState<Socket | null>(null);
  const [meetings, setMeetings] = useState<MeetingRecord[]>([]);
  const [meetingsLoading, setMeetingsLoading] = useState(false);
  const [meetingsError, setMeetingsError] = useState<string | null>(null);
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [activeLobby, setActiveLobby] = useState<JoinLobbyResponse | null>(null);
  const [activeRemovalStatus, setActiveRemovalStatus] = useState<ParticipantRemovalStatus | null>(
    null,
  );
  const [summaryFocusCode, setSummaryFocusCode] = useState<string | null>(null);
  const [attendanceFocusCode, setAttendanceFocusCode] = useState<string | null>(null);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [pendingMeetingCode, setPendingMeetingCode] = useState<string | null>(() =>
    readPendingMeetingCode(),
  );

  const diagSocketRef = useRef<Socket | null>(null);
  const authSocketRef = useRef<Socket | null>(null);
  const loggingOutRef = useRef(false);

  const isIframe = useMemo(() => {
    if (typeof window === 'undefined') return false;
    try {
      return window.self !== window.top;
    } catch {
      return true;
    }
  }, []);

  const standaloneUrl = useMemo(() => {
    if (typeof window === 'undefined') return '';
    return pendingMeetingCode
      ? `${window.location.origin}/?meeting=${encodeURIComponent(pendingMeetingCode)}`
      : window.location.origin;
  }, [pendingMeetingCode]);

  const loadMeetings = useCallback(async (token: string) => {
    setMeetingsLoading(true);
    setMeetingsError(null);
    try {
      const res = await fetchMeetings(token);
      setMeetings(res.meetings);
    } catch (err) {
      setMeetingsError(err instanceof Error ? err.message : 'Unable to load meetings.');
    } finally {
      setMeetingsLoading(false);
    }
  }, []);

  const handleMeetingCreated = useCallback((meeting: MeetingRecord) => {
    setMeetings((prev) => [meeting, ...prev.filter((m) => m.id !== meeting.id)]);
  }, []);

  const handleMeetingUpdated = useCallback((updated: MeetingRecord) => {
    setMeetings((prev) => prev.map((m) => (m.id === updated.id ? updated : m)));
  }, []);

  const pendingInvitesCount = useMemo(() => {
    return meetings.filter(
      (m) =>
        m.viewerRole === 'participant' &&
        m.status !== 'ended' &&
        m.viewerInviteStatus === 'pending',
    ).length;
  }, [meetings]);

  const refreshHealth = useCallback(async () => {
    try {
      setHealthError(null);
      const { data, latencyMs } = await fetchSystemHealth();
      setHealth(data);
      setHealthLatencyMs(latencyMs);
    } catch (err) {
      setHealthError(err instanceof Error ? err.message : 'Unable to reach Express backend');
    }
  }, []);

  const handleRunRestPing = useCallback(async () => {
    setIsVerifying(true);
    try {
      const result = await runRestPing();
      setRestPing(result);
    } catch (err) {
      setHealthError(err instanceof Error ? err.message : 'REST ping failed');
    } finally {
      setIsVerifying(false);
    }
  }, []);

  const handleRunSocketPing = useCallback(async () => {
    const targetSocket = authSocketRef.current?.connected
      ? authSocketRef.current
      : diagSocketRef.current;
    if (!targetSocket) return;
    setIsVerifying(true);
    try {
      const result = await emitSocketPing(targetSocket);
      setSocketPing(result);
    } catch (err) {
      setHealthError(err instanceof Error ? err.message : 'Socket.IO ping failed');
    } finally {
      setIsVerifying(false);
    }
  }, []);

  const handleVerifyAll = useCallback(async () => {
    setIsVerifying(true);
    try {
      await refreshHealth();
      const rest = await runRestPing();
      setRestPing(rest);
      const targetSocket = authSocketRef.current?.connected
        ? authSocketRef.current
        : diagSocketRef.current;
      if (targetSocket?.connected) {
        const sock = await emitSocketPing(targetSocket);
        setSocketPing(sock);
      }
    } catch (err) {
      setHealthError(err instanceof Error ? err.message : 'Verification failed');
    } finally {
      setIsVerifying(false);
    }
  }, [refreshHealth]);

  const handleEnterLobby = useCallback((lobby: JoinLobbyResponse) => {
    try {
      sessionStorage.setItem('synora_active_meeting', lobby.meeting.meetingCode);
    } catch {
      // Ignore
    }
    setActiveRemovalStatus(null);
    setActiveLobby(lobby);
    setPendingMeetingCode(null);
    setActiveSection('lobby');
  }, []);

  const handleOpenRemovalScreen = useCallback((status: ParticipantRemovalStatus) => {
    try {
      sessionStorage.setItem('synora_active_meeting', status.meetingCode);
    } catch {
      // Ignore
    }
    setActiveLobby(null);
    setPendingMeetingCode(null);
    setActiveRemovalStatus(status);
  }, []);

  const handleLeaveLobby = useCallback(
    (nextSection?: WorkspaceSection) => {
      try {
        sessionStorage.removeItem('synora_active_meeting');
      } catch {
        // Ignore
      }
      setActiveLobby(null);
      setActiveRemovalStatus(null);
      setActiveSection(nextSection && nextSection !== 'lobby' ? nextSection : 'dashboard');
      if (authToken) {
        void loadMeetings(authToken);
      }
    },
    [authToken, loadMeetings],
  );

  const handleOpenSummary = useCallback((meetingCode: string) => {
    try {
      sessionStorage.removeItem('synora_active_meeting');
    } catch {
      // Ignore
    }
    setActiveLobby(null);
    setActiveRemovalStatus(null);
    setSummaryFocusCode(meetingCode.trim().toLowerCase());
    setActiveSection('summaries');
    if (authToken) {
      void loadMeetings(authToken);
    }
  }, [authToken, loadMeetings]);

  const handleOpenAttendance = useCallback((meetingCode: string) => {
    try {
      sessionStorage.removeItem('synora_active_meeting');
    } catch {
      // Ignore
    }
    setActiveLobby(null);
    setActiveRemovalStatus(null);
    setAttendanceFocusCode(meetingCode.trim().toLowerCase());
    setActiveSection('attendance');
    if (authToken) {
      void loadMeetings(authToken);
    }
  }, [authToken, loadMeetings]);

  const handleRejoinApprovedMeeting = useCallback(
    async (meetingCode: string) => {
      if (!authToken) return;
      try {
        const lobby = await joinMeetingByCode(meetingCode, authToken);
        handleEnterLobby(lobby);
      } catch (err) {
        if (err instanceof MeetingJoinRestrictedError) {
          handleOpenRemovalScreen(err.removalStatus);
        }
      }
    },
    [authToken, handleEnterLobby, handleOpenRemovalScreen],
  );

  const handleAuthenticated = useCallback(
    (user: PublicUser, token: string) => {
      try {
        localStorage.setItem('synora_auth_token', token);
        localStorage.setItem('synora_auth_user', JSON.stringify(user));
      } catch {
        // Storage unavailable in restricted sandboxes
      }
      setAuthUser(user);
      setAuthToken(token);
      setActiveSection('dashboard');

      const deepLinkCode = pendingMeetingCode || readPendingMeetingCode();
      if (deepLinkCode) {
        void joinMeetingByCode(deepLinkCode, token)
          .then((lobby) => handleEnterLobby(lobby))
          .catch((err) => {
            if (err instanceof MeetingJoinRestrictedError) {
              handleOpenRemovalScreen(err.removalStatus);
            } else {
              setPendingMeetingCode(null);
            }
          });
      }
    },
    [handleEnterLobby, handleOpenRemovalScreen, pendingMeetingCode],
  );

  const handleLogout = useCallback(async () => {
    if (loggingOutRef.current) return;
    const tokenToRevoke = authToken;
    const hasSession = Boolean(tokenToRevoke && authUser);

    loggingOutRef.current = true;
    try {
      localStorage.removeItem('synora_auth_token');
      localStorage.removeItem('synora_auth_user');
      sessionStorage.removeItem('synora_active_meeting');
    } catch {
      // Ignore storage cleanup errors
    }
    setAuthUser(null);
    setAuthToken(null);
    setMeetings([]);
    setMeetingsError(null);
    setActiveLobby(null);
    setActiveRemovalStatus(null);
    setShowCreateForm(false);
    setMobileNavOpen(false);
    setActiveSection('dashboard');

    try {
      if (hasSession && tokenToRevoke) {
        await logoutAccount(tokenToRevoke);
      }
    } catch {
      // Local session already cleared if server session expired
    } finally {
      loggingOutRef.current = false;
    }
  }, [authToken, authUser]);

  const handleOpenTechnicalDocs = useCallback(() => {
    setPreviousSection(activeSection === 'docs' ? 'settings' : activeSection);
    setActiveSection('docs');
  }, [activeSection]);

  const handleCreateMeetingClick = useCallback(() => {
    if (activeSection !== 'dashboard' && activeSection !== 'meetings') {
      setActiveSection('dashboard');
    }
    setShowCreateForm(true);
  }, [activeSection]);

  useEffect(() => {
    window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
  }, [activeSection]);

  useEffect(() => {
    if (!mobileNavOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMobileNavOpen(false);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [mobileNavOpen]);

  // Load meetings whenever an authenticated token becomes available
  useEffect(() => {
    if (!authToken) {
      setMeetings([]);
      setMeetingsLoading(false);
      setMeetingsError(null);
      return;
    }
    void loadMeetings(authToken);
  }, [authToken, loadMeetings]);

  // Restore session from localStorage and auto-join meeting deep-links on load
  useEffect(() => {
    const restoreSessionAndMeeting = async () => {
      let savedToken: string | null = null;
      try {
        savedToken = localStorage.getItem('synora_auth_token');
      } catch {
        return;
      }
      if (!savedToken) return;

      let currentUser: PublicUser | null = null;
      try {
        const meRes = await fetchCurrentUser(savedToken);
        currentUser = meRes.user;
        setAuthUser(currentUser);
        setAuthToken(savedToken);
      } catch {
        try {
          localStorage.removeItem('synora_auth_token');
          localStorage.removeItem('synora_auth_user');
        } catch {
          // Ignore
        }
        return;
      }

      let meetingCodeToJoin: string | null = readPendingMeetingCode();
      if (!meetingCodeToJoin) {
        try {
          meetingCodeToJoin = sessionStorage.getItem('synora_active_meeting');
        } catch {
          // Ignore
        }
      }

      if (meetingCodeToJoin && currentUser && !readInitialDocsFlag()) {
        try {
          const lobby = await joinMeetingByCode(meetingCodeToJoin, savedToken);
          setActiveRemovalStatus(null);
          setActiveLobby(lobby);
          setPendingMeetingCode(null);
          setActiveSection('lobby');
        } catch (err) {
          if (err instanceof MeetingJoinRestrictedError) {
            setActiveLobby(null);
            setPendingMeetingCode(null);
            setActiveRemovalStatus(err.removalStatus);
          } else {
            try {
              sessionStorage.removeItem('synora_active_meeting');
            } catch {
              // Ignore
            }
          }
        }
      }
    };

    void restoreSessionAndMeeting();
  }, []);

  // Diagnostics socket + initial health check
  useEffect(() => {
    void refreshHealth();

    const diagSocket = createDiagnosticsSocket();
    diagSocketRef.current = diagSocket;

    const handleConnect = () => {
      setDiagSocketConnected(true);
      setDiagSocketId(diagSocket.id ?? null);
      void refreshHealth();
    };

    const handleDisconnect = () => {
      setDiagSocketConnected(false);
      setDiagSocketId(null);
    };

    diagSocket.on('connect', handleConnect);
    diagSocket.on('disconnect', handleDisconnect);

    return () => {
      diagSocket.off('connect', handleConnect);
      diagSocket.off('disconnect', handleDisconnect);
      diagSocket.disconnect();
      diagSocketRef.current = null;
    };
  }, [refreshHealth]);

  // Authenticated signaling socket
  useEffect(() => {
    if (!authToken) {
      authSocketRef.current = null;
      setAuthSocket(null);
      setAuthSocketConnected(false);
      setAuthSocketId(null);
      return;
    }

    const socket = createAuthenticatedSocket(authToken);
    authSocketRef.current = socket;
    setAuthSocket(socket);

    const handleConnect = () => {
      setAuthSocketConnected(true);
      setAuthSocketId(socket.id ?? null);
      void refreshHealth();
    };

    const handleDisconnect = () => {
      setAuthSocketConnected(false);
      setAuthSocketId(null);
    };

    const handleConnectError = (err: Error) => {
      setAuthSocketConnected(false);
      setAuthSocketId(null);
      const message = err?.message || 'Authenticated Socket.IO connection failed';
      setHealthError(message);
    };

    const handleWorkspaceMeetingsRefresh = () => {
      void loadMeetings(authToken);
    };

    socket.on('connect', handleConnect);
    socket.on('disconnect', handleDisconnect);
    socket.on('connect_error', handleConnectError);
    socket.on('moderation:reentry-approved', handleWorkspaceMeetingsRefresh);
    socket.on('invitation:received', handleWorkspaceMeetingsRefresh);
    socket.on('invitation:updated', handleWorkspaceMeetingsRefresh);
    socket.on('invitation:removed', handleWorkspaceMeetingsRefresh);
    socket.on('meeting:roster-updated', handleWorkspaceMeetingsRefresh);

    return () => {
      socket.off('connect', handleConnect);
      socket.off('disconnect', handleDisconnect);
      socket.off('connect_error', handleConnectError);
      socket.off('moderation:reentry-approved', handleWorkspaceMeetingsRefresh);
      socket.off('invitation:received', handleWorkspaceMeetingsRefresh);
      socket.off('invitation:updated', handleWorkspaceMeetingsRefresh);
      socket.off('invitation:removed', handleWorkspaceMeetingsRefresh);
      socket.off('meeting:roster-updated', handleWorkspaceMeetingsRefresh);
      socket.disconnect();
      if (authSocketRef.current === socket) {
        authSocketRef.current = null;
      }
      setAuthSocket(null);
      setAuthSocketConnected(false);
      setAuthSocketId(null);
    };
  }, [authToken, loadMeetings, refreshHealth]);

  const effectiveSocketConnected = authToken ? authSocketConnected : diagSocketConnected;
  const effectiveSocketId = authToken ? authSocketId : diagSocketId;

  // Shell 1: Standalone Technical Documentation (accessible via Settings -> Open Docs or ?docs=1)
  if (activeSection === 'docs') {
    return (
      <TechnicalDocsView
        health={health}
        healthLatencyMs={healthLatencyMs}
        healthError={healthError}
        restPing={restPing}
        socketConnected={effectiveSocketConnected}
        socketId={effectiveSocketId}
        socketPing={socketPing}
        isVerifying={isVerifying}
        onRunHealthCheck={() => void refreshHealth()}
        onRunRestPing={() => void handleRunRestPing()}
        onRunSocketPing={() => void handleRunSocketPing()}
        onVerifyAll={() => void handleVerifyAll()}
        onBack={() =>
          setActiveSection(previousSection === 'docs' ? 'settings' : previousSection)
        }
        backLabel={authUser ? 'Back to Workspace' : 'Back to Sign In'}
      />
    );
  }

  // Shell 2: Standalone Authentication Page (no sidebar or top bar)
  if (!authUser || !authToken) {
    return (
      <AuthPanel
        onAuthenticated={handleAuthenticated}
        pendingMeetingCode={pendingMeetingCode}
        isIframe={isIframe}
        standaloneUrl={standaloneUrl}
      />
    );
  }

  // Shell 2.5: Dedicated Meeting Removal Screen (survives refresh & direct code joins)
  if (activeRemovalStatus) {
    return (
      <MeetingRemovalScreen
        initialStatus={activeRemovalStatus}
        token={authToken}
        socket={authSocket}
        standalone
        onReturnToDashboard={() => handleLeaveLobby('dashboard')}
        onRejoinApprovedMeeting={(code) => void handleRejoinApprovedMeeting(code)}
      />
    );
  }

  // Shell 3: Full-Screen Pre-Meeting Lobby & Live Meeting Room (no workspace sidebar or top bar)
  if (activeSection === 'lobby' && activeLobby) {
    return (
      <MeetingLobby
        key={`${activeLobby.meeting.meetingCode}:${activeLobby.lobbyAccess.verifiedAt}`}
        lobby={activeLobby}
        socket={authSocket}
        token={authToken}
        user={authUser}
        displayName={authUser.displayName}
        attentionAnalyticsOptIn={authUser.privacyConsent?.attentionAnalyticsOptIn ?? true}
        pendingInvitesCount={pendingInvitesCount}
        onLeaveLobby={handleLeaveLobby}
        onOpenSummary={handleOpenSummary}
        onRejoinApprovedMeeting={(code) => void handleRejoinApprovedMeeting(code)}
        onLogout={() => void handleLogout()}
      />
    );
  }

  // Shell 4: Main Product Workspace (Sidebar + TopBar + active product view)
  return (
    <div className="min-h-screen bg-[#FFFFFF] text-[#0F172A] flex flex-col lg:flex-row">
      <Sidebar
        activeSection={activeSection}
        onSelectSection={setActiveSection}
        user={authUser}
        hasActiveLobby={Boolean(activeLobby)}
        pendingInvitesCount={pendingInvitesCount}
        onLogout={() => void handleLogout()}
        mobileOpen={mobileNavOpen}
        onCloseMobile={() => setMobileNavOpen(false)}
      />

      <div className="flex-1 min-w-0 min-h-0 flex flex-col">
        <TopBar
          sectionTitle={SECTION_TITLES[activeSection]}
          isIframe={isIframe}
          standaloneUrl={standaloneUrl}
          onCreateMeetingClick={handleCreateMeetingClick}
          onOpenMobileMenu={() => setMobileNavOpen(true)}
        />

        <main className="flex-1 px-3 sm:px-6 py-5 sm:py-7 max-w-[1240px] w-full mx-auto">
          {(activeSection === 'dashboard' || activeSection === 'meetings') && (
            <MeetingDashboard
              mode={activeSection}
              user={authUser}
              token={authToken}
              socket={authSocket}
              meetings={meetings}
              loading={meetingsLoading}
              error={meetingsError}
              showCreateForm={showCreateForm}
              onToggleCreateForm={setShowCreateForm}
              onMeetingCreated={handleMeetingCreated}
              onMeetingUpdated={handleMeetingUpdated}
              onReloadMeetings={() => void loadMeetings(authToken)}
              onEnterLobby={handleEnterLobby}
              onRemovalRestricted={handleOpenRemovalScreen}
              onOpenSummary={handleOpenSummary}
              onOpenAttendance={handleOpenAttendance}
              onNavigateSection={setActiveSection}
            />
          )}

          {activeSection === 'summaries' && (
            <SummariesDashboardView
              user={authUser}
              token={authToken}
              initialMeetingCode={summaryFocusCode}
              onOpenAttendance={handleOpenAttendance}
            />
          )}

          {activeSection === 'attendance' && (
            <AttendanceAnalyticsView
              user={authUser}
              token={authToken}
              socket={authSocket}
              initialMeetingCode={attendanceFocusCode}
              onOpenSummary={handleOpenSummary}
            />
          )}

          {activeSection === 'invitations' && (
            <InvitationsView
              user={authUser}
              token={authToken}
              meetings={meetings}
              loading={meetingsLoading}
              onMeetingUpdated={handleMeetingUpdated}
              onEnterLobby={handleEnterLobby}
              onRemovalRestricted={handleOpenRemovalScreen}
              onCreateMeetingClick={handleCreateMeetingClick}
            />
          )}

          {activeSection === 'participants' && (
            <ParticipantsDirectoryView
              user={authUser}
              token={authToken}
              meetings={meetings}
              loading={meetingsLoading}
              onMeetingUpdated={handleMeetingUpdated}
            />
          )}

          {activeSection === 'ai' && (
            <AIInsightsView
              user={authUser}
              token={authToken}
              health={health}
              meetings={meetings}
            />
          )}

          {activeSection === 'settings' && (
            <SettingsView
              user={authUser}
              token={authToken}
              onUserUpdated={setAuthUser}
              onLogout={() => void handleLogout()}
              onOpenTechnicalDocs={handleOpenTechnicalDocs}
            />
          )}
        </main>
      </div>
    </div>
  );
}
