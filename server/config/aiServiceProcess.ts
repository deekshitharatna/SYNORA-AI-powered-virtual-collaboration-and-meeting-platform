import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type AiServiceLifecycleState =
  | 'idle'
  | 'starting'
  | 'running'
  | 'external'
  | 'stopped'
  | 'unavailable';

export interface AiServiceProcessState {
  state: AiServiceLifecycleState;
  detail: string | null;
  lastExitCode: number | null;
  restartCount: number;
  managed: boolean;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const AI_SERVICE_DIR = path.join(REPO_ROOT, 'ai-service');
const AI_APP_PATH = path.join(AI_SERVICE_DIR, 'app.py');
const AI_BOOTSTRAP_PATH = path.join(AI_SERVICE_DIR, 'bootstrap.py');
const DEFAULT_AI_URL = 'http://127.0.0.1:8001';
const SERVICE_BANNER = 'SYNORA Python AI Microservice';

const CORE_IMPORT_CHECK = 'import fastapi, uvicorn, pydantic, numpy, cv2';
const STARTUP_POLL_INTERVAL_MS = 500;
const STARTUP_POLL_MAX_MS = 25_000;
const BOOTSTRAP_TIMEOUT_MS = 240_000;
const MAX_AUTO_RESTARTS = 2;
const RESTART_DELAY_MS = 3_000;
const STABLE_UPTIME_MS = 15_000;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const BASE_ENV_KEYS = ['PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'SystemRoot'];
const AI_RUNTIME_ENV_KEYS = [
  'AI_FACE_DETECTOR_BACKEND',
  'AI_SERVICE_INTERNAL_TOKEN',
  'AI_SERVICE_CORS_ORIGINS',
  'HEAD_POSE_YAW_ALIGNED_MAX_DEG',
  'HEAD_POSE_YAW_AWAY_MIN_DEG',
  'HEAD_POSE_PITCH_DOWN_ALIGNED_MIN_DEG',
  'HEAD_POSE_PITCH_UP_ALIGNED_MAX_DEG',
  'HEAD_POSE_PITCH_AWAY_ABS_DEG',
  'HEAD_POSE_ROLL_CENTERED_MAX_DEG',
  'AI_TOXICITY_MODEL_DIR',
  'AI_TOXICITY_WARN_THRESHOLD',
  'AI_TOXICITY_REVIEW_THRESHOLD',
  'AI_TOXICITY_HIGH_THRESHOLD',
  'AI_ASR_MODEL_DIR',
  'AI_ASR_MODEL_SIZE',
  'AI_ASR_COMPUTE_TYPE',
  'AI_ASR_MIN_SPEECH_PROB',
  'AI_ASR_MAX_AVG_NO_SPEECH_PROB',
];
const BOOTSTRAP_NETWORK_ENV_KEYS = [
  'SSL_CERT_FILE',
  'REQUESTS_CA_BUNDLE',
  'PIP_CERT',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
];

let childProc: ChildProcess | null = null;
let startPromise: Promise<void> | null = null;
let restartTimer: ReturnType<typeof setTimeout> | null = null;
let shuttingDown = false;
let cleanupRegistered = false;
let bootstrapAttempted = false;
let lastSpawnedAt = 0;
let sawFatalImportError = false;

const processState: AiServiceProcessState = {
  state: 'idle',
  detail: null,
  lastExitCode: null,
  restartCount: 0,
  managed: false,
};

function isFlagDisabled(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'off';
}

function parseConfiguredTarget(): { origin: string; host: string; port: number; isLoopback: boolean } {
  const raw = (process.env.AI_SERVICE_URL || DEFAULT_AI_URL).trim();
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { origin: DEFAULT_AI_URL, host: '127.0.0.1', port: 8001, isLoopback: true };
    }
    const hostname = parsed.hostname.toLowerCase();
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
    return {
      origin: parsed.origin,
      host: hostname === '::1' || hostname === '[::1]' ? '::1' : hostname,
      port: Number.isFinite(port) && port > 0 && port <= 65535 ? port : 8001,
      isLoopback: LOOPBACK_HOSTS.has(hostname),
    };
  } catch {
    return { origin: DEFAULT_AI_URL, host: '127.0.0.1', port: 8001, isLoopback: true };
  }
}

function buildFilteredEnv(extraKeys: string[], overrides: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [...BASE_ENV_KEYS, ...extraKeys]) {
    const value = process.env[key];
    if (typeof value === 'string' && value.length > 0) {
      env[key] = value;
    }
  }
  return { ...env, ...overrides };
}

function getPythonCandidates(): string[] {
  const candidates: string[] = [];
  const configured = process.env.AI_SERVICE_PYTHON?.trim();
  if (configured) {
    candidates.push(configured);
  }
  const posixVenv = path.join(AI_SERVICE_DIR, '.venv', 'bin', 'python');
  const winVenv = path.join(AI_SERVICE_DIR, '.venv', 'Scripts', 'python.exe');
  if (fs.existsSync(posixVenv)) candidates.push(posixVenv);
  if (fs.existsSync(winVenv)) candidates.push(winVenv);
  candidates.push('python3', 'python');
  return Array.from(new Set(candidates));
}

function runCommandCheck(bin: string, args: string[], timeoutMs = 5_000): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };

    try {
      const proc = spawn(bin, args, {
        cwd: AI_SERVICE_DIR,
        stdio: 'ignore',
        shell: false,
        env: buildFilteredEnv([], { PYTHONUNBUFFERED: '1' }),
      });
      const timer = setTimeout(() => {
        proc.kill('SIGKILL');
        finish(false);
      }, timeoutMs);

      proc.once('error', () => {
        clearTimeout(timer);
        finish(false);
      });
      proc.once('close', (code) => {
        clearTimeout(timer);
        finish(code === 0);
      });
    } catch {
      finish(false);
    }
  });
}

async function findReadyPython(): Promise<string | null> {
  for (const candidate of getPythonCandidates()) {
    const ok = await runCommandCheck(candidate, ['-c', CORE_IMPORT_CHECK], 6_000);
    if (ok) return candidate;
  }
  return null;
}

async function findBasePython(): Promise<string | null> {
  const configured = process.env.AI_SERVICE_PYTHON?.trim();
  const candidates = [configured, 'python3', 'python'].filter(
    (item): item is string => Boolean(item),
  );
  for (const candidate of candidates) {
    const ok = await runCommandCheck(candidate, ['--version'], 3_000);
    if (ok) return candidate;
  }
  return null;
}

async function isSynoraAiHealthy(origin: string, timeoutMs = 1_200): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${origin}/health`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) return false;
    const body = (await res.json().catch(() => null)) as { service?: unknown } | null;
    return body?.service === SERVICE_BANNER;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function runBootstrap(pythonBin: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };

    try {
      const proc = spawn(pythonBin, [AI_BOOTSTRAP_PATH], {
        cwd: AI_SERVICE_DIR,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        env: buildFilteredEnv(BOOTSTRAP_NETWORK_ENV_KEYS, {
          PYTHONUNBUFFERED: '1',
          PIP_DISABLE_PIP_VERSION_CHECK: '1',
        }),
      });

      const timer = setTimeout(() => {
        console.warn('[ai-service] Bootstrap timed out; continuing without the AI microservice.');
        proc.kill('SIGTERM');
        setTimeout(() => proc.kill('SIGKILL'), 2_000).unref();
        finish(false);
      }, BOOTSTRAP_TIMEOUT_MS);
      timer.unref();

      const forwardLines = (stream: NodeJS.ReadableStream | null, warn: boolean) => {
        if (!stream) return;
        let buffer = '';
        stream.on('data', (chunk: Buffer) => {
          buffer += chunk.toString('utf8');
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            if (warn) {
              console.warn(`[ai-service] ${trimmed}`);
            } else {
              console.log(`[ai-service] ${trimmed}`);
            }
          }
        });
      };

      forwardLines(proc.stdout, false);
      forwardLines(proc.stderr, true);

      proc.once('error', (err) => {
        clearTimeout(timer);
        console.warn(`[ai-service] Bootstrap could not launch Python: ${err.message}`);
        finish(false);
      });

      proc.once('close', (code) => {
        clearTimeout(timer);
        finish(code === 0);
      });
    } catch {
      finish(false);
    }
  });
}

function attachPrefixedLogs(proc: ChildProcess): void {
  const wire = (stream: NodeJS.ReadableStream | null, isStderr: boolean) => {
    if (!stream) return;
    let buffer = '';
    stream.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (trimmed.includes('ModuleNotFoundError') || trimmed.includes('ImportError')) {
          sawFatalImportError = true;
        }
        if (isStderr) {
          // MediaPipe/TFLite and Uvicorn write routine info notices to stderr
          if (trimmed.includes('ERROR') || trimmed.includes('Traceback') || trimmed.includes('CRITICAL')) {
            console.error(`[ai-service] ${trimmed}`);
          } else {
            console.log(`[ai-service] ${trimmed}`);
          }
        } else {
          console.log(`[ai-service] ${trimmed}`);
        }
      }
    });
  };
  wire(proc.stdout, false);
  wire(proc.stderr, true);
}

async function waitForHealth(origin: string, proc: ChildProcess): Promise<void> {
  const deadline = Date.now() + STARTUP_POLL_MAX_MS;
  while (!shuttingDown && childProc === proc && Date.now() < deadline) {
    if (await isSynoraAiHealthy(origin, 1_000)) {
      if (childProc === proc) {
        processState.state = 'running';
        processState.detail = null;
        console.log(`[ai-service] Ready and responding at ${origin}/health`);
      }
      return;
    }
    await new Promise((r) => setTimeout(r, STARTUP_POLL_INTERVAL_MS));
  }
}

function registerCleanupHandlers(): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;

  const handleSignal = (signal: NodeJS.Signals) => {
    stopPythonAIService();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };

  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);
  process.once('exit', () => {
    stopPythonAIService();
  });
}

function spawnManagedProcess(pythonBin: string, target: { origin: string; host: string; port: number }): void {
  if (shuttingDown || childProc) return;

  sawFatalImportError = false;
  lastSpawnedAt = Date.now();
  processState.state = 'starting';
  processState.detail = 'Python AI service is starting up…';
  processState.managed = true;

  const bindHost = process.env.AI_SERVICE_HOST?.trim() || target.host || '127.0.0.1';
  const env = buildFilteredEnv(AI_RUNTIME_ENV_KEYS, {
    AI_SERVICE_HOST: bindHost,
    AI_SERVICE_PORT: String(target.port),
    PYTHONUNBUFFERED: '1',
    GLOG_minloglevel: '2',
    TF_CPP_MIN_LOG_LEVEL: '2',
  });

  console.log(`[ai-service] Starting Python AI microservice on http://${bindHost}:${target.port}`);
  const proc = spawn(pythonBin, [AI_APP_PATH], {
    cwd: AI_SERVICE_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    env,
  });
  childProc = proc;
  attachPrefixedLogs(proc);
  registerCleanupHandlers();

  proc.once('error', (err) => {
    if (childProc === proc) childProc = null;
    processState.state = 'unavailable';
    processState.detail = 'Unable to launch the local Python AI service.';
    console.warn(`[ai-service] Failed to spawn Python process: ${err.message}`);
  });

  proc.once('exit', (code, signal) => {
    if (childProc === proc) childProc = null;
    processState.lastExitCode = code;

    if (shuttingDown) {
      processState.state = 'stopped';
      processState.detail = null;
      return;
    }

    const uptimeMs = Date.now() - lastSpawnedAt;
    if (uptimeMs >= STABLE_UPTIME_MS) {
      processState.restartCount = 0;
    }

    if (sawFatalImportError) {
      processState.state = 'unavailable';
      processState.detail =
        'Python AI dependencies are missing. Run "python3 ai-service/bootstrap.py" and restart.';
      console.warn(
        '[ai-service] Exited due to missing Python packages. Run "python3 ai-service/bootstrap.py" to install them.',
      );
      return;
    }

    if (processState.restartCount < MAX_AUTO_RESTARTS) {
      processState.restartCount += 1;
      processState.state = 'starting';
      processState.detail = 'Python AI service is restarting…';
      console.warn(
        `[ai-service] Exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'none'}). ` +
          `Restarting in ${RESTART_DELAY_MS / 1000}s (attempt ${processState.restartCount}/${MAX_AUTO_RESTARTS})…`,
      );
      restartTimer = setTimeout(() => {
        restartTimer = null;
        if (!shuttingDown) {
          spawnManagedProcess(pythonBin, target);
        }
      }, RESTART_DELAY_MS);
      restartTimer.unref();
      return;
    }

    processState.state = 'unavailable';
    processState.detail = 'The local Python AI service stopped unexpectedly.';
    console.warn(
      `[ai-service] Stopped after ${MAX_AUTO_RESTARTS} restart attempts (last code=${code ?? 'null'}). ` +
        'Meetings continue normally without AI face visibility.',
    );
  });

  void waitForHealth(target.origin, proc);
}

async function ensureStarted(): Promise<void> {
  if (shuttingDown) return;

  if (isFlagDisabled(process.env.AI_SERVICE_AUTOSTART)) {
    processState.state = 'idle';
    processState.detail = null;
    processState.managed = false;
    return;
  }

  if (!fs.existsSync(AI_APP_PATH)) {
    processState.state = 'unavailable';
    processState.detail = 'Python AI service entrypoint was not found.';
    return;
  }

  const target = parseConfiguredTarget();
  if (!target.isLoopback) {
    // Never spawn a local process when configured to talk to a remote AI service
    processState.state = 'external';
    processState.detail = null;
    processState.managed = false;
    return;
  }

  if (await isSynoraAiHealthy(target.origin, 1_200)) {
    processState.state = 'external';
    processState.detail = null;
    processState.managed = false;
    console.log(`[ai-service] Reusing already-running SYNORA Python AI service at ${target.origin}`);
    return;
  }

  processState.state = 'starting';
  processState.detail = 'Checking Python AI environment…';

  let pythonBin = await findReadyPython();
  if (!pythonBin && !isFlagDisabled(process.env.AI_SERVICE_AUTO_INSTALL) && !bootstrapAttempted) {
    bootstrapAttempted = true;
    const basePython = await findBasePython();
    if (basePython && fs.existsSync(AI_BOOTSTRAP_PATH)) {
      processState.state = 'starting';
      processState.detail = 'Installing Python AI dependencies into ai-service/.venv…';
      console.log('[ai-service] Python dependencies missing; running ai-service/bootstrap.py…');
      const ok = await runBootstrap(basePython);
      if (ok && !shuttingDown) {
        pythonBin = await findReadyPython();
      }
    }
  }

  if (shuttingDown) return;

  if (!pythonBin) {
    processState.state = 'unavailable';
    processState.detail =
      'Python 3 dependencies for the AI service are not installed. Run "python3 ai-service/bootstrap.py".';
    console.warn(
      '[ai-service] No Python interpreter with Phase 4.1 dependencies found. ' +
        'Run "python3 ai-service/bootstrap.py" to enable Face Visibility. Meetings continue normally.',
    );
    return;
  }

  spawnManagedProcess(pythonBin, target);
}

export function startPythonAIService(): Promise<void> {
  if (childProc || processState.state === 'external') {
    return Promise.resolve();
  }
  if (!startPromise) {
    startPromise = ensureStarted()
      .catch((err) => {
        processState.state = 'unavailable';
        processState.detail = 'Failed to initialize the local Python AI service.';
        console.warn('[ai-service] Startup check failed:', err instanceof Error ? err.message : err);
      })
      .finally(() => {
        startPromise = null;
      });
  }
  return startPromise;
}

export function stopPythonAIService(): void {
  shuttingDown = true;
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  const proc = childProc;
  childProc = null;
  if (proc && proc.exitCode === null && !proc.killed) {
    try {
      proc.kill('SIGTERM');
    } catch {
      // Ignore errors when process already exited
    }
  }
  processState.state = 'stopped';
}

export function getAiServiceProcessState(): AiServiceProcessState {
  return { ...processState };
}
