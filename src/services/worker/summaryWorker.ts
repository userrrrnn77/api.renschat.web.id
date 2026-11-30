// src/services/worker/summaryWorker.ts
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { SummaryJobModel } from "../../models/SummaryJob.js";
import { runSummaryForSession } from "../chat/summarizer.js";
import { WORKER_ID } from "./lease.js";
import { classifyError } from "./errors.js";
import { nextAttemptAtFromNow } from "./backoff.js";

let stopped = false;
const slots: Promise<void>[] = [];

export function startSummaryWorker(): void {
  stopped = false;
  for (let i = 0; i < env.WORKER_CONCURRENCY_SUMMARY; i += 1) {
    slots.push(runSlot());
  }
  logger.info(
    { concurrency: env.WORKER_CONCURRENCY_SUMMARY },
    "summary worker started",
  );
}

export async function stopSummaryWorker(): Promise<void> {
  stopped = true;
  const all = Promise.allSettled(slots);
  await Promise.race([all, sleep(env.WORKER_DRAIN_MS)]);
  slots.length = 0;
}

async function runSlot(): Promise<void> {
  while (!stopped) {
    const job = await claimNextSummaryJob().catch((err: unknown) => {
      logger.error({ err }, "summary claim failed");
      return null;
    });
    if (!job) {
      await sleep(env.WORKER_POLL_MS);
      continue;
    }

    if (job.cancelRequestedAt) {
      await SummaryJobModel.updateOne(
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
      continue;
    }

    const hb = setInterval(() => {
      void SummaryJobModel.updateOne(
        { _id: job._id, leaseOwner: WORKER_ID },
        {
          $set: {
            leaseUntil: new Date(Date.now() + env.WORKER_LEASE_MS),
            heartbeatAt: new Date(),
          },
        },
      ).catch(() => {});
    }, env.WORKER_HEARTBEAT_MS);
    hb.unref?.();

    try {
      await runSummaryForSession(job.sessionId);
      await SummaryJobModel.updateOne(
        { _id: job._id, leaseOwner: WORKER_ID },
        {
          $set: {
            status: "succeeded",
            finishedAt: new Date(),
            leaseOwner: null,
            leaseUntil: null,
          },
        },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const cls = classifyError(err);
      const permanent = cls === "permanent";
      const attempts = job.attempts ?? 1;
      const max = job.maxAttempts ?? env.WORKER_MAX_ATTEMPTS;
      const exhausted = attempts >= max;
      const terminal = permanent || exhausted;

      if (terminal) {
        await SummaryJobModel.updateOne(
          { _id: job._id, leaseOwner: WORKER_ID },
          {
            $set: {
              status: "failed",
              error: { code: permanent ? "PERMANENT" : "SUMMARY_FAILED", message },
              lastErrorCode: permanent ? "PERMANENT" : "MAX_ATTEMPTS",
              lastErrorClass: cls,
              finishedAt: new Date(),
              leaseOwner: null,
              leaseUntil: null,
            },
          },
        );
      } else {
        await SummaryJobModel.updateOne(
          { _id: job._id, leaseOwner: WORKER_ID },
          {
            $set: {
              status: "queued",
              error: { code: "SUMMARY_FAILED", message },
              lastErrorCode: "TRANSIENT",
              lastErrorClass: cls,
              nextAttemptAt: nextAttemptAtFromNow(attempts),
              leaseOwner: null,
              leaseUntil: null,
            },
          },
        );
      }
    } finally {
      clearInterval(hb);
    }
  }
}

async function claimNextSummaryJob() {
  const now = new Date();
  return SummaryJobModel.findOneAndUpdate(
    {
      $and: [
        {
          $or: [
            { nextAttemptAt: null },
            { nextAttemptAt: { $lte: now } },
          ],
        },
        {
          $or: [
            { status: "queued" },
            { status: "running", leaseUntil: { $lt: now } },
          ],
        },
      ],
    },
    [
      {
        $set: {
          status: "running",
          leaseOwner: WORKER_ID,
          leaseUntil: new Date(now.getTime() + env.WORKER_LEASE_MS),
          heartbeatAt: now,
          attempts: { $add: [{ $ifNull: ["$attempts", 0] }, 1] },
          startedAt: { $ifNull: ["$startedAt", now] },
        },
      },
    ],
    { sort: { queuedAt: 1 }, returnDocument: "after", updatePipeline: true },
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
