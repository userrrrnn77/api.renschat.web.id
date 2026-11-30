// src/controllers/exportController.ts
import type { Request, Response } from "express";
import { z } from "zod";
import { Types } from "mongoose";
import { ExportJobModel } from "../models/ExportJob.js";
import { SessionModel } from "../models/Session.js";
import { AppError } from "../middleware/error.js";
import { getUserId } from "../middleware/auth.js";
import { parseObjectIdParam } from "../utils/params.js";
import { getStorage } from "../storage/index.js";
import { env } from "../config/env.js";
import { processExportJobs } from "../services/export/index.js";

const RequestBody = z
  .object({
    kind: z.enum(["account", "conversation"]),
    conversationId: z
      .string()
      .regex(/^[a-f0-9]{24}$/i)
      .optional(),
    idempotencyKey: z.string().min(8).max(128),
  })
  .superRefine((v, ctx) => {
    if (v.kind === "conversation" && !v.conversationId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["conversationId"],
        message: "conversationId required for conversation export",
      });
    }
    if (v.kind === "account" && v.conversationId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["conversationId"],
        message: "conversationId not allowed for account export",
      });
    }
  });

interface ExportJobLean {
  _id: Types.ObjectId;
  kind: "account" | "conversation";
  conversationId?: Types.ObjectId | null;
  status: string;
  attempts: number;
  artifactSize?: number | null;
  artifactMime: string;
  error?: { code: string; message: string } | null;
  report?: Record<string, unknown> | null;
  requestedAt: Date;
  startedAt?: Date | null;
  finishedAt?: Date | null;
  lastSignedAt?: Date | null;
  downloadCount: number;
  expiresAt: Date;
}

function serialize(job: ExportJobLean) {
  return {
    id: String(job._id),
    kind: job.kind,
    conversationId: job.conversationId ? String(job.conversationId) : null,
    status: job.status,
    attempts: job.attempts,
    artifactSize: job.artifactSize ?? null,
    artifactMime: job.artifactMime,
    error: job.error ?? null,
    report: job.report ?? null,
    requestedAt: job.requestedAt.toISOString(),
    startedAt: job.startedAt ? job.startedAt.toISOString() : null,
    finishedAt: job.finishedAt ? job.finishedAt.toISOString() : null,
    lastSignedAt: job.lastSignedAt ? job.lastSignedAt.toISOString() : null,
    downloadCount: job.downloadCount,
    expiresAt: job.expiresAt.toISOString(),
  };
}

export async function requestExport(
  req: Request,
  res: Response,
): Promise<void> {
  const body = RequestBody.parse(req.body);
  const userId = getUserId(res);

  if (body.kind === "conversation" && body.conversationId) {
    const owns = await SessionModel.exists({
      _id: body.conversationId,
      userId,
    });
    if (!owns) throw AppError.notFound("Conversation not found");
  }

  const existing = await ExportJobModel.findOne({
    userId,
    idempotencyKey: body.idempotencyKey,
  })
    .select({
      _id: 1,
      kind: 1,
      conversationId: 1,
      status: 1,
      attempts: 1,
      artifactSize: 1,
      artifactMime: 1,
      error: 1,
      report: 1,
      requestedAt: 1,
      startedAt: 1,
      finishedAt: 1,
      lastSignedAt: 1,
      downloadCount: 1,
      expiresAt: 1,
    })
    .lean();
  if (existing) {
    res.status(200).json(serialize(existing));
    return;
  }

  const job = await ExportJobModel.create({
    userId,
    kind: body.kind,
    conversationId: body.conversationId
      ? new Types.ObjectId(body.conversationId)
      : null,
    idempotencyKey: body.idempotencyKey,
    status: "queued",
    requestedAt: new Date(),
    expiresAt: new Date(Date.now() + env.EXPORT_TTL_HOURS * 3_600_000),
  });

  void setImmediate(() => {
    void processExportJobs().catch(() => {});
  });

  res.status(202).json(serialize(job.toObject() as ExportJobLean));
}

export async function getExportStatus(
  req: Request,
  res: Response,
): Promise<void> {
  const id = parseObjectIdParam(req.params.id);
  const userId = getUserId(res);

  const job = await ExportJobModel.findOne({ _id: id, userId })
    .select({
      _id: 1,
      kind: 1,
      conversationId: 1,
      status: 1,
      attempts: 1,
      artifactSize: 1,
      artifactMime: 1,
      error: 1,
      report: 1,
      requestedAt: 1,
      startedAt: 1,
      finishedAt: 1,
      lastSignedAt: 1,
      downloadCount: 1,
      expiresAt: 1,
    })
    .lean();
  if (!job) throw AppError.notFound();

  res.setHeader("Cache-Control", "no-store");
  res.json(serialize(job));
}

export async function getExportArtifact(
  req: Request,
  res: Response,
): Promise<void> {
  const id = parseObjectIdParam(req.params.id);
  const userId = getUserId(res);

  const job = await ExportJobModel.findOne({ _id: id, userId }).lean();
  if (!job) throw AppError.notFound();
  if (job.status !== "ready") {
    throw AppError.badRequest("export_not_ready");
  }
  if (job.expiresAt.getTime() <= Date.now()) {
    throw AppError.assetExpired("export_expired");
  }
  if (!job.artifactKey) {
    throw AppError.badRequest("artifact_missing");
  }

  const url = await getStorage().presignGet(job.artifactKey, {
    expiresInSec: env.EXPORT_SIGNED_URL_TTL_SECONDS,
  });

  await ExportJobModel.updateOne(
    { _id: id },
    {
      $set: { lastSignedAt: new Date() },
      $inc: { downloadCount: 1 },
    },
  );

  res.setHeader("Cache-Control", "no-store");
  res.json({
    url,
    expiresAt: new Date(
      Date.now() + env.EXPORT_SIGNED_URL_TTL_SECONDS * 1000,
    ).toISOString(),
    size: job.artifactSize ?? 0,
    mime: job.artifactMime,
  });
}
