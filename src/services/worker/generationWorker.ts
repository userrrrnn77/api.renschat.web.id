// src/services/worker/generationWorker.ts
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { GenerationJobModel } from "../../models/GenerationJob.js";
import {
  claimNextGenerationJob,
  releaseGenerationLease,
  renewGenerationLease,
} from "../generation/job.runner.js";
import { executeGenerationJob } from "../generation/executor.js";
import { refundJobCredits } from "../credits.service.js";
import { WORKER_ID } from "./lease.js";
import { classifyError } from "./errors.js";
import { nextAttemptAtFromNow } from "./backoff.js";

let stopped = false;
const slots: Promise<void>[] = [];

export function startGenerationWorker(): void {
  stopped = false;
  for (let i = 0; i < env.WORKER_CONCURRENCY_GENERATION; i += 1) {
    slots.push(runSlot());
  }
  logger.info(
    { concurrency: env.WORKER_CONCURRENCY_GENERATION },
    "generation worker started",
  );
}

export async function stopGenerationWorker(): Promise<void> {
  stopped = true;
  const all = Promise.allSettled(slots);
  await Promise.race([all, sleep(env.WORKER_DRAIN_MS)]);
  slots.length = 0;
}

async function runSlot(): Promise<void> {
  while (!stopped) {
    const job = await claimNextGenerationJob(
      WORKER_ID,
      env.WORKER_LEASE_MS,
    ).catch((err: unknown) => {
      logger.error({ err }, "generation claim failed");
      return null;
    });
    if (!job) {
      await sleep(env.WORKER_POLL_MS);
      continue;
    }

    // Cancel persisted sebelum/selama claim → finalisasi.
    if (job.cancelRequestedAt) {
      await GenerationJobModel.updateOne(
        { _id: job._id, leaseOwner: WORKER_ID, status: "running" },
        {
          $set: {
            status: "cancelled",
            cancelledAt: new Date(),
            finishedAt: new Date(),
            leaseOwner: null,
            leaseUntil: null,
          },
        },
      );
      await releaseGenerationLease(job._id, WORKER_ID).catch(() => {});
      continue;
    }

    try {
      const result = await executeGenerationJob(job, async () => {
        const ok = await renewGenerationLease(
          job._id,
          WORKER_ID,
          env.WORKER_LEASE_MS,
        );
        if (!ok) throw new Error("generation lease lost");
      });
      if (result.ok) {
        await GenerationJobModel.updateOne(
          { _id: job._id, leaseOwner: WORKER_ID },
          {
            $set: {
              status: "succeeded",
              ...(result.fileId !== undefined ? { fileId: result.fileId } : {}),
              finishedAt: new Date(),
              leaseOwner: null,
              leaseUntil: null,
            },
          },
        );
      } else {
        await failOrRetry(
          job,
          result.error ?? {
            code: "JOB_FAILED",
            message: "Job failed without error",
          },
        );
      }
    } catch (err) {
      logger.error({ err, jobId: job._id.toString() }, "generation job failed");
      await failOrRetry(job, {
        code: "WORKER_ERROR",
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      await releaseGenerationLease(job._id, WORKER_ID).catch(() => {});
    }
  }
}

async function failOrRetry(
  job: Awaited<ReturnType<typeof claimNextGenerationJob>> & object,
  error: { code: string; message: string },
): Promise<void> {
  if (!job) return;

  const cls = classifyError(error);
  const permanent = cls === "permanent";
  const attempts = job.attempts ?? 1;
  const exhausted = attempts >= env.WORKER_MAX_ATTEMPTS;
  const terminal = permanent || exhausted;

  if (!terminal) {
    const nextAttemptAt = nextAttemptAtFromNow(attempts);
    await GenerationJobModel.updateOne(
      { _id: job._id, leaseOwner: WORKER_ID },
      {
        $set: {
          status: "queued",
          error,
          lastErrorCode: error.code,
          lastErrorClass: cls,
          nextAttemptAt,
          leaseOwner: null,
          leaseUntil: null,
        },
      },
    );
    return;
  }

  const res = await GenerationJobModel.updateOne(
    { _id: job._id, leaseOwner: WORKER_ID },
    {
      $set: {
        status: "failed",
        error,
        lastErrorCode: error.code,
        lastErrorClass: cls,
        finishedAt: new Date(),
        leaseOwner: null,
        leaseUntil: null,
      },
    },
  );
  if ((res.modifiedCount ?? 0) === 0) {
    // Lease lost / job diambil worker lain. Jangan refund di sini —
    // owner baru yang memutuskan hasil.
    return;
  }

  const needsRefund =
    job.creditCost.imageFlux3 > 0 || job.creditCost.videoCosmos > 0;
  if (needsRefund) {
    try {
      await refundJobCredits(job);
    } catch (err) {
      logger.error(
        { err, jobId: job._id.toString() },
        "generation refund failed",
      );
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
