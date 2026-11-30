// src/services/worker/ingestWorker.ts
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { runIngestBody } from "../ingest/index.js";
import { claimNextFile, INGEST_LEASE, WORKER_ID } from "./lease.js";
import { FileDocModel } from "../../models/FileDoc.js";
import { classifyError } from "./errors.js";
import { nextAttemptAtFromNow } from "./backoff.js";

let stopped = false;
const slots: Promise<void>[] = [];

export function startIngestWorker(): void {
  stopped = false;
  for (let i = 0; i < env.WORKER_CONCURRENCY_INGEST; i += 1) {
    slots.push(runSlot());
  }
  logger.info(
    { concurrency: env.WORKER_CONCURRENCY_INGEST },
    "ingest worker started",
  );
}

export async function stopIngestWorker(): Promise<void> {
  stopped = true;
  const all = Promise.allSettled(slots);
  await Promise.race([all, sleep(env.WORKER_DRAIN_MS)]);
  slots.length = 0;
}

async function runSlot(): Promise<void> {
  while (!stopped) {
    const claimed = await claimNextFile(INGEST_LEASE, {
      status: "processing",
    }).catch((err: unknown) => {
      logger.error({ err }, "ingest claim failed");
      return null;
    });
    if (!claimed) {
      await sleep(env.WORKER_POLL_MS);
      continue;
    }
    const { doc, heartbeat, release } = claimed;

    if (doc.cancelRequestedAt) {
      await FileDocModel.updateOne(
        { _id: doc._id, ingestLeaseOwner: WORKER_ID },
        {
          $set: {
            status: "failed",
            error: "cancelled",
            cancelledAt: new Date(),
            lastErrorCode: "CANCELLED",
            lastErrorClass: "permanent",
            ingestLeaseOwner: null,
            ingestLeaseUntil: null,
          },
        },
      );
      await release().catch(() => {});
      continue;
    }

    const hb = setInterval(() => {
      void heartbeat().catch(() => {});
    }, env.WORKER_HEARTBEAT_MS);
    hb.unref?.();
    try {
      await runIngestBody(doc._id.toString(), false);
    } catch (err) {
      const cls = classifyError(err);
      const permanent = cls === "permanent";
      const attempts = doc.ingestAttempts ?? 1;
      const exhausted = attempts >= env.WORKER_MAX_ATTEMPTS;
      const terminal = permanent || exhausted;
      const message = err instanceof Error ? err.message : String(err);

      if (terminal) {
        await FileDocModel.updateOne(
          { _id: doc._id, ingestLeaseOwner: WORKER_ID },
          {
            $set: {
              status: "failed",
              error: message,
              lastErrorCode: permanent ? "PERMANENT" : "MAX_ATTEMPTS",
              lastErrorClass: cls,
            },
          },
        );
      } else {
        await FileDocModel.updateOne(
          { _id: doc._id, ingestLeaseOwner: WORKER_ID },
          {
            $set: {
              nextAttemptAt: nextAttemptAtFromNow(attempts),
              lastErrorCode: "TRANSIENT",
              lastErrorClass: cls,
            },
          },
        );
      }
      logger.error({ err, fileId: doc._id.toString() }, "ingest worker failed");
    } finally {
      clearInterval(hb);
      await release().catch(() => {});
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
