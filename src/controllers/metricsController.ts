// src/controllers/metricsController.ts
import type { Request, Response } from "express";
import { timingSafeEqual } from "node:crypto";
import { AppError } from "../middleware/error.js";
import { env } from "../config/env.js";
import { renderMetrics } from "../services/metrics/metrics.js";

/**
 * GET /internal/metrics (Prometheus text format).
 * Auth: Authorization: Bearer $METRICS_TOKEN. Tanpa token terkonfigurasi
 * → selalu 401.
 */
export function getMetrics(req: Request, res: Response): void {
  const secret = env.METRICS_TOKEN;
  const header = req.get("authorization") ?? "";
  const provided = header.startsWith("Bearer ") ? header.slice(7) : "";

  if (
    secret === undefined ||
    provided.length !== secret.length ||
    !timingSafeEqual(Buffer.from(provided), Buffer.from(secret))
  ) {
    throw new AppError("UNAUTHORIZED", 401, "Invalid metrics token");
  }

  res.setHeader("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.send(renderMetrics());
}
