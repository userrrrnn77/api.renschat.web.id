// src/services/research/browserUseRunner.ts
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export interface BrowserUseRunnerInput {
  jobId: string;
  indexUrl: string;
  task: string;
  allowedDomains: string[];
  maxSteps: number;
  timeoutMs: number;
  tokenBudget: number;
  headless: boolean;
  python: string;
  model: string;
  apiKey?: string;
  openAiApiKey?: string;
  openAiBaseUrl?: string;
  /**
   * Pass `false` for local fixtures served on a literal IP (127.0.0.1).
   * Production default is `true` (see env.BROWSER_USE_BLOCK_IP_ADDRESSES).
   */
  blockIpAddresses?: boolean;
  /**
   * Optional live progress sink. Receives spawn/exit events, child stderr
   * (browser-use logs), and periodic heartbeats (elapsed + byte counts).
   * Without this, a silent child (e.g. Chromium download) is invisible.
   * Never includes secrets; messages are the child's own stderr text.
   */
  onProgress?: (message: string) => void;
}

export type BrowserUseRunnerStatus = "ok" | "timeout" | "cancelled" | "error";

export interface BrowserUseRunnerResult {
  status: BrowserUseRunnerStatus;
  finalUrl?: string;
  passages: string[];
  usageTotalTokens?: number;
  errorCode?: string;
  errorMessage?: string;
}

export interface BrowserUseRunner {
  run(
    input: BrowserUseRunnerInput,
    signal: AbortSignal,
  ): Promise<BrowserUseRunnerResult>;
}

const MARKER = "BROWSER_USE_RESULT:";
const SCRIPT = new URL(
  "../../../scripts/browser_use_runner.py",
  import.meta.url,
);

/**
 * Env whitelist for the Python child. Do NOT spread `...process.env`:
 * browser-use 1.0 removed `BROWSER_USE_ALLOWED_DOMAINS` and throws if the
 * variable is present, and leaking other Bun-side config is a footgun.
 * Runtime vars we own are namespaced `RENSCHAT_BU_*` to avoid future
 * clashes with the library.
 */
function buildChildEnv(
  input: BrowserUseRunnerInput,
  profileDir: string,
): NodeJS.ProcessEnv {
  const passthrough = [
    "PATH",
    "HOME",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
    "https_proxy",
    "http_proxy",
    "no_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    // LLM provider keys the browser-use LLM wrappers auto-read from env.
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "GOOGLE_API_KEY",
    "GROQ_API_KEY",
  ] as const;
  const env: NodeJS.ProcessEnv = {};
  for (const key of passthrough) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  // browser-use native (needed by ChatBrowserUse).
  if (input.apiKey) env.BROWSER_USE_API_KEY = input.apiKey;
  // Our own namespaced keys for ChatOpenAI overrides.
  if (input.openAiApiKey) env.BROWSER_USE_OPENAI_API_KEY = input.openAiApiKey;
  if (input.openAiBaseUrl)
    env.BROWSER_USE_OPENAI_BASE_URL = input.openAiBaseUrl;
  // Runtime config read by scripts/browser_use_runner.py.
  env.RENSCHAT_BU_MODEL = input.model;
  env.RENSCHAT_BU_INDEX_URL = input.indexUrl;
  env.RENSCHAT_BU_TASK = input.task;
  env.RENSCHAT_BU_ALLOWED_DOMAINS = input.allowedDomains.join(",");
  env.RENSCHAT_BU_MAX_STEPS = String(input.maxSteps);
  env.RENSCHAT_BU_TIMEOUT_SECONDS = String(Math.ceil(input.timeoutMs / 1000));
  env.RENSCHAT_BU_TOKEN_BUDGET = String(input.tokenBudget);
  env.RENSCHAT_BU_HEADLESS = input.headless ? "1" : "0";
  env.RENSCHAT_BU_PROFILE_DIR = profileDir;
  env.RENSCHAT_BU_BLOCK_IP_ADDRESSES =
    input.blockIpAddresses === false ? "0" : "1";
  return env;
}

function parseChildPayload(stdout: string): BrowserUseRunnerResult | null {
  for (const line of stdout.split(/\r?\n/)) {
    const idx = line.indexOf(MARKER);
    if (idx < 0) continue;
    try {
      const raw = JSON.parse(line.slice(idx + MARKER.length)) as Record<
        string,
        unknown
      >;
      const status = raw.status;
      if (
        status !== "ok" &&
        status !== "timeout" &&
        status !== "cancelled" &&
        status !== "error"
      ) {
        continue;
      }
      return {
        status,
        ...(typeof raw.finalUrl === "string" ? { finalUrl: raw.finalUrl } : {}),
        passages: Array.isArray(raw.passages)
          ? raw.passages.filter((p): p is string => typeof p === "string")
          : [],
        ...(typeof raw.usageTotalTokens === "number"
          ? { usageTotalTokens: raw.usageTotalTokens }
          : {}),
        ...(typeof raw.errorCode === "string"
          ? { errorCode: raw.errorCode }
          : {}),
        ...(typeof raw.errorMessage === "string"
          ? { errorMessage: raw.errorMessage }
          : {}),
      };
    } catch {
      // ignore malformed line
    }
  }
  return null;
}

export function createPythonBrowserUseRunner(): BrowserUseRunner {
  return {
    async run(input, signal) {
      const profileDir = await mkdtemp(join(tmpdir(), "bu-profile-"));
      const env = buildChildEnv(input, profileDir);

      // `input.python` may be a relative path (e.g. `./.venv-bu/bin/python`
      // from `.env`). The child cwd below is the ephemeral profile dir,
      // so we must resolve the interpreter against the *current* backend
      // cwd first. Spawning with a relative path and a different cwd
      // produced `code=null signal=null stderr=(empty)` (ENOENT on spawn).
      const pythonCmd = isAbsolute(input.python)
        ? input.python
        : resolve(process.cwd(), input.python);
      const scriptPath = SCRIPT.pathname;

      const onProgress = input.onProgress ?? (() => {});
      const startedAt = Date.now();

      const child = spawn(pythonCmd, [scriptPath], {
        env,
        // browser-use auto-invokes python-dotenv at import time, which
        // searches for `.env` starting from cwd and re-injects values
        // (including vars browser-use 1.0 removed with a hard error,
        // like BROWSER_USE_ALLOWED_DOMAINS). Running the child from the
        // ephemeral profile dir hides `backend/.env` from it.
        cwd: profileDir,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      onProgress(
        `spawn: ${pythonCmd} (pid=${child.pid ?? "?"}, cwd=${profileDir})`,
      );

      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (b: Buffer) => {
        const text = b.toString("utf8");
        stdout += text;
        for (const line of text.split(/\r?\n/)) {
          const t = line.trim();
          if (t && !t.includes(MARKER)) onProgress(`[stdout] ${t}`);
        }
      });
      child.stderr?.on("data", (b: Buffer) => {
        const text = b.toString("utf8");
        stderr += text;
        for (const line of text.split(/\r?\n/)) {
          const t = line.trim();
          if (t) onProgress(`[stderr] ${t}`);
        }
      });

      // Heartbeat every 10s. A child that appears stuck (no output) still
      // tells us elapsed time and how many bytes have accumulated — enough
      // to distinguish "Chromium is downloading silently" (bytes on
      // stderr periodically) from "process really stuck" (0 bytes).
      const heartbeatTimer = setInterval(() => {
        const seconds = Math.round((Date.now() - startedAt) / 1000);
        onProgress(
          `[heartbeat] ${seconds}s stdoutBytes=${stdout.length} stderrBytes=${stderr.length}`,
        );
      }, 10_000);
      heartbeatTimer.unref?.();

      const killTree = (): void => {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      };

      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        killTree();
      }, input.timeoutMs + 5_000); // grace di atas timeout Python
      timer.unref?.();

      const onAbort = (): void => killTree();
      signal.addEventListener("abort", onAbort, { once: true });

      let spawnError: Error | null = null;
      const exit = await new Promise<{
        code: number | null;
        signal: string | null;
      }>((resolve) => {
        child.on("exit", (code, sig) => resolve({ code, signal: sig }));
        child.on("error", (err) => {
          spawnError = err;
          resolve({ code: null, signal: null });
        });
      });

      clearInterval(heartbeatTimer);
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      onProgress(
        `exit: code=${exit.code ?? "null"} signal=${exit.signal ?? "null"} ` +
          `elapsed=${Math.round((Date.now() - startedAt) / 1000)}s ` +
          `stdoutBytes=${stdout.length} stderrBytes=${stderr.length}`,
      );
      await rm(profileDir, { recursive: true, force: true }).catch(() => {});

      const parsed = parseChildPayload(stdout);
      if (parsed) {
        if (signal.aborted && parsed.status !== "cancelled") {
          return { status: "cancelled", passages: [] };
        }
        return parsed;
      }
      if (signal.aborted) return { status: "cancelled", passages: [] };
      if (timedOut) {
        return {
          status: "timeout",
          passages: [],
          errorCode: "BROWSER_USE_TIMEOUT",
        };
      }
      if (spawnError) {
        const e = spawnError as Error;
        return {
          status: "error",
          passages: [],
          errorCode: "BROWSER_USE_SPAWN_FAILED",
          errorMessage:
            `spawn ${pythonCmd} failed: ` +
            `${e.message.slice(0, 400)}` +
            ` (cwd=${profileDir})`,
        };
      }
      return {
        status: "error",
        passages: [],
        errorCode: "BROWSER_USE_CHILD_FAILED",
        errorMessage:
          `exit=${exit.code ?? "null"} signal=${exit.signal ?? "null"} ` +
          (stderr.length > 0
            ? `stderr=${stderr.slice(0, 800)}`
            : "stderr=(empty)"),
      };
    },
  };
}
