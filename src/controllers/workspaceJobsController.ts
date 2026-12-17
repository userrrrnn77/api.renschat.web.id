// src/controllers/workspaceJobsController.ts
import type { Request, Response } from "express";
import { Types } from "mongoose";
import { AppError } from "../middleware/error.js";
import { getUserId } from "../middleware/auth.js";
import { parseObjectIdParam } from "../utils/params.js";
import {
  cancelWorkspaceJob,
  enqueueWorkspaceJob,
  getWorkspaceJobForUser,
  getWorkspaceJobOutput,
} from "../services/workspace/jobs.js";
import type { WorkspaceJobProfile } from "../models/WorkspaceJob.js";

function toObjectId(raw: unknown, field: string): Types.ObjectId {
  // Express 5 mengetik `req.params.*` sebagai `string | string[]`; di
  // runtime untuk route `/:id` nilainya selalu string tunggal. Ambil
  // elemen pertama bila array, lalu validasi sebagai string.
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string" || value.length === 0) {
    throw new AppError(
      "WORKSPACE_JOB_ID_INVALID",
      400,
      `${field} tidak valid.`,
    );
  }
  try {
    return new Types.ObjectId(parseObjectIdParam(value));
  } catch {
    throw new AppError(
      "WORKSPACE_JOB_ID_INVALID",
      400,
      `${field} tidak valid.`,
    );
  }
}

function parseProfile(raw: unknown): WorkspaceJobProfile {
  if (raw !== "test" && raw !== "typecheck") {
    throw new AppError(
      "WORKSPACE_JOB_PROFILE_INVALID",
      400,
      "profile harus 'test' atau 'typecheck'.",
    );
  }
  return raw;
}

export async function postWorkspaceJob(
  req: Request,
  res: Response,
): Promise<void> {
  const userId = getUserId(res);
  const body = (req.body ?? {}) as Record<string, unknown>;

  if (typeof body.sessionId !== "string" || body.sessionId.length === 0) {
    throw new AppError(
      "WORKSPACE_JOB_SESSION_REQUIRED",
      400,
      "sessionId wajib diisi.",
    );
  }

  const sessionId = toObjectId(body.sessionId, "sessionId");
  const workspaceId =
    body.workspaceId !== undefined && body.workspaceId !== null
      ? toObjectId(String(body.workspaceId), "workspaceId")
      : undefined;

  const job = await enqueueWorkspaceJob({
    userId,
    sessionId,
    ...(workspaceId ? { workspaceId } : {}),
    profile: parseProfile(body.profile),
    ...(typeof body.turnId === "string" ? { turnId: body.turnId } : {}),
    ...(typeof body.runId === "string" ? { runId: body.runId } : {}),
    ...(typeof body.idempotencyKey === "string" && body.idempotencyKey
      ? { idempotencyKey: body.idempotencyKey }
      : {}),
  });

  res.status(202).json(job);
}

export async function getWorkspaceJob(
  req: Request,
  res: Response,
): Promise<void> {
  const userId = getUserId(res);
  const jobId = toObjectId(req.params.id, "jobId");
  const job = await getWorkspaceJobForUser(jobId, userId);

  res.json({
    id: String(job._id),
    status: job.status,
    profile: job.profile,
    sessionId: String(job.sessionId),
    workspaceId: String(job.workspaceId),
    turnId: job.turnId ?? null,
    runId: job.runId ?? null,
    queuedAt: job.queuedAt.toISOString(),
    startedAt: job.startedAt ? job.startedAt.toISOString() : null,
    finishedAt: job.finishedAt ? job.finishedAt.toISOString() : null,
    cancelRequestedAt: job.cancelRequestedAt
      ? job.cancelRequestedAt.toISOString()
      : null,
    cancelledAt: job.cancelledAt ? job.cancelledAt.toISOString() : null,
    exitCode: job.exitCode ?? null,
    ok: job.ok ?? null,
    timedOut: job.timedOut,
    aborted: job.aborted,
    truncated: job.truncated,
    error: job.error ?? null,
  });
}

export async function getWorkspaceJobLog(
  req: Request,
  res: Response,
): Promise<void> {
  const userId = getUserId(res);
  const jobId = toObjectId(req.params.id, "jobId");
  const cursorRaw = Number(req.query.cursor ?? 0);

  const output = await getWorkspaceJobOutput({
    jobId,
    userId,
    cursor: Number.isFinite(cursorRaw) ? cursorRaw : 0,
  });

  res.json(output);
}

export async function postCancelWorkspaceJob(
  req: Request,
  res: Response,
): Promise<void> {
  const userId = getUserId(res);
  const jobId = toObjectId(req.params.id, "jobId");
  const job = await cancelWorkspaceJob({ jobId, userId });
  res.json(job);
}

/**
 * Phase 5 — authorized reconciliation for the AI workspace_check step
 * that was still pending when the SSE turn ended. Returns the same
 * fields the step's `activity.upsert` would carry once terminal.
 * Idempotent; never mutates the job.
 */
export async function getReconciledWorkspaceJob(
  req: Request,
  res: Response,
): Promise<void> {
  const userId = getUserId(res);
  const jobId = toObjectId(req.params.id, "jobId");
  const { reconcileWorkspaceJobForTurn } = await import(
    "../services/workspace/jobReconcile.js"
  );
  const out = await reconcileWorkspaceJobForTurn({ userId, jobId });
  res.json(out);
}
