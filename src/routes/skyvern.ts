// src/routes/skyvern.ts
import { Router } from "express";
import type { Request, Response } from "express";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { env } from "../config/env.js";
import { AppError } from "../middleware/error.js";
import { getUserId } from "../middleware/auth.js";
import {
  checkSkyvernAvailability,
  isValidPeriod,
} from "../services/research/skyvernConfig.js";
import { mongoSkyvernRepo } from "../services/research/skyvernService.js";

export const skyvernRouter = Router();

const CreateBody = z.object({
  period: z.string().min(4).max(16),
  requestId: z.string().min(8).max(128).optional(),
  refresh: z.boolean().optional(),
  sessionId: z
    .string()
    .regex(/^[a-f0-9]{24}$/i)
    .optional(),
});

function readIdParam(req: Request): string {
  const raw = req.params.id;
  const id = typeof raw === "string" ? raw : raw?.[0];
  if (!id) throw AppError.badRequest("INVALID_ID");
  return id;
}

skyvernRouter.get("/availability", (_req: Request, res: Response) => {
  res.json(checkSkyvernAvailability(env));
});

skyvernRouter.post("/jobs", async (req: Request, res: Response) => {
  const availability = checkSkyvernAvailability(env);
  if (!availability.available) {
    throw AppError.badRequest("SKYVERN_UNAVAILABLE", {
      reason: availability.reason,
    });
  }
  const body = CreateBody.parse(req.body ?? {});
  if (!isValidPeriod(body.period)) {
    throw AppError.badRequest("SKYVERN_INVALID_PERIOD", {
      accepted: ["YYYY-MM", "YYYY-Qn", "YYYY"],
    });
  }
  const workflowId = availability.workflowId!;
  const requestId = body.requestId ?? randomUUID();
  const { job, reused } = await mongoSkyvernRepo.createOrReuse({
    userId: String(getUserId(res)),
    ...(body.sessionId ? { sessionId: body.sessionId } : {}),
    workflowId,
    period: body.period,
    requestId,
    refresh: body.refresh === true,
  });
  res.status(reused ? 200 : 202).json(job);
});

skyvernRouter.get("/jobs/:id", async (req: Request, res: Response) => {
  const job = await mongoSkyvernRepo.findOwned(
    String(getUserId(res)),
    readIdParam(req),
  );
  if (!job) throw AppError.notFound();
  res.json(job);
});

skyvernRouter.post("/jobs/:id/stop", async (req: Request, res: Response) => {
  const job = await mongoSkyvernRepo.requestStop(
    String(getUserId(res)),
    readIdParam(req),
  );
  if (!job) throw AppError.notFound();
  res.status(202).json(job);
});
