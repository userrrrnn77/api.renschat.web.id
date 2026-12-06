// src/services/worker/embedWorker.ts
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { ChunkModel } from "../../models/Chunk.js";
import { FileDocModel } from "../../models/FileDoc.js";
import { runEmbeddingForFile } from "../ingest/index.js";
import { claimNextFile, EMBED_LEASE, WORKER_ID } from "./lease.js";
import { classifyError } from "./errors.js";
import { nextAttemptAtFromNow } from "./backoff.js";

let stopped = false;
const slots: Promise<void>[] = [];

export function startEmbedWorker(): void {
  stopped = false;
  for (let i = 0; i < env.WORKER_CONCURRENCY_EMBED; i += 1) {
    slots.push(runSlot());
  }
  logger.info(
    { concurrency: env.WORKER_CONCURRENCY_EMBED },
    "embed worker started",
  );
}

export async function stopEmbedWorker(): Promise<void> {
  stopped = true;
  const all = Promise.allSettled(slots);
  await Promise.race([all, sleep(env.WORKER_DRAIN_MS)]);
  slots.length = 0;
}

async function runSlot(): Promise<void> {
  while (!stopped) {
    const claimed = await claimNextFile(EMBED_LEASE, {
      status: "ready",
      projectId: null,
      indexStatus: { $in: ["pending", "indexing"] },
    }).catch((err: unknown) => {
      logger.error({ err }, "embed claim failed");
      return null;
    });
    if (!claimed) {
      await sleep(env.WORKER_POLL_MS);
      continue;
    }
    const { doc, release } = claimed;

    if (doc.cancelRequestedAt) {
      await FileDocModel.updateOne(
        { _id: doc._id, embedLeaseOwner: WORKER_ID },
        {
          $set: {
            indexStatus: "failed",
            cancelledAt: new Date(),
            lastErrorCode: "CANCELLED",
            lastErrorClass: "permanent",
            embedLeaseOwner: null,
            embedLeaseUntil: null,
          },
        },
      );
      await release().catch(() => {});
      continue;
    }

    try {
      if ((doc.embedAttempts ?? 0) >= env.WORKER_MAX_ATTEMPTS) {
        await FileDocModel.updateOne(
          { _id: doc._id, embedLeaseOwner: WORKER_ID },
          {
            $set: {
              indexStatus: "failed",
              lastErrorCode: "MAX_ATTEMPTS",
              lastErrorClass: "transient",
            },
          },
        );
        continue;
      }
      const chunks = await ChunkModel.find({ fileId: doc._id })
        .select({ _id: 1, text: 1 })
        .lean();
      if (chunks.length === 0) {
        await FileDocModel.updateOne(
          { _id: doc._id },
          { $set: { indexStatus: "disabled" } },
        );
        continue;
      }
      await runEmbeddingForFile(
        doc._id,
        chunks.map((c) => ({ _id: c._id, text: c.text })),
        {
          attempts: doc.embedAttempts ?? 1,
          maxAttempts: env.WORKER_MAX_ATTEMPTS,
        },
      );
    } catch (err) {
      const cls = classifyError(err);
      const permanent = cls === "permanent";
      const attempts = doc.embedAttempts ?? 1;
      const exhausted = attempts >= env.WORKER_MAX_ATTEMPTS;
      const terminal = permanent || exhausted;

      if (terminal) {
        await FileDocModel.updateOne(
          { _id: doc._id, embedLeaseOwner: WORKER_ID },
          {
            $set: {
              indexStatus: "failed",
              lastErrorCode: permanent ? "PERMANENT" : "MAX_ATTEMPTS",
              lastErrorClass: cls,
            },
          },
        );
      } else {
        await FileDocModel.updateOne(
          { _id: doc._id, embedLeaseOwner: WORKER_ID },
          {
            $set: {
              nextAttemptAt: nextAttemptAtFromNow(attempts),
              lastErrorCode: "TRANSIENT",
              lastErrorClass: cls,
            },
          },
        );
      }
      logger.error({ err, fileId: doc._id.toString() }, "embed worker failed");
    } finally {
      await release().catch(() => {});
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
