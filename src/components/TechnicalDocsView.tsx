import { useState } from 'react';
import {
  Activity,
  ArrowLeft,
  CheckCircle2,
  Cpu,
  Database,
  FolderTree,
  Layers,
  RefreshCw,
  ShieldCheck,
  Video,
} from 'lucide-react';
import {
  API_ENDPOINT_PLAN,
  FOLDER_TREE,
  MONGODB_COLLECTIONS,
} from '../data/architecturePlan';
import type { HealthResponse, PingResult, SocketPingResult } from '../services/apiClient';
import { ConnectionDiagnostics } from './ConnectionDiagnostics';
import { SynoraLogo } from './SynoraLogo';

type DocTab = 'architecture' | 'database' | 'realtime' | 'diagnostics';

interface TechnicalDocsViewProps {
  health: HealthResponse | null;
  healthLatencyMs: number | null;
  healthError: string | null;
  restPing: PingResult | null;
  socketConnected: boolean;
  socketId: string | null;
  socketPing: SocketPingResult | null;
  isVerifying: boolean;
  onRunHealthCheck: () => void;
  onRunRestPing: () => void;
  onRunSocketPing: () => void;
  onVerifyAll: () => void;
  onBack: () => void;
  backLabel?: string;
}

const DOC_TABS: Array<{ id: DocTab; label: string; icon: typeof Layers }> = [
  { id: 'architecture', label: 'System Architecture', icon: Layers },
  { id: 'database', label: 'MongoDB & API Plan', icon: Database },
  { id: 'realtime', label: 'WebRTC & Python AI', icon: Cpu },
  { id: 'diagnostics', label: 'Live Connection', icon: Activity },
];

export function TechnicalDocsView({
  health,
  healthLatencyMs,
  healthError,
  restPing,
  socketConnected,
  socketId,
  socketPing,
  isVerifying,
  onRunHealthCheck,
  onRunRestPing,
  onRunSocketPing,
  onVerifyAll,
  onBack,
  backLabel = 'Back to Workspace',
}: TechnicalDocsViewProps) {
  const [activeTab, setActiveTab] = useState<DocTab>('architecture');

  return (
    <div className="min-h-dvh bg-[#FFFFFF] text-[#0F172A] flex flex-col">
      <header className="sticky top-0 z-20 bg-[#FFFFFF]/95 backdrop-blur-sm border-b border-[#E2E8F0] px-4 sm:px-6 lg:px-8 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-[#E2E8F0] bg-[#F0F9FF] hover:bg-[#E0F2FE]/70 text-xs font-medium text-[#0F172A] whitespace-nowrap cursor-pointer transition-colors"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>{backLabel}</span>
          </button>
          <span className="hidden sm:inline-block h-5 w-px bg-[#E2E8F0]" aria-hidden="true" />
          <div className="hidden sm:flex items-center gap-2 min-w-0">
            <SynoraLogo size="sm" />
            <span className="text-xs text-[#334155] font-medium truncate">
              · Technical Documentation
            </span>
          </div>
        </div>

        <button
          type="button"
          onClick={onVerifyAll}
          disabled={isVerifying}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-60 text-white text-xs font-semibold whitespace-nowrap cursor-pointer transition-colors"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isVerifying ? 'animate-spin' : ''}`} />
          <span>{isVerifying ? 'Verifying...' : 'Verify Connection'}</span>
        </button>
      </header>

      <main className="flex-1 w-full max-w-[1200px] mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6">
        <div className="flex flex-wrap items-center gap-1.5 p-1.5 bg-[#F0F9FF] border border-[#E2E8F0] rounded-2xl w-fit max-w-full">
          {DOC_TABS.map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-medium transition-colors whitespace-nowrap cursor-pointer ${
                  isActive
                    ? 'bg-[#FFFFFF] text-[#0F172A] border border-[#E2E8F0] shadow-xs'
                    : 'text-[#334155] hover:text-[#0F172A]'
                }`}
              >
                <Icon className="w-4 h-4 text-[#0284C7] shrink-0" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        {activeTab === 'architecture' && (
          <div className="space-y-6">
            <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
              <div className="px-6 py-5 border-b border-[#E2E8F0] bg-gradient-to-r from-[#F0F9FF] via-[#F0F9FF] to-[#FFFFFF]">
                <h2 className="font-display text-lg font-semibold text-[#0F172A]">
                  1. Complete System Architecture
                </h2>
                <p className="mt-1 text-sm text-[#334155]">
                  Three-tier real-time architecture separating low-latency WebRTC media from Express orchestration and Python CV/NLP inference.
                </p>
              </div>

              <div className="p-6 overflow-x-auto">
                <svg
                  viewBox="0 0 920 300"
                  className="w-full min-w-[720px] h-auto"
                  role="img"
                  aria-label="SYNORA Three-Tier System Architecture Diagram"
                >
                  <rect x="20" y="30" width="240" height="240" rx="14" fill="#F0F9FF" stroke="#E2E8F0" strokeWidth="1.5" />
                  <text x="40" y="60" fill="#0284C7" fontSize="11" fontWeight="700" letterSpacing="0.06em">CLIENT LAYER</text>
                  <text x="40" y="84" fill="#0F172A" fontSize="15" fontWeight="700">React.js + WebRTC</text>
                  <text x="40" y="116" fill="#0F172A" fontSize="12">• Auth &amp; Meeting Dashboard</text>
                  <text x="40" y="140" fill="#0F172A" fontSize="12">• Peer-to-Peer Audio/Video</text>
                  <text x="40" y="164" fill="#0F172A" fontSize="12">• Consented Frame Sampler</text>
                  <text x="40" y="188" fill="#0F172A" fontSize="12">• Chat &amp; Speech Capturer</text>
                  <text x="40" y="212" fill="#0F172A" fontSize="12">• Host Analytics Dashboard</text>
                  <text x="40" y="246" fill="#0284C7" fontSize="11" fontWeight="600">Socket.IO Client + REST Fetch</text>

                  <line x1="260" y1="115" x2="335" y2="115" stroke="#0284C7" strokeWidth="2" />
                  <polygon points="335,110 345,115 335,120" fill="#0284C7" />
                  <text x="268" y="105" fill="#334155" fontSize="10" fontWeight="500">REST / Auth</text>

                  <line x1="260" y1="185" x2="335" y2="185" stroke="#0284C7" strokeWidth="2" />
                  <polygon points="335,180 345,185 335,190" fill="#0284C7" />
                  <text x="268" y="175" fill="#334155" fontSize="10" fontWeight="500">Socket.IO</text>

                  <rect x="345" y="30" width="250" height="240" rx="14" fill="#FFFFFF" stroke="#0284C7" strokeWidth="1.75" />
                  <text x="365" y="60" fill="#0284C7" fontSize="11" fontWeight="700" letterSpacing="0.06em">APPLICATION SERVER</text>
                  <text x="365" y="84" fill="#0F172A" fontSize="15" fontWeight="700">Node.js + Express.js</text>
                  <text x="365" y="116" fill="#0F172A" fontSize="12">• Username Invite Gatekeeper</text>
                  <text x="365" y="140" fill="#0F172A" fontSize="12">• Socket.IO Signaling Server</text>
                  <text x="365" y="164" fill="#0F172A" fontSize="12">• Moderation &amp; Host Alerts</text>
                  <text x="365" y="188" fill="#0F172A" fontSize="12">• Meeting &amp; Report REST API</text>
                  <text x="365" y="212" fill="#0F172A" fontSize="12">• AI Gateway Proxy</text>
                  <text x="365" y="246" fill="#0284C7" fontSize="11" fontWeight="600">Port 3000 · Authoritative State</text>

                  <line x1="595" y1="95" x2="660" y2="95" stroke="#0284C7" strokeWidth="2" />
                  <polygon points="660,90 670,95 660,100" fill="#0284C7" />
                  <text x="602" y="85" fill="#334155" fontSize="10" fontWeight="500">Mongoose</text>

                  <line x1="595" y1="205" x2="660" y2="205" stroke="#0284C7" strokeWidth="2" />
                  <polygon points="660,200 670,205 660,210" fill="#0284C7" />
                  <text x="602" y="195" fill="#334155" fontSize="10" fontWeight="500">HTTP JSON</text>

                  <rect x="670" y="30" width="230" height="105" rx="14" fill="#F0F9FF" stroke="#E2E8F0" strokeWidth="1.5" />
                  <text x="690" y="58" fill="#0284C7" fontSize="11" fontWeight="700" letterSpacing="0.06em">PERSISTENCE LAYER</text>
                  <text x="690" y="80" fill="#0F172A" fontSize="15" fontWeight="700">MongoDB</text>
                  <text x="690" y="104" fill="#334155" fontSize="11">users · sessions · meetings</text>
                  <text x="690" y="120" fill="#334155" fontSize="11">attention_logs · toxicity_events</text>

                  <rect x="670" y="155" width="230" height="115" rx="14" fill="#F0F9FF" stroke="#0284C7" strokeWidth="1.5" />
                  <text x="690" y="182" fill="#0284C7" fontSize="11" fontWeight="700" letterSpacing="0.06em">AI MICROSERVICE</text>
                  <text x="690" y="204" fill="#0F172A" fontSize="15" fontWeight="700">Python CV &amp; NLP</text>
                  <text x="690" y="226" fill="#334155" fontSize="11">OpenCV + MediaPipe + TensorFlow</text>
                  <text x="690" y="244" fill="#334155" fontSize="11">Hugging Face Transformers</text>
                </svg>
              </div>
            </section>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl p-6 shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
                <div className="flex items-center gap-2.5">
                  <FolderTree className="w-5 h-5 text-[#0284C7]" />
                  <h3 className="font-display text-base font-semibold text-[#0F172A]">
                    2. Project Folder Structure
                  </h3>
                </div>
                <pre className="mt-4 p-4 rounded-xl bg-[#F0F9FF] border border-[#E2E8F0] font-mono text-xs text-[#0F172A] overflow-x-auto leading-relaxed">
                  {FOLDER_TREE}
                </pre>
              </section>

              <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
                <div className="px-6 py-4 border-b border-[#E2E8F0] bg-[#F0F9FF]/60">
                  <h3 className="font-display text-base font-semibold text-[#0F172A]">
                    3. Frontend &amp; Backend Architecture
                  </h3>
                </div>
                <div className="divide-y divide-[#E2E8F0] text-sm">
                  <div className="p-6">
                    <div className="font-medium text-[#0F172A]">Frontend (React.js + Tailwind CSS)</div>
                    <p className="mt-1.5 text-[#334155] leading-relaxed">
                      Modular SPA featuring Authentication, Meeting Management Dashboard, Pre-Meeting Lobby, Live WebRTC Meeting Room, Invitations, Participants Directory, and Phase 4.1 Face Visibility integration.
                    </p>
                  </div>
                  <div className="p-6">
                    <div className="font-medium text-[#0F172A]">Backend (Node.js + Express.js + Socket.IO)</div>
                    <p className="mt-1.5 text-[#334155] leading-relaxed">
                      Single authoritative HTTP &amp; WebSocket server on port 3000. Enforces username invitation checks against MongoDB, manages sessions, and coordinates signaling and AI service calls.
                    </p>
                  </div>
                </div>
              </section>
            </div>
          </div>
        )}

        {activeTab === 'database' && (
          <div className="space-y-6">
            <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
              <div className="px-6 py-5 border-b border-[#E2E8F0] bg-gradient-to-r from-[#F0F9FF] via-[#F0F9FF] to-[#FFFFFF] flex items-center gap-3">
                <Database className="w-5 h-5 text-[#0284C7] shrink-0" />
                <div>
                  <h2 className="font-display text-lg font-semibold text-[#0F172A]">
                    4. MongoDB Collection Design
                  </h2>
                  <p className="text-sm text-[#334155]">
                    Implemented in server/models/ with Mongoose schemas and active Atlas persistence.
                  </p>
                </div>
              </div>

              <div className="divide-y divide-[#E2E8F0]">
                {MONGODB_COLLECTIONS.map((col) => (
                  <div key={col.name} className="p-6">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <h3 className="font-mono text-base font-semibold text-[#0284C7]">
                        {col.name}
                      </h3>
                      <div className="text-xs font-mono text-[#334155]">
                        Indexes: {col.indexes.join(' · ')}
                      </div>
                    </div>
                    <p className="mt-1 text-sm text-[#334155]">{col.purpose}</p>

                    <div className="mt-4 overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead>
                          <tr className="border-b border-[#E2E8F0] text-[#334155]">
                            <th className="py-2 pr-4 font-medium">Field</th>
                            <th className="py-2 pr-4 font-medium">Type</th>
                            <th className="py-2 font-medium">Purpose</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#E2E8F0]">
                          {col.fields.map((field) => (
                            <tr key={field.name}>
                              <td className="py-2 pr-4 font-mono text-[#0F172A] whitespace-nowrap">
                                {field.name}
                              </td>
                              <td className="py-2 pr-4 font-mono text-[#0284C7] whitespace-nowrap">
                                {field.type}
                              </td>
                              <td className="py-2 text-[#334155]">{field.notes}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ))}
              </div>
            </section>

            <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
              <div className="px-6 py-5 border-b border-[#E2E8F0] bg-[#F0F9FF]/60">
                <h2 className="font-display text-lg font-semibold text-[#0F172A]">
                  5. API Endpoint Plan
                </h2>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-[#E2E8F0] bg-[#F0F9FF] text-xs text-[#334155]">
                      <th className="px-6 py-3 font-medium">Method</th>
                      <th className="px-6 py-3 font-medium">Endpoint</th>
                      <th className="px-6 py-3 font-medium">Phase</th>
                      <th className="px-6 py-3 font-medium">Access</th>
                      <th className="px-6 py-3 font-medium">Responsibility</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E2E8F0]">
                    {API_ENDPOINT_PLAN.map((ep) => (
                      <tr key={`${ep.method}-${ep.path}`} className="hover:bg-[#F0F9FF]/55 transition-colors">
                        <td className="px-6 py-3 font-mono text-xs font-semibold text-[#0284C7] whitespace-nowrap">
                          {ep.method}
                        </td>
                        <td className="px-6 py-3 font-mono text-xs text-[#0F172A] whitespace-nowrap">
                          {ep.path}
                        </td>
                        <td className="px-6 py-3 text-xs text-[#334155] whitespace-nowrap">
                          {ep.phase}
                        </td>
                        <td className="px-6 py-3 text-xs text-[#334155] whitespace-nowrap">
                          {ep.auth}
                        </td>
                        <td className="px-6 py-3 text-xs text-[#334155]">{ep.purpose}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        )}

        {activeTab === 'realtime' && (
          <div className="space-y-6">
            <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
              <div className="px-6 py-5 border-b border-[#E2E8F0] bg-gradient-to-r from-[#F0F9FF] via-[#F0F9FF] to-[#FFFFFF] flex items-center gap-3">
                <Video className="w-5 h-5 text-[#0284C7] shrink-0" />
                <div>
                  <h2 className="font-display text-lg font-semibold text-[#0F172A]">
                    6. WebRTC &amp; Socket.IO Architecture
                  </h2>
                  <p className="text-sm text-[#334155]">
                    Mesh peer-to-peer media streaming coordinated by room-scoped Socket.IO signaling (Phase 3).
                  </p>
                </div>
              </div>
              <div className="divide-y divide-[#E2E8F0] text-sm">
                <div className="p-6">
                  <div className="font-medium text-[#0F172A]">Room Authorization &amp; Presence</div>
                  <p className="mt-1 text-[#334155] leading-relaxed">
                    Before a socket joins room <span className="font-mono text-xs text-[#0F172A]">meeting:&lt;code&gt;</span>, Node.js verifies the user&apos;s authenticated username against <span className="font-mono text-xs text-[#0F172A]">meetings.invitedParticipants</span> (or <span className="font-mono text-xs text-[#0F172A]">hostUsername</span>). Uninvited usernames are rejected.
                  </p>
                </div>
                <div className="p-6">
                  <div className="font-medium text-[#0F172A]">WebRTC Signaling Events</div>
                  <p className="mt-1 text-[#334155] font-mono text-xs leading-relaxed">
                    meeting:join → participant:joined → webrtc:offer / webrtc:answer / webrtc:ice-candidate → media:state / reaction / hand:toggle / host:mute-request
                  </p>
                </div>
              </div>
            </section>

            <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
              <div className="px-6 py-5 border-b border-[#E2E8F0] bg-[#F0F9FF]/60 flex items-center gap-3">
                <Cpu className="w-5 h-5 text-[#0284C7] shrink-0" />
                <div>
                  <h2 className="font-display text-lg font-semibold text-[#0F172A]">
                    7. Python AI Microservice Integration Plan
                  </h2>
                  <p className="text-sm text-[#334155]">
                    Dedicated Python service (<span className="font-mono text-xs text-[#0F172A]">ai-service/</span>) running FastAPI, OpenCV, MediaPipe, and planned ML/NLP pipelines.
                  </p>
                </div>
              </div>
              <div className="divide-y divide-[#E2E8F0] text-sm">
                <div className="p-6">
                  <div className="flex items-center gap-2 font-medium text-[#0F172A]">
                    <CheckCircle2 className="w-4 h-4 text-[#0284C7]" />
                    <span>3D Attention Analytics Pipeline (POST /analyze/attention)</span>
                  </div>
                  <p className="mt-1.5 text-[#334155] leading-relaxed">
                    OpenCV + MediaPipe Face Mesh + TensorFlow attention classifier estimate head pose, eye gaze, and focus score while discarding raw frames immediately.
                  </p>
                </div>
                <div className="p-6">
                  <div className="flex items-center gap-2 font-medium text-[#0F172A]">
                    <ShieldCheck className="w-4 h-4 text-[#0284C7]" />
                    <span>NLP Toxicity Detection Pipeline (POST /analyze/toxicity)</span>
                  </div>
                  <p className="mt-1.5 text-[#334155] leading-relaxed">
                    Hugging Face Transformers scores chat and voice transcripts for toxicity severity and notifies hosts in real time.
                  </p>
                </div>
              </div>
            </section>
          </div>
        )}

        {activeTab === 'diagnostics' && (
          <ConnectionDiagnostics
            health={health}
            healthLatencyMs={healthLatencyMs}
            healthError={healthError}
            restPing={restPing}
            socketConnected={socketConnected}
            socketId={socketId}
            socketPing={socketPing}
            isTesting={isVerifying}
            onRunHealthCheck={onRunHealthCheck}
            onRunRestPing={onRunRestPing}
            onRunSocketPing={onRunSocketPing}
          />
        )}
      </main>
    </div>
  );
}
