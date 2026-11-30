// backend/src/controllers/adminFlagsController.ts
//
// Phase 7 — endpoint minimal untuk set/get runtime flag. Autentikasi
// memakai `METRICS_TOKEN` (env) sebagai Bearer; scope admin penuh
// menunggu middleware auth di fase mendatang.
import type { Request, Response } from "express";
import { z } from "zod";
import { env } from "../config/env.js";
import { AppError } from "../middleware/error.js";
import { getFlag, setFlag } from "../services/flags/runtimeFlags.js";
import { RuntimeFlagModel } from "../models/RuntimeFlag.js";

const PutBody = z.object({
  value: z.unknown(),
});

function requireAdmin(req: Request): string {
  if (!env.METRICS_TOKEN) {
    // Tidak diekspos sebagai 403 agar endpoint tidak terdeteksi bila
    // token admin belum dikonfigurasi.
    throw AppError.notFound();
  }
  const auth = req.get("authorization") ?? "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!bearer || bearer !== env.METRICS_TOKEN) {
    throw AppError.forbidden("admin token required");
  }
  return "metrics-token";
}

export async function getAdminFlag(req: Request, res: Response): Promise<void> {
  requireAdmin(req);
  const key = String(req.params.key);
  const value = await getFlag(key);
  res.json({ key, value: value ?? null });
}

export async function putAdminFlag(req: Request, res: Response): Promise<void> {
  const actor = requireAdmin(req);
  const key = String(req.params.key);
  const parsed = PutBody.safeParse(req.body);
  if (!parsed.success) {
    throw AppError.invalidParams("Body tidak valid", {
      issues: z.treeifyError(parsed.error),
    });
  }
  await setFlag(key, parsed.data.value, actor);
  res.json({ ok: true, key, value: parsed.data.value });
}

export async function listAdminFlags(
  req: Request,
  res: Response,
): Promise<void> {
  requireAdmin(req);
  const rows = await RuntimeFlagModel.find({}).lean();
  res.setHeader("Cache-Control", "no-store");
  res.json({
    flags: rows.map((r) => ({
      key: r.key,
      value: r.value,
      updatedAt: r.updatedAt.toISOString(),
      updatedBy: r.updatedBy,
    })),
  });
}
