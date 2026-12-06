// src/routes/browserUse.ts
import { Router } from "express";
import type { Request, Response } from "express";
import { z } from "zod";
import { env } from "../config/env.js";
import { AppError } from "../middleware/error.js";
import { getUserId } from "../middleware/auth.js";
import {
  checkBrowserUseAvailability,
  parseBrowserUseDomains,
} from "../services/research/browserUseConfig.js";
import { mongoBrowserUseRepo } from "../services/research/browserUseService.js";

export const browserUseRouter = Router();

const CreateBody = z.object({
  indexUrl: z.string().url().max(2048),
  task: z.string().min(8).max(2000),
  sessionId: z
    .string()
    .regex(/^[a-f0-9]{24}$/i)
    .optional(),
});

function allowedHost(url: string, domains: string[]): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return domains.some((d) => {
      const clean = d.replace(/^\*\./, "");
      return host === clean || host.endsWith(`.${clean}`);
    });
  } catch {
    return false;
  }
}

browserUseRouter.get("/availability", (_req: Request, res: Response) => {
  res.json(checkBrowserUseAvailability(env));
});

browserUseRouter.post("/jobs", async (req: Request, res: Response) => {
  const availability = checkBrowserUseAvailability(env);
  if (!availability.available) {
    throw AppError.badRequest("BROWSER_USE_UNAVAILABLE", {
      reason: availability.reason,
      model: availability.model,
      version: availability.version,
    });
  }
  const body = CreateBody.parse(req.body ?? {});
  const domains = parseBrowserUseDomains(env.BROWSER_USE_ALLOWED_DOMAINS);
  if (!allowedHost(body.indexUrl, domains)) {
    throw AppError.badRequest("BROWSER_USE_DOMAIN_NOT_ALLOWED", { domains });
  }
  const job = await mongoBrowserUseRepo.create({
    userId: String(getUserId(res)),
    ...(body.sessionId ? { sessionId: body.sessionId } : {}),
    task: body.task,
    indexUrl: body.indexUrl,
    allowedDomains: domains,
  });
  res.status(202).json(job);
});

// Express 5 types `req.params.id` as `string | string[]` (a path segment
// may appear multiple times). Our repo takes a single id; narrow before
// passing it through so TS and the ObjectId validation agree.
function readIdParam(req: Request): string {
  const raw = req.params.id;
  const id = typeof raw === "string" ? raw : raw?.[0];
  if (!id) throw AppError.badRequest("INVALID_ID");
  return id;
}

browserUseRouter.get("/jobs/:id", async (req: Request, res: Response) => {
  const job = await mongoBrowserUseRepo.findOwned(
    String(getUserId(res)),
    readIdParam(req),
  );
  if (!job) throw AppError.notFound();
  res.json(job);
});

browserUseRouter.post("/jobs/:id/stop", async (req: Request, res: Response) => {
  const job = await mongoBrowserUseRepo.requestStop(
    String(getUserId(res)),
    readIdParam(req),
  );
  if (!job) throw AppError.notFound();
  res.status(202).json(job);
});
