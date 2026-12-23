import { AlertCircle, CheckCircle2, Cpu, Database, Radio, Server } from 'lucide-react';
import type { HealthResponse, PingResult, SocketPingResult } from '../services/apiClient';

interface ConnectionDiagnosticsProps {
  health: HealthResponse | null;
  healthLatencyMs: number | null;
  healthError: string | null;
  restPing: PingResult | null;
  socketConnected: boolean;
  socketId: string | null;
  socketPing: SocketPingResult | null;
  isTesting: boolean;
  onRunHealthCheck: () => void;
  onRunRestPing: () => void;
  onRunSocketPing: () => void;
}

export function ConnectionDiagnostics({
  health,
  healthLatencyMs,
  healthError,
  restPing,
  socketConnected,
  socketId,
  socketPing,
  isTesting,
  onRunHealthCheck,
  onRunRestPing,
  onRunSocketPing,
}: ConnectionDiagnosticsProps) {
  return (
    <div className="space-y-6">
      <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
        <div className="px-6 py-5 border-b border-[#E2E8F0] bg-gradient-to-r from-[#F0F9FF] via-[#F0F9FF] to-[#FFFFFF] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h2 className="font-display text-lg font-semibold text-[#0F172A]">
              Live Full-Stack Connection Verification
            </h2>
            <p className="mt-1 text-sm text-[#334155]">
              Real-time status reported directly by the Node.js Express server, Socket.IO engine, MongoDB driver, and Python AI service probe.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onRunRestPing}
              disabled={isTesting}
              className="px-4 py-2 rounded-xl border border-[#E2E8F0] bg-[#FFFFFF] hover:bg-[#F0F9FF] text-sm font-medium text-[#0F172A] transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
            >
              Test REST Ping
            </button>
            <button
              type="button"
              onClick={onRunSocketPing}
              disabled={isTesting || !socketConnected}
              className="px-4 py-2 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-50 text-white text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Test Socket.IO Ping
            </button>
          </div>
        </div>

        {healthError && (
          <div
            role="alert"
            className="px-6 py-4 bg-rose-50 border-b border-[#E2E8F0] flex items-center gap-3 text-sm text-rose-800"
          >
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
            <span>Backend connection error: {healthError}</span>
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:gap-px md:bg-[#E2E8F0] divide-[#E2E8F0]">
          {/* Express REST Backend */}
          <div className="p-5 sm:p-6 bg-[#FFFFFF] flex flex-col justify-between gap-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0">
                <div className="w-9 h-9 rounded-xl bg-[#F0F9FF] border border-[#E2E8F0] flex items-center justify-center shrink-0">
                  <Server className="w-4 h-4 text-[#0284C7]" />
                </div>
                <div className="min-w-0">
                  <div className="font-medium text-[#0F172A]">
                    Node.js + Express.js Backend
                  </div>
                  <div className="text-xs text-[#334155] mt-0.5 break-words">
                    {health
                      ? `Node ${health.runtime.nodeVersion} · Uptime ${health.uptimeSeconds}s · /api/health`
                      : 'Waiting for response from /api/health'}
                  </div>
                </div>
              </div>
            </div>
            <div className="flex items-center justify-between gap-4 text-xs font-mono tabular-nums pt-3 border-t border-[#E2E8F0]">
              <span className="inline-flex items-center gap-1.5 font-semibold text-[#0F172A]">
                {health ? (
                  <>
                    <CheckCircle2 className="w-4 h-4 text-[#0284C7]" />
                    <span className="text-[#0284C7]">Connected</span>
                  </>
                ) : (
                  <>
                    <AlertCircle className="w-4 h-4 text-amber-600" />
                    <span className="text-amber-700">Pending</span>
                  </>
                )}
              </span>
              {healthLatencyMs !== null && (
                <span className="text-[#334155]">{healthLatencyMs} ms</span>
              )}
            </div>
          </div>

          {/* Socket.IO Real-Time Layer */}
          <div className="p-5 sm:p-6 bg-[#FFFFFF] flex flex-col justify-between gap-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0">
                <div className="w-9 h-9 rounded-xl bg-[#F0F9FF] border border-[#E2E8F0] flex items-center justify-center shrink-0">
                  <Radio className="w-4 h-4 text-[#0284C7]" />
                </div>
                <div className="min-w-0">
                  <div className="font-medium text-[#0F172A]">
                    Socket.IO Real-Time Transport
                  </div>
                  <div className="text-xs text-[#334155] mt-0.5 font-mono break-all">
                    {socketConnected
                      ? `ID: ${socketId ?? 'assigned'} · Active clients: ${health?.socket.connectedClients ?? 1}`
                      : 'WebSocket handshake not established'}
                  </div>
                </div>
              </div>
            </div>
            <div className="flex items-center justify-between gap-4 text-xs font-mono tabular-nums pt-3 border-t border-[#E2E8F0]">
              <span className="inline-flex items-center gap-1.5 font-semibold">
                {socketConnected ? (
                  <>
                    <CheckCircle2 className="w-4 h-4 text-[#0284C7]" />
                    <span className="text-[#0284C7]">Connected</span>
                  </>
                ) : (
                  <>
                    <AlertCircle className="w-4 h-4 text-rose-600" />
                    <span className="text-rose-700">Disconnected</span>
                  </>
                )}
              </span>
              {socketPing && (
                <span className="text-[#334155]">Ping {socketPing.roundTripMs} ms</span>
              )}
            </div>
          </div>

          {/* MongoDB Connection */}
          <div className="p-5 sm:p-6 bg-[#FFFFFF] flex flex-col justify-between gap-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0">
                <div className="w-9 h-9 rounded-xl bg-[#F0F9FF] border border-[#E2E8F0] flex items-center justify-center shrink-0">
                  <Database className="w-4 h-4 text-[#0284C7]" />
                </div>
                <div className="min-w-0">
                  <div className="font-medium text-[#0F172A]">
                    MongoDB Database (Mongoose ODM)
                  </div>
                  <div className="text-xs text-[#334155] mt-0.5 break-words">
                    {!health
                      ? 'Awaiting backend report'
                      : !health.database.configured
                      ? 'MONGODB_URI is not configured yet in environment secrets. Schemas are ready in server/models/.'
                      : health.database.connected
                      ? `Connected to database "${health.database.databaseName ?? 'default'}"`
                      : `Connection state: ${health.database.stateLabel}${health.database.error ? ` — ${health.database.error}` : ''}`}
                  </div>
                </div>
              </div>
            </div>
            <div className="flex items-center justify-between gap-4 text-xs font-mono tabular-nums pt-3 border-t border-[#E2E8F0]">
              <span className="inline-flex items-center gap-1.5 font-semibold">
                {health?.database.connected ? (
                  <>
                    <CheckCircle2 className="w-4 h-4 text-[#0284C7]" />
                    <span className="text-[#0284C7]">Connected</span>
                  </>
                ) : (
                  <>
                    <AlertCircle className="w-4 h-4 text-amber-600" />
                    <span className="text-amber-700">
                      {health?.database.configured ? health.database.stateLabel : 'Not Configured'}
                    </span>
                  </>
                )}
              </span>
            </div>
          </div>

          {/* Python AI Microservice Probe */}
          <div className="p-5 sm:p-6 bg-[#FFFFFF] flex flex-col justify-between gap-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0">
                <div className="w-9 h-9 rounded-xl bg-[#F0F9FF] border border-[#E2E8F0] flex items-center justify-center shrink-0">
                  <Cpu className="w-4 h-4 text-[#0284C7]" />
                </div>
                <div className="min-w-0">
                  <div className="font-medium text-[#0F172A]">
                    Python AI Microservice (CV &amp; NLP)
                  </div>
                  <div className="text-xs text-[#334155] mt-0.5 break-all">
                    {!health
                      ? 'Awaiting backend probe'
                      : health.aiService.reachable
                      ? `Online at ${health.aiService.configuredUrl}${health.aiService.detector?.backend ? ` · ${health.aiService.detector.backend}` : ''}`
                      : `Phase 4.1 (FastAPI + OpenCV/MediaPipe) · Offline at ${health.aiService.configuredUrl}`}
                  </div>
                </div>
              </div>
            </div>
            <div className="flex items-center justify-between gap-4 text-xs font-mono tabular-nums pt-3 border-t border-[#E2E8F0]">
              <span className="inline-flex items-center gap-1.5 font-semibold">
                {health?.aiService.reachable ? (
                  <>
                    <CheckCircle2 className="w-4 h-4 text-[#0284C7]" />
                    <span className="text-[#0284C7]">Online</span>
                  </>
                ) : (
                  <>
                    <AlertCircle className="w-4 h-4 text-[#334155]" />
                    <span className="text-[#334155]">Offline</span>
                  </>
                )}
              </span>
            </div>
          </div>
        </div>
      </section>

      {/* Round-Trip Verification Log */}
      <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
        <div className="px-6 py-4 border-b border-[#E2E8F0] bg-[#F0F9FF]/60 flex items-center justify-between gap-4">
          <h3 className="font-display text-sm font-semibold text-[#0F172A]">
            Latest Round-Trip Measurements
          </h3>
          <button
            type="button"
            onClick={onRunHealthCheck}
            className="text-xs font-semibold text-[#0284C7] hover:text-[#0369A1] hover:underline cursor-pointer whitespace-nowrap"
          >
            Refresh /api/health
          </button>
        </div>
        <div className="divide-y divide-[#E2E8F0] text-sm">
          <div className="px-6 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-1">
            <span className="text-[#334155] font-mono text-xs">POST /api/system/ping</span>
            <span className="font-mono tabular-nums text-xs text-[#0F172A]">
              {restPing
                ? `${restPing.roundTripMs} ms · ${restPing.message}`
                : 'Click "Test REST Ping" to verify'}
            </span>
          </div>
          <div className="px-6 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-1">
            <span className="text-[#334155] font-mono text-xs">Socket.IO emit(&apos;system:ping&apos;)</span>
            <span className="font-mono tabular-nums text-xs text-[#0F172A]">
              {socketPing
                ? `${socketPing.roundTripMs} ms · Ack from ${socketPing.socketId}`
                : 'Click "Test Socket.IO Ping" to verify'}
            </span>
          </div>
        </div>
      </section>
    </div>
  );
}
