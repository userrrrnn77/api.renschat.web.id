// src/services/research/browserUseRunner.ts
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        BROWSER_USE_INDEX_URL: input.indexUrl,
        BROWSER_USE_TASK: input.task,
        BROWSER_USE_ALLOWED_DOMAINS: input.allowedDomains.join(","),
        BROWSER_USE_MAX_STEPS: String(input.maxSteps),
        BROWSER_USE_TIMEOUT_SECONDS: String(Math.ceil(input.timeoutMs / 1000)),
        BROWSER_USE_TOKEN_BUDGET: String(input.tokenBudget),
        BROWSER_USE_HEADLESS: input.headless ? "1" : "0",
        BROWSER_USE_PROFILE_DIR: profileDir,
        BROWSER_USE_MODEL: input.model,
        ...(input.apiKey ? { BROWSER_USE_API_KEY: input.apiKey } : {}),
        ...(input.openAiApiKey
          ? { BROWSER_USE_OPENAI_API_KEY: input.openAiApiKey }
          : {}),
        ...(input.openAiBaseUrl
          ? { BROWSER_USE_OPENAI_BASE_URL: input.openAiBaseUrl }
          : {}),
      };

      const child = spawn(input.python, [SCRIPT.pathname], {
        env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (b: Buffer) => {
        stdout += b.toString("utf8");
      });
      child.stderr?.on("data", (b: Buffer) => {
        stderr += b.toString("utf8");
      });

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

      const exit = await new Promise<{
        code: number | null;
        signal: string | null;
      }>((resolve) => {
        child.on("exit", (code, sig) => resolve({ code, signal: sig }));
        child.on("error", () => resolve({ code: null, signal: null }));
      });

      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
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
      return {
        status: "error",
        passages: [],
        errorCode: "BROWSER_USE_CHILD_FAILED",
        errorMessage:
          `exit=${exit.code ?? "null"} signal=${exit.signal ?? "null"} ` +
          stderr.slice(0, 400),
      };
    },
  };
}
