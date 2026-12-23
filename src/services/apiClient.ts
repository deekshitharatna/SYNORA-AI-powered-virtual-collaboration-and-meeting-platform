import { io, type Socket } from 'socket.io-client';

export interface HealthResponse {
  service: string;
  phase: string;
  status: string;
  timestamp: string;
  uptimeSeconds: number;
  runtime: {
    nodeVersion: string;
    express: boolean;
    port?: number;
    appUrl?: string | null;
    environment?: string;
  };
  database: {
    configured: boolean;
    connected: boolean;
    readyState: number;
    stateLabel: 'disconnected' | 'connected' | 'connecting' | 'disconnecting' | 'not_configured';
    databaseName: string | null;
    error: string | null;
    diagnostics?: {
      exists: boolean;
      length: number;
      hasWrappingQuotes: boolean;
      hasOuterWhitespace: boolean;
      hasInternalNewlines: boolean;
      hasEnvKeyPrefix: boolean;
      scheme: 'mongodb+srv://' | 'mongodb://' | 'invalid_or_missing';
      hasAngleBracketPlaceholder: boolean;
      atSymbolCount: number;
      credentialsEncodedBySanitizer: boolean;
    };
  };
  socket: {
    initialized: boolean;
    connectedClients: number;
  };
  aiService: {
    configuredUrl: string;
    reachable: boolean;
    ready?: boolean;
    status: string;
    phase?: string | null;
    experimental?: boolean;
    detector?: {
      ready: boolean;
      backend: string | null;
      modelName: string | null;
      confidenceType: string | null;
      availableBackends: string[];
    } | null;
    attention?: AiAttentionMetadata | null;
    toxicity?: AiToxicityMetadata | null;
    speech?: AiSpeechMetadata | null;
    privacy?: {
      storesFrames: boolean;
      storesAudio?: boolean;
      storesTranscripts?: boolean;
      storesMessages?: boolean;
      inMemoryOnly: boolean;
      externalCalls: boolean;
    } | null;
    error: string | null;
  };
}

export interface PingResult {
  ok: boolean;
  message: string;
  roundTripMs: number;
  serverTimestamp: number;
}

export interface SocketPingResult {
  ok: boolean;
  socketId: string;
  roundTripMs: number;
  serverTimestamp: number;
}

export interface PublicUser {
  id: string;
  username: string;
  displayName: string;
  email: string;
  role: 'host' | 'participant' | 'admin';
  privacyConsent: {
    attentionAnalyticsOptIn: boolean;
    voiceModerationOptIn: boolean;
  };
}

export interface InvitedParticipantRecord {
  username: string;
  inviteStatus: 'pending' | 'accepted' | 'declined' | 'expired' | 'revoked' | 'failed';
  invitedAt: string;
  joinedAt: string | null;
  expiresAt?: string | null;
  lastResentAt?: string | null;
  teamId?: string | null;
  teamName?: string | null;
  source?: 'manual' | 'bulk_import' | 'team';
}

export interface MeetingSettings {
  enableAttentionAnalytics: boolean;
  enableToxicityDetection: boolean;
  enableChatToxicity?: boolean;
  enableSpokenToxicity?: boolean;
  enableMeetingTranscription?: boolean;
  retainMeetingTranscript?: boolean;
  autoMuteOnSevereToxicity: boolean;
  attentionAlertThreshold: number;
  autoModerationEnabled?: boolean;
  autoRemovalEnabled?: boolean;
  moderationViolationThreshold?: number;
  moderationWindowMinutes?: number;
  moderationMinConfidence?: number;
  severeThreatPolicy?: 'host_review' | 'final_warning' | 'immediate_remove';
}

export interface MeetingRecord {
  id: string;
  meetingCode: string;
  title: string;
  hostUsername: string;
  status: 'scheduled' | 'active' | 'ended';
  isLocked?: boolean;
  accessPolicy: 'username_invite_only';
  viewerRole: 'host' | 'participant';
  viewerInviteStatus: 'host' | 'pending' | 'accepted' | 'declined' | 'expired' | 'revoked' | 'failed' | 'none';
  settings: MeetingSettings;
  invitedParticipants: InvitedParticipantRecord[];
  scheduledAt: string | null;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
}

export interface JoinLobbyResponse {
  authorized: boolean;
  role: 'host' | 'participant';
  meeting: MeetingRecord;
  lobbyAccess: {
    verifiedUsername: string;
    verifiedAt: string;
    reservedModules: string[];
  };
}

async function apiRequest<T>(
  path: string,
  options: RequestInit = {},
  token?: string | null,
): Promise<T> {
  const headers = new Headers(options.headers);
  headers.set('Accept', 'application/json');
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const response = await fetch(path, { cache: 'no-store', ...options, headers });
  const body = (await response.json().catch(() => ({}))) as {
    error?: string;
    message?: string;
  } & T;

  if (!response.ok) {
    throw new Error(body.message || body.error || `Request failed with HTTP ${response.status}`);
  }

  return body;
}

export async function fetchSystemHealth(): Promise<{ data: HealthResponse; latencyMs: number }> {
  const startedAt = performance.now();
  const data = await apiRequest<HealthResponse>('/api/health', { method: 'GET' });
  return {
    data,
    latencyMs: Math.round(performance.now() - startedAt),
  };
}

export async function runRestPing(): Promise<PingResult> {
  const startedAt = performance.now();
  const body = await apiRequest<{
    ok: boolean;
    message: string;
    serverTimestamp: number;
  }>('/api/system/ping', {
    method: 'POST',
    body: JSON.stringify({ clientTimestamp: Date.now() }),
  });

  return {
    ok: body.ok,
    message: body.message,
    roundTripMs: Math.round(performance.now() - startedAt),
    serverTimestamp: body.serverTimestamp,
  };
}

export interface RoomParticipant {
  socketId: string;
  userId: string;
  username: string;
  displayName: string;
  role: 'host' | 'participant';
  audioEnabled?: boolean;
  videoEnabled?: boolean;
  screenShareEnabled?: boolean;
  handRaised?: boolean;
  handRaisedAt?: string | null;
  handRaisedOrder?: number | null;
  joinedAt: string;
}

export interface IceServersResponse {
  iceServers: RTCIceServer[];
  turnConfigured: boolean;
}

export function createDiagnosticsSocket(): Socket {
  return io('/diagnostics', {
    path: '/socket.io',
    transports: ['polling', 'websocket'],
    upgrade: true,
    autoConnect: true,
    reconnectionAttempts: 10,
  });
}

export function createAuthenticatedSocket(token: string): Socket {
  return io({
    path: '/socket.io',
    auth: { token },
    transports: ['polling', 'websocket'],
    upgrade: true,
    autoConnect: true,
    reconnectionAttempts: 10,
  });
}

export async function fetchIceServers(token: string): Promise<IceServersResponse> {
  return apiRequest<IceServersResponse>('/api/rtc/ice-servers', { method: 'GET' }, token);
}

export function emitSocketPing(socket: Socket): Promise<SocketPingResult> {
  return new Promise((resolve, reject) => {
    if (!socket.connected) {
      reject(new Error('Socket.IO client is not connected'));
      return;
    }

    const startedAt = performance.now();
    const timeout = setTimeout(() => {
      reject(new Error('Socket.IO ping timed out after 3000ms'));
    }, 3000);

    socket.emit(
      'system:ping',
      { clientTimestamp: Date.now() },
      (ack: { ok: boolean; socketId: string; serverTimestamp: number }) => {
        clearTimeout(timeout);
        resolve({
          ok: ack.ok,
          socketId: ack.socketId,
          roundTripMs: Math.round(performance.now() - startedAt),
          serverTimestamp: ack.serverTimestamp,
        });
      },
    );
  });
}

// Phase 2 Auth APIs
export async function checkUsernameAvailability(username: string): Promise<{
  username: string;
  valid: boolean;
  available: boolean;
  reason: string | null;
}> {
  return apiRequest(`/api/auth/check-username?username=${encodeURIComponent(username)}`);
}

export async function registerAccount(payload: {
  username: string;
  displayName: string;
  email: string;
  password: string;
  privacyConsent: {
    attentionAnalyticsOptIn: boolean;
    voiceModerationOptIn: boolean;
  };
}): Promise<{ user: PublicUser; token: string; expiresAt: string }> {
  return apiRequest('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function loginAccount(payload: {
  identifier: string;
  password: string;
}): Promise<{ user: PublicUser; token: string; expiresAt: string }> {
  return apiRequest('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function logoutAccount(token: string): Promise<{ ok: boolean }> {
  return apiRequest('/api/auth/logout', { method: 'POST' }, token);
}

export async function fetchCurrentUser(token: string): Promise<{ user: PublicUser }> {
  return apiRequest('/api/auth/me', { method: 'GET' }, token);
}

export async function searchUsersByUsername(
  query: string,
  token: string,
): Promise<{ users: Array<{ username: string; displayName: string }> }> {
  return apiRequest(`/api/users/search?username=${encodeURIComponent(query)}`, { method: 'GET' }, token);
}

// Phase 2 Meeting Management APIs
export async function fetchMeetings(token: string): Promise<{ meetings: MeetingRecord[] }> {
  return apiRequest('/api/meetings', { method: 'GET' }, token);
}

export async function createMeeting(
  payload: {
    title: string;
    scheduledAt?: string;
    settings: MeetingSettings;
    invitedUsernames: string[];
    bulkImportedUsernames?: string[];
  },
  token: string,
): Promise<{ meeting: MeetingRecord }> {
  return apiRequest(
    '/api/meetings',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    token,
  );
}

export async function updateMeetingSettings(
  code: string,
  payload: {
    title?: string;
    status?: 'scheduled' | 'active' | 'ended';
    settings?: Partial<MeetingSettings>;
  },
  token: string,
): Promise<{ meeting: MeetingRecord }> {
  return apiRequest(
    `/api/meetings/${encodeURIComponent(code)}/settings`,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    },
    token,
  );
}

export async function inviteUserToMeeting(
  code: string,
  username: string,
  token: string,
): Promise<{ meeting: MeetingRecord }> {
  return apiRequest(
    `/api/meetings/${encodeURIComponent(code)}/invitations`,
    {
      method: 'POST',
      body: JSON.stringify({ username }),
    },
    token,
  );
}

export async function revokeMeetingInvitation(
  code: string,
  username: string,
  token: string,
): Promise<{ meeting: MeetingRecord }> {
  return apiRequest(
    `/api/meetings/${encodeURIComponent(code)}/invitations/${encodeURIComponent(username)}`,
    {
      method: 'DELETE',
    },
    token,
  );
}

export class MeetingJoinRestrictedError extends Error {
  readonly code: string;
  readonly removalStatus: ParticipantRemovalStatus;

  constructor(message: string, code: string, removalStatus: ParticipantRemovalStatus) {
    super(message);
    this.name = 'MeetingJoinRestrictedError';
    this.code = code;
    this.removalStatus = removalStatus;
  }
}

export async function joinMeetingByCode(
  code: string,
  token: string,
): Promise<JoinLobbyResponse> {
  const response = await fetch(`/api/meetings/${encodeURIComponent(code)}/join`, {
    method: 'POST',
    cache: 'no-store',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    },
  });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    if (
      response.status === 403 &&
      body.removalStatus &&
      typeof body.removalStatus === 'object'
    ) {
      throw new MeetingJoinRestrictedError(
        typeof body.message === 'string'
          ? body.message
          : typeof body.error === 'string'
            ? body.error
            : 'Access restricted.',
        typeof body.code === 'string' ? body.code : 'removed_moderation',
        body.removalStatus as ParticipantRemovalStatus,
      );
    }
    throw new Error(
      (typeof body.message === 'string' && body.message) ||
        (typeof body.error === 'string' && body.error) ||
        `Request failed with HTTP ${response.status}`,
    );
  }
  return body as unknown as JoinLobbyResponse;
}

// Phase 3.4 In-Meeting Chat API
export interface ChatMessage {
  id: string;
  meetingId: string;
  meetingCode: string;
  senderId: string;
  senderUsername: string;
  senderDisplayName: string;
  senderRole: 'host' | 'participant';
  content: string;
  createdAt: string;
}

export async function fetchMeetingMessages(
  code: string,
  token: string,
  limit = 100,
): Promise<{ meetingCode: string; messages: ChatMessage[] }> {
  const safeLimit = Math.min(Math.max(Math.trunc(limit) || 100, 1), 100);
  return apiRequest(
    `/api/meetings/${encodeURIComponent(code)}/messages?limit=${safeLimit}`,
    { method: 'GET' },
    token,
  );
}

// Phase 3.5 Host & Participant Management APIs
export async function lockMeeting(
  code: string,
  locked: boolean,
  token: string,
): Promise<{ ok: boolean; isLocked: boolean; meeting: MeetingRecord }> {
  return apiRequest(
    `/api/meetings/${encodeURIComponent(code)}/lock`,
    {
      method: 'POST',
      body: JSON.stringify({ locked }),
    },
    token,
  );
}

export async function endMeetingForEveryone(
  code: string,
  token: string,
): Promise<{ ok: boolean; status: string; meeting: MeetingRecord }> {
  return apiRequest(
    `/api/meetings/${encodeURIComponent(code)}/end`,
    {
      method: 'POST',
    },
    token,
  );
}

export async function removeMeetingParticipant(
  code: string,
  username: string,
  token: string,
): Promise<{ ok: boolean; removedUsername: string; meeting: MeetingRecord }> {
  return apiRequest(
    `/api/meetings/${encodeURIComponent(code)}/remove-participant`,
    {
      method: 'POST',
      body: JSON.stringify({ username }),
    },
    token,
  );
}

// Phase 4.1 AI Face Visibility APIs (stateless, in-memory only)
export interface AiDetectorMetadata {
  ready: boolean;
  backend: string | null;
  modelName: string | null;
  confidenceType: 'model' | 'heuristic' | null;
  availableBackends: string[];
}

export interface AiAttentionMetadata {
  ready: boolean;
  poseSupported: boolean;
  backend: string | null;
  modelName: string | null;
  confidenceType: string | null;
  coordinateFrame?: string | null;
  fitFormula?: string | null;
  fitMetricDescription?: string | null;
  thresholds?: OrientationThresholds | null;
  fallbackReason?: string | null;
}

export interface AiToxicityMetadata {
  ready: boolean;
  backend: string | null;
  modelName: string | null;
  modelSizeMb?: number | null;
  license?: string | null;
  dataset?: string | null;
  supportedLanguages?: string[];
  limitedLanguages?: string[];
  categories?: Array<{ id: string; label: string; sourceLabel: string }>;
  thresholds?: { review: number; warn: number; high: number } | null;
  maxTextChars?: number;
  fallbackReason?: string | null;
}

export interface AiSpeechMetadata {
  ready: boolean;
  backend: string | null;
  modelName: string | null;
  modelSizeMb?: number | null;
  license?: string | null;
  sampleRateHz?: number;
  minSegmentSeconds?: number;
  maxSegmentSeconds?: number;
  supportedLanguages?: string[];
  limitedLanguages?: string[];
  languageNote?: string | null;
  fallbackReason?: string | null;
}

export interface AiStatusResponse {
  ok: boolean;
  available: boolean;
  status: string;
  phase: string | null;
  experimental: boolean;
  detector: AiDetectorMetadata | null;
  attention?: AiAttentionMetadata | null;
  toxicity?: AiToxicityMetadata | null;
  speech?: AiSpeechMetadata | null;
  modules: Record<string, string> | null;
  privacy: {
    storesFrames: boolean;
    storesAudio?: boolean;
    storesTranscripts?: boolean;
    storesMessages?: boolean;
    inMemoryOnly: boolean;
    externalCalls: boolean;
  };
  message: string;
}

export type FaceDetectionApiStatus =
  | 'face_detected'
  | 'multiple_faces'
  | 'no_face'
  | 'poor_lighting';

export interface FaceLightingInfo {
  status: 'ok' | 'low_light' | 'very_dark' | 'overexposed';
  meanBrightness: number;
  contrastStd: number;
  darkPixelRatio: number;
  brightPixelRatio: number;
  warning: string | null;
}

export interface FaceDetectionResponse {
  ok: true;
  available: true;
  phase: string;
  experimental: boolean;
  status: FaceDetectionApiStatus;
  faceDetected: boolean;
  faceCount: number;
  multipleFaces: boolean;
  confidence: number | null;
  confidenceType: 'model' | 'heuristic';
  detector: {
    backend: string;
    modelName: string;
  };
  lighting: FaceLightingInfo;
  processingMs: number;
  frame: {
    width: number;
    height: number;
    analyzedWidth: number;
    analyzedHeight: number;
  };
  privacy: {
    frameStored: boolean;
    inMemoryOnly: boolean;
    externalServiceUsed: boolean;
  };
  message: string;
  scopeNote: string;
  checkedAt: string;
  faces?: Array<{
    box: { x: number; y: number; width: number; height: number };
    confidence: number;
  }>;
}

export interface FaceDetectionErrorPayload {
  ok: false;
  httpStatus: number;
  available?: boolean;
  code: string;
  message: string;
}

export async function fetchAiStatus(
  token: string,
  signal?: AbortSignal,
): Promise<AiStatusResponse> {
  return apiRequest<AiStatusResponse>('/api/ai/status', { method: 'GET', signal }, token);
}

export async function analyzeFaceFrame(
  payload: { meetingCode: string; imageBase64: string; includeBoxes?: boolean },
  token: string,
  signal?: AbortSignal,
): Promise<
  | { ok: true; data: FaceDetectionResponse }
  | { ok: false; error: FaceDetectionErrorPayload }
> {
  const response = await fetch('/api/ai/face-detect', {
    method: 'POST',
    cache: 'no-store',
    signal,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });

  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (response.ok && body.ok === true) {
    return { ok: true, data: body as unknown as FaceDetectionResponse };
  }

  return {
    ok: false,
    error: {
      ok: false,
      httpStatus: response.status,
      available: typeof body.available === 'boolean' ? body.available : undefined,
      code: typeof body.code === 'string' ? body.code : `http_${response.status}`,
      message:
        typeof body.message === 'string'
          ? body.message
          : typeof body.error === 'string'
            ? body.error
            : `Request failed with HTTP ${response.status}`,
    },
  };
}

export interface OrientationThresholds {
  yawAlignedMaxDeg: number;
  yawAwayMinDeg: number;
  pitchDownAlignedMinDeg: number;
  pitchUpAlignedMaxDeg: number;
  pitchAwayAbsDeg: number;
  rollCenteredMaxDeg: number;
}

export type OrientationAlignment =
  | 'camera_aligned'
  | 'tilted_downward'
  | 'off_axis'
  | 'turned_away'
  | 'multiple_faces'
  | 'insufficient_data';

export type AttentionApiStatus =
  | 'orientation_detected'
  | 'basic_visibility_only'
  | 'multiple_faces'
  | 'no_face'
  | 'poor_lighting'
  | 'insufficient_data';

export interface HeadOrientationAngles {
  yaw: number;
  pitch: number;
  roll: number;
  isCentered: boolean;
}

export interface AttentionAnalysisResponse {
  ok: true;
  available: true;
  phase: string;
  experimental: boolean;
  status: AttentionApiStatus;
  alignment: OrientationAlignment;
  poseSupported: boolean;
  orientation: HeadOrientationAngles | null;
  faceDetected: boolean;
  faceCount: number;
  multipleFaces: boolean;
  confidence: number | null;
  confidenceType: 'geometric_fit' | 'model' | 'heuristic' | null;
  coordinateFrame?: string;
  thresholds?: OrientationThresholds;
  fitMetricDescription?: string | null;
  detector: {
    backend: string;
    modelName: string;
  };
  lighting: FaceLightingInfo;
  diagnostics: {
    headTurn: string;
    verticalTilt: string;
    reprojectionErrorPx?: number;
    eyeSpanPx?: number;
    coordinateFrame?: string;
    fitFormula?: string;
  };
  frame: {
    width: number;
    height: number;
    analyzedWidth: number;
    analyzedHeight: number;
  };
  privacy: {
    storesFrames: boolean;
    frameStored: boolean;
    inMemoryOnly: boolean;
    externalServiceUsed: boolean;
  };
  processingMs: number;
  message: string;
  scopeNote: string;
  checkedAt: string;
  landmarks?: Array<{ name: string; x: number; y: number }>;
}

export async function analyzeAttentionFrame(
  payload: { meetingCode: string; imageBase64: string; includeLandmarks?: boolean },
  token: string,
  signal?: AbortSignal,
): Promise<
  | { ok: true; data: AttentionAnalysisResponse }
  | { ok: false; error: FaceDetectionErrorPayload }
> {
  const response = await fetch('/api/ai/attention', {
    method: 'POST',
    cache: 'no-store',
    signal,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });

  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (response.ok && body.ok === true) {
    return { ok: true, data: body as unknown as AttentionAnalysisResponse };
  }

  return {
    ok: false,
    error: {
      ok: false,
      httpStatus: response.status,
      available: typeof body.available === 'boolean' ? body.available : undefined,
      code: typeof body.code === 'string' ? body.code : `http_${response.status}`,
      message:
        typeof body.message === 'string'
          ? body.message
          : typeof body.error === 'string'
            ? body.error
            : `Request failed with HTTP ${response.status}`,
    },
  };
}

export interface EngagementSummaryResponse {
  ok: true;
  meetingCode: string;
  meetingStatus: string;
  viewerRole: 'host' | 'participant';
  scope: 'self_only';
  phase: '4.3';
  modelType: 'rule_based';
  indicator:
    | 'interaction_observed'
    | 'limited_interaction_data'
    | 'visual_indicators_unavailable'
    | 'insufficient_data';
  indicatorLabel: string;
  indicatorDescription: string;
  evaluatedAt: string;
  signals: Array<{
    category: string;
    label: string;
    source: string;
    availability: string;
    timestamp: string | null;
    validityWindowMs: number;
    isStale: boolean;
    isRecentActivity: boolean;
    summary: string;
  }>;
  availableCategories: string[];
  unavailableCategories: string[];
  recentInteractions: Array<{
    id: string;
    category: string;
    source: string;
    label: string;
    timestamp: string;
  }>;
  conflicts: string[];
  limitations: string[];
  privacy: {
    participantPrivateByDefault: true;
    storesRawFrames: false;
    storesFacialLandmarks: false;
    recordsSpeechContent: false;
    emotionRecognition: false;
    covertMonitoring: false;
    meetingAiEnabled: boolean;
    userConsentOptIn: boolean;
  };
}

export interface HostEngagementAggregateResponse {
  ok: true;
  meetingCode: string;
  meetingStatus: string;
  aggregateAvailable: boolean;
  optedInParticipantsCount: number;
  minCohortRequired: number;
  recentChatParticipantsCount: number | null;
  activeHandsCount: number | null;
  recentReactionParticipantsCount: number | null;
  note: string;
}

export async function fetchEngagementSummary(
  meetingCode: string,
  token: string,
  signal?: AbortSignal,
): Promise<EngagementSummaryResponse> {
  return apiRequest<EngagementSummaryResponse>(
    `/api/engagement/${encodeURIComponent(meetingCode.trim().toLowerCase())}/summary`,
    { method: 'GET', signal },
    token,
  );
}

export async function fetchHostEngagementAggregate(
  meetingCode: string,
  token: string,
  signal?: AbortSignal,
): Promise<HostEngagementAggregateResponse> {
  return apiRequest<HostEngagementAggregateResponse>(
    `/api/engagement/${encodeURIComponent(meetingCode.trim().toLowerCase())}/aggregate`,
    { method: 'GET', signal },
    token,
  );
}

export interface HostEngagementDashboardResponse {
  ok: true;
  meetingCode: string;
  meetingStatus: string;
  meetingAiEnabled: boolean;
  evaluatedAt: string;
  overview: import('../../shared/engagementEngine').HostRoomOverview;
  participants: import('../../shared/engagementEngine').HostParticipantEngagementCard[];
  privacy: {
    hostOnly: true;
    storesRawFrames: false;
    storesFacialLandmarks: false;
    storesRawHeadAngles: false;
    recordsSpeechContent: false;
    storesChatContent: false;
    emotionRecognition: false;
    cognitiveAttentionClaimed: false;
    minAggregateCohort: number;
  };
}

export async function fetchHostEngagementDashboard(
  meetingCode: string,
  token: string,
  signal?: AbortSignal,
): Promise<HostEngagementDashboardResponse> {
  return apiRequest<HostEngagementDashboardResponse>(
    `/api/engagement/${encodeURIComponent(meetingCode.trim().toLowerCase())}/host-dashboard`,
    { method: 'GET', signal },
    token,
  );
}

export async function updatePrivacyConsent(
  payload: { attentionAnalyticsOptIn?: boolean; voiceModerationOptIn?: boolean },
  token: string,
): Promise<{ user: PublicUser }> {
  return apiRequest<{ user: PublicUser }>(
    '/api/auth/consent',
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    },
    token,
  );
}

export interface ToxicityFlaggedCategory {
  id: string;
  label: string;
  score: number;
}

export interface ToxicityAnalysisResponse {
  ok: true;
  available: true;
  channel: 'chat' | 'voice_transcript';
  toxicityScore: number;
  severity: 'safe' | 'uncertain' | 'mild' | 'moderate' | 'severe';
  labels: string[];
  flaggedCategories: ToxicityFlaggedCategory[];
  categoryScores: Record<string, number>;
  uncertainty: 'low' | 'moderate' | 'high';
  uncertaintyReasons: string[];
  needsReview: boolean;
  recommendedAction: 'none' | 'review_suggested' | 'warn_before_send';
  language: {
    detected: string;
    script: string;
    support: 'full' | 'limited' | 'unsupported';
    note: string | null;
  };
  inferenceMs: number;
  modelName: string;
  disclaimer: string;
  checkedAt: string;
  privacy: {
    localInferenceOnly: boolean;
    storesMessageText: boolean;
    externalCalls: boolean;
    automaticPunishment: boolean;
  };
}

export interface SpeechTranscriptionMeta {
  status:
    | 'ok'
    | 'no_speech'
    | 'short_segment'
    | 'insufficient_confidence'
    | 'unsupported_language';
  language: string | null;
  languageProbability: number;
  avgLogProb: number | null;
  avgNoSpeechProb: number | null;
  recognitionConfidence?: number;
  isCompleteSegment?: boolean;
  durationSeconds: number;
  rmsLevel?: number;
  inferenceMs: number;
  vadSpeechDetected?: boolean | null;
  vadSegmentCount?: number | null;
  vadSpeechSeconds?: number | null;
  asrPassMode?: string | null;
  message: string | null;
}

export interface SpeechToxicityAnalysisResponse {
  ok: true;
  available: true;
  duplicate?: boolean;
  channel: 'voice_transcript';
  transcription: SpeechTranscriptionMeta;
  transcriptLength: number;
  wordCount: number;
  toxicity: (ToxicityAnalysisResponse & {
    assessmentTier?: 'safe' | 'potentially_harmful_uncertain' | 'confirmed_policy_violation';
  }) | null;
  moderation?: {
    eventId?: string | null;
    source?: 'chat' | 'speech';
    sourceLabel?: string;
    duplicate: boolean;
    countsAsViolation: boolean;
    skipReason: string | null;
    decisionReason?: string | null;
    action: string;
    warningLevel: 0 | 1 | 2 | 3;
    isFinalWarning: boolean;
    removed: boolean;
    activeViolationCount: number;
    violationThreshold: number;
  } | null;
  totalInferenceMs: number;
  checkedAt: string;
  privacy: {
    localInferenceOnly: boolean;
    storesAudio: boolean;
    storesTranscripts: boolean;
    returnsTranscripts?: boolean;
    externalCalls: boolean;
    automaticPunishment: boolean;
  };
}

export async function analyzeChatToxicity(
  payload: { meetingCode: string; text: string; channel?: 'chat' | 'voice_transcript' },
  token: string,
  signal?: AbortSignal,
): Promise<
  | { ok: true; data: ToxicityAnalysisResponse }
  | { ok: false; error: FaceDetectionErrorPayload }
> {
  const response = await fetch('/api/ai/toxicity', {
    method: 'POST',
    cache: 'no-store',
    signal,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (response.ok && body.ok === true) {
    return { ok: true, data: body as unknown as ToxicityAnalysisResponse };
  }
  return {
    ok: false,
    error: {
      ok: false,
      httpStatus: response.status,
      available: typeof body.available === 'boolean' ? body.available : undefined,
      code: typeof body.code === 'string' ? body.code : `http_${response.status}`,
      message:
        typeof body.message === 'string'
          ? body.message
          : typeof body.error === 'string'
            ? body.error
            : `Request failed with HTTP ${response.status}`,
    },
  };
}

export async function analyzeSpeechToxicity(
  payload: {
    meetingCode: string;
    audioBase64: string;
    sampleRate?: number;
    languageHint?: 'en' | 'te';
    segmentId?: string;
    consentGranted?: boolean;
  },
  token: string,
  signal?: AbortSignal,
): Promise<
  | { ok: true; data: SpeechToxicityAnalysisResponse }
  | { ok: false; error: FaceDetectionErrorPayload }
> {
  const response = await fetch('/api/ai/speech-toxicity', {
    method: 'POST',
    cache: 'no-store',
    signal,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (response.ok && body.ok === true) {
    return { ok: true, data: body as unknown as SpeechToxicityAnalysisResponse };
  }
  return {
    ok: false,
    error: {
      ok: false,
      httpStatus: response.status,
      available: typeof body.available === 'boolean' ? body.available : undefined,
      code: typeof body.code === 'string' ? body.code : `http_${response.status}`,
      message:
        typeof body.message === 'string'
          ? body.message
          : typeof body.error === 'string'
            ? body.error
            : `Request failed with HTTP ${response.status}`,
    },
  };
}

// --- Phase 4.4 Continuous Moderation & Automatic Removal Types/API ---

export type SevereThreatPolicy = 'host_review' | 'final_warning' | 'immediate_remove';

export interface ModerationPolicyConfig {
  autoModerationEnabled: boolean;
  autoRemovalEnabled: boolean;
  violationThreshold: number;
  rollingWindowMinutes: number;
  minConfidenceForViolation: number;
  severeThreatScoreThreshold: number;
  severeThreatPolicy: SevereThreatPolicy;
}

export interface ModerationEventItem {
  eventId: string;
  meetingCode: string;
  userId: string;
  username: string;
  displayName: string;
  source: 'chat' | 'speech';
  categories: string[];
  categoryLabels: string[];
  severity: 'mild' | 'moderate' | 'severe';
  confidence: number;
  uncertainty: 'low' | 'moderate' | 'high';
  timestampMs: number;
  timestampIso: string;
  warningLevelAfter: 0 | 1 | 2 | 3;
  action:
    | 'none'
    | 'warning'
    | 'final_warning'
    | 'auto_removed'
    | 'threshold_reached_review'
    | 'host_exempt_review'
    | 'severe_host_review';
  isSevereEscalation: boolean;
  reason: string;
  hostReviewed: boolean;
  hostDismissed: boolean;
  appealRequested: boolean;
  appealNote: string | null;
  appealRequestedAt: string | null;
}

export interface ParticipantModerationSnapshot {
  meetingCode: string;
  userId: string;
  username: string;
  activeViolationCount: number;
  violationThreshold: number;
  rollingWindowMinutes: number;
  warningLevel: 0 | 1 | 2 | 3;
  finalWarningIssued: boolean;
  removed: boolean;
  removedAt: string | null;
  lastViolationAt: string | null;
  highestSeverity: 'none' | 'mild' | 'moderate' | 'severe';
  recentEvents: ModerationEventItem[];
}

export interface HostModerationSummary {
  meetingCode: string;
  policy: ModerationPolicyConfig;
  totalActiveViolations: number;
  totalWarnedParticipants: number;
  totalRemovedParticipants: number;
  pendingAppealsCount: number;
  pendingSevereReviewsCount: number;
  participants: Array<
    ParticipantModerationSnapshot & {
      displayName: string;
      role: 'host' | 'participant';
      rejoinAllowedByHost: boolean;
      reentryRequested?: boolean;
      reentryRequestedAt?: string | null;
      reentryNote?: string | null;
    }
  >;
  recentEvents: ModerationEventItem[];
}

export interface ParticipantRemovalStatus {
  meetingCode: string;
  meetingTitle: string;
  meetingStatus: 'scheduled' | 'active' | 'ended';
  removed: boolean;
  removedByAutoModeration: boolean;
  removalReason: string;
  removalSource?: 'chat' | 'speech' | null;
  activeViolationCount: number;
  violationThreshold: number;
  rollingWindowMinutes: number;
  removedAt: string | null;
  rejoinStatus: 'restricted' | 'reentry_requested' | 'approved' | 'rejected' | 'meeting_ended';
  reentryRequested: boolean;
  reentryRequestedAt: string | null;
  reentryNote: string | null;
}

export interface RejoinRequestRecord {
  requestId: string;
  meetingCode: string;
  meetingTitle: string;
  hostUsername: string;
  participantUsername: string;
  participantDisplayName: string;
  removalReason: string;
  removalSource?: 'chat' | 'speech' | null;
  violationCount: number;
  violationThreshold: number;
  rollingWindowMinutes: number;
  message: string | null;
  status: 'pending' | 'approved' | 'rejected';
  requestedAt: string;
  reviewedAt: string | null;
  reviewedByUsername: string | null;
}

export interface ModerationWarningPayload {
  meetingCode: string;
  eventId: string;
  source: 'chat' | 'speech';
  sourceLabel?: string;
  action: string;
  warningLevel: 0 | 1 | 2 | 3;
  isFinalWarning: boolean;
  isSevereEscalation: boolean;
  activeViolationCount: number;
  violationThreshold: number;
  rollingWindowMinutes: number;
  categories: string[];
  severity: 'mild' | 'moderate' | 'severe';
  confidence: number;
  uncertainty: 'low' | 'moderate' | 'high';
  message: string;
  disclaimer: string;
  timestamp: string;
}

export interface ModerationHostAlertPayload {
  meetingCode: string;
  type: string;
  targetUsername: string;
  targetDisplayName?: string;
  source: 'chat' | 'speech';
  sourceLabel?: string;
  categories: string[];
  severity: 'mild' | 'moderate' | 'severe';
  activeViolationCount?: number;
  violationThreshold?: number;
  eventId: string;
  message: string;
  appealNote?: string | null;
  timestamp: string;
}

export async function fetchMyModerationState(
  meetingCode: string,
  token: string,
  signal?: AbortSignal,
): Promise<{
  ok: boolean;
  meetingCode: string;
  enableToxicityDetection: boolean;
  enableChatToxicity?: boolean;
  enableSpokenToxicity?: boolean;
  policy: ModerationPolicyConfig;
  consentOptIn: boolean;
  state: ParticipantModerationSnapshot;
}> {
  return apiRequest(`/api/moderation/${encodeURIComponent(meetingCode)}/me`, { signal }, token);
}

export async function fetchHostModerationSummary(
  meetingCode: string,
  token: string,
  signal?: AbortSignal,
): Promise<{
  ok: boolean;
  enableToxicityDetection: boolean;
  enableChatToxicity?: boolean;
  enableSpokenToxicity?: boolean;
  summary: HostModerationSummary;
}> {
  return apiRequest(`/api/moderation/${encodeURIComponent(meetingCode)}/host`, { signal }, token);
}

export async function submitModerationAppealRequest(
  meetingCode: string,
  payload: { note?: string; eventId?: string },
  token: string,
): Promise<{ ok: boolean; event: ModerationEventItem }> {
  return apiRequest(
    `/api/moderation/${encodeURIComponent(meetingCode)}/appeal`,
    { method: 'POST', body: JSON.stringify(payload) },
    token,
  );
}

export async function hostDismissModerationViolations(
  meetingCode: string,
  payload: { username: string; eventId?: string },
  token: string,
): Promise<{ ok: boolean; updatedCount: number; state: ParticipantModerationSnapshot; summary: HostModerationSummary }> {
  return apiRequest(
    `/api/moderation/${encodeURIComponent(meetingCode)}/host/dismiss`,
    { method: 'POST', body: JSON.stringify(payload) },
    token,
  );
}

export async function hostAllowParticipantRejoin(
  meetingCode: string,
  payload: { username: string },
  token: string,
): Promise<{ ok: boolean; allowedUsername: string; summary: HostModerationSummary }> {
  return apiRequest(
    `/api/moderation/${encodeURIComponent(meetingCode)}/host/allow-rejoin`,
    { method: 'POST', body: JSON.stringify(payload) },
    token,
  );
}

export async function updateMeetingModerationSettings(
  meetingCode: string,
  settings: Partial<MeetingSettings>,
  token: string,
): Promise<{ meeting: MeetingRecord }> {
  return apiRequest(
    `/api/meetings/${encodeURIComponent(meetingCode)}/settings`,
    { method: 'PATCH', body: JSON.stringify({ settings }) },
    token,
  );
}

export async function fetchRemovalStatus(
  meetingCode: string,
  token: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; removalStatus: ParticipantRemovalStatus }> {
  return apiRequest(
    `/api/moderation/${encodeURIComponent(meetingCode)}/removal-status`,
    { method: 'GET', signal },
    token,
  );
}

export async function requestMeetingReentry(
  meetingCode: string,
  note: string,
  token: string,
): Promise<{
  ok: boolean;
  alreadyPending: boolean;
  request?: RejoinRequestRecord;
  removalStatus: ParticipantRemovalStatus;
}> {
  return apiRequest(
    `/api/moderation/${encodeURIComponent(meetingCode)}/request-reentry`,
    { method: 'POST', body: JSON.stringify({ note }) },
    token,
  );
}

export async function fetchHostRejoinRequests(
  token: string,
  status: 'pending' | 'approved' | 'rejected' | 'all' = 'pending',
  signal?: AbortSignal,
): Promise<{ ok: boolean; requests: RejoinRequestRecord[] }> {
  return apiRequest(
    `/api/moderation/host/rejoin-requests?status=${encodeURIComponent(status)}`,
    { method: 'GET', signal },
    token,
  );
}

export async function fetchMeetingRejoinRequests(
  meetingCode: string,
  token: string,
  status: 'pending' | 'approved' | 'rejected' | 'all' = 'pending',
  signal?: AbortSignal,
): Promise<{ ok: boolean; meetingCode: string; requests: RejoinRequestRecord[] }> {
  return apiRequest(
    `/api/moderation/${encodeURIComponent(meetingCode)}/host/rejoin-requests?status=${encodeURIComponent(status)}`,
    { method: 'GET', signal },
    token,
  );
}

export async function approveHostRejoinRequest(
  requestId: string,
  token: string,
): Promise<{ ok: boolean; request: RejoinRequestRecord; summary: HostModerationSummary }> {
  return apiRequest(
    `/api/moderation/host/rejoin-requests/${encodeURIComponent(requestId)}/approve`,
    { method: 'POST' },
    token,
  );
}

export async function rejectHostRejoinRequest(
  requestId: string,
  token: string,
): Promise<{ ok: boolean; request: RejoinRequestRecord; summary: HostModerationSummary }> {
  return apiRequest(
    `/api/moderation/host/rejoin-requests/${encodeURIComponent(requestId)}/reject`,
    { method: 'POST' },
    token,
  );
}

// --- Phase 5 AI Meeting Summary & Transcription Types/APIs ---

export interface TranscriptSegmentRecord {
  segmentId: string;
  speakerUsername: string;
  speakerDisplayName: string;
  text: string;
  language: string | null;
  confidence: number;
  durationSeconds: number;
  timestampIso: string;
}

export interface MeetingActionItem {
  id: string;
  description: string;
  assignedTo: string | null;
  dueDate: string | null;
  status: 'pending' | 'completed';
  meetingCode: string;
  createdAt: string;
  updatedAt: string;
}

export type SummaryGenerationStatus = 'idle' | 'generating' | 'ready' | 'failed' | 'unavailable';
export type SummaryMode = 'none' | 'ai_gemini' | 'extractive_fallback';

export interface MeetingSummaryListItem {
  meetingCode: string;
  meetingTitle: string;
  meetingStatus: 'scheduled' | 'active' | 'ended';
  hostUsername: string;
  viewerRole: 'host' | 'participant';
  enableMeetingTranscription: boolean;
  retainMeetingTranscript: boolean;
  status: SummaryGenerationStatus;
  summaryMode: SummaryMode;
  modelName: string | null;
  overviewPreview: string;
  actionItemCount: number;
  completedActionItemCount: number;
  transcriptSegmentCount: number;
  generatedAt: string | null;
  endedAt: string | null;
  createdAt: string;
}

export interface MeetingSummaryRecord {
  meetingId?: string;
  meetingCode: string;
  meetingTitle: string;
  meetingStatus: 'scheduled' | 'active' | 'ended';
  hostUsername: string;
  viewerRole: 'host' | 'participant';
  enableMeetingTranscription: boolean;
  retainMeetingTranscript: boolean;
  transcriptionEnabledEver: boolean;
  status: SummaryGenerationStatus;
  summaryMode: SummaryMode;
  modelName: string | null;
  aiFallbackReason: string | null;
  overview: string;
  topicsDiscussed: string[];
  importantPoints: string[];
  decisionsMade: string[];
  actionItems: MeetingActionItem[];
  unresolvedQuestions: string[];
  conclusion: string;
  transcriptSegments: TranscriptSegmentRecord[];
  transcriptSegmentCount: number;
  transcriptLengthChars?: number;
  lastTrigger?: 'manual_api' | 'meeting_end' | null;
  transcriptRetentionNote: string | null;
  errorMessage: string | null;
  generatedAt: string | null;
  generatedBy: string | null;
  lastTranscriptAt: string | null;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
  aiProviderConfigured: boolean;
  configuredModel: string;
}

export interface TranscribeSegmentResponse {
  ok: boolean;
  available?: boolean;
  duplicate?: boolean;
  recorded: boolean;
  retainTranscript?: boolean;
  transcriptSegmentCount?: number;
  transcription?: SpeechTranscriptionMeta;
  segment: TranscriptSegmentRecord | null;
}

export async function fetchSummaries(
  token: string,
  query = '',
  signal?: AbortSignal,
): Promise<{
  ok: boolean;
  aiProviderConfigured: boolean;
  configuredModel: string;
  summaries: MeetingSummaryListItem[];
}> {
  const qs = query.trim() ? `?q=${encodeURIComponent(query.trim())}` : '';
  return apiRequest(`/api/summaries${qs}`, { method: 'GET', signal }, token);
}

export async function fetchMeetingSummary(
  meetingCode: string,
  token: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; summary: MeetingSummaryRecord }> {
  return apiRequest(
    `/api/summaries/${encodeURIComponent(meetingCode.trim().toLowerCase())}`,
    { method: 'GET', signal },
    token,
  );
}

export async function transcribeMeetingSegment(
  meetingCode: string,
  payload: {
    audioBase64: string;
    sampleRate?: number;
    languageHint?: 'en' | 'te';
    segmentId?: string;
    consentGranted: boolean;
  },
  token: string,
  signal?: AbortSignal,
): Promise<
  | { ok: true; data: TranscribeSegmentResponse }
  | { ok: false; error: FaceDetectionErrorPayload }
> {
  const response = await fetch(
    `/api/summaries/${encodeURIComponent(meetingCode.trim().toLowerCase())}/segments`,
    {
      method: 'POST',
      cache: 'no-store',
      signal,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    },
  );
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (response.ok && body.ok === true) {
    return { ok: true, data: body as unknown as TranscribeSegmentResponse };
  }
  return {
    ok: false,
    error: {
      ok: false,
      httpStatus: response.status,
      available: typeof body.available === 'boolean' ? body.available : undefined,
      code: typeof body.code === 'string' ? body.code : `http_${response.status}`,
      message:
        typeof body.message === 'string'
          ? body.message
          : typeof body.error === 'string'
            ? body.error
            : `Request failed with HTTP ${response.status}`,
    },
  };
}

export class SummaryApiError extends Error {
  code: string;
  httpStatus: number;
  summary?: MeetingSummaryRecord;

  constructor(
    message: string,
    opts: { code: string; httpStatus: number; summary?: MeetingSummaryRecord },
  ) {
    super(message);
    this.name = 'SummaryApiError';
    this.code = opts.code;
    this.httpStatus = opts.httpStatus;
    this.summary = opts.summary;
  }
}

export async function generateMeetingSummary(
  meetingCode: string,
  token: string,
  timeoutMs = 60_000,
): Promise<{ ok: boolean; summary: MeetingSummaryRecord }> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(
      `/api/summaries/${encodeURIComponent(meetingCode.trim().toLowerCase())}/generate`,
      {
        method: 'POST',
        cache: 'no-store',
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
        },
      },
    );
    const body = (await response.json().catch(() => ({}))) as {
      ok?: boolean;
      code?: string;
      error?: string;
      message?: string;
      summary?: MeetingSummaryRecord;
    };
    if (!response.ok || body.ok === false) {
      throw new SummaryApiError(
        body.message || body.error || `Summary generation failed (HTTP ${response.status}).`,
        {
          code: body.code || `http_${response.status}`,
          httpStatus: response.status,
          summary: body.summary,
        },
      );
    }
    if (!body.summary) {
      throw new SummaryApiError('Server returned an empty summary payload.', {
        code: 'empty_summary_response',
        httpStatus: response.status,
      });
    }
    return { ok: true, summary: body.summary };
  } catch (err) {
    if (err instanceof SummaryApiError) throw err;
    if (err instanceof Error && err.name === 'AbortError') {
      throw new SummaryApiError(
        'Summary generation timed out. Please retry in a moment.',
        { code: 'client_timeout', httpStatus: 504 },
      );
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
  }
}

export async function createSummaryActionItem(
  meetingCode: string,
  payload: { description: string; assignedTo?: string | null; dueDate?: string | null },
  token: string,
): Promise<{ ok: boolean; summary: MeetingSummaryRecord }> {
  return apiRequest(
    `/api/summaries/${encodeURIComponent(meetingCode.trim().toLowerCase())}/action-items`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    token,
  );
}

export async function updateSummaryActionItem(
  meetingCode: string,
  itemId: string,
  status: 'pending' | 'completed',
  token: string,
): Promise<{ ok: boolean; summary: MeetingSummaryRecord }> {
  return apiRequest(
    `/api/summaries/${encodeURIComponent(meetingCode.trim().toLowerCase())}/action-items/${encodeURIComponent(itemId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    },
    token,
  );
}

export async function editSummaryActionItem(
  meetingCode: string,
  itemId: string,
  payload: {
    status?: 'pending' | 'completed';
    description?: string;
    assignedTo?: string | null;
    dueDate?: string | null;
  },
  token: string,
): Promise<{ ok: boolean; summary: MeetingSummaryRecord }> {
  return apiRequest(
    `/api/summaries/${encodeURIComponent(meetingCode.trim().toLowerCase())}/action-items/${encodeURIComponent(itemId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    },
    token,
  );
}

export async function deleteSummaryActionItem(
  meetingCode: string,
  itemId: string,
  token: string,
): Promise<{ ok: boolean; summary: MeetingSummaryRecord }> {
  return apiRequest(
    `/api/summaries/${encodeURIComponent(meetingCode.trim().toLowerCase())}/action-items/${encodeURIComponent(itemId)}`,
    { method: 'DELETE' },
    token,
  );
}

export async function purgeMeetingTranscript(
  meetingCode: string,
  token: string,
): Promise<{ ok: boolean; summary: MeetingSummaryRecord }> {
  return apiRequest(
    `/api/summaries/${encodeURIComponent(meetingCode.trim().toLowerCase())}/transcript`,
    { method: 'DELETE' },
    token,
  );
}

export async function deleteMeetingSummary(
  meetingCode: string,
  token: string,
): Promise<{ ok: boolean; deleted: boolean; meetingCode: string }> {
  return apiRequest(
    `/api/summaries/${encodeURIComponent(meetingCode.trim().toLowerCase())}`,
    { method: 'DELETE' },
    token,
  );
}

// Phase 6: Bulk Invitations, CSV/XLSX Import & Team Management APIs
import type {
  BulkInviteCommitOutcome,
  BulkInviteCommitSummary,
  BulkInviteFormat,
  BulkNormalizedRowInput,
  BulkValidationResponse,
  InvitationCapabilities,
  ParsedSheetResult,
  TeamRecord,
} from '../../shared/invitationTypes';

export type {
  BulkInviteCommitOutcome,
  BulkInviteCommitSummary,
  BulkInviteFormat,
  BulkNormalizedRowInput,
  BulkValidationResponse,
  InvitationCapabilities,
  ParsedSheetResult,
  TeamRecord,
};

export async function fetchInvitationCapabilities(token: string): Promise<InvitationCapabilities> {
  return apiRequest<InvitationCapabilities>('/api/meetings/invitations/capabilities', { method: 'GET' }, token);
}

export async function downloadInvitationTemplate(
  format: BulkInviteFormat,
  token: string,
): Promise<void> {
  const response = await fetch(`/api/meetings/invitations/template?format=${encodeURIComponent(format)}`, {
    method: 'GET',
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });
  if (!response.ok) {
    throw new Error(`Failed to download ${format.toUpperCase()} template (HTTP ${response.status})`);
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `synora-bulk-invite-template.${format}`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function parseDraftBulkInviteSpreadsheet(
  payload: { fileName: string; mimeType?: string; base64Content: string },
  token: string,
): Promise<ParsedSheetResult & { capabilities: InvitationCapabilities }> {
  return apiRequest(
    '/api/meetings/invitations/parse',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    token,
  );
}

export async function validateDraftBulkInviteRows(
  rows: BulkNormalizedRowInput[],
  existingUsernames: string[],
  token: string,
): Promise<BulkValidationResponse> {
  return apiRequest(
    '/api/meetings/invitations/validate',
    {
      method: 'POST',
      body: JSON.stringify({ rows, existingUsernames }),
    },
    token,
  );
}

export async function parseBulkInviteSpreadsheet(
  meetingCode: string,
  payload: { fileName: string; mimeType?: string; base64Content: string },
  token: string,
): Promise<ParsedSheetResult & { capabilities: InvitationCapabilities }> {
  return apiRequest(
    `/api/meetings/${encodeURIComponent(meetingCode.trim().toLowerCase())}/invitations/parse`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    token,
  );
}

export async function validateBulkInviteRows(
  meetingCode: string,
  rows: BulkNormalizedRowInput[],
  token: string,
): Promise<BulkValidationResponse> {
  return apiRequest(
    `/api/meetings/${encodeURIComponent(meetingCode.trim().toLowerCase())}/invitations/validate`,
    {
      method: 'POST',
      body: JSON.stringify({ rows }),
    },
    token,
  );
}

export async function sendBulkMeetingInvitations(
  meetingCode: string,
  payload: {
    entries?: Array<{ username?: string; email?: string }>;
    usernames?: string[];
    teamId?: string;
    expiresInHours?: number;
  },
  token: string,
): Promise<{
  outcomes: BulkInviteCommitOutcome[];
  summary: BulkInviteCommitSummary;
  capabilities: InvitationCapabilities;
  meeting: MeetingRecord;
}> {
  return apiRequest(
    `/api/meetings/${encodeURIComponent(meetingCode.trim().toLowerCase())}/invitations/bulk`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    token,
  );
}

export async function inviteTeamToMeeting(
  meetingCode: string,
  teamId: string,
  token: string,
  expiresInHours?: number,
): Promise<{
  outcomes: BulkInviteCommitOutcome[];
  summary: BulkInviteCommitSummary;
  capabilities: InvitationCapabilities;
  team: { id: string; name: string; department: string; memberCount: number };
  meeting: MeetingRecord;
}> {
  return apiRequest(
    `/api/meetings/${encodeURIComponent(meetingCode.trim().toLowerCase())}/invitations/team`,
    {
      method: 'POST',
      body: JSON.stringify({ teamId, ...(expiresInHours ? { expiresInHours } : {}) }),
    },
    token,
  );
}

export async function resendMeetingInvitation(
  meetingCode: string,
  username: string,
  token: string,
): Promise<{ meeting: MeetingRecord; resentTo: string; emailDeliveryConfigured: boolean }> {
  return apiRequest(
    `/api/meetings/${encodeURIComponent(meetingCode.trim().toLowerCase())}/invitations/${encodeURIComponent(username)}/resend`,
    { method: 'POST' },
    token,
  );
}

export async function removePendingMeetingInvitation(
  meetingCode: string,
  username: string,
  token: string,
): Promise<{ meeting: MeetingRecord; removed: boolean }> {
  return apiRequest(
    `/api/meetings/${encodeURIComponent(meetingCode.trim().toLowerCase())}/invitations/${encodeURIComponent(username)}?remove=true`,
    { method: 'DELETE' },
    token,
  );
}

export async function declineMeetingInvitation(
  meetingCode: string,
  username: string,
  token: string,
): Promise<{ meeting: MeetingRecord }> {
  return apiRequest(
    `/api/meetings/${encodeURIComponent(meetingCode.trim().toLowerCase())}/invitations/${encodeURIComponent(username)}/decline`,
    { method: 'POST' },
    token,
  );
}

export async function fetchTeams(token: string): Promise<{ teams: TeamRecord[] }> {
  return apiRequest<{ teams: TeamRecord[] }>('/api/teams', { method: 'GET' }, token);
}

export async function createTeam(
  payload: {
    name: string;
    department?: string;
    description?: string;
    memberUsernames?: string[];
  },
  token: string,
): Promise<{ team: TeamRecord; skippedMembers: Array<{ username: string; reason: string }> }> {
  return apiRequest('/api/teams', { method: 'POST', body: JSON.stringify(payload) }, token);
}

export async function updateTeam(
  teamId: string,
  payload: { name?: string; department?: string; description?: string },
  token: string,
): Promise<{ team: TeamRecord }> {
  return apiRequest(`/api/teams/${encodeURIComponent(teamId)}`, { method: 'PATCH', body: JSON.stringify(payload) }, token);
}

export async function deleteTeam(
  teamId: string,
  token: string,
): Promise<{ deleted: boolean; id: string }> {
  return apiRequest(`/api/teams/${encodeURIComponent(teamId)}`, { method: 'DELETE' }, token);
}

export async function addTeamMember(
  teamId: string,
  payload: { identifier: string; role?: 'admin' | 'member' },
  token: string,
): Promise<{
  team: TeamRecord;
  added: Array<{ username: string; displayName: string; role: 'admin' | 'member' }>;
  skipped: Array<{ input: string; reason: string }>;
}> {
  return apiRequest(
    `/api/teams/${encodeURIComponent(teamId)}/members`,
    { method: 'POST', body: JSON.stringify(payload) },
    token,
  );
}

export async function removeTeamMember(
  teamId: string,
  username: string,
  token: string,
): Promise<{ team: TeamRecord }> {
  return apiRequest(
    `/api/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(username)}`,
    { method: 'DELETE' },
    token,
  );
}

// Phase 8: Attendance Tracking & Meeting Analytics APIs
import type {
  AttendanceOverviewItem,
  AttendanceReportResponse,
  AttendanceStatus,
  AttendanceTimelineEvent,
  ParticipantAttendanceRecord,
  ParticipationEventKind,
} from '../../shared/attendanceTypes';

export type {
  AttendanceOverviewItem,
  AttendanceReportResponse,
  AttendanceStatus,
  AttendanceTimelineEvent,
  ParticipantAttendanceRecord,
  ParticipationEventKind,
};

export async function fetchAttendanceOverview(
  token: string,
  query = '',
  signal?: AbortSignal,
): Promise<{ ok: boolean; meetings: AttendanceOverviewItem[] }> {
  const qs = query.trim() ? `?q=${encodeURIComponent(query.trim())}` : '';
  return apiRequest(`/api/attendance${qs}`, { method: 'GET', signal }, token);
}

export async function fetchMeetingAttendanceReport(
  meetingCode: string,
  token: string,
  signal?: AbortSignal,
): Promise<AttendanceReportResponse> {
  return apiRequest<AttendanceReportResponse>(
    `/api/attendance/${encodeURIComponent(meetingCode.trim().toLowerCase())}`,
    { method: 'GET', signal },
    token,
  );
}

export async function downloadMeetingAttendanceCsv(
  meetingCode: string,
  token: string,
): Promise<void> {
  const cleanCode = meetingCode.trim().toLowerCase();
  const response = await fetch(`/api/attendance/${encodeURIComponent(cleanCode)}/export.csv`, {
    method: 'GET',
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { message?: string; error?: string };
    throw new Error(body.message || body.error || `CSV export failed (HTTP ${response.status}).`);
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `synora-attendance-${cleanCode}.csv`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Phase 10: Live Polls, Q&A & Voting System APIs
import type {
  CreatePollInput,
  MeetingPollQaReport,
  MeetingPollQaStateResponse,
  PollOptionView,
  PollResultsVisibility,
  PollStatus,
  PollView,
  QuestionStatus,
  QuestionView,
} from '../../shared/pollQaTypes';

export type {
  CreatePollInput,
  MeetingPollQaReport,
  MeetingPollQaStateResponse,
  PollOptionView,
  PollResultsVisibility,
  PollStatus,
  PollView,
  QuestionStatus,
  QuestionView,
};

export async function fetchPollQaState(
  meetingCode: string,
  token: string,
  signal?: AbortSignal,
): Promise<MeetingPollQaStateResponse> {
  return apiRequest<MeetingPollQaStateResponse>(
    `/api/polls-qa/${encodeURIComponent(meetingCode.trim().toLowerCase())}/state`,
    { method: 'GET', signal },
    token,
  );
}

export async function createMeetingPoll(
  meetingCode: string,
  input: CreatePollInput,
  token: string,
): Promise<{ ok: true; poll: PollView }> {
  return apiRequest<{ ok: true; poll: PollView }>(
    `/api/polls-qa/${encodeURIComponent(meetingCode.trim().toLowerCase())}/polls`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
    token,
  );
}

export async function startMeetingPoll(
  meetingCode: string,
  pollId: string,
  token: string,
): Promise<{ ok: true; poll: PollView }> {
  return apiRequest<{ ok: true; poll: PollView }>(
    `/api/polls-qa/${encodeURIComponent(meetingCode.trim().toLowerCase())}/polls/${encodeURIComponent(pollId)}/start`,
    { method: 'POST' },
    token,
  );
}

export async function pauseMeetingPoll(
  meetingCode: string,
  pollId: string,
  token: string,
): Promise<{ ok: true; poll: PollView }> {
  return apiRequest<{ ok: true; poll: PollView }>(
    `/api/polls-qa/${encodeURIComponent(meetingCode.trim().toLowerCase())}/polls/${encodeURIComponent(pollId)}/pause`,
    { method: 'POST' },
    token,
  );
}

export async function closeMeetingPoll(
  meetingCode: string,
  pollId: string,
  token: string,
): Promise<{ ok: true; poll: PollView }> {
  return apiRequest<{ ok: true; poll: PollView }>(
    `/api/polls-qa/${encodeURIComponent(meetingCode.trim().toLowerCase())}/polls/${encodeURIComponent(pollId)}/close`,
    { method: 'POST' },
    token,
  );
}

export async function reopenMeetingPoll(
  meetingCode: string,
  pollId: string,
  token: string,
): Promise<{ ok: true; poll: PollView }> {
  return apiRequest<{ ok: true; poll: PollView }>(
    `/api/polls-qa/${encodeURIComponent(meetingCode.trim().toLowerCase())}/polls/${encodeURIComponent(pollId)}/reopen`,
    { method: 'POST' },
    token,
  );
}

export async function deleteDraftPoll(
  meetingCode: string,
  pollId: string,
  token: string,
): Promise<{ ok: true; deleted: boolean; pollId: string }> {
  return apiRequest<{ ok: true; deleted: boolean; pollId: string }>(
    `/api/polls-qa/${encodeURIComponent(meetingCode.trim().toLowerCase())}/polls/${encodeURIComponent(pollId)}`,
    { method: 'DELETE' },
    token,
  );
}

export async function submitPollVote(
  meetingCode: string,
  pollId: string,
  optionIds: string[],
  token: string,
): Promise<{ ok: true; poll: PollView; isUpdate: boolean }> {
  return apiRequest<{ ok: true; poll: PollView; isUpdate: boolean }>(
    `/api/polls-qa/${encodeURIComponent(meetingCode.trim().toLowerCase())}/polls/${encodeURIComponent(pollId)}/vote`,
    {
      method: 'POST',
      body: JSON.stringify({ optionIds }),
    },
    token,
  );
}

export async function submitQaQuestion(
  meetingCode: string,
  payload: { text: string; isAnonymous?: boolean },
  token: string,
): Promise<{ ok: true; question: QuestionView }> {
  return apiRequest<{ ok: true; question: QuestionView }>(
    `/api/polls-qa/${encodeURIComponent(meetingCode.trim().toLowerCase())}/questions`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    token,
  );
}

export async function editQaQuestion(
  meetingCode: string,
  questionId: string,
  text: string,
  token: string,
): Promise<{ ok: true; question: QuestionView }> {
  return apiRequest<{ ok: true; question: QuestionView }>(
    `/api/polls-qa/${encodeURIComponent(meetingCode.trim().toLowerCase())}/questions/${encodeURIComponent(questionId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify({ text }),
    },
    token,
  );
}

export async function deleteQaQuestion(
  meetingCode: string,
  questionId: string,
  token: string,
): Promise<{ ok: true; deleted: boolean; questionId: string }> {
  return apiRequest<{ ok: true; deleted: boolean; questionId: string }>(
    `/api/polls-qa/${encodeURIComponent(meetingCode.trim().toLowerCase())}/questions/${encodeURIComponent(questionId)}`,
    { method: 'DELETE' },
    token,
  );
}

export async function moderateQaQuestion(
  meetingCode: string,
  questionId: string,
  payload: {
    action: 'approve' | 'reject' | 'pin' | 'unpin' | 'answer';
    answerText?: string;
    moderationNote?: string;
  },
  token: string,
): Promise<{ ok: true; question: QuestionView }> {
  return apiRequest<{ ok: true; question: QuestionView }>(
    `/api/polls-qa/${encodeURIComponent(meetingCode.trim().toLowerCase())}/questions/${encodeURIComponent(questionId)}/moderate`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    token,
  );
}

export async function toggleQuestionUpvote(
  meetingCode: string,
  questionId: string,
  token: string,
): Promise<{ ok: true; question: QuestionView }> {
  return apiRequest<{ ok: true; question: QuestionView }>(
    `/api/polls-qa/${encodeURIComponent(meetingCode.trim().toLowerCase())}/questions/${encodeURIComponent(questionId)}/upvote`,
    { method: 'POST' },
    token,
  );
}

export async function updateQaSettings(
  meetingCode: string,
  payload: { qaModerationRequired?: boolean; anonymousQaEnabled?: boolean },
  token: string,
): Promise<{ ok: true; meetingCode: string; qaModerationRequired: boolean; anonymousQaEnabled: boolean }> {
  return apiRequest(
    `/api/polls-qa/${encodeURIComponent(meetingCode.trim().toLowerCase())}/qa-settings`,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    },
    token,
  );
}

export async function fetchMeetingPollQaReport(
  meetingCode: string,
  token: string,
  signal?: AbortSignal,
): Promise<{ ok: true; report: MeetingPollQaReport }> {
  return apiRequest<{ ok: true; report: MeetingPollQaReport }>(
    `/api/polls-qa/${encodeURIComponent(meetingCode.trim().toLowerCase())}/report`,
    { method: 'GET', signal },
    token,
  );
}

