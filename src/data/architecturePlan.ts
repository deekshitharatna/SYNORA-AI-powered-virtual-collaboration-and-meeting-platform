export interface ResearchContribution {
  index: string;
  title: string;
  summary: string;
  technologies: string;
  reportMapping: string;
}

export interface CollectionSpec {
  name: string;
  purpose: string;
  indexes: string[];
  fields: Array<{ name: string; type: string; notes: string }>;
}

export interface EndpointSpec {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  phase: string;
  purpose: string;
  auth: string;
}

export const RESEARCH_CONTRIBUTIONS: ResearchContribution[] = [
  {
    index: '01',
    title: 'Real-Time Focus Detection (CV & Deep Learning)',
    summary:
      'Estimates participant attention from sampled webcam frames using facial landmarks, eye gaze ratios, and 3D head pose orientation (yaw, pitch, roll) without equating estimated focus with comprehension.',
    technologies: 'Python · OpenCV · MediaPipe · TensorFlow',
    reportMapping: 'Algorithm Steps 3–5 & 8',
  },
  {
    index: '02',
    title: 'Username-Based Invitation System',
    summary:
      'Enforces access control by validating authenticated usernames against meeting invitee rosters before granting WebRTC room tokens and Socket.IO signaling access.',
    technologies: 'Node.js · Express.js · MongoDB · Socket.IO',
    reportMapping: 'Algorithm Step 1 & Objective 5',
  },
  {
    index: '03',
    title: 'NLP-Based Toxicity Detection (Voice & Chat)',
    summary:
      'Evaluates chat messages and transcribed spoken segments through transformer-based NLP models to assign toxicity scores, classify severity, and trigger host moderation workflows.',
    technologies: 'Python · Hugging Face Transformers · Socket.IO',
    reportMapping: 'Algorithm Steps 6–7',
  },
];

export const FOLDER_TREE = `synora/
├── server.ts                         # Express HTTP + Socket.IO + Vite middleware server (port 3000)
├── server/
│   ├── config/
│   │   └── db.ts                     # MongoDB Mongoose connection & status telemetry
│   ├── models/
│   │   ├── User.ts                   # users collection schema
│   │   ├── Meeting.ts                # meetings collection + invitedParticipants roster
│   │   ├── AttentionLog.ts           # attention_logs time-series schema
│   │   └── ToxicityEvent.ts          # toxicity_events moderation schema
│   ├── routes/
│   │   └── health.ts                 # Phase 1 /api/health & /api/system/ping endpoints
│   └── socket/
│       └── index.ts                  # Socket.IO server & real-time handshake
├── ai-service/                       # Python AI Microservice (port 8001)
│   ├── app.py                        # Python HTTP service entrypoint
│   ├── attention_estimator.py        # OpenCV + MediaPipe + TensorFlow contract
│   ├── toxicity_detector.py          # Hugging Face Transformers contract
│   └── requirements.txt              # Python ML/CV dependencies
└── src/
    ├── main.tsx                      # React.js entrypoint
    ├── App.tsx                       # SYNORA SaaS workspace shell
    ├── index.css                     # Tailwind CSS v4 + #F0F9FF / #0284C7 / #0F172A tokens
    ├── services/
    │   └── apiClient.ts              # Fetch + Socket.IO client connector
    └── components/
        ├── Sidebar.tsx               # Primary workspace navigation
        ├── TopBar.tsx                # 3-zone header bar
        └── ConnectionDiagnostics.tsx # Live backend, Socket.IO, MongoDB & AI verification`;

export const MONGODB_COLLECTIONS: CollectionSpec[] = [
  {
    name: 'users',
    purpose: 'Stores registered user identities, unique usernames for meeting invitations, password hashes, and privacy opt-in flags.',
    indexes: ['username (unique)', 'email (unique)'],
    fields: [
      { name: 'username', type: 'String', notes: 'Lowercase unique handle (3–32 chars) used for meeting invites' },
      { name: 'displayName', type: 'String', notes: 'Visible participant name inside conferencing tiles' },
      { name: 'email', type: 'String', notes: 'Unique account email address' },
      { name: 'passwordHash', type: 'String', notes: 'Server-side scrypt/bcrypt hash (never exposed to client)' },
      { name: 'privacyConsent', type: 'Object', notes: 'attentionAnalyticsOptIn, voiceModerationOptIn booleans' },
    ],
  },
  {
    name: 'meetings',
    purpose: 'Stores meeting metadata, host ownership, strict username-based invitation roster, and AI moderation thresholds.',
    indexes: ['meetingCode (unique)', 'hostId', 'status'],
    fields: [
      { name: 'meetingCode', type: 'String', notes: 'Unique session identifier (e.g., syn-482-910)' },
      { name: 'hostId / hostUsername', type: 'ObjectId / String', notes: 'Authoritative meeting creator and moderator' },
      { name: 'accessPolicy', type: 'String', notes: 'Locked to username_invite_only for access security' },
      { name: 'invitedParticipants', type: 'Array<Subdoc>', notes: 'username, inviteStatus (pending/accepted/declined/revoked), joinedAt' },
      { name: 'settings', type: 'Object', notes: 'enableAttentionAnalytics, enableToxicityDetection, attentionAlertThreshold' },
    ],
  },
  {
    name: 'attention_logs',
    purpose: 'Persists privacy-preserving 3D attention telemetry from sampled frames without storing raw webcam images.',
    indexes: ['{ meetingId: 1, participantUsername: 1, timestamp: -1 }'],
    fields: [
      { name: 'meetingId', type: 'ObjectId', notes: 'Reference to meetings collection' },
      { name: 'participantUsername', type: 'String', notes: 'Participant handle' },
      { name: 'faceDetected', type: 'Boolean', notes: 'Guards against unreliable estimates when face visibility is insufficient' },
      { name: 'headPose', type: 'Object', notes: '3D Euler orientation: yaw, pitch, roll' },
      { name: 'eyeGaze', type: 'Object', notes: 'horizontalRatio, verticalRatio, blinkRate' },
      { name: 'focusScore / focusState', type: 'Number / Enum', notes: '0.0–1.0 score + focused | distracted | away | insufficient_visibility' },
    ],
  },
  {
    name: 'toxicity_events',
    purpose: 'Records flagged chat messages and voice transcripts scored by Hugging Face Transformers alongside host actions.',
    indexes: ['{ meetingId: 1, detectedAt: -1 }'],
    fields: [
      { name: 'meetingId', type: 'ObjectId', notes: 'Reference to meetings collection' },
      { name: 'participantUsername', type: 'String', notes: 'Author of message or spoken segment' },
      { name: 'channel', type: 'Enum', notes: 'chat | voice_transcript' },
      { name: 'toxicityScore / severity', type: 'Number / Enum', notes: '0.0–1.0 probability + safe | mild | moderate | severe' },
      { name: 'moderationAction', type: 'Enum', notes: 'none | flagged_for_host | warning_issued | participant_muted' },
    ],
  },
];

export const API_ENDPOINT_PLAN: EndpointSpec[] = [
  { method: 'GET', path: '/api/health', phase: 'Phase 1 (Active)', purpose: 'Reports Node.js, Express, Socket.IO, MongoDB, and Python AI service status', auth: 'Public' },
  { method: 'POST', path: '/api/system/ping', phase: 'Phase 1 (Active)', purpose: 'Verifies bidirectional JSON request/response latency with React client', auth: 'Public' },
  { method: 'POST', path: '/api/auth/register', phase: 'Phase 2 (Active)', purpose: 'Registers user account with unique lowercase username and scrypt password hash', auth: 'Public' },
  { method: 'GET', path: '/api/auth/check-username', phase: 'Phase 2 (Active)', purpose: 'Checks MongoDB username availability and format rules', auth: 'Public' },
  { method: 'POST', path: '/api/auth/login', phase: 'Phase 2 (Active)', purpose: 'Authenticates user and issues MongoDB-backed Bearer session token', auth: 'Public' },
  { method: 'POST', path: '/api/auth/logout', phase: 'Phase 2 (Active)', purpose: 'Revokes active session in MongoDB', auth: 'Authenticated' },
  { method: 'GET', path: '/api/auth/me', phase: 'Phase 2 (Active)', purpose: 'Returns currently authenticated user profile', auth: 'Authenticated' },
  { method: 'GET', path: '/api/users/search?username=', phase: 'Phase 2 (Active)', purpose: 'Looks up valid usernames for meeting invitation autocomplete', auth: 'Authenticated' },
  { method: 'GET', path: '/api/meetings', phase: 'Phase 2 (Active)', purpose: 'Lists hosted and invited meetings for the authenticated user', auth: 'Authenticated' },
  { method: 'POST', path: '/api/meetings', phase: 'Phase 2 (Active)', purpose: 'Creates meeting room with unique code, settings, and initial invitedUsernames', auth: 'Authenticated' },
  { method: 'PATCH', path: '/api/meetings/:code/settings', phase: 'Phase 2 (Active)', purpose: 'Updates meeting title, status, or AI moderation settings', auth: 'Host Only' },
  { method: 'POST', path: '/api/meetings/:code/invitations', phase: 'Phase 2 (Active)', purpose: 'Invites registered user by username (host only)', auth: 'Host Only' },
  { method: 'DELETE', path: '/api/meetings/:code/invitations/:username', phase: 'Phase 2 (Active)', purpose: 'Revokes username invitation (host only)', auth: 'Host Only' },
  { method: 'POST', path: '/api/meetings/:code/join', phase: 'Phase 2 (Active)', purpose: 'Verifies username against host/invitedParticipants roster before lobby entry', auth: 'Invited User' },
  { method: 'POST', path: '/api/ai/attention', phase: 'Phase 3', purpose: 'Forwards consented frame sample to Python CV service and logs AttentionLog', auth: 'Participant' },
  { method: 'POST', path: '/api/ai/toxicity', phase: 'Phase 3', purpose: 'Scores chat or voice transcript via Python Hugging Face NLP service', auth: 'Participant' },
  { method: 'GET', path: '/api/meetings/:code/report', phase: 'Phase 4', purpose: 'Aggregates attention trends, engagement insights, and moderation summary', auth: 'Host Only' },
];
