// src/services/worker/ingestWorker.ts
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { runIngestBody } from "../ingest/index.js";
import { claimNextFile, INGEST_LEASE } from "./lease.js";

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
    const hb = setInterval(() => {
      void heartbeat().catch(() => {});
    }, env.WORKER_HEARTBEAT_MS);
    hb.unref?.();
    try {
      await runIngestBody(doc._id.toString(), false);
    } catch (err) {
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
