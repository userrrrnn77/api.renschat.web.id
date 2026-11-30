// src/services/worker/replay.ts
import { Types } from "mongoose";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { GenerationJobModel } from "../../models/GenerationJob.js";
import { SummaryJobModel } from "../../models/SummaryJob.js";
import { FileDocModel } from "../../models/FileDoc.js";

export type ReplayTarget = "generation" | "summary" | "ingest" | "embed";

export interface ReplayResult {
  ok: boolean;
  reason?: string;
}

export async function replayJob(
  target: ReplayTarget,
  id: Types.ObjectId | string,
): Promise<ReplayResult> {
  if (target === "generation") {
    const job = await GenerationJobModel.findOne({ _id: id }).lean();
    if (!job) return { ok: false, reason: "not_found" };
    if (job.status !== "failed") return { ok: false, reason: "not_failed" };
    if (job.refunded)
      return { ok: false, reason: "refunded_requires_manual_recharge" };
    if ((job.attempts ?? 0) < env.WORKER_MAX_ATTEMPTS) {
      return { ok: false, reason: "retries_remaining" };
    }
    const res = await GenerationJobModel.updateOne(
      { _id: id, status: "failed", refunded: false },
      {
        $set: {
          status: "queued",
          attempts: 0,
          error: null,
          lastErrorClass: null,
          lastErrorCode: null,
          nextAttemptAt: null,
          finishedAt: null,
          leaseOwner: null,
          leaseUntil: null,
          queuedAt: new Date(),
        },
      },
    );
    logger.info(
      { target, id: String(id), modified: res.modifiedCount ?? 0 },
      "replay: generation job requeued",
    );
    return res.modifiedCount ? { ok: true } : { ok: false, reason: "race" };
  }

  if (target === "summary") {
    const job = await SummaryJobModel.findOne({ _id: id }).lean();
    if (!job) return { ok: false, reason: "not_found" };
    if (job.status !== "failed") return { ok: false, reason: "not_failed" };
    const res = await SummaryJobModel.updateOne(
      { _id: id, status: "failed" },
      {
        $set: {
          status: "queued",
          attempts: 0,
          error: null,
          lastErrorClass: null,
          lastErrorCode: null,
          nextAttemptAt: null,
          finishedAt: null,
          leaseOwner: null,
          leaseUntil: null,
          queuedAt: new Date(),
        },
      },
    );
    logger.info(
      { target, id: String(id), modified: res.modifiedCount ?? 0 },
      "replay: summary job requeued",
    );
    return res.modifiedCount ? { ok: true } : { ok: false, reason: "race" };
  }

  // ingest / embed — reset counter dan status.
  const filter: Record<string, unknown> =
    target === "ingest" ? { status: "failed" } : { indexStatus: "failed" };
  const update: Record<string, unknown> =
    target === "ingest"
      ? {
          status: "processing",
          ingestAttempts: 0,
          error: null,
          nextAttemptAt: null,
          ingestLeaseOwner: null,
          ingestLeaseUntil: null,
          lastErrorClass: null,
          lastErrorCode: null,
        }
      : {
          indexStatus: "pending",
          embedAttempts: 0,
          nextAttemptAt: null,
          embedLeaseOwner: null,
          embedLeaseUntil: null,
          lastErrorClass: null,
          lastErrorCode: null,
        };
  const res = await FileDocModel.updateOne(
    { _id: id, ...filter },
    { $set: update },
  );
  logger.info(
    { target, id: String(id), modified: res.modifiedCount ?? 0 },
    "replay: file job requeued",
  );
  return res.modifiedCount ? { ok: true } : { ok: false, reason: "not_failed" };
}
