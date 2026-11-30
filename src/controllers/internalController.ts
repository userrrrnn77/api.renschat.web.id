// src/controllers/internalController.ts
import type { Request, Response } from "express";
import { timingSafeEqual } from "node:crypto";
import { AppError } from "../middleware/error.js";
import { env } from "../config/env.js";
import { flushExpiredMedia } from "../services/jobs/cleanup.js";

/**
 * POST /internal/cron/flush-assets (§7.6)
 * Trigger eksternal untuk flush media 24 jam. Auth: Authorization: Bearer
 * $CRON_SECRET (timing-safe). CRON_SECRET tidak diset → selalu 401.
 * Respons: `{ deleted, failed }`.
 */
import {
  processExportJobs,
  purgeExpiredExports,
} from "../services/export/index.js";
import { processDeletionJobs } from "../services/deletion/index.js";
import { listFailedJobs } from "../services/worker/failures.js";
import { replayJob, type ReplayTarget } from "../services/worker/replay.js";
import { requestCancel, type CancelTarget } from "../services/worker/cancel.js";

function requireCronSecret(req: Request): void {
  const secret = env.CRON_SECRET;
  const header = req.get("authorization") ?? "";
  const provided = header.startsWith("Bearer ") ? header.slice(7) : "";

  if (
    secret === undefined ||
    provided.length !== secret.length ||
    !timingSafeEqual(Buffer.from(provided), Buffer.from(secret))
  ) {
    throw new AppError("UNAUTHORIZED", 401, "Invalid cron secret");
  }
}

export async function flushAssetsCron(
  req: Request,
  res: Response,
): Promise<void> {
  requireCronSecret(req);
  const result = await flushExpiredMedia();
  res.json(result);
}

export async function processExportsCron(
  req: Request,
  res: Response,
): Promise<void> {
  requireCronSecret(req);
  const result = await processExportJobs();
  res.json(result);
}

export async function processDeletionsCron(
  req: Request,
  res: Response,
): Promise<void> {
  requireCronSecret(req);
  const result = await processDeletionJobs();
  res.json(result);
}

export async function purgeExportsCron(
  req: Request,
  res: Response,
): Promise<void> {
  requireCronSecret(req);
  const purged = await purgeExpiredExports();
  res.json({ purged });
}

const REPLAY_TARGETS: ReadonlySet<ReplayTarget> = new Set([
  "generation",
  "summary",
  "ingest",
  "embed",
]);
const CANCEL_TARGETS: ReadonlySet<CancelTarget> = new Set([
  "generation",
  "summary",
  "file",
]);

export async function listFailedJobsHandler(
  req: Request,
  res: Response,
): Promise<void> {
  requireCronSecret(req);
  const limitRaw = req.query.limit;
  const limit =
    typeof limitRaw === "string" && /^\d+$/.test(limitRaw)
      ? Math.min(500, Math.max(1, Number(limitRaw)))
      : 100;
  const result = await listFailedJobs(limit);
  res.json(result);
}

export async function replayJobHandler(
  req: Request,
  res: Response,
): Promise<void> {
  requireCronSecret(req);
  const target = req.params.target;
  const id = req.params.id;
  if (!target || !REPLAY_TARGETS.has(target as ReplayTarget)) {
    throw new AppError("BAD_REQUEST", 400, "invalid replay target");
  }
  if (typeof id !== "string" || !/^[a-f0-9]{24}$/i.test(id)) {
    throw new AppError("BAD_REQUEST", 400, "invalid id");
  }
  const result = await replayJob(target as ReplayTarget, id);
  if (!result.ok) {
    throw new AppError("CONFLICT", 409, result.reason ?? "replay_failed");
  }
  res.json({ ok: true, target, id });
}

export async function cancelJobHandler(
  req: Request,
  res: Response,
): Promise<void> {
  requireCronSecret(req);
  const target = req.params.target;
  const id = req.params.id;
  if (!target || !CANCEL_TARGETS.has(target as CancelTarget)) {
    throw new AppError("BAD_REQUEST", 400, "invalid cancel target");
  }
  if (typeof id !== "string" || !/^[a-f0-9]{24}$/i.test(id)) {
    throw new AppError("BAD_REQUEST", 400, "invalid id");
  }
  const result = await requestCancel(target as CancelTarget, id);
  if (!result.ok) {
    throw new AppError("CONFLICT", 409, result.reason ?? "cancel_failed");
  }
  res.json({ ok: true, target, id });
}
