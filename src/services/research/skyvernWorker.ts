// src/services/research/skyvernWorker.ts
//
// One workflow job at a time per process (SKYVERN_MAX_CONCURRENCY).
// Each claim:
//   1. run_workflow(workflowId, { period, ... }) → run_id
//   2. poll get_run(run_id) setiap SKYVERN_POLL_INTERVAL_MS hingga
//      terminal atau SKYVERN_JOB_TIMEOUT_MS / cancel.
//   3. map output → { final_url, passages, sources }.
// On cancel, call cancel_run then markCancelled. On restart, stale leases
// are failed by `recoverStale` — jobs are never auto-retried.
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { checkSkyvernAvailability } from "./skyvernConfig.js";
import {
  createFetchSkyvernClient,
  isTerminalStatus,
  type SkyvernClient,
  type SkyvernRunResult,
} from "./skyvernClient.js";
import {
  mongoSkyvernRepo,
  type SkyvernClaim,
  type SkyvernJobRepo,
} from "./skyvernService.js";

// Polling knobs are mutable so tests can shrink them without waiting the
// production default (60 polls × 5 s = 300 s). `env` is the default.
let LEASE_MS = Math.max(env.SKYVERN_JOB_TIMEOUT_MS + 30_000, 90_000);
let POLL_MS = env.SKYVERN_POLL_INTERVAL_MS;
let MAX_POLL_ATTEMPTS = env.SKYVERN_MAX_POLL_ATTEMPTS;
let JOB_TIMEOUT_MS = env.SKYVERN_JOB_TIMEOUT_MS;

let timer: ReturnType<typeof setTimeout> | null = null;
let stopping = false;
const active = new Set<AbortController>();
let repo: SkyvernJobRepo = mongoSkyvernRepo;
let clientFactory: () => SkyvernClient = () =>
  createFetchSkyvernClient({
    baseUrl: env.SKYVERN_BASE_URL,
    apiKey: env.SKYVERN_API_KEY ?? "",
    requestTimeoutMs: env.SKYVERN_REQUEST_TIMEOUT_MS,
  });

export function configureSkyvernWorkerForTest(opts: {
  repo?: SkyvernJobRepo;
  client?: SkyvernClient;
  /** Override poll interval (ms) between get_run calls. */
  pollIntervalMs?: number;
  /** Override max get_run calls before SKYVERN_POLL_EXHAUSTED. */
  maxPollAttempts?: number;
  /** Override total wall-clock timeout before SKYVERN_JOB_TIMEOUT. */
  jobTimeoutMs?: number;
}): void {
  if (opts.repo) repo = opts.repo;
  if (opts.client) clientFactory = () => opts.client!;
  if (typeof opts.pollIntervalMs === "number" && opts.pollIntervalMs > 0) {
    POLL_MS = opts.pollIntervalMs;
  }
  if (typeof opts.maxPollAttempts === "number" && opts.maxPollAttempts > 0) {
    MAX_POLL_ATTEMPTS = opts.maxPollAttempts;
  }
  if (typeof opts.jobTimeoutMs === "number" && opts.jobTimeoutMs > 0) {
    JOB_TIMEOUT_MS = opts.jobTimeoutMs;
    LEASE_MS = Math.max(opts.jobTimeoutMs + 30_000, 90_000);
  }
}

export function resetSkyvernWorkerForTest(): void {
  repo = mongoSkyvernRepo;
  clientFactory = () =>
    createFetchSkyvernClient({
      baseUrl: env.SKYVERN_BASE_URL,
      apiKey: env.SKYVERN_API_KEY ?? "",
      requestTimeoutMs: env.SKYVERN_REQUEST_TIMEOUT_MS,
    });
  LEASE_MS = Math.max(env.SKYVERN_JOB_TIMEOUT_MS + 30_000, 90_000);
  POLL_MS = env.SKYVERN_POLL_INTERVAL_MS;
  MAX_POLL_ATTEMPTS = env.SKYVERN_MAX_POLL_ATTEMPTS;
  JOB_TIMEOUT_MS = env.SKYVERN_JOB_TIMEOUT_MS;
  stopping = false;
  if (timer) clearTimeout(timer);
  timer = null;
  active.clear();
}

interface WorkflowOutput {
  final_url?: unknown;
  passages?: unknown;
  sources?: unknown;
}

function readOutput(output: unknown): {
  finalUrl: string | null;
  passages: string[];
  sources: string[];
  raw: Record<string, unknown> | null;
} {
  if (output === null || typeof output !== "object") {
    return { finalUrl: null, passages: [], sources: [], raw: null };
  }
  const obj = output as WorkflowOutput & Record<string, unknown>;
  const str = (v: unknown): string | null =>
    typeof v === "string" && v.trim() ? v.trim() : null;
  const arr = (v: unknown): string[] =>
    Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : [];
  return {
    finalUrl: str(obj.final_url),
    passages: arr(obj.passages),
    sources: arr(obj.sources),
    raw: obj,
  };
}

async function waitForTerminal(
  client: SkyvernClient,
  runId: string,
  signal: AbortSignal,
): Promise<SkyvernRunResult> {
  const started = Date.now();
  let attempts = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    if (signal.aborted) throw new DOMException("aborted", "AbortError");
    if (Date.now() - started > JOB_TIMEOUT_MS) {
      throw new Error("SKYVERN_JOB_TIMEOUT");
    }
    if (attempts >= MAX_POLL_ATTEMPTS) {
      throw new Error("SKYVERN_POLL_EXHAUSTED");
    }
    attempts += 1;
    const result = await client.getRun(runId);
    if (isTerminalStatus(result.status)) return result;
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, POLL_MS);
      t.unref?.();
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(t);
          resolve();
        },
        { once: true },
      );
    });
  }
}

async function runClaim(claim: SkyvernClaim): Promise<void> {
  const ac = new AbortController();
  active.add(ac);

  const cancelWatch = setInterval(() => {
    void repo
      .isCancelRequested(claim.id)
      .then((cancelled) => {
        if (cancelled) ac.abort();
      })
      .catch(() => {});
  }, 500);
  cancelWatch.unref?.();

  const client = clientFactory();
  let runId: string | null = claim.runId;

  try {
    if (!runId) {
      const started = await client.runWorkflow({
        workflowId: claim.workflowId,
        parameters: { period: claim.period },
      });
      runId = started.run_id;
      await repo.setRunId(claim.id, runId);
    }

    const result = await waitForTerminal(client, runId, ac.signal);

    if (result.status === "canceled" || ac.signal.aborted) {
      await repo.markCancelled(claim.id);
      return;
    }
    if (result.status !== "completed") {
      await repo.markFailed(claim.id, {
        code: `SKYVERN_${result.status.toUpperCase()}`,
        message:
          result.failure_reason ??
          `Skyvern run ${runId} ended with status ${result.status}`,
      });
      return;
    }

    const parsed = readOutput(result.output);
    if (!parsed.finalUrl) {
      await repo.markFailed(claim.id, {
        code: "SKYVERN_NO_FINAL_URL",
        message: "Workflow output tidak memuat final_url.",
      });
      return;
    }
    if (parsed.passages.length === 0) {
      // Periode kosong = run selesai tapi tidak ada tabel untuk periode itu.
      await repo.markFailed(claim.id, {
        code: "SKYVERN_EMPTY_PERIOD",
        message: `Tidak ada tabel laporan untuk periode ${claim.period}.`,
      });
      return;
    }

    await repo.markSucceeded(claim.id, {
      runId,
      finalUrl: parsed.finalUrl,
      passages: parsed.passages,
      sources: parsed.sources,
      output: parsed.raw ?? {},
    });
  } catch (err) {
    if (ac.signal.aborted) {
      // Best-effort cancel upstream.
      if (runId) {
        try {
          await client.cancelRun(runId);
        } catch {
          // ignore; local state is what matters
        }
      }
      await repo.markCancelled(claim.id);
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    const code = message.startsWith("SKYVERN_")
      ? message
      : "SKYVERN_CLIENT_ERROR";
    await repo.markFailed(claim.id, {
      code,
      message: message.slice(0, 400),
    });
  } finally {
    clearInterval(cancelWatch);
    active.delete(ac);
    await repo.release(claim.id).catch(() => {});
  }
}

export async function runSkyvernJobOnce(
  workerId = `sky-${process.pid}`,
): Promise<boolean> {
  const claim = await repo.claimNext(workerId, LEASE_MS);
  if (!claim) return false;
  await runClaim(claim);
  return true;
}

async function tick(): Promise<void> {
  if (stopping) return;
  const availability = checkSkyvernAvailability(env);
  if (!availability.available) {
    schedule();
    return;
  }
  while (!stopping && active.size < env.SKYVERN_MAX_CONCURRENCY) {
    const ran = await runSkyvernJobOnce();
    if (!ran) break;
  }
  schedule();
}

function schedule(): void {
  if (stopping) return;
  timer = setTimeout(() => {
    timer = null;
    void tick().catch((err: unknown) => {
      logger.warn({ err }, "skyvern worker tick failed");
      schedule();
    });
  }, 1_000);
  timer.unref?.();
}

export function startSkyvernWorkerLoop(): void {
  if (!env.SKYVERN_ENABLED) {
    logger.info("skyvern worker loop disabled");
    return;
  }
  const availability = checkSkyvernAvailability(env);
  if (!availability.available) {
    logger.warn(
      { reason: availability.reason },
      "skyvern unavailable; worker loop idle",
    );
    return;
  }
  stopping = false;
  if (timer) return;
  void mongoSkyvernRepo
    .recoverStale(new Date(Date.now() - LEASE_MS))
    .catch(() => {});
  schedule();
  logger.info(
    { workflowId: availability.workflowId },
    "skyvern worker loop started",
  );
}

export async function stopSkyvernWorkerLoop(): Promise<void> {
  stopping = true;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  for (const ac of active) ac.abort();
  active.clear();
  logger.info("skyvern worker loop stopped");
}
