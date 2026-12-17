// src/routes/jobs.ts

import { Router } from "express";
import type { Request, Response } from "express";
import { GenerationJobModel } from "../models/GenerationJob.js";
import { AppError } from "../middleware/error.js";
import { getUserId } from "../middleware/auth.js";
import { parseObjectIdParam } from "../utils/params.js";
import { browserUseRouter } from "./browserUse.js";
import { skyvernRouter } from "./skyvern.js";
import { workspaceJobsRouter } from "./workspaceJobs.js";

export const jobsRouter = Router();

// Phase 3 — workspace jobs. Mounted before generic /:id.
jobsRouter.use("/workspace", workspaceJobsRouter);

// Phase 17 — browser-use research jobs. Mounted before the generic /:id
// route so `/browser-use/...` is not captured by it.
jobsRouter.use("/browser-use", browserUseRouter);

// Phase 18A — Skyvern workflow jobs. Same mounting rule.
jobsRouter.use("/skyvern", skyvernRouter);

/**
 * GET /api/jobs/:id (§7.5). Auth + kepemilikan. Bentuk response mengikuti
 * kontrak: `{ id, status, engine, kind, fileId, error, queuedAt, startedAt,
 * finishedAt }`. Dipakai FE untuk polling job `running` saat render ulang
 * (§14.3: tiap 3 dtk).
 */
jobsRouter.get("/:id", async (req: Request, res: Response) => {
  const id = parseObjectIdParam(req.params.id);
  const userId = getUserId(res);

  const job = await GenerationJobModel.findOne({ _id: id, userId }).lean();
  if (!job) throw AppError.notFound();

  res.json({
    id: String(job._id),
    status: job.status,
    engine: job.engine,
    kind: job.kind,
    fileId: job.fileId ? String(job.fileId) : null,
    error: job.error ?? null,
    queuedAt: job.queuedAt.toISOString(),
    startedAt: job.startedAt ? job.startedAt.toISOString() : null,
    finishedAt: job.finishedAt ? job.finishedAt.toISOString() : null,
  });
});
