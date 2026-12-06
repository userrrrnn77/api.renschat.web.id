// src/services/research/browserUseWorker.ts
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { checkBrowserUseAvailability } from "./browserUseConfig.js";
import type {
  BrowserUseRunner,
  BrowserUseRunnerResult,
} from "./browserUseRunner.js";
import { createPythonBrowserUseRunner } from "./browserUseRunner.js";
import {
  mongoBrowserUseRepo,
  type BrowserUseJobRepo,
} from "./browserUseService.js";

const LEASE_MS = Math.max(env.BROWSER_USE_TIMEOUT_MS + 30_000, 90_000);
const POLL_MS = 1_000;

let timer: ReturnType<typeof setTimeout> | null = null;
let stopping = false;
const active = new Set<AbortController>();
let repo: BrowserUseJobRepo = mongoBrowserUseRepo;
let runner: BrowserUseRunner = createPythonBrowserUseRunner();

/** Test-only injection: replace repo/runner without touching mongoose. */
export function configureBrowserUseWorkerForTest(opts: {
  repo?: BrowserUseJobRepo;
  runner?: BrowserUseRunner;
}): void {
  if (opts.repo) repo = opts.repo;
  if (opts.runner) runner = opts.runner;
}

export function resetBrowserUseWorkerForTest(): void {
  repo = mongoBrowserUseRepo;
  runner = createPythonBrowserUseRunner();
  stopping = false;
  if (timer) clearTimeout(timer);
  timer = null;
  active.clear();
}

async function runClaim(
  claim: NonNullable<Awaited<ReturnType<BrowserUseJobRepo["claimNext"]>>>,
): Promise<void> {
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

  const timeout = setTimeout(() => ac.abort(), env.BROWSER_USE_TIMEOUT_MS);
  timeout.unref?.();

  let result: BrowserUseRunnerResult = {
    status: "error",
    passages: [],
    errorCode: "BROWSER_USE_UNKNOWN",
  };

  try {
    result = await runner.run(
      {
        jobId: claim.id,
        indexUrl: claim.indexUrl,
        task: claim.task,
        allowedDomains: claim.allowedDomains,
        maxSteps: env.BROWSER_USE_MAX_STEPS,
        timeoutMs: env.BROWSER_USE_TIMEOUT_MS,
        tokenBudget: env.BROWSER_USE_TOKEN_BUDGET,
        headless: env.BROWSER_USE_HEADLESS,
        python: env.BROWSER_USE_PYTHON,
        model: env.BROWSER_USE_MODEL,
        ...(env.BROWSER_USE_API_KEY ? { apiKey: env.BROWSER_USE_API_KEY } : {}),
        ...(env.BROWSER_USE_OPENAI_API_KEY
          ? { openAiApiKey: env.BROWSER_USE_OPENAI_API_KEY }
          : {}),
        ...(env.BROWSER_USE_OPENAI_BASE_URL
          ? { openAiBaseUrl: env.BROWSER_USE_OPENAI_BASE_URL }
          : {}),
        blockIpAddresses: env.BROWSER_USE_BLOCK_IP_ADDRESSES,
        onProgress: (message) =>
          logger.debug({ jobId: claim.id }, `browser-use: ${message}`),
      },
      ac.signal,
    );
  } catch (err) {
    result = {
      status: "error",
      passages: [],
      errorCode: "BROWSER_USE_RUNNER_CRASH",
      errorMessage: err instanceof Error ? err.message.slice(0, 400) : "",
    };
  } finally {
    clearInterval(cancelWatch);
    clearTimeout(timeout);
    active.delete(ac);
  }

  const cancelled = ac.signal.aborted || result.status === "cancelled";
  if (cancelled) {
    await repo.markCancelled(claim.id);
  } else if (result.status === "ok") {
    if (!result.finalUrl || result.passages.length === 0) {
      await repo.markFailed(claim.id, {
        code: "BROWSER_USE_EMPTY_RESULT",
        message: "browser-use tidak mengembalikan URL/passage.",
      });
    } else if (
      typeof result.usageTotalTokens === "number" &&
      result.usageTotalTokens > env.BROWSER_USE_TOKEN_BUDGET
    ) {
      await repo.markFailed(claim.id, {
        code: "BROWSER_USE_TOKEN_BUDGET_EXCEEDED",
        message: `Token ${result.usageTotalTokens} melebihi budget ${env.BROWSER_USE_TOKEN_BUDGET}.`,
      });
    } else {
      await repo.markSucceeded(claim.id, {
        finalUrl: result.finalUrl,
        passages: result.passages,
        ...(typeof result.usageTotalTokens === "number"
          ? { usageTotalTokens: result.usageTotalTokens }
          : {}),
      });
    }
  } else if (result.status === "timeout") {
    await repo.markFailed(claim.id, {
      code: "BROWSER_USE_TIMEOUT",
      message: "Job melewati batas waktu.",
    });
  } else {
    await repo.markFailed(claim.id, {
      code: result.errorCode ?? "BROWSER_USE_ERROR",
      message: result.errorMessage ?? "browser-use gagal.",
    });
  }

  await repo.release(claim.id);
}

/**
 * Claim + jalankan satu job. Diekspor untuk tes; loop produksi memanggil
 * ini sampai kuota concurrency terpenuhi.
 */
export async function runBrowserUseJobOnce(
  workerId = `bu-${process.pid}`,
): Promise<boolean> {
  // Availability (BROWSER_USE_ENABLED, model, key) is enforced by the
  // production loop (`tick`) and by the HTTP route before a job is
  // created. Keeping it out of this function lets unit tests inject a
  // repo/runner without rebuilding the whole Env object; the claim itself
  // is the only I/O here.
  const claim = await repo.claimNext(workerId, LEASE_MS);
  if (!claim) return false;
  await runClaim(claim);
  return true;
}

async function tick(): Promise<void> {
  if (stopping) return;
  const availability = checkBrowserUseAvailability(env);
  if (!availability.available) {
    schedule();
    return;
  }
  while (!stopping && active.size < env.BROWSER_USE_MAX_CONCURRENCY) {
    const ran = await runBrowserUseJobOnce();
    if (!ran) break;
  }
  schedule();
}

function schedule(): void {
  if (stopping) return;
  timer = setTimeout(() => {
    timer = null;
    void tick().catch((err: unknown) => {
      logger.warn({ err }, "browser-use worker tick failed");
      schedule();
    });
  }, POLL_MS);
  timer.unref?.();
}

export function startBrowserUseWorkerLoop(): void {
  if (!env.BROWSER_USE_ENABLED) {
    logger.info("browser-use worker loop disabled");
    return;
  }
  const availability = checkBrowserUseAvailability(env);
  if (!availability.available) {
    logger.warn(
      { reason: availability.reason, model: availability.model },
      "browser-use unavailable; worker loop idle",
    );
    return;
  }
  stopping = false;
  if (timer) return;
  void mongoBrowserUseRepo
    .recoverStale(new Date(Date.now() - LEASE_MS))
    .catch(() => {});
  schedule();
  logger.info(
    { model: availability.model, version: availability.version },
    "browser-use worker loop started",
  );
}

export async function stopBrowserUseWorkerLoop(): Promise<void> {
  stopping = true;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  for (const ac of active) ac.abort();
  active.clear();
  logger.info("browser-use worker loop stopped");
}
