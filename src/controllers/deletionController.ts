// src/controllers/deletionController.ts
import type { Request, Response } from "express";
import { z } from "zod";
import { Types } from "mongoose";
import { DeletionJobModel } from "../models/DeletionJob.js";
import { UserModel } from "../models/User.js";
import { AppError } from "../middleware/error.js";
import { getUserId } from "../middleware/auth.js";
import { parseObjectIdParam } from "../utils/params.js";
import { disableUser } from "../services/auth/session.js";
import { processDeletionJobs } from "../services/deletion/index.js";

const DeleteBody = z.object({
  confirm: z.literal("DELETE"),
  password: z.string().min(1).max(128).optional(),
  idempotencyKey: z.string().min(8).max(128),
});

interface DeletionJobLean {
  _id: Types.ObjectId;
  status: string;
  phase: string;
  attempts: number;
  report?: {
    entities: Array<{
      name: string;
      count: number;
      action: "deleted" | "deferred" | "review";
    }>;
    backupRetentionDays: number;
    userId: string;
  } | null;
  error?: { code: string; message: string } | null;
  requestedAt: Date;
  startedAt?: Date | null;
  finishedAt?: Date | null;
}

function serialize(job: DeletionJobLean) {
  return {
    id: String(job._id),
    status: job.status,
    phase: job.phase,
    attempts: job.attempts,
    report: job.report ?? null,
    error: job.error ?? null,
    requestedAt: job.requestedAt.toISOString(),
    startedAt: job.startedAt ? job.startedAt.toISOString() : null,
    finishedAt: job.finishedAt ? job.finishedAt.toISOString() : null,
  };
}

export async function requestAccountDeletion(
  req: Request,
  res: Response,
): Promise<void> {
  const body = DeleteBody.parse(req.body);
  const userId = getUserId(res);

  const user = await UserModel.findById(userId)
    .select({ passwordHash: 1, authProviders: 1, disabled: 1 })
    .lean();
  if (!user) throw AppError.unauthorized();

  if (user.disabled) {
    throw AppError.conflict("account_already_disabled");
  }

  const providers = (user.authProviders ?? ["password"]) as string[];
  const hasPassword =
    providers.includes("password") && typeof user.passwordHash === "string";

  if (!hasPassword) {
    // Google-only: re-OAuth belum didukung di endpoint ini.
    throw AppError.forbidden("google_reauth_required");
  }

  if (!body.password) {
    throw AppError.badRequest("password_required");
  }

  const ok = await Bun.password.verify(body.password, user.passwordHash!);
  if (!ok) {
    throw AppError.unauthorized("invalid_password");
  }

  // Idempotensi & cegah duplikat.
  const existing = await DeletionJobModel.findOne({
    $or: [
      { userId, idempotencyKey: body.idempotencyKey },
      { userId, status: { $in: ["queued", "running"] } },
    ],
  }).lean();
  if (existing) {
    res.status(200).json(serialize(existing as DeletionJobLean));
    return;
  }

  const job = await DeletionJobModel.create({
    userId,
    status: "queued",
    phase: "revoking_tokens",
    idempotencyKey: body.idempotencyKey,
    requestedAt: new Date(),
  });

  // Cabut sesi + matikan akun segera. disableUser juga memanggil
  // revokeAllForUser, jadi user langsung logout setelah response ini.
  await disableUser(userId, "user_delete");

  void setImmediate(() => {
    void processDeletionJobs().catch(() => {});
  });

  res.status(202).json(serialize(job.toObject() as DeletionJobLean));
}

export async function getDeletionStatus(
  req: Request,
  res: Response,
): Promise<void> {
  const id = parseObjectIdParam(req.params.id);
  const userId = getUserId(res);

  const job = await DeletionJobModel.findOne({ _id: id, userId }).lean();
  if (!job) throw AppError.notFound();

  res.setHeader("Cache-Control", "no-store");
  res.json(serialize(job as DeletionJobLean));
}
