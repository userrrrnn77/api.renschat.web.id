// src/routes/internal.ts

import { Router } from "express";
import {
  flushAssetsCron,
  processExportsCron,
  processDeletionsCron,
  purgeExportsCron,
  listFailedJobsHandler,
  replayJobHandler,
  cancelJobHandler,
} from "../controllers/internalController.js";
import { getMetrics } from "../controllers/metricsController.js";

export const internalRouter = Router();

// Di-mount di app.ts di luar /api → tidak kena globalLimiter dan
// tidak pakai requireAuth; auth dilakukan lewat CRON_SECRET di controller.
internalRouter.post("/cron/flush-assets", flushAssetsCron);
internalRouter.post("/cron/process-exports", processExportsCron);
internalRouter.post("/cron/process-deletions", processDeletionsCron);
internalRouter.post("/cron/purge-exports", purgeExportsCron);
// Phase 10 — operator tooling.
internalRouter.get("/jobs/failed", listFailedJobsHandler);
internalRouter.post("/jobs/:target/:id/replay", replayJobHandler);
internalRouter.post("/jobs/:target/:id/cancel", cancelJobHandler);
internalRouter.get("/metrics", getMetrics);
